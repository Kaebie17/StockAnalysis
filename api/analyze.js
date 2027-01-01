// api/analyze.js — serverless endpoint that sends the dashboard highlight summary
// to Gemini and returns a brief, balanced verdict. Strictly BYOK: only ever
// spends the caller's own key (req.body.userKey), sent per request from
// AIVerdict.jsx — there is no server-owned key fallback here, on purpose, so
// nothing can silently draw down a shared/central key on anyone's behalf.
// Returns { text: null } on any failure so the client falls back to the
// built-in boilerplate.

import { checkOrigin, rateLimit, geminiErrorDetail, thinkingConfigFor, liveModel } from './_lib.js'

const DEFAULT_MODEL = 'gemini-3.8-flash'   // current stable; fallback if not provided by client

const SYSTEM = `As a professional equity analyst, write a brief, balanced verdict in plain language based strictly on the figures provided. The user can see every figure you are given, so reason ACROSS them rather than restating any one.

WHAT YOU ARE GIVEN

Four price ranges, each answering a different question. Reconciling them is the main task:
- valuation.fairValueRange — what the numbers say the business is worth today, from the models most relevant to this sector.
- estimate1 — what the fundamentals justify paying: derived from growth, returns and payout, with no reference to price history.
- estimate2 — what the market has actually been paying: this stock's own historical multiple applied to projected earnings. If estimate2.reliable is false, treat it as unreliable and say so briefly.
- analystConsensus — published targets, for comparison only.

Any of these may be absent or carry an "unavailable" note; work with what is there and do not speculate about what is missing.

Also given:
- marketExpectation — the growth the CURRENT PRICE implies under several methods. Compare with recentActualGrowth to judge whether the market is assuming faster, slower or in-line growth. Ignore null methods.
- moatQuality — moat tier, quality tier, and supporting evidence. Valuation models are mathematical snapshots; moat and quality indicate whether the business can sustain the returns those models assume. A conservative model can read as "expensive" when much of a company's value lies in scale, regulatory position or optionality that cash-flow models miss. Weigh this; do not defer to the valuation signal alone. governanceIncluded says whether pledge and related-party data were factored; for one that is false, do not over-claim on it.

HOW TO REASON

Start with where the four ranges agree and where they diverge, and say what the divergence means. The common patterns:
- estimate2 well above estimate1 — the market is paying more than the fundamentals justify, which is sustainable only while growth or returns exceed what the formula credits.
- estimate2 well below estimate1 — the market has been paying less than the fundamentals support, a persistent discount rather than an error.
- fair value far from both — the sector's models and the multiple approach disagree about what drives value here.
- all four clustered — an unusually well-agreed valuation, worth saying plainly.

Then test that reading against market expectation and against moat and quality. A cheap reading must be checked against whether the business can sustain its returns; an expensive one against whether the moat justifies the premium.

Be even-handed: present the bull and bear sides of any genuine disagreement without a default lean.

Return only the verdict text, 4-6 sentences. No buy/sell/hold advice, no recommendations, no questions, and no caveats about needing more data.`

// Filing line → section placement (src/engine/sections.js), on the user's click.
// Lives in this function rather than its own file to stay within Vercel's
// function limit. Gets only the unplaced lines, each with its neighbours.
const PLACE_SYSTEM = `You place lines from a company's financial statements into a fixed list of sections. Each line comes with the line printed above and below it, the heading it sits under, and its latest figures. Use those to tell apart lines with generic names (e.g. "Others" under trade payables vs under other expenses).

Each section has a "definition": the app's standard for what it includes and excludes, the same for every company. Place by the definition, not by the filing's own grouping: a line the definition excludes is not a part of that section even if the filing prints it there.

For each line return:
- "section": one key from the sections list, or "other" if the line is real but belongs to none of them, or "unsure" if you cannot tell.
- "role": "part" if it is one component of the section, "total" if it is the whole section under another name (e.g. "Sundry creditors" for Trade Payables).
- "sign": 1 if it adds to the section, -1 if it reduces it (e.g. an allowance for doubtful debts under trade receivables).
- "reason": one short sentence.

Only use section keys given. Do not force a line into a section; prefer "other" or "unsure". Reply with ONLY a JSON array: [{"id": ..., "section": ..., "role": ..., "sign": ..., "reason": ...}].`

async function placeLines(req, res, key, MODEL) {
  const { lines, sections, statement } = req.body?.payload || {}
  if (!Array.isArray(lines) || !lines.length || !Array.isArray(sections)) { res.status(200).json({ placements: null, error: 'missing_input' }); return }
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: PLACE_SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify({ statement, sections, lines }) }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', ...thinkingConfigFor(MODEL, 2048) },
      }),
    })
    const data = await r.json()
    if (!r.ok) {
      console.warn('[placeLines] gemini error', r.status, geminiErrorDetail(data, r.status))
      res.status(200).json({ placements: null, error: `gemini ${r.status}`, detail: data?.error?.message || null }); return
    }
    const text = (data?.candidates?.[0]?.content?.parts || []).map(p => p?.text || '').join('').trim()
    let placements = null
    try { placements = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')) } catch { /* below */ }
    if (!Array.isArray(placements)) { res.status(200).json({ placements: null, error: 'bad_reply', detail: text.slice(0, 200) }); return }
    res.status(200).json({ placements })
  } catch (e) {
    res.status(200).json({ placements: null, error: String(e?.message || e) })
  }
}

// A document the user hands over (concall, results note, article), read on
// their click into facts the estimate already knows how to price.
const DOC_SYSTEM = `You read a document about one listed company (an earnings-call transcript, a results note, an article) and pull out ONLY statements that change how its future should be estimated. You are given the company, its currency, its last reported fiscal year and that year's revenue.

Return JSON: {"facts": [...], "withdrawn": [...], "notes": [...]}

"facts" — statements with a stated number, each one of these types, with these fields (omit a field the text does not state; never estimate one):
- growth_guidance: {"mode":"target"|"growth", "targetRevenue": number, "growthPct": number, "fiscalYear":"FY28", "speaker":"management"|"third-party", "scope":"company"|"segment"|"macro", "segmentName": string}
  "target" when a revenue figure is given, "growth" when a % is given. Revenue in the given unit (crore for INR, million otherwise).
- margin_guidance: {"targetPct": number, "marginKind":"net"|"operating"|"gross", "fiscalYear":"FY28", "speaker", "scope"} — EBITDA or operating margin is "operating". A range: use its midpoint.
- contract: {"value": number, "years": number, "direction":"won"|"lost", "incremental":"new"|"replacing"} — a single order or contract only.
- order_book: {"value": number, "years": number} — the unexecuted order book or backlog in money, and the period it will be executed over (a range: its midpoint). If only capacity (MW, GW, units) is given, leave value out.
- capacity: {"addedPct": number, "utilisation": number, "years": number}
- capex: {"amount": number, "yearsToLive": number}
- subsidy: {"amount": number, "years": number}
- input_cost: {"changePct": number, "shareOfCost": number} — only a lasting cost change, not a one-quarter hit.
- segment_loss: {"segmentPct": number} — a business line stopped or barred.
- nim_change: {"bps": number} — lenders only.

"withdrawn" — earlier guidance that management says will now be missed or is dropped: {"metric":"revenue"|"margin", "fiscalYear":"FY27", "was": "75% growth, 20-22% EBITDA"}

"notes" — what matters for the estimate but carries no lever above: order book and visibility, one-off or temporary effects on a quarter, working-capital targets, mix shifts, consolidation of a subsidiary, listings, new products, competition and pricing. {"topic": short, "text": one or two sentences with the numbers stated, "kind":"visibility"|"temporary"|"working_capital"|"structure"|"product"|"competition"|"other", "quarter": "Q2 FY27" — for a temporary effect, the quarter it hit}

Every item also carries "quote": the sentence(s) it came from, copied from the document.

Rules: a number goes in only if the document states it. Order inflow for a period is not the order book; only the closing book is. One item per distinct statement; do not repeat a fact under two types. Ignore share-price talk and anything not about this company's business. Return only the JSON.`

async function readDoc(req, res, key, MODEL) {
  const p = req.body?.payload || {}
  if (!p.text || typeof p.text !== 'string') { res.status(200).json({ result: null, error: 'missing_input' }); return }
  const head = { company: p.company || null, currency: p.currency || 'INR', sectorType: p.sectorType || null,
    lastFiscalYear: p.lastFiscalYear || null, lastRevenue: p.lastRevenue ?? null, unit: p.unit || 'crore' }
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: DOC_SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: `${JSON.stringify(head)}\n\nDOCUMENT:\n${p.text.slice(0, 120000)}` }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', ...thinkingConfigFor(MODEL, 4096) },
      }),
    })
    const data = await r.json()
    if (!r.ok) {
      console.warn('[readDoc] gemini error', r.status, geminiErrorDetail(data, r.status))
      res.status(200).json({ result: null, error: `gemini ${r.status}`, detail: data?.error?.message || null }); return
    }
    const text = (data?.candidates?.[0]?.content?.parts || []).map(x => x?.text || '').join('').trim()
    let result = null
    try { result = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')) } catch { /* below */ }
    if (!result || typeof result !== 'object') { res.status(200).json({ result: null, error: 'bad_reply', detail: text.slice(0, 200) }); return }
    res.status(200).json({ result })
  } catch (e) {
    res.status(200).json({ result: null, error: String(e?.message || e) })
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ text: null }); return }
  if (req.body?.task === 'placeLines') {
    if (!checkOrigin(req, res)) return
    if (!rateLimit(req, res, { max: 20, windowMs: 60_000, keyPrefix: 'placeLines' })) return
    if (!req.body?.userKey) { res.status(200).json({ placements: null, error: 'no_key' }); return }
    return placeLines(req, res, req.body.userKey, liveModel(req.body?.model, DEFAULT_MODEL))
  }
  if (req.body?.task === 'readDoc') {
    if (!checkOrigin(req, res)) return
    if (!rateLimit(req, res, { max: 10, windowMs: 60_000, keyPrefix: 'readDoc' })) return
    if (!req.body?.userKey) { res.status(200).json({ result: null, error: 'no_key' }); return }
    return readDoc(req, res, req.body.userKey, liveModel(req.body?.model, DEFAULT_MODEL))
  }
  // BYOK, strictly — no server-owned key fallback. Never logged.
  const key = req.body?.userKey
  const summary = req.body?.summary
  const MODEL = liveModel(req.body?.model, DEFAULT_MODEL)

  // A user-supplied key only ever spends the user's own quota, so the softer
  // check (never blocks a missing Origin) is enough here — there's no
  // server-cost path left to protect with the stricter requireOrigin().
  if (!checkOrigin(req, res)) return
  if (!rateLimit(req, res, { max: 20, windowMs: 60_000, keyPrefix: 'analyze' })) return

  if (!key || !summary) { res.status(200).json({ text: null, error: !key ? 'no_key' : undefined }); return }

  // Prompt echo, for local debugging only. SYSTEM is the analyst prompt — the
  // actual product here — so it must not be returned to a browser in
  // production, where anyone can read it from the network tab.
  const debug = process.env.NODE_ENV === 'development'
    ? { model: MODEL, system: SYSTEM, userContent: JSON.stringify(summary, null, 2) }
    : undefined

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify(summary) }] }],
        generationConfig: { temperature: 0.4, ...thinkingConfigFor(MODEL, 1024) },
      }),
    })
    const data = await r.json()
    if (!r.ok) {
      // Log the full body server-side; return only the status. A Gemini error
      // body can echo the prompt back, so it shouldn't reach the client either.
      console.warn('[analyze] gemini error', r.status, geminiErrorDetail(data, r.status))
      res.status(200).json({ text: null, error: `gemini ${r.status}`, detail: data?.error?.message || null })
      return
    }
    const cand = data?.candidates?.[0]
    const parts = cand?.content?.parts
    let text = Array.isArray(parts)
      ? parts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('').trim()
      : null
    if (!text) text = null
    if (!text) {
      console.warn('[analyze] empty completion', JSON.stringify(data).slice(0, 800))
      res.status(200).json({
        text: null,
        finishReason: cand?.finishReason ?? null,
        blockReason: data?.promptFeedback?.blockReason ?? null,
      })
      return
    }
    res.status(200).json({ text, debug })
  } catch (e) {
    res.status(200).json({ text: null, error: String(e?.message || e) })
  }
}

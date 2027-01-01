
/**
 * src/engine/moatQuality.js — Block 5: Quality & Moat overlay.
 *
 * Returns LABELS, not scores (by design): a Moat tier, a Quality tier, and the
 * valuation Implication — each with plain-English evidence. It consumes the same
 * normalized history + ratioResult the rest of the engine uses and NEVER touches
 * stage or fair value (one-way causation preserved).
 *
 * WHAT'S COMPUTED vs GATED
 * ------------------------
 * Computed from financials you already have (always available):
 *   ROCE level + consistency + trend, gross/operating/net-margin level + trend,
 *   ROE level + consistency, incremental ROCE, FCF conversion, leverage (D/E),
 *   interest coverage, dilution (implied shares = netProfit ÷ eps per year).
 * Not computable from current data (flagged, never faked):
 *   liquidity (no current assets/liabilities in history), market-share trend.
 * Governance — each once its own data is in: promoter pledge (shareholding
 * filing or a document), promoter-holding trend (holdings), related-party
 * transactions (an annual report read).
 *
 * Very Wide requires a QUALITATIVE overlay (regulatory monopoly / network effect /
 * insurmountable scale) that numbers can't grade — so the engine flags
 * `veryWideEligible` when the ratios qualify, and the UI lets the user affirm the
 * overlay (or apply moatOverride) to elevate. Numbers alone never award Very Wide.
 */

import { activeValue } from './dataQuality.js'
import { latestRealRow } from './formulas.js'
import { latest, dateKey } from './reconcileDocs.js'

// ── tunable thresholds (surface in ScoringStudio later) ───────────────────────
export const MQ_CONFIG = {
  roce:   { veryWide: 25, wide: 20, narrow: 12, hitPct: 80 },
  roe:    { high: 18, ok: 12, hitPct: 70 },
  // Lenders' moat is read from ROE: capital employed (ROCE) counts borrowed
  // money, which is a lender's raw material, not its investment.
  lenderRoe: { veryWide: 25, wide: 18, narrow: 12, hitPct: 80 },
  fcfConv:{ high: 70, ok: 40 },
  de:     { low: 0.5, high: 1.5 },
  icr:    { strong: 8, ok: 4 },
  incRoce:{ high: 18, ok: 10 },
  marginTrendEps: 0.05,      // ±5% of mean over window = expanding/contracting
}

// ── public entry ──────────────────────────────────────────────────────────────
export function assessMoatQuality(data, ratioResult, opts = {}) {
  const {
    holdings = null,     // { promoterSeries:[{q,pct}] } from Screener paste
    arData = null,       // document intelligence (pledgeTrend, rptTrend, …)
    moatOverride = null, // { tier, reason }
    config = MQ_CONFIG,
    // sectorType (stage.js's detectSectorType()): leverage/coverage thresholds
    // built for an industrial company are wrong for a bank/NBFC/insurer, whose
    // business model IS high leverage — skipped for those rather than run
    // against the wrong bar, same as valuation.js already declines DCF/
    // EV-EBITDA for financials instead of forcing a wrong number through.
    sectorType = null,
    // costOfCapital (this company's own Ke/WACC, percent — e.g. requiredReturn.js's
    // capmCostOfEquity() or valuation.js's computeWacc()): a moat means sustaining
    // returns ABOVE what capital actually costs THIS company (the standard
    // economic-profit test), not above a flat number that's the same whether the
    // company's real cost of capital is 9% or 28%. Falls back to the flat config
    // floor when not supplied — decline gracefully, don't fabricate.
    costOfCapital = null,
  } = opts


  const series = buildSeries(data, ratioResult)
  const flags = []

  // ── metric summaries ────────────────────────────────────────────────────────
  // hitRate's threshold matches the floor deriveMoat/deriveQuality actually
  // compare against and LABEL (costOfCapital when known) — this used to
  // hardcode the flat config floor here regardless, so a company's own WACC
  // appeared in the evidence text ("ROCE >= 12.6% in N% of years") while N%
  // itself had actually been computed against a different, flat number
  // (config.roce.narrow / config.roe.ok). Same bug in both series, same fix.
  const roce  = summarize(series.roce, costOfCapital ?? config.roce.narrow)
  let gm      = summarize(series.grossMargin)
  const om    = summarize(series.opMargin)
  const nm    = summarize(series.netMargin)
  const roe   = summarize(series.roe, costOfCapital ?? config.roe.ok)
  const incRoce = incrementalRoce(series)
  const dilution = dilutionSignal(series.impliedShares)

  // A document-derived gross-margin fallback used to live here (cost of
  // materials consumed from arData, paired with revenue) but read from a key
  // (`materialCost`) reconcileDocs.js stopped writing once the dictionary
  // consolidated it under `cogs` — so it had been permanently dead (nothing
  // to derive from) rather than an active fallback. Removed rather than
  // rewired to the new key: not worth carrying for the one metric it covered.
  const gmDerived = false, gmEstimated = false

  // de/icr are table-native (formulas.js's STANDARD_FORMULA_ROWS) — read off
  // the latest real row directly. fcfConversion isn't itself a materialized
  // row (it's fcf÷netProfit computed ad hoc in currentSnapshot.js), so it
  // stays sourced from ratioResult.
  const latestBal = latestRealRow((data?.balanceHistory || []).filter(x => !x.synthetic))
  const latestInc = latestRealRow((data?.reportedIncomeHistory || []).filter(x => !x.synthetic))
  const de  = activeValue(latestBal, 'de', data?.basis)?.value ?? null
  const icr = activeValue(latestInc, 'icr', data?.basis)?.value ?? null
  const fcfConv = ratioResult?.ratios?.fcfConversion?.value ?? null
  // Lenders: return on assets, the measure of a lender's earning power that
  // leverage can't inflate (ROE can).
  const isLender = ['bank', 'nbfc', 'insurance'].includes(sectorType)
  const npa = npaSignal(data)
  const np = activeValue(latestInc, 'netProfit', data?.basis)?.value ?? null
  const ta = latestBal?.totalAssets?.value ?? null
  const roa = isLender && np != null && ta > 0 ? round((np / ta) * 100, 2) : null

  if (!series.roce.length && !isLender) flags.push('roce_series_unavailable')
  if (gm.median == null && !isLender) flags.push('gross_margin_unavailable')
  if (!isLender) flags.push('liquidity_unavailable')      // no current assets/liabilities in data
  flags.push('market_share_unavailable')   // not in any current source

  // Governance signals, each as soon as its own data is in: pledge from a
  // shareholding filing or a document, promoter trend from holdings,
  // related-party from an annual report that has been read.
  const pledge = pledgeSignal(arData?.pledgeTrend)
  const promoterTrend = promoterSignal(holdings?.promoterSeries)
  const rptSignal = arData?.rptTrend?.length ? rptReading(arData.rptTrend) : arData?.lastDoc ? { present: false, heavy: false } : null
  if (!pledge || !rptSignal) flags.push('governance_locked')
  // Governance concerns, for the valuation's risk premium (valuationAdjust.js).
  const governance = [
    pledge?.band === 'high' && { level: 'serious', text: `Promoters have ${pledge.level}% of their shares pledged or encumbered` },
    (pledge?.band === 'elevated' || (pledge?.rising && pledge?.band !== 'high')) &&
      { level: 'moderate', text: `Promoter pledge ${pledge.level}%${pledge.rising ? `, up ${pledge.move} pts in a year` : ''}` },
    promoterTrend?.falling && { level: 'moderate', text: `Promoter holding down ${-promoterTrend.move} pts in a year` },
    ...(rptSignal?.concerns || []),
  ].filter(Boolean)

  // ── MOAT tier (ROCE level+consistency + margin trend) ───────────────────────
  const moat = isLender
    ? deriveMoat({ roce: roe, gm: { trend: null }, om: { trend: null }, config: { roce: config.lenderRoe }, costOfCapital,
        measure: 'ROE', steadiness: lenderSteadiness(npa, nm) })
    : deriveMoat({ roce, gm, om, config, costOfCapital })
  if (moatOverride?.tier) {
    moat.tier = moatOverride.tier
    moat.source = 'override'
    moat.evidence = [{ ok: null, text: `Manual override: ${moatOverride.reason || 'qualitative overlay applied'}` }, ...moat.evidence]
  }

  // ── QUALITY tier (your High/Medium/Low table) ───────────────────────────────
  const quality = deriveQuality({
    roe, fcfConv, de, icr, incRoce, dilution, pledge, rptSignal, config,
    sectorType, costOfCapital, npa, promoterTrend,
  })

  // ── Implication (pure lookup on Moat × Quality) ─────────────────────────────
  const implication = implicationFor(moat.tier, quality.tier)

  return {
    gated: !!(pledge && rptSignal),        // every governance check has its data
    moat,
    quality,
    implication,
    metrics: {
      roce, grossMargin: { ...gm, derived: gmDerived, estimated: gmEstimated }, opMargin: om, netMargin: nm, roe,
      incRoce, dilution, de, icr, fcfConv, isLender, roa, npa,
      pledge, promoterTrend, rpt: rptSignal, governance,
    },
    dataFlags: [...new Set(flags)],
  }
}

// ── series construction ───────────────────────────────────────────────────────
function buildSeries(data, r) {
  const inc = (data?.reportedIncomeHistory || []).filter(x => !x.synthetic)
  const bal = (data?.balanceHistory || []).filter(x => !x.synthetic)
  const cf  = (data?.cashflowHistory || []).filter(x => !x.synthetic)
  const balByYear = index(bal), cfByYear = index(cf)
  const v = f => (f && f.value != null ? f.value : null)

  const roce = [], grossMargin = [], opMargin = [], netMargin = [], roe = [], impliedShares = []
  for (const row of inc) {
    const y = row.year
    const b = balByYear[y] || {}
    const np = v(activeValue(row, 'netProfit', data?.basis)), eps = v(activeValue(row, 'eps', data?.basis))
    // Gross/Operating/Net Margin, ROE and ROCE are all materialized 'ratio'
    // formulas (formulas.js) — read the same way rather than recomputed
    // inline. ROE here now averages this year's and last year's equity
    // (the formula's own logic), where this series previously used a
    // single year's equity — a real methodology fix, not just a refactor:
    // it now matches ratios.js's own (already-averaged) snapshot ROE. ROCE
    // similarly now uses EBIT's own materialized field (Operating Profit
    // if reported, else EBITDA − Depreciation) instead of Operating Profit
    // alone, matching ratios.js's snapshot ROCE exactly.
    const gpMargin  = v(activeValue(row, 'grossMarginPct', data?.basis))
    const opMarginV = v(activeValue(row, 'operatingMargin', data?.basis))
    const npMargin  = v(activeValue(row, 'netMargin', data?.basis))
    const roeV      = v(activeValue(row, 'roe', data?.basis))
    const roceV     = v(activeValue(row, 'roce', data?.basis))

    if (roceV != null) roce.push(roceV)
    if (gpMargin != null) grossMargin.push(gpMargin)
    if (opMarginV != null) opMargin.push(opMarginV)
    if (npMargin != null) netMargin.push(npMargin)
    if (roeV != null) roe.push(roeV)
    if (np != null && eps && eps !== 0) impliedShares.push(np / eps)   // dilution proxy
  }
  return { roce, grossMargin, opMargin, netMargin, roe, impliedShares }
}

const index = rows => Object.fromEntries((rows || []).map(r => [r.year, r]))
const pct = (a, b) => (b ? (a / b) * 100 : null)

// Years out of n a consistency rule needs (hitPct of them, rounded up).
const yearsNeeded = (n, hitPct) => Math.ceil(n * hitPct / 100 - 1e-9)

// ── stats ─────────────────────────────────────────────────────────────────────
function summarize(arr, hitThreshold = null) {
  const a = (arr || []).filter(x => typeof x === 'number' && isFinite(x))
  if (!a.length) return { n: 0, median: null, mean: null, last: null, hitRate: null, hits: null, stability: null, trend: null }
  const mean = a.reduce((s, x) => s + x, 0) / a.length
  const sorted = [...a].sort((x, y) => x - y)
  const m = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2
  const variance = a.reduce((s, x) => s + (x - mean) ** 2, 0) / a.length
  const stdev = Math.sqrt(variance)
  const stability = mean !== 0 ? Math.max(0, 1 - Math.min(1, stdev / Math.abs(mean))) : null
  const hits = hitThreshold != null ? a.filter(x => x >= hitThreshold).length : null
  const hitRate = hits != null ? hits / a.length * 100 : null
  const slope = ols(a)
  const rel = mean !== 0 ? (slope * a.length) / Math.abs(mean) : 0
  const trend = rel > MQ_CONFIG.marginTrendEps ? 'expanding' : rel < -MQ_CONFIG.marginTrendEps ? 'contracting' : 'stable'
  return { n: a.length, median: round(median, 1), mean: round(mean, 1), last: round(a[a.length - 1], 1),
           hitRate: hitRate == null ? null : Math.round(hitRate), hits, stability: round(stability, 2), trend }
}

function ols(a) {
  const n = a.length
  if (n < 2) return 0
  const xs = a.map((_, i) => i)
  const mx = (n - 1) / 2, my = a.reduce((s, x) => s + x, 0) / n
  let num = 0, den = 0
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (a[i] - my); den += (xs[i] - mx) ** 2 }
  return den ? num / den : 0
}

function incrementalRoce(series) {
  // ΔEBIT / ΔCapitalEmployed proxy via ROCE trend isn't enough; approximate using
  // opMargin×revenue is unavailable here, so use the change in ROCE-implied return.
  // Best-effort: compare last-vs-first ROCE as directional signal.
  const a = series.roce
  if (a.length < 2) return { value: null, quality: null }
  const delta = a[a.length - 1] - a[0]
  const quality = delta > 2 ? 'improving' : delta < -2 ? 'declining' : 'flat'
  return { value: round(a[a.length - 1], 1), quality }
}

function dilutionSignal(shares) {
  const a = (shares || []).filter(x => typeof x === 'number' && isFinite(x) && x > 0)
  if (a.length < 2) return { trend: null, pct: null }
  const change = (a[a.length - 1] - a[0]) / a[0] * 100
  const trend = change > 5 ? 'diluting' : change < -2 ? 'buyback' : 'stable'
  return { trend, pct: round(change, 1) }
}

// 'Sep 2026' / 'FY25' → days, for ordering readings and finding the one a year back.
const whenDays = q => { const t = Date.parse(`1 ${q}`); return Number.isFinite(t) ? t / 864e5 : dateKey(q) * 365 }
// The reading about a year before the latest (9–15 months back), else null.
function yearBack(rows, at) {
  const last = rows[rows.length - 1]
  const t = whenDays(at(last))
  const cands = rows.filter(r => { const d = t - whenDays(at(r)); return d >= 270 && d <= 460 })
  return cands.length ? cands[cands.length - 1] : null
}

// Pledge bands, on everything promoters have encumbered (pledge plus
// non-disposal undertakings and other encumbrances — an NDU is a pledge in
// all but name): 0 clean, up to 10% watch, 10–25% against, above 25% a serious
// risk of forced selling. Rising means 2 pts or more above a year earlier.
export const PLEDGE = { low: 10, high: 25, risePts: 2 }
function pledgeSignal(trend) {
  const rows = [...(trend || [])].filter(r => typeof r.pct === 'number').sort((a, b) => whenDays(a.asOf) - whenDays(b.asOf))
  if (!rows.length) return null
  const lvl = r => Math.max(r.pct, r.encumberedPct ?? 0)
  const last = rows[rows.length - 1], back = yearBack(rows, r => r.asOf)
  const level = round(lvl(last), 1)
  const move = back ? round(level - lvl(back), 1) : null
  const band = level === 0 ? 'none' : level <= PLEDGE.low ? 'low' : level <= PLEDGE.high ? 'elevated' : 'high'
  return { last: round(last.pct, 1), encumbered: last.encumberedPct ?? null, level, asOf: last.asOf, move, band,
           rising: move != null && move >= PLEDGE.risePts,
           dir: move == null ? 'stable' : move >= 1 ? 'rising' : move <= -1 ? 'falling' : 'stable' }
}

// Promoter holding against a year earlier: down 2 pts or more counts against
// (promoters selling), up 2 pts or more counts for. Below 26% promoters can't
// block a special resolution on their own — noted, not scored.
function promoterSignal(series) {
  const rows = [...(series || [])].filter(p => typeof p.pct === 'number').sort((a, b) => whenDays(a.q) - whenDays(b.q))
  if (!rows.length) return null
  const last = rows[rows.length - 1], back = yearBack(rows, p => p.q)
  const move = back ? round(last.pct - back.pct, 2) : null
  return { last: round(last.pct, 2), asOf: last.q, move, falling: move != null && move <= -2, rising: move != null && move >= 2,
           belowBlocking: last.pct < 26, dir: move == null ? 'stable' : move <= -0.5 ? 'falling' : move >= 0.5 ? 'rising' : 'stable' }
}

// ── tier derivation ───────────────────────────────────────────────────────────
// A hit-rate computed from too few years is a coin flip dressed as a track
// record — n=1 gives a hitRate of either 0% or 100%, with nothing to confirm
// it holds up over time. Reuses this codebase's existing convention for "how
// many points before a distribution means anything" (targetMultiple.js's
// MIN_YEARS_FOR_BAND/MIN_OBSERVATIONS = 3-4) rather than picking an
// independent number for the same kind of question.
const MIN_CONSISTENCY_SAMPLE = 3

// What stands in for the margin trend in a lender's moat: asset quality not
// worsening (NPA), else the net-margin trend.
function lenderSteadiness(npa, nm) {
  const net = npa?.net ?? npa?.gross, prev = npa?.net != null ? npa.netYearAgo : npa?.grossYearAgo
  if (net != null && prev != null) {
    const rising = net - prev >= NPA.trendPts
    return { ok: !rising, text: `Asset quality ${rising ? 'worsening' : 'steady or improving'} (NPA ${prev}% → ${net}%)` }
  }
  return { ok: nm.trend === 'expanding' || nm.trend === 'stable', text: `Net margin ${nm.trend || 'n/a'}` }
}

// measure: which return the moat is read from (ROCE; ROE for lenders).
// steadiness: { ok, text } replacing the margin trend (lenders).
function deriveMoat({ roce, gm, om, config, costOfCapital = null, measure = 'ROCE', steadiness = null }) {
  const ev = []
  const rc = config.roce
  const level = roce.median
  const consistentConfirmed = roce.n >= MIN_CONSISTENCY_SAMPLE
  const consistent = consistentConfirmed ? roce.hitRate : null
  // Gross margin preferred over operating: it isolates pricing power
  // (revenue minus direct input costs, the closer proxy for what "moat"
  // means), where operating margin conflates that with operating-expense
  // decisions (marketing, SG&A, cost control) that are management execution,
  // not competitive position. Falls back to operating margin's trend only
  // when gross margin data isn't available at all.
  const marginTrend = gm.trend || om.trend
  const marginOk = steadiness ? steadiness.ok : marginTrend === 'expanding' || marginTrend === 'stable'

  if (level == null) {
    // evidenced: false — no returns history to judge; the valuation leaves the
    // moat out rather than reading this as "no moat" (valuationAdjust.js).
    return { tier: 'None', evidenced: false, veryWideEligible: false, source: 'computed',
             evidence: [{ ok: false, text: `${measure} series unavailable — moat cannot be evidenced from returns.` }] }
  }

  // Floor is this company's own cost of capital when known — a moat means
  // sustaining returns above what capital actually costs THIS company, not
  // above a flat number that's the same whether its real WACC is 9% or 28%.
  // Falls back to the flat config floor only when WACC isn't available.
  const floor = costOfCapital ?? rc.narrow

  ev.push({ ok: level >= rc.wide, text: `${measure} median ${level}% (${roce.n} yrs)` })
  if (!consistentConfirmed) {
    ev.push({ ok: null, text: `Only ${roce.n} year${roce.n === 1 ? '' : 's'} of ${measure} history — too few to confirm consistency` })
  } else {
    ev.push({ ok: roce.hits >= yearsNeeded(roce.n, rc.hitPct), text: `${measure} ≥ ${round(floor, 1)}% in ${roce.hits} of ${roce.n} years (needs ${yearsNeeded(roce.n, rc.hitPct)})` })
  }
  ev.push({ ok: marginOk, text: steadiness ? steadiness.text : `Gross/operating margin ${marginTrend || 'n/a'}` })

  let tier, veryWideEligible = false
  if (consistentConfirmed && level >= rc.wide && roce.hits >= yearsNeeded(roce.n, rc.hitPct) && marginOk) {
    tier = 'Wide'
    if (level >= rc.veryWide && roce.hits >= yearsNeeded(roce.n, 90) && gm.trend !== 'contracting' && marginOk) {
      veryWideEligible = true   // numbers qualify; needs qualitative overlay to elevate
    }
  } else if (level >= floor) {
    // A company without enough history to confirm consistency (or one whose
    // margin trend disqualifies Wide) caps here rather than reaching Wide on
    // a single strong year.
    tier = 'Narrow'
  } else {
    tier = 'None'
  }
  return { tier, veryWideEligible, source: 'computed', evidence: ev }
}

// Related-party bands. Money going out to the group (loans, advances,
// investments, guarantees) against net worth is the leakage analysts look
// for; trading with the group against revenue is dependence / transfer
// pricing; royalty to the promoter against revenue. Funding from the group
// (a parent bank lending to its card company) is shown, not scored.
const RPT = { outflowPctNetWorth: 5, tradePctRevenue: 10, royaltyPctRevenue: 2 }
const crore = v => `₹${Math.round(v).toLocaleString('en-IN')} Cr`

// Judged on the last four filings (flows averaged — one quarter's lumpy
// purchase shouldn't swing it); money out and cheap loans on the latest
// balance, which is what's owed now.
function rptReading(trend) {
  const rows = [...trend].sort((a, b) => whenDays(a.asOf) - whenDays(b.asOf))
  const filed = rows.filter(r => r.outflowPct != null || r.tradePct != null)
  if (!filed.length) {                                   // only annual-report readings: one figure each
    const r = rows[rows.length - 1]
    const heavy = (r.pctOfRevenue ?? 0) > 10
    return { present: true, measured: r.pctOfRevenue != null, level: r.pctOfRevenue, asOf: r.asOf, heavy,
             text: r.pctOfRevenue == null ? `Related party: disclosed, but no figure to judge it by${r.asOf ? ` (${r.asOf})` : ''}` : undefined,
             concerns: heavy ? [{ level: 'moderate', text: `Related-party transactions ${r.pctOfRevenue}% of revenue` }] : [] }
  }
  const recent = filed.slice(-4), last = recent[recent.length - 1]
  const avg = k => { const v = recent.map(r => r[k]).filter(x => x != null); return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length, 2) : null }
  // null = the filing didn't give what's needed (net worth, revenue) — not
  // measured, never read as 0%.
  const out = last.outflowPct ?? null
  const buy = avg('purchasePct'), sell = avg('salePct'), trade = avg('tradePct'), roy = avg('royaltyPct') ?? 0
  const cheap = last.cheapLoans || []
  const measured = out != null || trade != null || buy != null || sell != null
  const concerns = []
  if (out != null && out > RPT.outflowPctNetWorth) concerns.push({ level: 'serious', text: `Money out to the group ${out}% of net worth` })
  if (buy != null || sell != null) {
    if ((buy ?? 0) > RPT.tradePctRevenue) concerns.push({ level: 'moderate', text: `Purchases from the group ${buy}% of revenue` })
    if ((sell ?? 0) > RPT.tradePctRevenue) concerns.push({ level: 'moderate', text: `Sales to the group ${sell}% of revenue` })
  } else if (trade != null && trade > RPT.tradePctRevenue) concerns.push({ level: 'moderate', text: `Trading with the group ${trade}% of revenue` })
  if (roy > RPT.royaltyPctRevenue) concerns.push({ level: 'moderate', text: `Royalty to the group ${roy}% of revenue` })
  if (cheap.length) concerns.push({ level: 'moderate', text: `Loans to ${cheap.map(c => `${c.counterparty} at ${round(c.ratePct, 1)}%`).join(', ')} — below market` })
  const span = recent.length > 1 ? `avg of ${recent.length} filings to ${last.asOf}` : last.asOf
  const parts = [
    out != null ? `money out to the group ${out}% of net worth` : 'money out to the group not measurable (no net worth in the filing)',
    buy != null || sell != null ? `buys from it ${buy ?? 0}% and sells to it ${sell ?? 0}% of revenue`
      : trade != null ? `trading with it ${trade}% of revenue` : 'trading not measurable (no revenue in the filing)',
    roy > 0 && `royalty ${roy}% of revenue`,
    cheap.length && `${cheap.length} loan${cheap.length > 1 ? 's' : ''} below market rate`,
    last.fundingClosing > 0 && `funding from it ${crore(last.fundingClosing)}${last.fundingSharePct != null ? `, ${last.fundingSharePct}% of borrowings` : ''} (not scored)`,
  ].filter(Boolean)
  return {
    present: true, measured, level: trade, asOf: last.asOf, heavy: concerns.length > 0,
    critical: concerns.some(c => c.level === 'serious'),  // leakage is the serious one
    concerns, fundingSharePct: last.fundingSharePct ?? null,
    text: `Related party: ${parts.join(' · ')} (${span})`,
  }
}

// Asset quality for lenders: Screener's quarterly Gross / Net NPA % rows
// (stored as filing lines). Latest quarter, and the same quarter a year before.
function npaSignal(data) {
  const lines = (data?.customFields || []).filter(f => f.line && f.table === 'quarterly')
  const gross = lines.find(f => f.normalizedLabel === 'grossnpa')
  const net = lines.find(f => f.normalizedLabel === 'netnpa')
  if (!gross && !net) return null
  const rows = (data?.quarterlyHistory || [])
    .filter(r => (gross && r[gross.key]?.value != null) || (net && r[net.key]?.value != null))
    .sort((a, b) => (a.fiscalYearFull - b.fiscalYearFull) || (a.quarterIndex - b.quarterIndex))
  if (!rows.length) return null
  const last = rows[rows.length - 1], yearAgo = rows.length >= 5 ? rows[rows.length - 5] : null
  const v = (row, f) => (row && f ? row[f.key]?.value ?? null : null)
  return { asOf: last.year, gross: v(last, gross), net: v(last, net), grossYearAgo: v(yearAgo, gross), netYearAgo: v(yearAgo, net) }
}

// Bands for Indian lenders. Net NPA ≤1% is clean books; above 3% provisioning
// starts eating into capital; above 6% is a stressed book.
const NPA = { netStrong: 1, netWeak: 3, netCritical: 6, grossStrong: 3, grossWeak: 6, trendPts: 0.2 }

function deriveQuality({ roe, fcfConv, de, icr, incRoce, dilution, pledge, rptSignal, config, promoterTrend = null,
                          sectorType = null, costOfCapital = null, npa = null }) {
  const ev = []
  let good = 0, bad = 0, critical = 0
  const isFinancialSector = ['bank', 'nbfc', 'insurance'].includes(sectorType)

  // Every `ok` below is genuinely three-state (true/false/null) and matches
  // EXACTLY what good++/bad++ counts — not a plain boolean that happened to
  // render as a hard ✓/✗ for a "medium" reading the tier math treated as a
  // wash. A value that's neither strong enough to help nor weak enough to
  // hurt now shows as neutral instead of a misleading pass or fail.

  // ROE level + consistency. Weak floor is this company's own cost of
  // capital when known (same reasoning as deriveMoat's ROCE floor — ROE
  // below what equity actually costs isn't creating value, regardless of
  // whether it clears a flat number), falling back to the config floor when
  // WACC isn't available.
  if (roe.median != null) {
    const weakFloor = costOfCapital ?? config.roe.ok
    const strong = roe.median >= config.roe.high && (roe.hits == null || roe.hits >= yearsNeeded(roe.n, config.roe.hitPct))
    const weak = roe.median < weakFloor
    ev.push({ ok: strong ? true : weak ? false : null, text: `ROE median ${roe.median}%${roe.hits != null ? `, ≥ ${round(weakFloor, 1)}% in ${roe.hits} of ${roe.n} years` : ''}` })
    strong ? good++ : (weak ? bad++ : null)
  }
  // FCF conversion — skipped for financials too: a lender's loan book grows out
  // of operating cash flow, so low or negative FCF is how it earns, not a flaw.
  if (fcfConv != null && !isFinancialSector) {
    const strong = fcfConv >= config.fcfConv.high
    const weak = fcfConv < config.fcfConv.ok
    ev.push({ ok: strong ? true : weak ? false : null, text: `FCF conversion ${round(fcfConv, 0)}%` })
    strong ? good++ : (weak ? bad++ : null)
  }
  // Leverage OR coverage — skipped for financials. High leverage IS a bank/
  // NBFC/insurer's business model; a D/E or interest-coverage bar built for
  // an industrial company would misread a healthy financial institution as
  // weak. Leverage quality for financials needs a different metric this app
  // doesn't currently compute (capital adequacy, NPA ratios) — the honest
  // move is to not run this check for them, not run the wrong one.
  if (!isFinancialSector && (de != null || icr != null)) {
    const lowLev = de != null && de < config.de.low
    const strongCov = icr != null && icr >= config.icr.strong
    const strong = lowLev || strongCov
    // Critical only when coverage is ACTUALLY measured and weak — a missing
    // interest-coverage figure is a data gap (usually because "interest" isn't
    // separately disclosed), not evidence of weak coverage, and treating the
    // two the same could single-handedly force a real "Low Quality" verdict
    // off nothing but an absent number.
    const weak = de != null && de > config.de.high && icr != null && icr < config.icr.ok
    ev.push({ ok: strong ? true : weak ? false : null, text: `${de != null ? `D/E ${round(de, 2)}` : ''}${de != null && icr != null ? ' · ' : ''}${icr != null ? `coverage ${round(icr, 1)}×` : de != null && de > config.de.high ? 'coverage unknown' : ''}` })
    strong ? good++ : null
    if (weak) { bad++; critical++ }
  }
  // Asset quality — what a lender's leverage check is replaced by.
  if (isFinancialSector && npa && (npa.net != null || npa.gross != null)) {
    const level = npa.net ?? npa.gross
    const strongAt = npa.net != null ? NPA.netStrong : NPA.grossStrong
    const weakAt = npa.net != null ? NPA.netWeak : NPA.grossWeak
    const prev = npa.net != null ? npa.netYearAgo : npa.grossYearAgo
    const move = prev != null ? level - prev : null
    const rising = move != null && move >= NPA.trendPts
    const falling = move != null && move <= -NPA.trendPts
    const strong = level <= strongAt && !rising
    const weak = level > weakAt || (rising && level > strongAt)
    const parts = [npa.gross != null && `gross NPA ${round(npa.gross, 2)}%`, npa.net != null && `net ${round(npa.net, 2)}%`].filter(Boolean)
    const trend = move == null ? '' : falling ? `, down ${round(-move, 2)} pts in a year` : rising ? `, up ${round(move, 2)} pts in a year` : ', steady over the year'
    ev.push({ ok: strong ? true : weak ? false : null, text: `Asset quality: ${parts.join(' · ')}${trend} (${npa.asOf})` })
    strong ? good++ : (weak ? bad++ : null)
    if (npa.net != null && npa.net > NPA.netCritical) critical++
  } else if (isFinancialSector) {
    ev.push({ ok: null, text: 'Asset quality (NPA) not available — paste Screener quarterly results to bring it in' })
  }
  // Incremental ROCE — not for lenders: borrowed money is their raw material,
  // so capital employed isn't a measure of what they invest.
  if (incRoce.quality && !isFinancialSector) {
    const improving = incRoce.quality === 'improving'
    const declining = incRoce.quality === 'declining'
    ev.push({ ok: improving ? true : declining ? false : null, text: `Incremental returns ${incRoce.quality}` })
    improving ? good++ : (declining ? bad++ : null)
  }
  // Dilution
  if (dilution.trend) {
    const buyback = dilution.trend === 'buyback'
    const diluting = dilution.trend === 'diluting'
    ev.push({ ok: buyback ? true : diluting ? false : null, text: `Share count ${dilution.trend}${dilution.pct != null ? ` (${dilution.pct > 0 ? '+' : ''}${dilution.pct}%)` : ''}` })
    buyback ? good++ : (diluting ? bad++ : null)
  }
  // Governance — each check runs once its own data is in.
  {
    if (pledge) {
      const against = pledge.band === 'elevated' || pledge.band === 'high' || pledge.rising
      const ok = against ? false : pledge.band === 'none' ? true : null
      const incl = pledge.encumbered != null && pledge.encumbered > pledge.last ? ` (${pledge.level}% incl. other encumbrances)` : ''
      const move = pledge.move == null ? '' : pledge.move === 0 ? ', unchanged in a year' : `, ${pledge.move > 0 ? 'up' : 'down'} ${Math.abs(pledge.move)} pts in a year`
      ev.push({ ok, text: `Promoter pledge ${pledge.last}%${incl}${move}${pledge.asOf ? ` · as of ${pledge.asOf}` : ''}` })
      if (against) { bad++; if (pledge.band === 'high') critical++ } else if (pledge.band === 'none') good++
    }
    if (promoterTrend) {
      const ok = promoterTrend.falling ? false : promoterTrend.rising ? true : null
      const move = promoterTrend.move == null ? '' : `, ${promoterTrend.move > 0 ? 'up' : promoterTrend.move < 0 ? 'down' : 'unchanged'}${promoterTrend.move ? ` ${Math.abs(promoterTrend.move)} pts` : ''} in a year`
      const block = promoterTrend.belowBlocking ? ' — below 26%, can\'t block a special resolution alone' : ''
      ev.push({ ok, text: `Promoter holding ${promoterTrend.last}%${move}${block} · as of ${promoterTrend.asOf}` })
      promoterTrend.falling ? bad++ : promoterTrend.rising ? good++ : null
    }
    if (rptSignal) {
      // Nothing measurable in the filing: shown, not scored either way.
      const ok = rptSignal.measured === false && !rptSignal.heavy ? null : !rptSignal.heavy
      const rptText = rptSignal.present === false
        ? 'No material related-party transactions'
        : rptSignal.text || `Related-party ${rptSignal.level != null ? rptSignal.level + '% of revenue' : 'disclosed'}${rptSignal.asOf ? ` · as of ${rptSignal.asOf}` : ''}`
      ev.push({ ok, text: rptText })
      // Was only ever penalised when heavy, never rewarded when clean — the
      // checkmark still said ✓ for a clean reading, but nothing counted it
      // toward `good`. Made symmetric with the pledge check right above,
      // which already rewards a clean reading the same way it penalises a
      // bad one.
      rptSignal.heavy ? (bad++, rptSignal.critical !== false && critical++) : ok === true ? good++ : null
    }
    if (!pledge) ev.push({ ok: null, text: '🔒 Promoter pledge pending: upload the NSE shareholding-pattern XBRL, or read an annual report' })
    if (!rptSignal) ev.push({ ok: null, text: '🔒 Related-party transactions pending: upload a results filing XBRL (NSE Results), or read an annual report' })
  }

  // Low used to trigger on a flat `bad >= 2` regardless of how many signals
  // were evaluated — 2 bad out of 4 checked read identically to 2 bad out of
  // 8, which meant a company with MORE available data (more checks run) was
  // structurally more likely to hit Low by chance, while a company with LESS
  // data (fewer checks even ran) had an easier time dodging it — a
  // data-availability bias unrelated to actual quality. Made proportional as
  // the complement of the High bar's own 0.6 constant already below, rather
  // than introducing an unrelated new percentage; `critical > 0` stays an
  // absolute override (a single serious red flag reasonably disqualifies
  // regardless of proportion — that's a presence/absence check, not a
  // magnitude anyone picked). Math.max(2, ...) keeps the original "2" as a
  // floor so a tiny evaluated set still needs at least 2 bad marks, not 1.
  const evaluated = ev.filter(e => e.ok !== null).length
  let tier
  if (critical > 0 || bad >= Math.max(2, Math.ceil(evaluated * 0.4))) tier = 'Low'
  else if (bad === 0 && good >= Math.max(3, Math.ceil(evaluated * 0.6))) tier = 'High'
  else tier = 'Medium'

  return { tier, evidence: ev, signals: { good, bad, critical } }
}

// ── Implication lookup (your table, verbatim) ─────────────────────────────────
function implicationFor(moat, quality) {
  const m = moat, q = quality
  if (m === 'Very Wide' && q === 'High') return 'Strong premium justified (quality compounder).'
  if (m === 'Wide' && q === 'High')      return 'Can justify a premium to peers.'
  if (m === 'Narrow' && q === 'High')    return 'Fair valuation only.'
  if (m === 'Wide' && q === 'Medium')    return 'Selective — buy at reasonable valuations.'
  if ((m === 'Narrow' || m === 'None') && q === 'Low') return 'Demand a deep discount only.'
  // sensible fills for the remaining cells
  if (q === 'Low')  return 'Demand a discount; quality concerns outweigh the moat.'
  if (m === 'None') return 'Commodity-like — pay only at cheap valuations.'
  return 'Fair valuation; no premium warranted on current evidence.'
}

const round = (x, d = 2) => (x == null || !isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d)
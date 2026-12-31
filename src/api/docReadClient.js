/**
 * src/api/docReadClient.js — "Read a document": a concall, results note or
 * article the user hands over, read on their click.
 *
 * The AI only finds and quotes the statements; every number is then priced by
 * the same fact types the news and "Record something else" paths use
 * (engine/factImpact.js), so a document can't move the estimate any way a
 * typed-in fact couldn't. Nothing is applied here.
 */
import { getAiModel } from '../utils/aiKey.js'

const TYPES = new Set(['growth_guidance', 'margin_guidance', 'contract', 'order_book', 'capacity', 'capex', 'subsidy',
  'input_cost', 'segment_loss', 'nim_change'])
const MONEY = { growth_guidance: ['targetRevenue'], contract: ['value'], order_book: ['value'], capex: ['amount'], subsidy: ['amount'] }

// "Q2 FY27" → "Sep 2026", the quarterly table's own label (Indian FY, April–March).
export function quarterLabel(q) {
  const m = String(q || '').match(/Q([1-4])\s*FY\s*'?(\d{2,4})/i)
  if (!m) return null
  const fy = 2000 + Number(m[2].slice(-2)), qi = Number(m[1])
  return `${['Jun', 'Sep', 'Dec', 'Mar'][qi - 1]} ${qi === 4 ? fy : fy - 1}`
}

const fyNum = fy => { const m = String(fy || '').match(/(\d{2,4})\s*$/); return m ? Number(m[1].slice(-2)) : null }

/** Last reported fiscal year and its revenue, from the annual table. */
export function lastReported(data) {
  const rows = (data?.reportedIncomeHistory || data?.incomeHistory || [])
    .filter(r => !r.synthetic && r.revenue?.value != null && /^\d{4}$/.test(String(r.year)))
  const last = rows.sort((a, b) => String(a.year).localeCompare(String(b.year))).pop()
  return last ? { fiscalYear: `FY${String(last.year).slice(-2)}`, revenue: last.revenue.value } : null
}

export async function readDocument({ text, title, data, sectorType, userKey }) {
  if (!userKey) return { error: 'Add a Gemini key in AI settings first.' }
  if (!String(text || '').trim()) return { error: 'Nothing to read.' }
  const inr = (data?.currency || 'INR') === 'INR'
  const unitMult = inr ? 1e7 : 1e6
  const last = lastReported(data)

  let res
  try {
    const r = await fetch('/api/analyze', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'readDoc', userKey, model: getAiModel(), payload: {
        text, company: data?.name || data?.ticker || null, currency: data?.currency || 'INR', sectorType,
        lastFiscalYear: last?.fiscalYear || null,
        lastRevenue: last ? Math.round(last.revenue / unitMult) : null,
        unit: inr ? 'crore' : 'million',
      } }),
    })
    res = await r.json()
  } catch (e) { return { error: e?.message || 'Request failed' } }
  const out = res?.result
  if (!out) return { error: res?.detail || res?.error || 'No answer from AI' }

  const facts = []
  for (const f of Array.isArray(out.facts) ? out.facts : []) {
    if (!TYPES.has(f?.type)) continue
    const fields = { ...(f.fields || {}) }
    for (const k of MONEY[f.type] || []) if (fields[k] != null && isFinite(+fields[k])) fields[k] = +fields[k] * unitMult
    // A revenue target's horizon is counted from the last reported year.
    if (f.type === 'growth_guidance' && fields.mode === 'target' && fields.years == null) {
      const to = fyNum(fields.fiscalYear), from = fyNum(last?.fiscalYear)
      if (to != null && from != null && to > from) fields.years = to - from
    }
    if (f.type === 'growth_guidance' && !fields.mode) fields.mode = fields.targetRevenue != null ? 'target' : 'growth'
    facts.push({ typeId: f.type, fields, quote: String(f.quote || '').slice(0, 600) })
  }
  const withdrawn = (Array.isArray(out.withdrawn) ? out.withdrawn : [])
    .filter(w => w?.metric === 'revenue' || w?.metric === 'margin')
    .map(w => ({ metric: w.metric, fiscalYear: w.fiscalYear || null, was: w.was || null, quote: String(w.quote || '').slice(0, 600) }))
  const notes = (Array.isArray(out.notes) ? out.notes : [])
    .filter(n => n?.text)
    .map(n => ({ topic: String(n.topic || '').slice(0, 80), text: String(n.text).slice(0, 400), kind: n.kind || 'other',
      quarter: n.kind === 'temporary' ? quarterLabel(n.quarter) : null, quote: String(n.quote || '').slice(0, 600) }))

  return {
    doc: {
      id: `doc_${Date.now().toString(36)}`, title: String(title || '').trim() || 'Document', at: Date.now(),
      baseFiscalYear: last?.fiscalYear || null, facts, withdrawn, notes,
    },
  }
}

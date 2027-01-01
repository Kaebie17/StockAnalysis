/**
 * src/api/lineAiClient.js — "Place with AI" for a ticker's Unplaced lines.
 *
 * Click-only. Sends only the unplaced lines, each with the lines printed
 * above/below it, its heading and its latest figures — never the whole table.
 * Results go into the shared repository as not-yet-accepted entries
 * (status 'auto'), so the same label at another company lands in the same
 * section, and the Repository tab lists them for review. A label the
 * repository already has is never overwritten.
 */
import { getAiModel } from '../utils/aiKey.js'
import { saveRepoEntries } from '../utils/db.js'
import { OTHER, metricsTable, sectionsFor, builtinEntries, repoLookup } from '../engine/sections.js'

const histKeyFor = t => (t === 'income' ? 'reportedIncomeHistory' : `${t}History`)

export async function aiPlaceUnplaced({ data, table, ticker, userKey }) {
  if (!userKey) return { error: 'Add a Gemini key in AI settings first.' }
  const unplaced = (data?.customFields || []).filter(f => f.line && f.table === table && f.section == null)
  if (!unplaced.length) return { placed: 0, unsure: 0 }

  const div = data?.currency === 'INR' ? 1e7 : 1e6
  const hist = (table === 'income' ? (data.reportedIncomeHistory || data.incomeHistory) : data[histKeyFor(table)]) || []
  const recent = [...hist].sort((a, b) => String(a.year).localeCompare(String(b.year))).slice(-3)
  const examples = builtinEntries().filter(e => e.table === metricsTable(table))
  const sections = sectionsFor(table).map(s => ({
    key: s.key, label: s.label, definition: s.definition,
    examples: examples.filter(e => e.section === s.key).slice(0, 4).map(e => e.rawLabel),
  }))
  const lines = unplaced.map(f => ({
    id: f.key, label: f.label,
    above: f.context?.above || null, below: f.context?.below || null, heading: f.context?.heading || null,
    latest: Object.fromEntries(recent.map(r => [r.year, r[f.key]?.value != null ? Math.round(r[f.key].value / div) : null])),
  }))

  let res
  try {
    const r = await fetch('/api/analyze', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'placeLines', userKey, model: getAiModel(),
        payload: { statement: table, sections, lines } }),
    })
    res = await r.json()
  } catch (e) { return { error: e?.message || 'Request failed' } }
  if (!Array.isArray(res?.placements)) return { error: res?.detail || res?.error || 'No answer from AI' }

  const valid = new Set(sections.map(s => s.key))
  const entries = []
  let unsure = 0
  for (const p of res.placements) {
    const f = unplaced.find(x => x.key === p?.id)
    if (!f) continue
    const section = p.section === 'other' ? OTHER : valid.has(p.section) ? p.section : null
    if (!section) { unsure++; continue }
    if (repoLookup(table, f.normalizedLabel)) continue      // never overwrite an existing entry
    entries.push({
      table: metricsTable(table), normalizedLabel: f.normalizedLabel, rawLabel: f.label, section,
      role: p.role === 'total' ? 'total' : 'part', sign: p.sign === -1 ? -1 : 1,
      origin: 'ai', status: 'auto', fromTicker: ticker || null, reason: String(p.reason || '').slice(0, 200),
    })
  }
  if (entries.length) await saveRepoEntries(entries)
  return { placed: entries.length, unsure }
}

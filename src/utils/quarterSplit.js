/**
 * src/utils/quarterSplit.js — a quarter worked out from a filing's
 * year-to-date figure (Apr–Dec, Apr–Mar) less the other quarters of that
 * span, all from NSE/BSE filings: this file's quarter and quarters the app
 * holds from earlier filings. Screener figures are never used.
 *
 * Worked out only when exactly one quarter of the span has no filing figure;
 * it then replaces whatever the app has there (Screener's, or nothing).
 */
import { isReportedCell, SKIP_SCALE, quarterMeta } from './pasteParser.js'

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const quarterLabel = d => `${MON[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`
const STRUCT = new Set(['year', 'period', 'quarterIndex', 'fiscalYear', 'fiscalYearFull', 'assumedIndianFY'])

// Quarter ends from the span's end back to its start: Apr–Dec → Dec, Sep, Jun.
export function quarterEnds(start, end) {
  const out = []
  let y = Number(end.slice(0, 4)), m = Number(end.slice(5, 7))
  const s = Date.parse(start)
  while (Date.parse(`${y}-${String(m).padStart(2, '0')}-01`) > s) {
    out.unshift(`${MON[m - 1]} ${y}`)
    m -= 3
    if (m < 1) { m += 12; y-- }
  }
  return out
}

/**
 * @param q        the filing's parsed quarterly table ({ rows, lineItems, scale })
 * @param spans    [{ start, end, parsed }] — each span's figures, parsed as one column
 * @param stored   (label) → the app's quarterly row for that quarter, or undefined
 * @returns { rows, lineItems, notes } — q with the worked-out quarters added
 */
export function splitQuarters(q, spans, stored) {
  const rows = (q.rows || []).map(r => ({ ...r }))
  const lineItems = (q.lineItems || []).map(l => ({ ...l, values: { ...l.values } }))
  const scale = q.scale ?? 1
  const rowFor = y => rows.find(r => r.year === y)
  const notes = []
  for (const { start, end, parsed } of spans) {
    const covered = quarterEnds(start, end)
    if (covered.length < 2) continue
    const span = `${quarterLabel(start)} – ${quarterLabel(end)}`
    const made = new Set(), stuck = new Set()
    // One figure of the span: each quarter's value (the filing's, else the
    // app's); the one missing quarter gets what's left.
    const solve = (total, valueOf, put, headline) => {
      const known = covered.map(valueOf)
      const missing = covered.filter((_, i) => known[i] == null)
      if (missing.length !== 1) { if (missing.length > 1 && headline) missing.forEach(y => stuck.add(y)); return }
      const open = missing[0]
      const rest = covered.reduce((s, y, i) => (y === open ? s : s + known[i].v), 0)
      put(open, Math.round((total - rest) * 1e4) / 1e4)
      made.add(open)
    }
    const cell = (y, key, unscaled) => {
      const c = stored(y)?.[key]
      const v = c && typeof c === 'object' ? c.value : c
      if (v == null || typeof v !== 'number' || !isReportedCell(c) || c.src !== 'filing') return null   // filings only
      return { v: unscaled ? v : v / scale }
    }
    const cum = (parsed.rows || [])[0] || {}
    for (const [f, total] of Object.entries(cum)) {
      if (STRUCT.has(f) || typeof total !== 'number') continue
      solve(total,
        y => (rowFor(y)?.[f] != null ? { v: rowFor(y)[f] } : cell(y, f, SKIP_SCALE.has(f))),
        (y, v) => { let r = rowFor(y); if (!r) rows.push(r = { year: y, period: y, ...quarterMeta(y) }); r[f] = v }, f === 'revenue')
    }
    for (const l of parsed.lineItems || []) {
      const total = l.values?.[cum.year ?? quarterLabel(end)]
      if (total == null) continue
      let mine = lineItems.find(x => x.key === l.key)
      solve(total,
        y => (mine?.values[y] != null ? { v: mine.values[y] } : cell(y, l.key, l.unscaled)),
        (y, v) => { if (!mine) lineItems.push(mine = { ...l, values: {} }); mine.values[y] = v })
    }
    if (made.size) notes.push(`Worked out: the ${[...made].join(', ')} quarter${made.size > 1 ? 's' : ''} (${span} less the other quarters' filings).`)
    else if (stuck.size) notes.push(`The ${span} figures are kept until only one of ${covered.filter(y => stuck.has(y)).join(', ')} lacks an NSE/BSE filing; that quarter is then worked out and the ${span} figures deleted.`)
  }
  rows.sort((a, b) => Date.parse(`1 ${a.year}`) - Date.parse(`1 ${b.year}`))
  return { rows, lineItems, notes }
}

/**
 * The stored year-to-date figures (data.pendingYtd, in the app's units),
 * checked after every quarterly import: a quarter they now pin down is worked
 * out, dated by the filing they came from; a span whose quarters all come from
 * filings is deleted.
 * @returns { rows, lines, pending } — tagged rows and lines to merge, spans still waiting
 */
export function resolveYtd(pending, stored) {
  const rows = [], lines = [], left = []
  for (const sp of pending || []) {
    const out = splitQuarters({ rows: [], lineItems: [], scale: 1 },
      [{ start: sp.start, end: sp.end, parsed: { rows: [sp.row], lineItems: sp.lines || [] } }], stored)
    const tag = v => ({ value: v, status: 'pasted', formula: null, src: 'filing', vintage: sp.vintage })
    for (const r of out.rows) {
      rows.push(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, STRUCT.has(k) ? v : tag(v)])))
    }
    for (const l of out.lineItems) lines.push({ ...l, values: Object.fromEntries(Object.entries(l.values).map(([y, v]) => [y, tag(v)])) })
    // Done when every quarter of the span has a filing revenue (or the one worked out now).
    const head = 'revenue' in sp.row ? 'revenue' : Object.keys(sp.row).find(k => !STRUCT.has(k))
    const filed = y => out.rows.some(r => r.year === y && r[head] != null)
      || (c => isReportedCell(c) && c.src === 'filing')(stored(y)?.[head])
    if (!quarterEnds(sp.start, sp.end).every(filed)) left.push(sp)
  }
  return { rows, lines, pending: left }
}

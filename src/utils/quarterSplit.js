/**
 * src/utils/quarterSplit.js — single quarters worked out from a filing's
 * half-year, nine-month or full-year figures, less the quarters known for the
 * rest of that span: the filing's own first, then the app's.
 *
 * A quarter is worked out when it's the only one of the span the app lacks,
 * or, with none lacking, the only one not taken from a filing (a Screener
 * figure gives way to the later filing's). Two or more open quarters can't
 * be told apart from one total, so those spans are left as they are.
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
    // One figure of the span: each quarter's value (filing, else the app's) and
    // whether it's from a filing; the open quarter gets what's left.
    const solve = (total, valueOf, put, headline) => {
      const known = covered.map(valueOf)
      const missing = covered.filter((_, i) => known[i] == null)
      const soft = covered.filter((_, i) => known[i] != null && !known[i].firm)
      const open = missing.length === 1 ? missing[0] : !missing.length && soft.length === 1 ? soft[0] : null
      if (!open) { if (missing.length > 1 && headline) missing.forEach(y => stuck.add(y)); return }
      const rest = covered.reduce((s, y, i) => (y === open ? s : s + known[i].v), 0)
      put(open, Math.round((total - rest) * 1e4) / 1e4)
      made.add(open)
    }
    const cell = (y, key, unscaled) => {
      const c = stored(y)?.[key]
      const v = c && typeof c === 'object' ? c.value : c
      if (v == null || typeof v !== 'number') return null
      return { v: unscaled ? v : v / scale, firm: isReportedCell(c) && c.src === 'filing' }
    }
    const cum = (parsed.rows || [])[0] || {}
    for (const [f, total] of Object.entries(cum)) {
      if (STRUCT.has(f) || typeof total !== 'number') continue
      solve(total,
        y => (rowFor(y)?.[f] != null ? { v: rowFor(y)[f], firm: true } : cell(y, f, SKIP_SCALE.has(f))),
        (y, v) => { let r = rowFor(y); if (!r) rows.push(r = { year: y, period: y, ...quarterMeta(y) }); r[f] = v }, f === 'revenue')
    }
    for (const l of parsed.lineItems || []) {
      const total = l.values?.[cum.year ?? quarterLabel(end)]
      if (total == null) continue
      let mine = lineItems.find(x => x.key === l.key)
      solve(total,
        y => (mine?.values[y] != null ? { v: mine.values[y], firm: true } : cell(y, l.key, l.unscaled)),
        (y, v) => { if (!mine) lineItems.push(mine = { ...l, values: {} }); mine.values[y] = v })
    }
    if (made.size) notes.push(`Worked out: the ${[...made].join(', ')} quarter${made.size > 1 ? 's' : ''} (${span} less the other quarters).`)
    else if (stuck.size) notes.push(`The ${span} figures can't be split into quarters: the app lacks ${covered.filter(y => stuck.has(y)).join(', ')} — add all but one and import again.`)
  }
  rows.sort((a, b) => Date.parse(`1 ${a.year}`) - Date.parse(`1 ${b.year}`))
  return { rows, lineItems, notes }
}

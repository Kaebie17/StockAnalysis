/**
 * src/utils/xbrlDate.js — dates in exchange XBRL filings.
 *
 * A context's period (<xbrli:instant>, <xbrli:endDate>) is always yyyy-mm-dd:
 * the XBRL specification requires it. Text facts such as DateOfReport are
 * written however the filer's software writes them (30-09-2026, 2026-09-30…),
 * so they are read leniently and only used when no context gives the date.
 */

const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const pad = n => String(n).padStart(2, '0')
const ok = (y, m, d) => y > 1900 && y < 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31

/** Any common way of writing a date → 'yyyy-mm-dd', or null. */
export function toIsoDate(raw) {
  const s = String(raw || '').trim().toLowerCase()
  let m
  if ((m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)) && ok(+m[1], +m[2], +m[3])) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`
  if ((m = s.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/)) && ok(+m[3], +m[2], +m[1])) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`
  // 30 Sep 2026 · 30-Sep-2026 · Sep 30, 2026
  if ((m = s.match(/(\d{1,2})[\s-]*([a-z]{3})[a-z]*[\s,-]*(\d{4})/)) && MON.includes(m[2])) return `${m[3]}-${pad(MON.indexOf(m[2]) + 1)}-${pad(m[1])}`
  if ((m = s.match(/([a-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})/)) && MON.includes(m[1])) return `${m[3]}-${pad(MON.indexOf(m[1]) + 1)}-${pad(m[2])}`
  return null
}

/** A context's date: its instant, or the end of its period. */
export function contextDate(xml, id) {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = String(xml).match(new RegExp(`<(?:xbrli:)?context\\b[^>]*\\bid=["']${esc}["'][^>]*>([\\s\\S]*?)</(?:xbrli:)?context>`))?.[1]
  if (!body) return null
  return toIsoDate(body.match(/<(?:xbrli:)?(?:instant|endDate)>([^<]+)</)?.[1])
}

/** 'yyyy-mm-dd' → 'Sep 2026'. */
export function monthLabel(iso) {
  return iso ? `${MON[Number(iso.slice(5, 7)) - 1].replace(/^./, c => c.toUpperCase())} ${iso.slice(0, 4)}` : null
}

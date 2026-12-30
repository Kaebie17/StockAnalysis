/**
 * src/utils/workbookImport.js — find financial tables in any .xlsx.
 *
 * A table is a header row of periods ("2025", "Mar 2025", "Mar-25", "FY25",
 * "FY 2024-25", "Q1 FY26", or an Excel date cell) with label + number rows
 * under it. Each table is guessed as P&L / quarterly / balance sheet / cash
 * flow by running it through the same paste parser and alias dictionary the
 * paste boxes use, with the tab name as a tiebreaker. Units come from text like
 * "₹ in lakhs" on the sheet, when stated. Nothing is applied here — the import
 * screen shows every guess and lets each one be changed.
 *
 * A Screener export takes its own path (screenerXlsx.js), so its derived rows
 * (Operating Profit, EPS, Dividend Payout %) still come through.
 */
import { readWorkbook, isScreenerExport, screenerXlsxToPaste } from './screenerXlsx.js'
import { parsePastedTable } from './pasteParser.js'

// Absolute size of one unit, in the currency's base unit.
export const UNITS = {
  crore: { label: '₹ crore', value: 1e7 },
  lakh: { label: '₹ lakh', value: 1e5 },
  million: { label: 'million', value: 1e6 },
  billion: { label: 'billion', value: 1e9 },
  thousand: { label: 'thousand', value: 1e3 },
  units: { label: 'units (no scaling)', value: 1 },
}

export const TYPES = {
  income: 'Profit & Loss',
  quarterly: 'Quarterly Results',
  balance: 'Balance Sheet',
  cashflow: 'Cash Flow',
  skip: "Don't import",
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const fullYear = y => (y < 100 ? 2000 + y : y)

/** A header cell as { year, month (1-12, or null) }, or null if it isn't a period. */
export function parsePeriod(raw) {
  if (raw == null) return null
  const s = String(raw).trim()
  if (!s) return null
  // Excel date serial (a date-formatted header cell), 2000–2060.
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (n < 36526 || n > 58440) return null
    const d = new Date(Math.round((n - 25569) * 86400000))
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, serial: n, day: d.getUTCDate() }
  }
  const t = s.toLowerCase()
  // Indian fiscal quarters: Q1 = Jun of the prior calendar year … Q4 = Mar.
  let m = /q\s*([1-4])\s*(?:fy)?\s*'?(\d{4}|\d{2})\b/.exec(t)
  if (m) {
    const q = Number(m[1]), fy = fullYear(Number(m[2]))
    return { year: q === 4 ? fy : fy - 1, month: [6, 9, 12, 3][q - 1] }
  }
  // "2024-25", "FY 2024-2025" → fiscal year ending in the later year.
  m = /\b((?:19|20)\d{2})\s*[-–/]\s*(\d{4}|\d{2})\b/.exec(t)
  if (m) {
    const end = m[2].length === 2 ? Number(m[1].slice(0, 2) + m[2]) : Number(m[2])
    if (end === Number(m[1]) + 1) return { year: end, month: 3 }
  }
  // "Mar 2025", "Mar-25", "March'25", "31-Mar-2025".
  m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\-'’.,]*(\d{4}|\d{2})\b/.exec(t)
  if (m) return { year: fullYear(Number(m[2])), month: MONTHS.indexOf(m[1]) + 1 }
  m = /\bfy\s*'?(\d{4}|\d{2})\b/.exec(t)
  if (m) return { year: fullYear(Number(m[1])), month: null }
  // A bare year — the whole cell, so a value like "2,021" or a note "2021 restated" in a data row doesn't count.
  m = /^(?:year\s*)?((?:19|20)\d{2})[a-z*]?$/.exec(t)
  if (m) return { year: Number(m[1]), month: null }
  return null
}

function parseNumber(raw) {
  if (raw == null) return null
  let s = String(raw).trim()
  if (!s || /^[-–—]+$/.test(s) || /^n\.?a\.?$/i.test(s)) return null
  const neg = /^\(.*\)$/.test(s)
  s = s.replace(/[(),₹$\s]/g, '').replace(/%$/, '')
  if (!/^-?\d*\.?\d+(e[-+]?\d+)?$/i.test(s)) return null
  const n = Number(s)
  return neg ? -n : n
}

const isText = v => v != null && String(v).trim() !== '' && parseNumber(v) == null

function unitIn(text) {
  const t = String(text || '').toLowerCase()
  if (!/\bin\b|\(|amount|figures|₹|rs\.?|inr|usd|\$/.test(t)) return null
  if (/crore|\bcrs?\b/.test(t)) return 'crore'
  if (/lakh|lac\b|lacs\b/.test(t)) return 'lakh'
  if (/billion|\bbn\b/.test(t)) return 'billion'
  if (/million|\bmn\b|\bmio\b/.test(t)) return 'million'
  if (/thousand|'000|’000|\bk\b/.test(t)) return 'thousand'
  return null
}

function basisIn(text) {
  const t = String(text || '').toLowerCase()
  if (/consolidated/.test(t)) return 'consolidated'
  if (/standalone|stand-alone/.test(t)) return 'standalone'
  return null
}

/** Header rows → tables in one sheet. */
function tablesInSheet(sheet) {
  const rows = sheet.rows
  const headers = []
  rows.forEach((r, i) => {
    const cols = []
    for (let c = 0; c < r.length; c++) {
      const p = parsePeriod(r[c])
      if (p) cols.push({ c, ...p })
    }
    const filled = r.filter(v => v != null && String(v).trim() !== '').length
    // A plain figure like 44,822 is also a valid date serial. Real report-date
    // headers land on a month end (or the 1st) and sit a quarter or a year apart.
    const serials = cols.filter(p => p.serial)
    if (serials.length) {
      const gaps = serials.slice(1).map((p, j) => Math.abs(p.serial - serials[j].serial))
      const dated = serials.every(p => p.day >= 28 || p.day === 1)
      const spaced = gaps.every(g => (g >= 85 && g <= 97) || (g >= 360 && g <= 372))
      if (!dated || !spaced) return
    }
    // Mostly periods, and in time order (either direction) — not a data row with a year in it.
    if (cols.length < 2 || cols.length < (filled - 1) * 0.6) return
    const keys = cols.map(p => p.year * 12 + (p.month || 12))
    const up = keys.every((k, j) => j === 0 || k > keys[j - 1])
    const down = keys.every((k, j) => j === 0 || k < keys[j - 1])
    if (up || down) headers.push({ i, cols })
  })

  const tables = []
  headers.forEach((h, n) => {
    const end = n + 1 < headers.length ? headers[n + 1].i : rows.length
    const firstCol = h.cols[0].c
    const body = []
    let blanks = 0
    for (let i = h.i + 1; i < end; i++) {
      const r = rows[i] || []
      const values = h.cols.map(p => parseNumber(r[p.c]))
      let lbl = null
      for (let c = Math.min(firstCol - 1, r.length - 1); c >= 0; c--) if (isText(r[c])) { lbl = String(r[c]).trim(); break }
      if (!lbl && isText(r[0])) lbl = String(r[0]).trim()
      if (!lbl && values.every(v => v == null)) { if (++blanks >= 3 && body.length) break; continue }
      blanks = 0
      // Label-only rows are headings ("Trade payables" over its MSME / others
      // lines) — kept so the section placement can see what a line sits under.
      if (lbl) body.push({ label: lbl, values })
    }
    while (body.length && body[body.length - 1].values.every(v => v == null)) body.pop()
    if (body.filter(b => b.values.some(v => v != null)).length < 2) return

    // Title / units / basis: text on the few rows above the header, the header's own label cell, then the sheet name.
    const near = [...rows.slice(Math.max(0, h.i - 6), h.i + 1).flat(), sheet.name].filter(isText)
    const unitText = near.find(unitIn)
    const order = h.cols.map((p, j) => j).sort((a, b) => (h.cols[a].year * 12 + (h.cols[a].month || 12)) - (h.cols[b].year * 12 + (h.cols[b].month || 12)))
    const periods = order.map(j => h.cols[j])
    tables.push({
      sheet: sheet.name,
      title: rows.slice(Math.max(0, h.i - 3), h.i).flat().find(isText) || null,
      basis: near.map(basisIn).find(Boolean) || null,
      unit: unitText ? unitIn(unitText) : null,
      unitText: unitText || null,
      periods,
      rows: body.map(b => ({ label: b.label, values: order.map(j => b.values[j]) })),
    })
  })
  return tables
}

/**
 * Paste-format text for parsePastedTable, figures exactly as in the sheet.
 * Units are applied afterwards (tagPastedRows' scale), which already leaves
 * per-share and % fields (EPS, payout) unscaled.
 */
export function tableToText(table) {
  const head = table.periods.map(p => (p.month ? `${MONTH_NAMES[p.month - 1]} ${p.year}` : String(p.year)))
  const fmt = v => (v == null ? '' : String(v))
  return ['\t' + head.join('\t'), ...table.rows.map(r => [r.label.replace(/\t/g, ' '), ...r.values.map(fmt)].join('\t'))].join('\n')
}

function guessType(table) {
  const gaps = table.periods.slice(1).map((p, i) => (p.year * 12 + (p.month || 12)) - (table.periods[i].year * 12 + (table.periods[i].month || 12)))
  const quarterly = gaps.length > 0 && gaps.every(g => g > 0 && g <= 4)
  const text = tableToText(table)
  const score = {}
  for (const t of ['income', 'balance', 'cashflow']) score[t] = parsePastedTable(text, t).matchedCount || 0
  const name = `${table.sheet} ${table.title || ''}`.toLowerCase()
  if (/balance/.test(name)) score.balance += 2
  if (/cash\s*flow/.test(name)) score.cashflow += 2
  if (/p\s*&\s*l|profit|loss|income|result/.test(name)) score.income += 2
  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0]
  if (best[1] < 2) return { type: 'skip', score: best[1] }
  return { type: best[0] === 'income' && quarterly ? 'quarterly' : best[0], score: best[1] }
}

/**
 * @returns {{ source: 'screener'|'generic', company, tables: [{ id, sheet, title, basis, unit, unitText, type, periods, rows, text? }], ignored }}
 */
export async function readFinancialWorkbook(arrayBuffer) {
  const sheets = await readWorkbook(arrayBuffer)
  if (isScreenerExport(sheets)) {
    const { company, text } = await screenerXlsxToPaste(arrayBuffer, sheets)
    const tables = Object.entries(text).filter(([, t]) => t).map(([type, t], i) => ({
      id: `screener-${type}`, sheet: 'Data Sheet', title: TYPES[type], basis: null,
      unit: 'crore', unitText: 'Screener exports are in ₹ crore', type, fixedText: t,
    }))
    return { source: 'screener', company, tables, ignored: 0 }
  }

  const found = sheets.flatMap(tablesInSheet)
  const tables = found.map((t, i) => ({ ...t, id: `t${i}`, ...guessType(t) }))
  // One table per statement: prefer consolidated, then the best-matching one.
  const byType = {}
  for (const t of tables) if (t.type !== 'skip') (byType[t.type] ||= []).push(t)
  for (const list of Object.values(byType)) {
    list.sort((a, b) => (b.basis === 'consolidated') - (a.basis === 'consolidated') || b.score - a.score)
    list.slice(1).forEach(t => { t.type = 'skip'; t.autoSkipped = true })
  }
  const useful = tables.filter(t => t.type !== 'skip' || t.autoSkipped)
  if (!useful.length) throw new Error('No financial tables found — each needs a header row of years (e.g. "Mar 2025", "FY25", "2024-25") with labelled rows under it.')
  return { source: 'generic', company: null, tables: useful, ignored: tables.length - useful.length }
}

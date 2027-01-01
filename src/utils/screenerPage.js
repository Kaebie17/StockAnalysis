/**
 * src/utils/screenerPage.js — a whole Screener company page in one go.
 *
 * Two ways in, same result (a workbook for WorkbookImport, plus the
 * shareholding table):
 *   - the "Send to app" bookmark (utils/bookmarklet.js), which hands over each
 *     table already cut out, as tab-separated text;
 *   - a select-all copy of the page pasted into one box, cut here at the
 *     section headings.
 */
import { parseHoldings } from '../engine/parseHoldings.js'

const SECTIONS = [
  ['quarterly', /^quarterly results\b/i],
  ['income', /^profit\s*&\s*loss\b/i],
  ['balance', /^balance sheet\b/i],
  ['cashflow', /^cash flows?\b/i],
  ['ratios', /^ratios\b/i],
  ['holdings', /^shareholding pattern\b/i],
  ['stop', /^(peer comparison|documents|compounded sales growth|compounded profit growth|stock price cagr|return on equity)\b/i],
]
const TITLES = { quarterly: 'Quarterly results', income: 'Profit & Loss', balance: 'Balance Sheet', cashflow: 'Cash Flow' }

/** Cut a pasted page at Screener's section headings: { quarterly, income, balance, cashflow, holdings } as text. */
export function splitScreenerPage(text) {
  const lines = String(text || '').split(/\r?\n/)
  const out = {}
  let cur = null
  for (const line of lines) {
    const t = line.trim()
    const hit = t.length < 60 && SECTIONS.find(([, re]) => re.test(t))
    if (hit) { cur = hit[0]; continue }
    if (cur && cur !== 'ratios' && cur !== 'stop') (out[cur] ||= []).push(line)
  }
  return Object.fromEntries(Object.entries(out)
    .map(([k, ls]) => [k, ls.join('\n').trim()])
    .filter(([, v]) => v && /\t/.test(v)))
}

/** { quarterly?, income?, balance?, cashflow?, holdings? } → workbook for WorkbookImport. */
export function screenerWorkbook(tables, fileName) {
  const list = ['quarterly', 'income', 'balance', 'cashflow'].filter(k => tables?.[k])
  const holdings = tables?.holdings ? parseHoldings(tables.holdings) : null
  const hasHoldings = !!(holdings?.ok && holdings.promoterSeries?.length)
  if (!list.length && !hasHoldings) return null
  return {
    source: 'screener', fileName,
    tables: [
      ...list.map(type => ({
        id: `page-${type}`, sheet: 'Screener page', title: TITLES[type], basis: null,
        unit: 'crore', unitText: 'Screener shows ₹ crore', type, fixedText: tables[type],
      })),
      ...(hasHoldings ? [{ id: 'page-holdings', kind: 'holdings', sheet: 'Screener page', title: 'Shareholding', holdings }] : []),
    ],
    ignored: 0,
  }
}

/**
 * src/utils/rptImport.js — related-party transactions from an NSE/BSE results
 * (integrated) filing's XBRL, sorted by which way the money moves:
 *
 *   funding   money the group lends to the company (borrowings, debentures
 *             and their interest) — how a group company funds itself; shown,
 *             not scored
 *   treasury  the company's deposits and bank balances with a group bank
 *   outflow   loans, advances, investments and guarantees the company gives
 *             the group — scored against net worth
 *   trade     goods and services bought from or sold to the group — scored
 *             against revenue
 *   royalty   brand / royalty / licence fees paid to the group — against revenue
 *   people    pay and other dealings with directors and key managers, staff
 *             funds, CSR — not scored
 *
 * Each transaction is sorted from its type and description; the filing's own
 * revenue and net worth for the same period give the percentages.
 */

import { toIsoDate, contextDate, monthLabel } from './xbrlDate.js'

const unescape = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()

// Which way the money moves, from the transaction's type, description and counterparty.
export function rptCategory({ type = '', details = '', relationship = '', counterparty = '' }) {
  const t = type.toLowerCase(), d = details.toLowerCase(), who = `${relationship} ${counterparty}`.toLowerCase()
  if (/key manag|director|kmp|relative/.test(who) && !/purchase|sale/.test(t)) return 'people'
  if (/gratuity|provident|superannuation|csr|\bnps\b|contribution to/.test(d) || /employees?['’]? .*fund|gratuity|provident/.test(who)) return 'people'
  if (/royalt|brand|licen[cs]e fee|trademark/.test(d)) return 'royalty'
  if (/borrow|debenture|commercial paper|finance charge|interest on (borrow|debenture)|term loan taken/.test(d)) return 'funding'
  if (/fixed deposit|bank balance|cash and bank|current account/.test(d)) return 'treasury'
  if (/loan|advance|investment|inter[- ]?corporate|guarantee|security/.test(`${t} ${d}`)) return 'outflow'
  if (/purchase|sale|service|rent|lease/.test(`${t} ${d}`)) return 'trade'
  return 'other'
}

/** @returns { asOf, revenue, netWorth, rows:[…], totals, tradePct, outflowPct, royaltyPct } or null */
export function readRpt(xml) {
  const text = String(xml)
  // context id → { kind: 'during'|'closing'|'opening', n }
  const ctx = {}
  for (const m of text.matchAll(/<(?:xbrli:)?context\b[^>]*\bid="([^"]+)"/g)) {
    const id = m[1]
    const r = id.match(/^(D|I)_RelatedPartyTransaction(_PY)?(\d+)$/)
    if (r) ctx[id] = { kind: r[1] === 'D' ? 'during' : r[2] ? 'opening' : 'closing', n: Number(r[3]) }
  }
  if (!Object.keys(ctx).length) return null

  const rows = {}
  const field = { NameOfCounterParty: 'counterparty', RelationshipOfTheCounterpartyWithTheListedEntityOrItsSubsidiary: 'relationship',
    TypeOfRelatedPartyTransaction: 'type', DetailsOfOtherRelatedPartyTransaction: 'details' }
  for (const m of text.matchAll(/<([\w-]+):(\w+)\b([^>]*)>([^<]*)<\/\1:\2>/g)) {
    const [, , tag, attrs, raw] = m
    const c = ctx[attrs.match(/contextRef="([^"]+)"/)?.[1]]
    if (!c) continue
    const row = (rows[c.n] ||= { n: c.n })
    if (field[tag] && c.kind === 'during') row[field[tag]] = unescape(raw).replace(/\s+/g, ' ')
    else if (tag === 'AmountOfRelatedPartyTransactionDuringTheReportingPeriod') row.amount = Number(raw) / 1e7
    else if (tag === 'AmountOfRelatedPartyTransaction') row[c.kind === 'opening' ? 'opening' : 'closing'] = Number(raw) / 1e7
    // Rate on a loan, deposit or advance given — filed as a fraction (0.45 = 45%).
    else if (tag === 'InterestRateOfLoansOrInterCorporateDepositsOrAdvancesOrInvestments' && raw.trim() !== '') {
      const v = Number(raw); if (isFinite(v)) row.ratePct = v <= 1 ? v * 100 : v
    }
  }
  const list = Object.values(rows).filter(r => r.counterparty || r.type)
  if (!list.length) return null
  for (const r of list) {
    r.category = rptCategory(r)
    if (r.category === 'trade') r.side = /sale/i.test(`${r.type} ${r.details || ''}`) ? 'sale' : 'purchase'
  }

  // The filing's own period, revenue and net worth.
  const one = (tag, ctxId) => {
    const m = text.match(new RegExp(`<[\\w-]+:${tag}\\b[^>]*contextRef="${ctxId}"[^>]*>([^<]+)<`))
    return m ? Number(m[1]) / 1e7 : null
  }
  // The quarter: the filing's stated period end, else its quarter context's end.
  const end = toIsoDate(text.match(/<[\w-]+:DateOfEndOfReportingPeriod\b[^>]*contextRef="OneD"[^>]*>([^<]+)</)?.[1]) || contextDate(text, 'OneD')
  const revenue = one('RevenueFromOperations', 'OneD')
  const netWorth = one('Equity', 'OneI') ?? one('EquityAttributableToOwnersOfParent', 'OneI')
  // All borrowed money on the filing's balance sheet, for the group's share of it.
  const debtParts = ['Borrowings', 'DebtSecurities', 'SubordinatedLiabilities', 'Deposits', 'BorrowingsNoncurrent', 'BorrowingsCurrent']
    .map(t => one(t, 'OneI')).filter(v => v != null)
  const totalDebt = debtParts.length ? debtParts.reduce((s, v) => s + v, 0) : null

  const sum = (cat, key) => list.filter(r => r.category === cat).reduce((s, r) => s + (r[key] ?? 0), 0)
  const totals = {
    funding: { amount: sum('funding', 'amount'), closing: sum('funding', 'closing') },
    treasury: { closing: sum('treasury', 'closing') },
    outflow: { amount: sum('outflow', 'amount'), closing: sum('outflow', 'closing') },
    trade: { amount: sum('trade', 'amount') },
    purchase: { amount: list.filter(r => r.side === 'purchase').reduce((s, r) => s + (r.amount ?? 0), 0) },
    sale: { amount: list.filter(r => r.side === 'sale').reduce((s, r) => s + (r.amount ?? 0), 0) },
    royalty: { amount: sum('royalty', 'amount') },
  }
  const pct = (v, of) => (of > 0 ? Math.round((v / of) * 10000) / 100 : null)
  return {
    asOf: monthLabel(end), revenue, netWorth, rows: list, totals,
    tradePct: pct(totals.trade.amount, revenue),
    purchasePct: pct(totals.purchase.amount, revenue),
    salePct: pct(totals.sale.amount, revenue),
    // Money out to the group at a rate below 6% — under what even the
    // government pays to borrow — with a balance worth noticing (over 0.1% of
    // net worth). A cheap loan to a promoter company is value handed over.
    cheapLoans: list.filter(r => r.category === 'outflow' && r.ratePct != null && r.ratePct < 6
      && netWorth > 0 && ((r.closing ?? r.amount ?? 0) / netWorth) > 0.001)
      .map(r => ({ counterparty: r.counterparty, ratePct: r.ratePct, balance: r.closing ?? r.amount })),
    fundingSharePct: pct(totals.funding.closing, totalDebt),
    royaltyPct: pct(totals.royalty.amount, revenue),
    // What the group owes at period end, or what was lent during it if no balance is given.
    outflowPct: pct(totals.outflow.closing || totals.outflow.amount, netWorth),
  }
}

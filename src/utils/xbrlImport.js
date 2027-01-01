/**
 * src/utils/xbrlImport.js — an NSE/BSE/MCA XBRL filing (Ind AS taxonomy) as
 * tables for the import preview.
 *
 * An annual-report filing carries two years (current and comparative); a
 * results filing carries quarters. Every plain figure is kept — the face
 * statements and the notes behind them (interest by loan type, depreciation
 * and amortisation apart, other expenses item by item) — so each filing adds a
 * year, and the notes, to history built from Screener and earlier filings.
 *
 * Face items carry the labels the importer already knows; every other figure
 * gets a label from its tag and becomes a filing line, placed by the
 * repository, or stored as "not used" when nothing knows it.
 */

// Each item built the way the app defines it (sections.js DEFINITIONS) from the
// tags that make it up, not from the filing's line of the same name.
// [label, tags]: the first tag must be filed, the rest are added when present.
// { first }: alternative tags, the first one filed is used. [tag, −1] subtracts.
// Ind AS "Expenses" is total expenses, interest and depreciation included — not
// the Expenses item, which is built from its parts.
const ITEMS = [
  ['Revenue from operations', ['RevenueFromOperations']],
  ['Other income', ['OtherIncome']],
  ['Total income', ['Income']],
  ['Total expenses', ['Expenses']],
  ['Finance costs', ['FinanceCosts']],
  ['Depreciation and amortisation', ['DepreciationDepletionAndAmortisationExpense']],
  // Discontinued operations are a one-off: counted with exceptional items and
  // in PBT, so PBT − tax still equals net profit.
  ['Exceptional items', ['ExceptionalItemsBeforeTax', 'ProfitLossFromDiscontinuedOperationsAfterTax']],
  ['Profit before tax', ['ProfitBeforeTax', 'ProfitLossFromDiscontinuedOperationsAfterTax']],
  ['Tax expense', ['TaxExpense']],
  ['Profit for the period', ['ProfitLossForPeriod']],
  ['Profit for EPS', { first: ['ProfitOrLossAttributableToOwnersOfParent', 'ProfitLossAttributableToOwnersOfParent'] }],
  // Added to net profit to reach the owners' profit: the minorities' share, negated.
  ['Minority share', { first: [['ProfitOrLossAttributableToNonControllingInterests', -1], ['ProfitLossAttributableToNonControllingInterests', -1]] }],
  ['Share of profit of associates', ['ShareOfProfitLossOfAssociatesAndJointVenturesAccountedForUsingEquityMethod']],
  ['EPS', { first: ['BasicEarningsLossPerShare', 'BasicEarningsLossPerShareFromContinuingAndDiscontinuedOperations', 'BasicEarningsLossPerShareFromContinuingOperations'] }],
  ['Equity share capital', ['EquityShareCapital']],
  ['Other equity', ['OtherEquity']],
  ['Equity attributable to owners', ['EquityAttributableToOwnersOfParent']],
  ['Total equity including non-controlling interests', ['Equity']],
  ['Total assets', ['Assets']],
  ['Equity and liabilities', ['EquityAndLiabilities']],
  // Net block: tangible, right-of-use and intangible assets. CWIP is apart.
  ['Fixed Assets', ['PropertyPlantAndEquipment', 'RightOfUseAssets', 'Goodwill', 'OtherIntangibleAssets']],
  // Results filings (and lenders' statements) file one total; the annual
  // report's current + non-current, listed after, wins where both exist.
  ['Trade receivables', ['TradeReceivables']],
  ['Trade receivables', ['TradeReceivablesCurrent', 'TradeReceivablesNoncurrent']],
  // Cash and bank balances: deposits with banks count as cash.
  ['Cash Equivalents', ['CashAndCashEquivalents', 'BankBalanceOtherThanCashAndCashEquivalents']],
  ['Trade payables', ['TotalOutstandingDuesOfMicroEnterpriseAndSmallEnterprise', 'TotalOutstandingDuesOfCreditorsOtherThanMicroEnterpriseAndSmallEnterprise']],
  ['Trade payables', ['TradePayablesCurrent', 'TradePayablesNoncurrent']],
  // Lenders' statements: all borrowed money, whatever the instrument.
  ['Borrowings', ['Borrowings', 'DebtSecurities', 'SubordinatedLiabilities', 'Deposits']],
  ['Inventories', ['Inventories']],
  ['Total current assets', ['CurrentAssets']],
  ['Total current liabilities', ['CurrentLiabilities']],
  ['Net cash from operating activities', ['CashFlowsFromUsedInOperatingActivities']],
  ['Net cash from investing activities', ['CashFlowsFromUsedInInvestingActivities']],
  ['Net cash from financing activities', ['CashFlowsFromUsedInFinancingActivities']],
  ['Purchase of property, plant and equipment', ['PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities']],
]
// Face-statement lines that add into an item (COGS, Expenses, Tax, Total Debt…).
// Every other figure is a note breaking down something already counted, and is
// stored without being added in.
const PARTS = {
  CostOfMaterialsConsumed: 'Cost of materials consumed',
  PurchasesOfStockInTrade: 'Purchases of stock-in-trade',
  ChangesInInventoriesOfFinishedGoodsWorkInProgressAndStockInTrade: 'Changes in inventories of finished goods, work-in-progress and stock-in-trade',
  EmployeeBenefitExpense: 'Employee benefit expense',
  OtherExpenses: 'Other expenses',
  CurrentTax: 'Current tax',
  DeferredTax: 'Deferred tax',
  AdvanceReceivedFromCustomers: 'Advance received from customers',
  BorrowingsNoncurrent: 'Borrowings (non-current)',
  BorrowingsCurrent: 'Borrowings (current)',
  // Lenders' operating costs: commissions paid and credit cost.
  FeesAndCommissionExpense: 'Fees and commission expense',
  ImpairmentOnFinancialInstruments: 'Impairment on financial instruments',
  NetLossOnFairValueChanges: 'Net loss on fair value changes',
  NetLossOnDerecognitionOfFinancialInstrumentsUnderAmortisedCostCategory: 'Net loss on derecognition of financial instruments under amortised cost category',
  CashAndCashEquivalents: 'Cash and cash equivalents',
  BankBalanceOtherThanCashAndCashEquivalents: 'Bank balances other than cash and cash equivalents',
}
const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const PER_SHARE = /EarningsLossPerShare|PerShare$/
const BASIC_EPS = /^BasicEarningsLossPerShare(FromContinuingAndDiscontinuedOperations|FromContinuingOperations)?$/
const CASH_FLOW = /ClassifiedAs(Operating|Investing|Financing)Activities|^CashFlows|^Adjustments|^IncreaseDecreaseIn|^Proceeds|^Repayments|^Payments|^Purchase(?!sOfStockInTrade)|^Dividends(Paid|Received)|^IncomeTaxes(Paid|Refund)|^Interest(Paid|Received)|^EffectOfExchangeRate|^NetCashFlows/
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const label = d => `${MON[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`
const humanize = tag => tag.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .toLowerCase().replace(/^./, c => c.toUpperCase())
const unescape = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()

import { readRpt } from './rptImport.js'
import { toIsoDate } from './xbrlDate.js'

export function isXbrl(text) {
  return /<(?:xbrli:)?xbrl[\s>]/.test(String(text).slice(0, 5000))
}

/** @returns workbook for WorkbookImport: { source:'xbrl', company, basis, tables, fileName } */
export function readXbrl(xml, fileName = 'XBRL filing') {
  // Results filings state each context's period as facts too, and those are
  // right where the context's own dates are not (the full-year context "FourD"
  // is dated like the quarter).
  const stated = {}
  for (const m of xml.matchAll(/<[\w-]+:DateOf(Start|End)OfReportingPeriod\b[^>]*contextRef="([^"]+)"[^>]*>([^<]+)</g)) {
    const d = toIsoDate(m[3])                                       // written however the filer's software writes it
    if (d) (stated[m[2]] ||= {})[m[1]] = d
  }
  const ctx = {}
  const partial = new Set()                                         // half-year / nine-month periods
  for (const m of xml.matchAll(/<(?:xbrli:)?context\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/(?:xbrli:)?context>/g)) {
    const body = m[2]
    if (/explicitMember|typedMember/.test(body)) continue          // a segment or breakdown, not the statement
    const start = stated[m[1]]?.Start || body.match(/<(?:xbrli:)?startDate>([^<]+)</)?.[1]
    const end = stated[m[1]]?.End || body.match(/<(?:xbrli:)?endDate>([^<]+)</)?.[1]
    const inst = body.match(/<(?:xbrli:)?instant>([^<]+)</)?.[1]
    if (inst) { ctx[m[1]] = { kind: 'instant', date: inst.trim() }; continue }
    if (!start || !end) continue
    const days = (Date.parse(end) - Date.parse(start)) / 864e5
    const kind = days > 350 && days < 380 ? 'annual' : days > 85 && days < 95 ? 'quarter' : days > 95 && days < 350 ? 'partial' : null
    if (kind) ctx[m[1]] = { kind, date: end.trim(), start: start.trim() }
  }

  const text = (tag) => unescape(xml.match(new RegExp(`<[\\w-]+:${tag}\\b[^>]*>([^<]*)<`))?.[1] || '') || null
  const company = text('NameOfCompany')
  const basis = text('NatureOfReportStandaloneConsolidated')

  // tag → type → { date → value }, in filing order
  const facts = new Map()
  for (const m of xml.matchAll(/<([\w-]+):([A-Za-z0-9]+)\b([^>]*)>([^<]*)<\/\1:\2>/g)) {
    const [, , tag, attrs, raw] = m
    const c = ctx[attrs.match(/contextRef="([^"]+)"/)?.[1]]
    const unit = attrs.match(/unitRef="([^"]+)"/)?.[1]
    if (!c || !unit) continue
    const n = Number(raw.trim())
    if (!isFinite(n) || raw.trim() === '') continue
    const perShare = PER_SHARE.test(tag)
    if (!perShare && !/^INR$/i.test(unit)) continue                  // shares, percentages, other currencies
    if (perShare && !BASIC_EPS.test(tag)) continue
    const cf = CASH_FLOW.test(tag)
    if (c.kind === 'partial' && cf) { partial.add(`the ${label(c.start)} – ${label(c.date)} cash flow`); continue }
    const type = c.kind === 'instant' ? 'balance' : c.kind === 'quarter' ? 'quarterly' : c.kind === 'partial' ? 'partial' : cf ? 'cashflow' : 'income'
    if (!facts.has(tag)) facts.set(tag, {})
    const byType = facts.get(tag)
    const v = perShare ? n : n / 1e7                                // ₹ crore, as Screener shows
    ;(byType[type] ||= {})[c.kind === 'partial' ? `${c.start}|${c.date}` : c.date] = v
    // A year's P&L is also a span to split into quarters (quarterSplit.js).
    if (c.kind === 'annual' && !cf) (byType.partial ||= {})[`${c.start}|${c.date}`] = v
  }
  // Half-year figures: the earlier quarter is the half-year less this quarter
  // (Apr–Sep less Jul–Sep = Apr–Jun), as this later filing states it. Longer
  // spans are split in the preview with the app's own quarters (quarterSplit.js).
  const quarterStarts = Object.fromEntries(Object.values(ctx).filter(c => c.kind === 'quarter').map(c => [c.date, c.start]))
  const derived = new Set()
  for (const c of Object.values(ctx).filter(c => c.kind === 'partial')) {
    const qStart = quarterStarts[c.date]
    const rest = qStart && (Date.parse(qStart) - Date.parse(c.start)) / 864e5
    const span = `${label(c.start)} – ${label(c.date)}`
    if (!(rest > 85 && rest < 95)) continue
    const qEnd = new Date(Date.parse(qStart) - 864e5).toISOString().slice(0, 10)
    for (const [tag, byType] of facts) {
      const cum = byType.partial?.[`${c.start}|${c.date}`], q = byType.quarterly?.[c.date]
      if (cum == null || q == null || CASH_FLOW.test(tag)) continue
      ;(byType.quarterly[qEnd] ??= Math.round((cum - q) * 1e4) / 1e4)
      derived.add(`the ${label(qEnd)} quarter (${span} less ${label(c.date)})`)
    }
  }

  // type → label → { date → value }
  const tables = { income: {}, quarterly: {}, balance: {}, cashflow: {}, partial: {} }
  const order = { income: [], quarterly: [], balance: [], cashflow: [], partial: [] }
  const put = (type, name, date, v) => {
    const row = tables[type][name] || (tables[type][name] = {}, order[type].push(name), tables[type][name])
    row[date] = v
  }
  const tagOf = t => (Array.isArray(t) ? t[0] : t)
  const signOf = t => (Array.isArray(t) ? t[1] : 1)
  for (const [name, spec] of ITEMS) {
    const [head, ...extra] = Array.isArray(spec) ? spec : [spec.first.find(t => facts.has(tagOf(t)))]
    if (!head || !facts.has(tagOf(head))) continue
    for (const [type, byDate] of Object.entries(facts.get(tagOf(head)))) {
      for (const [date, v] of Object.entries(byDate)) {
        put(type, name, date, extra.reduce((s, t) => s + signOf(t) * (facts.get(tagOf(t))?.[type]?.[date] ?? 0), signOf(head) * v))
      }
    }
  }
  // Every other figure as filed: a part of an item (PARTS), or a note stored alongside.
  const itemTags = new Set(ITEMS.map(([, s]) => (Array.isArray(s) ? [s[0]] : s.first.map(tagOf))).flat())
  const itemNames = new Set(ITEMS.map(([l]) => norm(l)))
  for (const [tag, byType] of facts) {
    if (itemTags.has(tag) && !PARTS[tag]) continue
    if (/RelatedPartyTransaction/.test(tag)) continue                // the Related party tab's, not a statement figure
    // A note tag named like an item ("ExceptionalItems") must not overwrite it.
    let name = PARTS[tag] || humanize(tag)
    if (itemNames.has(norm(name))) name += ' (as filed)'
    for (const [type, byDate] of Object.entries(byType)) {
      // A line filed as zero throughout says nothing (a lender's cost of
      // materials), and as a part it would make COGS 0 instead of absent.
      if (Object.values(byDate).every(v => v === 0)) continue
      for (const [date, v] of Object.entries(byDate)) put(type, name, date, v)
    }
  }

  // The company's year end (Mar 31 unless the filing says otherwise).
  const fyEnd = (toIsoDate(xml.match(/<[\w-]+:DateOfEndOfFinancialYear\b[^>]*>([^<]+)</)?.[1]) || '0000-03-31').slice(5)
  const interim = new Set()
  const TITLES = { income: 'Profit & Loss', quarterly: 'Quarterly results', balance: 'Balance Sheet', cashflow: 'Cash Flow' }
  const readOpts = { exactOnly: true, unknownTo: '__other', sourceName: 'XBRL', minPeriods: 1,
    centralLabels: ITEMS.map(([l]) => norm(l)), repoLabels: Object.values(PARTS).map(norm) }
  const fmt = v => (v == null ? '' : String(Math.round(v * 100) / 100))
  const out = []
  for (const type of ['income', 'quarterly', 'balance', 'cashflow']) {
    const rows = order[type]
    if (!rows.length) continue
    const dates = [...new Set(rows.flatMap(r => Object.keys(tables[type][r])))].sort()
    // Balance sheet: only the dates most figures are given for (an opening
    // balance for one or two items isn't a year of balance sheet).
    // Balance sheet: the app keeps one per financial year, so only year-end
    // dates (a results filing's Sep balance sheet is not FY26's), and only
    // dates most figures are given for (an opening balance isn't a year).
    const keep = type === 'balance'
      ? dates.filter(d => d.slice(5) === fyEnd && rows.filter(r => tables[type][r][d] != null).length >= Math.min(10, rows.length / 3))
      : dates
    if (type === 'balance') for (const d of dates) if (d.slice(5) !== fyEnd) interim.add(label(d))
    if (!keep.length) continue
    const lines = ['\t' + keep.map(label).join('\t'), ...rows
      .filter(r => keep.some(d => tables[type][r][d] != null))
      .map(r => [r, ...keep.map(d => fmt(tables[type][r][d]))].join('\t'))]
    out.push({
      id: `xbrl-${type}`, sheet: 'XBRL', title: TITLES[type], basis, unit: 'crore', unitText: 'Converted from rupees to ₹ crore',
      type, fixedText: lines.join('\n'), readOpts,
    })
  }
  // The latest period the filing reports — a later filing's comparatives
  // carry restatements, so the later vintage wins (pasteParser figureWins).
  const vintage = Object.values(ctx).map(c => c.date).sort().pop() || null
  // The year to date (Apr–Sep, Apr–Dec, Apr–Mar), one column, read as if a
  // quarter ending on its end — split into quarters (quarterSplit.js). Only
  // the filing's own period: a comparative year may be restated, and the
  // quarters it would be split against were not.
  const spans = [...new Set(order.partial.flatMap(r => Object.keys(tables.partial[r])))].filter(k => k.endsWith(`|${vintage}`)).sort().map(key => {
    const [start, end] = key.split('|')
    const rows = order.partial.filter(r => tables.partial[r][key] != null)
    return { start, end, fixedText: ['\t' + label(end), ...rows.map(r => `${r}\t${fmt(tables.partial[r][key])}`)].join('\n'), readOpts }
  })
  // Split into quarters, so the preview has a quarterly table to put them in.
  if (spans.length && !out.some(t => t.type === 'quarterly')) {
    out.splice(out.findIndex(t => t.type === 'income') + 1, 0, { id: 'xbrl-quarterly', sheet: 'XBRL', title: TITLES.quarterly, basis,
      unit: 'crore', unitText: 'Converted from rupees to ₹ crore', type: 'quarterly', fixedText: '', readOpts })
  }
  // What the filing has that the app's tables don't hold, said on the preview.
  const left = [
    interim.size && `the balance sheet at ${[...interim].join(', ')}`,
    partial.size && [...partial].join(', '),
  ].filter(Boolean)
  const note = [
    derived.size && `Worked out: ${[...derived].join(', ')}.`,
    left.length && `Not imported: ${left.join(' and ')}. The app keeps the balance sheet and cash flow by financial year and the P&L by year and quarter.`,
  ].filter(Boolean).join(' ') || null
  // Related-party transactions (results / integrated filings list them one by one).
  const rpt = readRpt(xml)
  if (rpt) out.push({ id: 'xbrl-rpt', kind: 'rpt', sheet: 'XBRL', title: `Related-party transactions${rpt.asOf ? ` · ${rpt.asOf}` : ''}`, rpt })
  return { source: 'xbrl', company, basis, fileName, tables: out, ignored: 0, note, vintage, spans }
}

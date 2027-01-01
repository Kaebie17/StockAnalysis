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

// Tag → label the paste importer matches to a central item (metrics.js) or the
// repository (sections.js). Ind AS "Expenses" is total expenses, interest and
// depreciation included — not the Expenses item.
const FACE = {
  RevenueFromOperations: 'Revenue from operations',
  OtherIncome: 'Other income',
  Income: 'Total income',
  Expenses: 'Total expenses',
  FinanceCosts: 'Finance costs',
  DepreciationDepletionAndAmortisationExpense: 'Depreciation and amortisation',
  ExceptionalItemsBeforeTax: 'Exceptional items',
  ProfitBeforeTax: 'Profit before tax',
  TaxExpense: 'Tax expense',
  ProfitLossForPeriod: 'Profit for the period',
  ProfitLossAttributableToOwnersOfParent: 'Profit for EPS',
  ProfitLossAttributableToNonControllingInterests: 'Minority share',
  ShareOfProfitLossOfAssociatesAndJointVenturesAccountedForUsingEquityMethod: 'Share of profit of associates',
  BasicEarningsLossPerShareFromContinuingOperations: 'EPS',
  EquityShareCapital: 'Equity share capital',
  OtherEquity: 'Other equity',
  EquityAttributableToOwnersOfParent: 'Equity attributable to owners',
  Equity: 'Total equity including non-controlling interests',
  Assets: 'Total assets',
  EquityAndLiabilities: 'Equity and liabilities',
  PropertyPlantAndEquipment: 'Property, plant and equipment',
  TradeReceivablesCurrent: 'Trade receivables',
  CashAndCashEquivalents: 'Cash and cash equivalents',
  TradePayablesCurrent: 'Trade payables',
  CurrentAssets: 'Total current assets',
  CurrentLiabilities: 'Total current liabilities',
  CashFlowsFromUsedInOperatingActivities: 'Net cash from operating activities',
  CashFlowsFromUsedInInvestingActivities: 'Net cash from investing activities',
  CashFlowsFromUsedInFinancingActivities: 'Net cash from financing activities',
  PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities: 'Purchase of property, plant and equipment',
  Inventories: 'Inventories',
}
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
}
const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const PER_SHARE = /EarningsLossPerShare|PerShare$/
const CASH_FLOW = /ClassifiedAs(Operating|Investing|Financing)Activities|^CashFlows|^Adjustments|^IncreaseDecreaseIn|^Proceeds|^Repayments|^Payments|^Purchase|^Dividends(Paid|Received)|^IncomeTaxes(Paid|Refund)|^Interest(Paid|Received)|^EffectOfExchangeRate|^NetCashFlows/
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const label = d => `${MON[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`
const humanize = tag => tag.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .toLowerCase().replace(/^./, c => c.toUpperCase())
const unescape = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()

export function isXbrl(text) {
  return /<(?:xbrli:)?xbrl[\s>]/.test(String(text).slice(0, 5000))
}

/** @returns workbook for WorkbookImport: { source:'xbrl', company, basis, tables, fileName } */
export function readXbrl(xml, fileName = 'XBRL filing') {
  const ctx = {}
  for (const m of xml.matchAll(/<(?:xbrli:)?context\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/(?:xbrli:)?context>/g)) {
    const body = m[2]
    if (/explicitMember|typedMember/.test(body)) continue          // a segment or breakdown, not the statement
    const start = body.match(/<(?:xbrli:)?startDate>([^<]+)</)?.[1]
    const end = body.match(/<(?:xbrli:)?endDate>([^<]+)</)?.[1]
    const inst = body.match(/<(?:xbrli:)?instant>([^<]+)</)?.[1]
    if (inst) { ctx[m[1]] = { kind: 'instant', date: inst.trim() }; continue }
    if (!start || !end) continue
    const days = (Date.parse(end) - Date.parse(start)) / 864e5
    const kind = days > 350 && days < 380 ? 'annual' : days > 85 && days < 95 ? 'quarter' : null
    if (kind) ctx[m[1]] = { kind, date: end.trim() }
  }

  const text = (tag) => unescape(xml.match(new RegExp(`<[\\w-]+:${tag}\\b[^>]*>([^<]*)<`))?.[1] || '') || null
  const company = text('NameOfCompany')
  const basis = text('NatureOfReportStandaloneConsolidated')

  // type → label → { date → value }
  const tables = { income: {}, quarterly: {}, balance: {}, cashflow: {} }
  const order = { income: [], quarterly: [], balance: [], cashflow: [] }
  for (const m of xml.matchAll(/<([\w-]+):([A-Za-z0-9]+)\b([^>]*)>([^<]*)<\/\1:\2>/g)) {
    const [, , tag, attrs, raw] = m
    const c = ctx[attrs.match(/contextRef="([^"]+)"/)?.[1]]
    const unit = attrs.match(/unitRef="([^"]+)"/)?.[1]
    if (!c || !unit) continue
    const n = Number(raw.trim())
    if (!isFinite(n) || raw.trim() === '') continue
    const perShare = PER_SHARE.test(tag)
    if (!perShare && !/^INR$/i.test(unit)) continue                  // shares, percentages, other currencies
    if (perShare && tag !== 'BasicEarningsLossPerShareFromContinuingOperations') continue
    const type = c.kind === 'instant' ? 'balance' : c.kind === 'quarter' ? 'quarterly' : CASH_FLOW.test(tag) ? 'cashflow' : 'income'
    const name = FACE[tag] || PARTS[tag] || humanize(tag)
    const row = tables[type][name] || (tables[type][name] = {}, order[type].push(name), tables[type][name])
    row[c.date] = perShare ? n : n / 1e7                              // ₹ crore, as Screener shows
  }

  const TITLES = { income: 'Profit & Loss', quarterly: 'Quarterly results', balance: 'Balance Sheet', cashflow: 'Cash Flow' }
  const out = []
  for (const type of ['income', 'quarterly', 'balance', 'cashflow']) {
    const rows = order[type]
    if (!rows.length) continue
    const dates = [...new Set(rows.flatMap(r => Object.keys(tables[type][r])))].sort()
    // Balance sheet: only the dates most figures are given for (an opening
    // balance for one or two items isn't a year of balance sheet).
    const keep = type === 'balance' ? dates.filter(d => rows.filter(r => tables[type][r][d] != null).length >= Math.min(10, rows.length / 3)) : dates
    if (!keep.length) continue
    const fmt = v => (v == null ? '' : String(Math.round(v * 100) / 100))
    const lines = ['\t' + keep.map(label).join('\t'), ...rows
      .filter(r => keep.some(d => tables[type][r][d] != null))
      .map(r => [r, ...keep.map(d => fmt(tables[type][r][d]))].join('\t'))]
    out.push({
      id: `xbrl-${type}`, sheet: 'XBRL', title: TITLES[type], basis, unit: 'crore', unitText: 'Converted from rupees to ₹ crore',
      type, fixedText: lines.join('\n'),
      readOpts: { exactOnly: true, unknownTo: '__other', sourceName: 'XBRL',
        centralLabels: Object.values(FACE).map(norm), repoLabels: Object.values(PARTS).map(norm) },
    })
  }
  return { source: 'xbrl', company, basis, fileName, tables: out, ignored: 0 }
}

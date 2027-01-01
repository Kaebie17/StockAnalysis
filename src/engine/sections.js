/**
 * src/engine/sections.js — the data table's sections.
 *
 * Every central item (a metrics.js field: Revenue, Trade Payables, Borrowings…)
 * is a section, and a filing's own line items sit under the section they belong
 * to. Formulas only ever read the central item, so placing a line never edits
 * a formula — it only changes which figures add up to that item.
 *
 * A line is stored as a custom row (data.customFields, `line: true`) carrying
 * its `section`, so it is edited, merged and removed like any other row.
 *
 * Where a line goes, in order:
 *   1. this company's own choice (a drag in the data table) — never undone automatically
 *   2. the repository — the built-in list below, plus entries learned since
 *      (AI on a click, or the user), shared by every company
 *   3. the heading it was filed under, when that heading is an item itself
 *      ("Trade payables" → "Dues to MSME")
 *   4. otherwise Unplaced
 * Steps 1 and 3 are stored on the line; step 2 is looked up again on every
 * recompute, so a repository change reaches every company the next time it opens.
 *
 * A central item's value for a year: the reported figure; else a line marked as
 * the whole item; else the sum of its part lines (flagged — parts may be missing).
 */
import { METRICS } from './metrics.js'
import { normalizeLabel, SKIP_SCALE, parsePastedTable } from '../utils/pasteParser.js'

export const OTHER = '__other'   // known line, not used in any calculation
export const UNPLACED = null

export const metricsTable = t => (t === 'quarterly' ? 'income' : t)
const val = x => (x && typeof x === 'object' ? x.value : x)
const histKeyFor = t => (t === 'income' ? 'reportedIncomeHistory' : `${t}History`)
const historyOf = (data, t) => (t === 'income' ? (data.reportedIncomeHistory || data.incomeHistory || []) : (data[histKeyFor(t)] || []))

// Sections a heading's untitled sub-lines may fall into. Aggregates (Total
// Assets, Current Liabilities, Net Profit) are left out on purpose: everything
// under "Current liabilities" is not current liabilities' parts in any useful sense.
const INHERITABLE = new Set([
  'revenue', 'otherIncome', 'expenses', 'cogs', 'interest', 'depreciation', 'tax', 'reserves', 'totalDebt',
  'cash', 'tradeReceivables', 'inventories', 'tradePayables', 'advanceFromCustomers', 'capex',
])

// ── Built-in repository ──────────────────────────────────────────────────────
// Common filing lines under each section, as printed (normalized when loaded).
// sign −1 = the line reduces the item ("Allowance for expected credit loss").
const BUILTIN_PARTS = {
  income: {
    // Ind AS prints the change in inventories already signed; Screener's
    // "Change in Inventory" is the increase, so it is subtracted.
    cogs: ['Cost of materials consumed', 'Cost of raw materials consumed', 'Raw material cost', 'Raw materials consumed',
      'Purchases of stock-in-trade', 'Purchase of stock-in-trade', 'Purchases of traded goods',
      'Changes in inventories of finished goods, work-in-progress and stock-in-trade',
      'Changes in inventories of finished goods, stock-in-trade and work-in-progress', 'Changes in inventories',
      ['Change in inventory', -1]],
    expenses: ['Employee benefits expense', 'Employee benefit expense', 'Employee benefits expenses', 'Employee cost',
      'Employee costs', 'Power and fuel', 'Other mfr. exp', 'Other manufacturing expenses', 'Manufacturing cost',
      'Selling and admin', 'Selling and administration expenses', 'Other expenses', 'Other cost',
      'Fees and commission expense', 'Impairment on financial instruments', 'Net loss on fair value changes',
      'Net loss on derecognition of financial instruments under amortised cost category'],
    revenue: ['Sale of products', 'Sale of goods', 'Sale of services', 'Income from services',
      'Other operating revenue', 'Other operating revenues', 'Other operating income',
      'Revenue from contracts with customers', 'Contract revenue', 'Export sales', 'Domestic sales'],
    otherIncome: ['Interest income', 'Dividend income', 'Rental income', 'Net gain on sale of investments',
      'Gain on sale of investments', 'Net gain on fair value changes', 'Net gain on financial assets',
      'Profit on sale of property, plant and equipment', 'Foreign exchange gain', 'Net foreign exchange gain',
      'Miscellaneous income', 'Other non-operating income', 'Liabilities no longer required written back'],
    interest: ['Interest on borrowings', 'Interest on lease liabilities', 'Interest on others',
      'Other borrowing costs', 'Interest on income tax', 'Interest on term loans', 'Interest on working capital'],
    depreciation: ['Depreciation on property, plant and equipment', 'Depreciation of property, plant and equipment',
      'Depreciation on right-of-use assets', 'Depreciation of right-of-use assets', 'Depreciation on investment property',
      'Amortisation of intangible assets', 'Amortization of intangible assets', 'Amortisation of other intangible assets'],
    tax: ['Current tax', 'Deferred tax', 'Deferred tax charge/(credit)', 'Tax relating to earlier years',
      'Tax pertaining to earlier years', 'Earlier years tax', 'Short/(excess) provision of earlier years',
      'MAT credit entitlement'],
  },
  balance: {
    reserves: ['Securities premium', 'Securities premium reserve', 'General reserve', 'Capital reserve',
      'Capital redemption reserve', 'Debenture redemption reserve', 'Other reserves', 'Retained earnings',
      'Surplus in statement of profit and loss', 'Other comprehensive income reserve', 'Share options outstanding account'],
    totalDebt: ['Long term borrowings', 'Short term borrowings', 'Non-current borrowings', 'Current borrowings',
      'Borrowings (non-current)', 'Borrowings (current)', 'Current maturities of long-term debt',
      'Current maturities of long term borrowings', 'Lease liabilities', 'Non-current lease liabilities',
      'Current lease liabilities', 'Other borrowings', 'Preference capital', 'Preference share capital', 'Debentures', 'Term loans', 'Working capital loans', 'Commercial paper'],
    cash: ['Cash and cash equivalents', 'Cash on hand', 'Balances with banks', 'Balances with banks in current accounts', 'Cheques, drafts on hand',
      'Bank balances other than cash and cash equivalents', 'Other bank balances'],
    tradeReceivables: ['Trade receivables considered good - secured', 'Trade receivables considered good - unsecured',
      'Trade receivables which have significant increase in credit risk', 'Trade receivables - credit impaired',
      'Unsecured, considered good', 'Secured, considered good', 'Unbilled receivables',
      ['Allowance for expected credit loss', -1], ['Allowance for doubtful debts', -1], ['Loss allowance', -1]],
    inventories: ['Raw materials', 'Raw materials and components', 'Work-in-progress', 'Work in progress',
      'Finished goods', 'Stock-in-trade', 'Traded goods', 'Stores and spares', 'Stores, spares and loose tools',
      'Loose tools', 'Packing materials', 'Goods in transit'],
    tradePayables: ['Total outstanding dues of micro enterprises and small enterprises',
      'Total outstanding dues of creditors other than micro enterprises and small enterprises',
      'Dues to micro and small enterprises', 'Dues to micro, small and medium enterprises', 'Dues to MSME',
      'Dues to others', 'Acceptances', 'Trade payables - MSME', 'Trade payables - others'],
    advanceFromCustomers: ['Advances from customers', 'Advance received from customers', 'Customer advances',
      'Unearned revenue', 'Income received in advance'],
  },
  cashflow: {
    capex: ['Purchase of intangible assets', 'Acquisition of intangible assets', 'Payment for property, plant and equipment',
      'Payments for property, plant and equipment', 'Purchase of property, plant and equipment and intangible assets',
      'Capital expenditure on property, plant and equipment'],
  },
}

// Lines every filing prints that no calculation here uses — known, so they are
// not left in Unplaced asking for a decision.
const BUILTIN_OTHER = {
  income: ['Total expenses', 'Total income', 'Excise duty', 'OPM', 'Sales growth', 'Revenue growth', 'YoY Revenue growth',
    'Profit before exceptional items and tax', 'Other comprehensive income', 'Total comprehensive income',
    'Total comprehensive income for the year', 'Items that will not be reclassified to profit or loss',
    'Items that will be reclassified to profit or loss', 'Income tax relating to these items', 'Basic', 'Diluted',
    'Earnings per equity share', 'Other income normal', 'YOY Sales Growth', 'YOY Profit Growth', 'Raw PDF',
    'Owners of the company', 'Owners of the parent', 'Non-controlling interests'],
  balance: ['Capital work-in-progress', 'CWIP', 'Investments', 'Non-current investments', 'Current investments',
    'Investment property', 'Goodwill', 'Other intangible assets', 'Intangible assets', 'Intangible assets under development',
    'Right-of-use assets', 'Deferred tax assets', 'Deferred tax assets (net)', 'Deferred tax liabilities',
    'Deferred tax liabilities (net)', 'Loans', 'Other financial assets', 'Other non-current assets', 'Other current assets',
    'Current tax assets', 'Current tax assets (net)', 'Income tax assets', 'Current tax liabilities', 'Current tax liabilities (net)',
    'Provisions', 'Other financial liabilities', 'Other current liabilities', 'Other non-current liabilities',
    'Other liabilities', 'Other assets', 'Non-controlling interests', 'Non-controlling interest', 'Non controlling int',
    'Assets held for sale', 'Financial assets', 'Financial liabilities', 'Non-current assets', 'Total non-current assets',
    'Non-current liabilities', 'Total non-current liabilities', 'Current liabilities', 'Current assets', 'Equity',
    'Land', 'Building', 'Buildings', 'Plant and machinery', 'Plant machinery', 'Equipments', 'Computers',
    'Furniture n fittings', 'Furniture and fixtures', 'Vehicles', 'Office equipment', 'Gross block',
    'Accumulated depreciation', 'Other fixed assets', 'Loans n advances', 'Other asset items', 'Other liability items',
    'Face value', 'No. of equity shares', 'New bonus shares'],
  cashflow: ['Net cash flow', 'Net increase/(decrease) in cash and cash equivalents', 'Net increase in cash and cash equivalents',
    'Proceeds from sale of property, plant and equipment', 'Fixed assets sold', 'Investments purchased', 'Investments sold',
    'Interest received', 'Dividends received', 'Dividend received', 'Profit from operations', 'Receivables', 'Inventory',
    'Payables', 'Loans advances', 'Other WC items', 'Direct taxes', 'Interest paid', 'Dividends paid', 'Dividend paid',
    'Proceeds from borrowings', 'Repayment of borrowings', 'Proceeds from shares', 'Other financing items',
    'Other investing items', 'Cash and cash equivalents at the beginning of the year',
    'Cash and cash equivalents at the end of the year', 'Income taxes paid', 'Income tax paid',
    'Repayment of lease liabilities', 'Payment of lease liabilities', 'Acquisition of companies', 'Shares acquired',
    // Screener's expanded cash flow
    'Profit before tax', 'Depreciation', 'Interest', 'Provisions', 'Other adjustments', 'Invest in subsidiaries',
    'Redemp n Canc of Shares', 'Inter corporate deposits', 'Proceeds from deposits', 'CFO/EBITDA',
    'Proceeds from debentures', 'Redemption of debentures', 'Financial liabilities'],
}

const BUILTIN = {}   // table → Map(normalizedLabel → { section, sign, rawLabel })
for (const t of ['income', 'balance', 'cashflow']) {
  const m = new Map()
  for (const [section, list] of Object.entries(BUILTIN_PARTS[t] || {})) {
    for (const item of list) {
      const [raw, sign] = Array.isArray(item) ? item : [item, 1]
      m.set(normalizeLabel(raw), { section, sign, role: 'part', rawLabel: raw })
    }
  }
  for (const raw of BUILTIN_OTHER[t] || []) {
    const n = normalizeLabel(raw)
    if (!m.has(n)) m.set(n, { section: OTHER, sign: 1, role: 'part', rawLabel: raw })
  }
  BUILTIN[t] = m
}

/** Built-in entries for the Repository screen: [{ table, section, rawLabel, sign }]. */
export function builtinEntries() {
  const out = []
  for (const [table, m] of Object.entries(BUILTIN)) {
    for (const e of m.values()) out.push({ table, ...e })
  }
  return out
}

/** Labels the parser must never take as a central item by prefix (pasteParser's opts.parts). */
const partSets = {}
export function partLabels(tableType) {
  const t = metricsTable(tableType)
  if (!partSets[t]) partSets[t] = new Set(BUILTIN[t]?.keys() || [])
  const out = new Set(partSets[t])
  for (const e of learned.values()) if (e.table === t && !e.deleted) out.add(e.normalizedLabel)
  return out
}

// ── Learned repository (held here, loaded and saved by db.js) ─────────────────
// { id: `${table}:${normalizedLabel}`, table, normalizedLabel, rawLabel, section,
//   role, sign, origin: 'ai'|'user', status: 'auto'|'accepted', fromTicker, reason, updatedAt }
let learned = new Map()
let repoVersion = 0
const repoListeners = new Set()
export function setLearnedRepo(entries) {
  learned = new Map((entries || []).filter(e => e?.id && !e.deleted).map(e => [e.id, e]))
  repoVersion++
  for (const fn of repoListeners) fn()
}
export function learnedEntries() { return [...learned.values()] }
export function getRepoVersion() { return repoVersion }
export function onRepoChange(fn) { repoListeners.add(fn); return () => repoListeners.delete(fn) }

const STARTS_MIN = 12   // a long printed line may carry a suffix ("… (refer note 12)")
function findIn(map, norm) {
  if (map.has(norm)) return map.get(norm)
  let best = null, bestLen = 0
  for (const [k, e] of map) {
    if (k.length >= STARTS_MIN && k.length > bestLen && norm.startsWith(k)) { best = e; bestLen = k.length }
  }
  return best
}
function learnedMap(t) {
  const m = new Map()
  for (const e of learned.values()) if (e.table === t) m.set(e.normalizedLabel, e)
  return m
}

/** Where the repository puts a label: { section, role, sign, via } or null. */
export function repoLookup(tableType, norm) {
  const t = metricsTable(tableType)
  const own = findIn(learnedMap(t), norm)
  if (own) return { section: own.section, role: own.role || 'part', sign: own.sign ?? 1,
    via: { kind: own.origin === 'ai' ? 'ai' : 'user', id: own.id, status: own.status, fromTicker: own.fromTicker, reason: own.reason } }
  const b = findIn(BUILTIN[t] || new Map(), norm)
  if (b) return { section: b.section, role: 'part', sign: b.sign, via: { kind: 'builtin' } }
  return null
}

// metrics.js aliases, for resolving a heading or a "Total …" line to its item.
function aliasField(tableType, norm) {
  const t = metricsTable(tableType)
  for (const [key, m] of Object.entries(METRICS)) {
    if (m.table === t && (m.screener || []).includes(norm)) return key
  }
  return null
}

// Items that add into another item's total as a part (Expenses = COGS + its lines).
const CHILD_PARTS = { expenses: ['cogs'] }

// The P&L as the data table shows it: each block's item heads it, with the
// items listed under it. Anything not listed follows in metrics.js order.
const LAYOUT = {
  income: [
    ['revenue'], ['otherIncome'], ['expenses', ['cogs']], ['grossProfit'], ['ebitda'], ['operatingProfit', ['ebit']],
    ['interest'], ['depreciation'], ['exceptionalItems'], ['profitBeforeTax'], ['tax'],
    ['netProfit', ['exceptionalItemsAT', 'profitExclExceptional', 'profitForEPS', 'profitForPE', 'profitFromAssociates', 'minorityInterest']],
    ['eps'], ['dividendPayout'],
  ],
  balance: [
    ['totalEquity', ['equityCapital', 'reserves']], ['totalDebt'],
    ['currentLiabilities', ['tradePayables', 'advanceFromCustomers']],
    ['fixedAssets'], ['currentAssets', ['tradeReceivables', 'inventories', 'cash']], ['totalAssets'],
  ],
  cashflow: [
    ['operatingCF', ['changeInWC']], ['investingCF', ['capex']], ['financingCF'], ['freeCashFlow'],
  ],
}
/** [{ key, children: [key] }] for one statement's data table. */
export function layoutFor(tableType) {
  const t = metricsTable(tableType)
  const keys = Object.keys(METRICS).filter(k => METRICS[k].table === t)
  const listed = (LAYOUT[t] || []).filter(([k]) => METRICS[k]).map(([key, children = []]) => ({ key, children: children.filter(c => METRICS[c]) }))
  const seen = new Set(listed.flatMap(b => [b.key, ...b.children]))
  return [...listed, ...keys.filter(k => !seen.has(k)).map(key => ({ key, children: [] }))]
}

// What each item is, whatever a source calls it. Every import (Screener,
// XBRL) and the AI placement follow these, so one company's years and two
// companies' tables hold the same thing under the same item.
export const DEFINITIONS = {
  revenue: 'Revenue from operations: sales of products and services plus other operating revenue. Excludes other (non-operating) income.',
  expenses: 'Operating expenses before interest, depreciation and exceptional items: COGS, employee cost, power and fuel, manufacturing, selling, admin and other expenses. For lenders also fees and commission expense and impairment on financial instruments (credit cost).',
  cogs: 'Cost of materials consumed + purchases of stock-in-trade + change in inventories of finished goods, WIP and stock-in-trade.',
  otherIncome: 'Non-operating income: interest, dividends, gains on investments, rent, forex gains, write-backs. Excludes exceptional items.',
  exceptionalItems: 'One-off items before tax, plus profit or loss from discontinued operations.',
  interest: 'Finance costs: interest on borrowings and leases, other borrowing costs.',
  depreciation: 'Depreciation of tangible and right-of-use assets plus amortisation of intangibles.',
  profitBeforeTax: 'Profit before tax including exceptional items and discontinued operations.',
  tax: 'Current tax + deferred tax + earlier-year adjustments.',
  netProfit: 'Profit for the period, before the minorities\' share.',
  profitForEPS: 'Profit attributable to the owners of the parent.',
  minorityInterest: 'Amount added to net profit to reach the owners\' profit: the minorities\' share of profit, negated.',
  eps: 'Basic EPS, continuing and discontinued operations together.',
  equityCapital: 'Paid-up equity share capital.',
  reserves: 'Other equity: all reserves and surplus of the owners. Excludes non-controlling interest.',
  totalDebt: 'All borrowings, long and short term, current maturities, lease liabilities and preference capital. For lenders also debt securities, subordinated liabilities and deposits.',
  fixedAssets: 'Net block: property, plant and equipment, right-of-use assets, goodwill and other intangibles. Excludes CWIP and investments.',
  cash: 'Cash and cash equivalents plus other bank balances (deposits).',
  tradeReceivables: 'Trade receivables, current and non-current, net of loss allowance.',
  inventories: 'Raw materials, WIP, finished goods, stock-in-trade, stores and spares.',
  tradePayables: 'Trade payables, current and non-current, MSME and others.',
  advanceFromCustomers: 'Advances received from customers and unearned revenue.',
  operatingCF: 'Net cash from operating activities.',
  capex: 'Purchase of property, plant and equipment and intangibles.',
  investingCF: 'Net cash from investing activities.',
  financingCF: 'Net cash from financing activities.',
}

/** Sections for one statement, in metrics.js order: [{ key, label, definition }]. */
export function sectionsFor(tableType) {
  const t = metricsTable(tableType)
  return Object.entries(METRICS).filter(([, m]) => m.table === t)
    .map(([key, m]) => ({ key, label: m.label, definition: DEFINITIONS[key] || null }))
}
export function sectionLabel(key) {
  if (key === OTHER) return 'Not used in calculations'
  if (key == null) return 'Unplaced'
  return METRICS[key]?.label || key
}

// Percent and per-share lines are never scaled by the statement's units.
const isPerShare = label => /per\s*share|\(\s*(rs|₹|inr)\.?\s*\)|\beps\b/i.test(label)

const TABLE_TAG = { income: 'i', quarterly: 'q', balance: 'b', cashflow: 'c' }
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'line'

/**
 * Filing lines from one parsed table (parsePastedTable's `lines`) → line items
 * with a placement. Lines that matched a central item are skipped — their
 * figures already went to that item. Values stay as filed (unscaled).
 *
 * @returns [{ key, label, normalizedLabel, section, role, sign, placedBy, via,
 *            unscaled, values: { year: number }, context: { above, below, heading } }]
 */
export function placeLines(lines, tableType, opts = {}) {
  const out = []
  const usedKeys = new Set()
  let heading = null          // { section, label } while inside an item's sub-lines
  const labelAt = i => lines[i]?.rawLabel || null

  lines.forEach((ln, i) => {
    const hasValues = Object.keys(ln.values || {}).length > 0
    const norm = ln.normalizedLabel
    if (!hasValues) {
      // A heading. It opens a section's sub-lines only when it names a leaf item.
      const f = ln.matchedField || aliasField(tableType, norm) || repoLookup(tableType, norm)?.section
      heading = f && INHERITABLE.has(f) ? { section: f, label: ln.rawLabel } : { section: null, label: ln.rawLabel }
      return
    }
    if (ln.matchedField) {
      if (heading?.section && ln.matchedField !== heading.section) heading = null
      return
    }

    let placed = null
    if (ln.isPct || isPerShare(ln.rawLabel)) {
      placed = { section: OTHER, role: 'part', sign: 1, placedBy: 'builtin', via: { kind: 'builtin' } }
    } else if (ln.aliasField) {
      // Printed twice with different figures (non-current + current) — both parts.
      placed = { section: ln.aliasField, role: 'part', sign: 1, placedBy: 'builtin', via: { kind: 'builtin' }, fixed: true }
    } else if (!opts.repoLabels || opts.repoLabels.includes(norm)) {
      const r = repoLookup(tableType, norm)
      if (r) placed = { ...r, placedBy: r.via.kind === 'builtin' ? 'builtin' : 'repo' }
    }
    // A filing's note lines (XBRL) break down items already present; only the
    // face lines named in repoLabels may add into an item.
    const noteLine = opts.repoLabels && !opts.repoLabels.includes(norm)
    // "Total trade payables" — the whole of the item it names, or of the open heading.
    if (!placed && !noteLine && norm.startsWith('total')) {
      const f = aliasField(tableType, norm.slice(5))
      const section = f || (heading?.section && (norm.slice(5) === normalizeLabel(heading.label)) ? heading.section : null)
      if (section) placed = { section, role: 'total', sign: 1, placedBy: 'heading', via: { kind: 'heading', heading: heading?.label || null } }
    }
    if (!placed && !noteLine && heading?.section) {
      placed = { section: heading.section, role: 'part', sign: 1, placedBy: 'heading', via: { kind: 'heading', heading: heading.label } }
    }
    if (!placed && opts.unknownTo) {
      placed = { section: opts.unknownTo, role: 'part', sign: 1, placedBy: 'source', via: { kind: 'source', source: opts.sourceName || null } }
    }
    const sameSection = placed && heading?.section && placed.section === heading.section
    if (placed && heading?.section && !sameSection) heading = null
    // "Total trade payables" closes its heading; "Total outstanding dues of MSME" is just a part.
    if (norm.startsWith('total') && !(sameSection && placed.role === 'part')) heading = null

    let key = `ln_${TABLE_TAG[tableType] || 'x'}_${slug(ln.rawLabel)}`
    if (usedKeys.has(key)) key = `${key}_${slug(heading?.label || String(i))}`
    while (usedKeys.has(key)) key = `${key}_${i}`
    usedKeys.add(key)

    out.push({
      key, label: ln.rawLabel, normalizedLabel: norm,
      section: placed?.section ?? UNPLACED, role: placed?.role || 'part', sign: placed?.sign ?? 1,
      placedBy: placed?.placedBy || null, via: placed?.via || null, fixedSection: !!placed?.fixed,
      unscaled: !!(ln.isPct || isPerShare(ln.rawLabel) || SKIP_SCALE.has(norm)),
      approx: !!ln.approx,   // worked out from a rounded % of sales
      values: ln.values,
      context: { above: labelAt(i - 1), below: labelAt(i + 1), heading: heading?.label || null },
    })
  })
  return out
}

// Screener's expanded expense rows come as % of sales ("Employee Cost %").
// A % row the repository places in a section becomes its amount
// (sales × % / 100) under the label without the %; the % row itself is not kept.
function pctToAmounts(parsed, tableType) {
  if (metricsTable(tableType) !== 'income') return parsed.lines || []
  const sales = Object.fromEntries((parsed.rows || []).map(r => [r.year, r.revenue]))
  return (parsed.lines || []).map(ln => {
    if (!ln.isPct || ln.matchedField || !Object.keys(ln.values || {}).length) return ln
    const r = repoLookup('income', ln.normalizedLabel)
    if (!r || r.section === OTHER) return ln
    const values = {}
    for (const [y, v] of Object.entries(ln.values)) if (sales[y] != null) values[y] = sales[y] * v / 100
    if (!Object.keys(values).length) return ln
    return { ...ln, rawLabel: ln.rawLabel.replace(/\s*%[\s%+-]*$/, '').trim(), values, isPct: false, approx: true }
  })
}

/** Counts for an import preview. */
export function placementSummary(lineItems) {
  const s = { placed: 0, other: 0, unplaced: 0 }
  for (const l of lineItems || []) {
    if (l.section === OTHER) s.other++
    else if (l.section == null) s.unplaced++
    else s.placed++
  }
  return s
}

// ── Recompute: placements, then each item's value from its lines ──────────────

/**
 * Re-resolves every line not placed by the user or its heading against the
 * repository as it stands now, then writes each central item's value from its
 * lines wherever the item has no reported figure (status 'fromLines',
 * recomputed every pass, never stored as if reported).
 */
export function applySections(data) {
  if (!data?.customFields?.some(f => f.line)) return data
  let changed = false
  const customFields = data.customFields.map(f => {
    if (!f.line || f.placedBy === 'user' || f.placedBy === 'heading') return f
    // Kept where its import put it (an XBRL note line): it breaks down an item
    // already present, so the repository must not add it in again.
    if (f.placedBy === 'source') return f
    const r = f.unscaled ? { section: OTHER, role: 'part', sign: 1, via: { kind: 'builtin' } } : repoLookup(f.table, f.normalizedLabel)
    if (f.fixedSection && !r) return f   // a duplicate-label part keeps its item
    const section = r?.section ?? UNPLACED
    const placedBy = r ? (r.via.kind === 'builtin' ? 'builtin' : 'repo') : null
    if (section === f.section && placedBy === f.placedBy && (r?.role || 'part') === (f.role || 'part')
      && (r?.sign ?? 1) === (f.sign ?? 1) && JSON.stringify(r?.via || null) === JSON.stringify(f.via || null)) return f
    changed = true
    return { ...f, section, role: r?.role || 'part', sign: r?.sign ?? 1, placedBy, via: r?.via || null }
  })
  let out = changed ? { ...data, customFields } : data

  for (const table of ['income', 'quarterly', 'balance', 'cashflow']) {
    const lines = customFields.filter(f => f.line && f.table === table && f.section && f.section !== OTHER)
    const hist = historyOf(out, table)
    const touched = new Set(lines.map(f => f.section))
    // Items that held a from-lines value before but have no lines now.
    for (const r of hist) for (const [k, v] of Object.entries(r)) if (v?.status === 'fromLines') touched.add(k)
    if (!touched.size || !hist.length) continue
    // A child item (COGS) is worked out before the item it adds into (Expenses).
    const order = [...touched].sort((a, b) => (CHILD_PARTS[a] ? 1 : 0) - (CHILD_PARTS[b] ? 1 : 0))
    let histChanged = false
    const newHist = hist.map(row => {
      let next = row
      for (const section of order) {
        const existing = row[section]
        const mine = lines.filter(f => f.section === section)
        const total = mine.find(f => f.role === 'total' && val(row[f.key]) != null)
        const parts = partsOf(next, section, mine)
        // Reported wins — unless the "reported" figure is just one of its own
        // parts, taken for the whole by an older import (COGS = raw material cost).
        if (existing && existing.status !== 'fromLines' && !isOnePart(val(existing), parts)) continue
        let value = null, formula = null, partial = false
        if (total) { value = val(row[total.key]); formula = total.label }
        else if (parts.length && (mine.length || existing?.status === 'fromLines')) {
          value = parts.reduce((s, p) => s + p.sign * p.value, 0)
          formula = parts.map(p => p.label).join(' + ')
          partial = true
        }
        if (value != null && METRICS[section]?.alwaysPositive) value = Math.abs(value)
        if (value == null) {
          if (existing) { const { [section]: _d, ...rest } = next; next = rest; histChanged = true }
          continue
        }
        if (existing?.value === value && existing?.formula === formula) continue
        next = { ...next, [section]: { value, status: 'fromLines', formula, partial, parts: parts.length } }
        histChanged = true
      }
      return next
    })
    if (histChanged) out = { ...out, [histKeyFor(table)]: newHist }
  }
  return normalizeFromLines(out)
}

// Lines that ARE an item's normalized figure. Screener's Other Income includes
// exceptional items; "Other income normal" is the same line without them.
const NORMALIZED_BY = { otherIncome: 'otherincomenormal' }

function normalizeFromLines(data) {
  let out = data
  for (const table of ['income', 'quarterly']) {
    const hist = historyOf(out, table)
    if (!hist.length) continue
    let changed = false
    const next = hist.map(row => {
      let r = row
      for (const [field, norm] of Object.entries(NORMALIZED_BY)) {
        const key = `${field}Normalized`
        if (r[key]?.manual) continue
        const line = (out.customFields || []).find(f => f.line && f.table === table && f.normalizedLabel === norm && val(r[f.key]) != null)
        const v = line ? val(r[line.key]) : null
        const want = v != null && val(r[field]) != null && Math.abs(v - val(r[field])) > 1 ? v : null
        if (want == null) {
          if (r[key]?.auto) { const { [key]: _d, ...rest } = r; r = rest; changed = true }
          continue
        }
        if (r[key]?.value === want) continue
        r = { ...r, [key]: { value: want, adjusted: true, auto: true, fromLine: true, formula: line.label } }
        changed = true
      }
      return r
    })
    if (changed) out = { ...out, [histKeyFor(table)]: next }
  }
  return out
}

// A section's parts in one year: its part lines, plus any child item it adds up.
function partsOf(row, section, mine) {
  const out = mine.filter(f => f.role !== 'total' && val(row[f.key]) != null)
    .map(f => ({ label: f.label, value: val(row[f.key]), sign: f.sign ?? 1 }))
  for (const c of CHILD_PARTS[section] || []) {
    if (val(row[c]) != null) out.unshift({ label: METRICS[c]?.label || c, value: val(row[c]), sign: 1 })
  }
  return out
}
const isOnePart = (v, parts) => v != null && parts.length >= 2
  && parts.some(p => Math.abs(p.value - v) <= Math.max(Math.abs(v) * 1e-4, 1))
  && Math.abs(parts.reduce((s, p) => s + p.sign * p.value, 0) - v) > Math.max(Math.abs(v) * 0.01, 1)

/**
 * Warnings only — nothing here changes a figure.
 * @returns { [section]: [{ year, kind: 'partial'|'mismatch', message }] , unplaced: n }
 */
export function sectionChecks(data, tableType) {
  const out = {}
  const lines = (data?.customFields || []).filter(f => f.line && f.table === tableType)
  const div = data?.currency === 'INR' ? 1e7 : 1e6
  const unit = data?.currency === 'INR' ? 'Cr' : 'M'
  const fmt = v => Math.round(v / div).toLocaleString()
  for (const row of historyOf(data || {}, tableType)) {
    const bySection = {}
    for (const f of lines) if (f.section && f.section !== OTHER) (bySection[f.section] ||= []).push(f)
    for (const [section, mine] of Object.entries(bySection)) {
      const cur = row[section]
      if (cur == null) continue
      if (cur.status === 'fromLines' && cur.partial) {
        ;(out[section] ||= []).push({ year: row.year, kind: 'partial',
          message: `${row.year}: built from ${cur.parts} line${cur.parts === 1 ? '' : 's'} — may be incomplete` })
        continue
      }
      const parts = partsOf(row, section, mine)
      if (parts.length < 2) continue
      const sum = parts.reduce((s, p) => s + p.sign * p.value, 0)
      const ref = val(cur)
      const s = METRICS[section]?.alwaysPositive ? Math.abs(sum) : sum
      // Lines from a whole-number % of sales can each be off by half a percent.
      const approx = mine.filter(f => f.approx && val(row[f.key]) != null).length
      const pctSlack = approx ? 0.005 * Math.abs(val(row.revenue) || 0) * (approx + (CHILD_PARTS[section]?.length || 0)) : 0
      if (Math.abs(s - ref) > Math.max(Math.abs(ref) * 0.01, div * 0.6, pctSlack)) {
        ;(out[section] ||= []).push({ year: row.year, kind: 'mismatch',
          message: `${row.year}: lines add to ${fmt(s)}, item shows ${fmt(ref)} ${unit} — a line may be missing or misplaced` })
      }
    }
  }
  // One "may be incomplete" note per item, not one per year.
  for (const [section, list] of Object.entries(out)) {
    const partial = list.filter(c => c.kind === 'partial')
    if (partial.length < 2) continue
    const first = partial[0].year, last = partial[partial.length - 1].year
    out[section] = [{ year: last, kind: 'partial', message: `${first}–${last}: added up from its lines — a line may be missing` },
      ...list.filter(c => c.kind !== 'partial')]
  }
  out.unplaced = lines.filter(f => f.section == null).length
  return out
}

/** How a line got where it is, in a few words. */
export function placementNote(f) {
  const v = f.via
  if (f.placedBy === 'user') {
    const r = repoLookup(f.table, f.normalizedLabel)
    return r && r.section !== f.section ? `your choice (repository: ${sectionLabel(r.section)})` : 'your choice'
  }
  if (f.placedBy === 'heading') return v?.heading ? `filed under "${v.heading}"` : 'from its heading'
  if (v?.kind === 'ai') return `AI${v.fromTicker ? ` · ${v.fromTicker}` : ''}${v.status === 'auto' ? ' · not yet accepted' : ''}`
  if (v?.kind === 'user') return 'repository'
  if (v?.kind === 'builtin') return null
  return null
}

// ── One way in for every import (paste box, gap fill, workbook) ───────────────

/** Parse a pasted/converted table and place its filing lines. */
// opts.exactOnly: labels matched to items exactly (a filing's tagged labels).
// opts.unknownTo: where a line the repository doesn't know goes — OTHER for a
// filing whose note lines mostly feed nothing (XBRL), instead of Unplaced.
export function readTable(text, tableType, opts = {}) {
  const parsed = parsePastedTable(text, tableType, { parts: partLabels(tableType), exactOnly: !!opts.exactOnly, minPeriods: opts.minPeriods,
    centralLabels: opts.centralLabels ? new Set(opts.centralLabels) : null })
  const lineItems = parsed.rejected ? [] : placeLines(pctToAmounts(parsed, tableType), tableType, opts)
  return { ...parsed, lineItems, placement: placementSummary(lineItems) }
}

/** Line items ready for MERGE_PASTED: values scaled (except % / per-share) and tagged. */
/**
 * What an import's lines add up to, per item and period, for the preview:
 * { [item]: { [year]: value } }. A total line wins; a child item (COGS) adds
 * into its parent (Expenses). Values as filed (unscaled).
 */
export function itemsFromLines(lineItems) {
  const out = {}
  const lines = (lineItems || []).filter(l => l.section && l.section !== OTHER && METRICS[l.section])
  for (const l of lines) {
    for (const [y, v] of Object.entries(l.values || {})) {
      if (v == null) continue
      const cell = ((out[l.section] ||= {})[y] ||= { parts: 0, total: null })
      if (l.role === 'total') cell.total = v
      else cell.parts += (l.sign ?? 1) * v
    }
  }
  const flat = Object.fromEntries(Object.entries(out).map(([k, ys]) =>
    [k, Object.fromEntries(Object.entries(ys).map(([y, c]) => [y, c.total ?? c.parts]))]))
  for (const [parent, kids] of Object.entries(CHILD_PARTS)) {
    for (const kid of kids) {
      for (const [y, v] of Object.entries(flat[kid] || {})) {
        if (out[parent]?.[y]?.total != null) continue
        ;(flat[parent] ||= {})[y] = (flat[parent][y] || 0) + v
      }
    }
  }
  return flat
}

export function tagLineItems(lineItems, scale = 1, origin = {}) {
  const o = origin?.src ? { src: origin.src, ...(origin.vintage ? { vintage: origin.vintage } : {}) } : {}
  const vOf = y => (origin?.vintageByYear?.[y] ? { ...o, vintage: origin.vintageByYear[y] } : o)
  return (lineItems || []).map(({ values, ...def }) => ({
    ...def,
    values: Object.fromEntries(Object.entries(values || {}).map(([y, v]) =>
      [y, { value: def.unscaled ? v : v * scale, status: 'pasted', formula: null, ...vOf(y) }])),
  }))
}

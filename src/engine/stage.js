
import { activeValue } from './dataQuality.js'
import { latestRealRow, tableGrowthRate } from './formulas.js'

/**
 * src/engine/stage.js
 *
 * Detects:
 *   1. Company stage: PRE_REVENUE / GROWTH / TRANSITION / ESTABLISHED
 *   2. Sector type: STANDARD / FINANCIAL / INSURANCE / BANK / NBFC
 *
 * Sector type determines which valuation models apply and
 * which field names to use for revenue (premium income for insurance,
 * net interest income for banks, etc.)
 */

export const STAGES = {
  PRE_REVENUE:  { label: 'Pre-Revenue',    emoji: '🌱', desc: 'Little or no revenue yet' },
  GROWTH:       { label: 'Growth/Scaling', emoji: '🚀', desc: 'Rapid revenue growth, margins expanding' },
  TRANSITION:   { label: 'Transition',     emoji: '🔄', desc: 'Moving from growth to profitability' },
  ESTABLISHED:  { label: 'Established',    emoji: '🏛️',  desc: 'Mature, stable cash flows' }
}

export const SECTOR_TYPES = {
  STANDARD:  'standard',
  BANK:      'bank',
  NBFC:      'nbfc',
  INSURANCE: 'insurance',
  // Businesses whose earnings or asset base make a P/E-on-current-earnings
  // valuation structurally wrong rather than merely imprecise.
  CYCLICAL:  'cyclical',    // commodity-linked: current EPS is a cycle position
  CAPITAL_INTENSIVE: 'capital-intensive',  // heavy D&A distorts net margin
  REALTY:    'realty',      // lumpy project revenue; value sits in the asset base
  HOLDING:   'holding',     // value is the sum of stakes, not consolidated EPS
  YIELD:     'yield',       // REITs/InvITs: valued on distributions
}

// Commodity and commodity-linked: earnings swing with a price the company
// doesn't set, so the latest year says where the cycle is, not what the business
// earns through one.
const CYCLICAL_KEYWORDS = [
  'metal', 'steel', 'aluminium', 'aluminum', 'copper', 'zinc', 'mining', 'iron ore',
  'cement', 'commodity chemical', 'fertiliser', 'fertilizer', 'sugar', 'paper',
  'shipping', 'petrochemical', 'refin', 'crude',
  // Broader oil & gas / coal — earnings tracking a commodity price the company
  // doesn't set applies just as much to upstream exploration and coal as it
  // does to refining, which was the only oil & gas term here before.
  'oil exploration', 'oil & gas', 'oil and gas', 'coal', 'natural gas',
]

// Heavy depreciation makes net margin a poor guide; these are conventionally
// valued on EV/EBITDA.
const CAPITAL_INTENSIVE_KEYWORDS = [
  'telecom', 'telecommunication', 'wireless', 'tower', 'data center', 'data centre',
  'airline', 'airport', 'port', 'toll', 'highway', 'infrastructure', 'pipeline',
  // Power/utilities: regulated, D&A-heavy, conventionally EV/EBITDA-valued —
  // same structural reasoning as telecom/toll above, wasn't covered before.
  'power generation', 'power', 'utility', 'utilities', 'electricity',
]

const REALTY_KEYWORDS = ['real estate', 'realty', 'property developer', 'housing development']
const HOLDING_KEYWORDS = ['holding compan', 'investment compan', 'conglomerate']
const YIELD_KEYWORDS = ['reit', 'invit', 'infrastructure trust', 'real estate investment trust']

// Known insurance tickers on NSE/Yahoo
const INSURANCE_TICKERS = new Set([
  'LICI', 'LICI.NS', 'LICI.BO',
  'SBILIFE', 'SBILIFE.NS', 'HDFCLIFE', 'HDFCLIFE.NS',
  'ICICIPRULI', 'ICICIPRULI.NS', 'STARHEALTH', 'STARHEALTH.NS',
  'NIACL', 'NIACL.NS', 'GICRE', 'GICRE.NS', 'ICICIGI', 'ICICIGI.NS',
  'POLICYBZR', 'POLICYBZR.NS'
])

const BANK_KEYWORDS   = ['bank', 'banking']
// 'credit services' is Yahoo's actual GICS-style industry label for most Indian
// NBFCs (confirmed for Bajaj Finance) — it doesn't contain "finance", so the
// original list never matched it. 'consumer finance' / 'specialty finance' cover
// the other common labels for this group.
const NBFC_KEYWORDS   = ['finance', 'financial', 'housing finance', 'microfinance',
                          'lending', 'credit services', 'consumer finance', 'specialty finance']
const INSURANCE_KEYWORDS = ['insurance', 'life insur', 'general insur', 'reinsur']
const LENDER_LINES = new Set(['financingmargin', 'grossnpa', 'netnpa'])

export function detectSectorType(data) {
  data = data || {}
  const ticker   = (data.ticker || '').toUpperCase()
  const sector   = (data.meta?.sector   || '').toLowerCase()
  const industry = (data.meta?.industry || '').toLowerCase()
  const name     = (data.name           || '').toLowerCase()

  if (INSURANCE_TICKERS.has(ticker)) return SECTOR_TYPES.INSURANCE
  if (INSURANCE_KEYWORDS.some(k => industry.includes(k) || name.includes(k))) return SECTOR_TYPES.INSURANCE
  if (BANK_KEYWORDS.some(k => industry.includes(k) || sector.includes(k)))    return SECTOR_TYPES.BANK
  // Also checked against `name`, not just `industry`: Yahoo's industry taxonomy
  // for Indian NBFCs is inconsistent (see 'credit services' above), but the
  // company's own name is a far more reliable tell — "Bajaj Finance Limited",
  // "Cholamandalam Investment and Finance", "Shriram Finance" etc. all say so
  // directly even when Yahoo's industry bucket doesn't.
  if (NBFC_KEYWORDS.some(k => industry.includes(k) || name.includes(k)))     return SECTOR_TYPES.NBFC
  // No industry label, and a name that doesn't say "finance" ("SBI Cards and
  // Payment Services"): the statements still tell. Screener prints Financing
  // Margin % and Gross/Net NPA % only for lenders; the importer keeps those rows.
  if ((data.customFields || []).some(f => f.line && LENDER_LINES.has(f.normalizedLabel))) return SECTOR_TYPES.NBFC

  // Checked after the financial types (a housing-finance company is an NBFC
  // first) and before STANDARD, since each needs a different valuation method.
  const hay = `${industry} ${sector} ${name}`
  if (YIELD_KEYWORDS.some(k => hay.includes(k)))   return SECTOR_TYPES.YIELD
  if (HOLDING_KEYWORDS.some(k => hay.includes(k))) return SECTOR_TYPES.HOLDING
  if (REALTY_KEYWORDS.some(k => hay.includes(k)))  return SECTOR_TYPES.REALTY
  if (CYCLICAL_KEYWORDS.some(k => hay.includes(k))) return SECTOR_TYPES.CYCLICAL
  if (CAPITAL_INTENSIVE_KEYWORDS.some(k => hay.includes(k))) return SECTOR_TYPES.CAPITAL_INTENSIVE

  return SECTOR_TYPES.STANDARD
}

export function detectStage(data) {
  const inc = data?.reportedIncomeHistory || []
  const latest = latestRealRow(inc)
  const rev = activeValue(latest, 'revenue', data?.basis)?.value

  if (!rev || rev <= 0) return 'PRE_REVENUE'

  // Table's own growth reading — full-period CAGR (reported) or the
  // selected method (normalized), same figure every other consumer reads.
  const cagr = tableGrowthRate(data, 'revenueGrowth', data?.basis).value
  const netMargin = activeValue(latest, 'netMargin', data?.basis)?.value
  const roe = activeValue(latest, 'roe', data?.basis)?.value

  // Is the company CONSISTENTLY profitable? A thin margin alone must NOT be read
  // as "not yet profitable" — a low-margin business (e.g. EMS/retail) can be very
  // profitable on capital (high ROE) and have a long record of positive profit.
  const npYears = inc.map(y => activeValue(y, 'netProfit', data?.basis)?.value).filter(v => v != null)
  const recent  = npYears.slice(-4)
  const positiveCount = recent.filter(v => v > 0).length
  const consistentlyProfitable =
    (recent.length >= 3 && positiveCount >= recent.length - 1 && (recent[recent.length - 1] ?? 0) > 0) ||
    (netMargin != null && netMargin > 0 && roe != null && roe >= 12)

  // GROWTH = fast growth AND not yet consistently profitable (a genuine early-stage
  // scale-up burning toward profit). Multiples-on-revenue lens, no P/E.
  if (cagr != null && cagr > 25 && !consistentlyProfitable) return 'GROWTH'

  // TRANSITION = still growing FAST but PROFITABLE, just not at mature margins.
  // Requires genuinely high growth (Dixon ~40%), not merely above-average — a
  // mature low-margin business (Reliance ~12% growth, ~8% margin) is NOT
  // transitioning, it's established, so it must not trip this.
  if (cagr != null && cagr > 22 && consistentlyProfitable && (netMargin == null || netMargin < 10)) return 'TRANSITION'

  // ESTABLISHED = mature, stable business (default for profitable, non-hypergrowth
  // names regardless of margin level).
  return 'ESTABLISHED'
}

/**
 * Which valuation models are applicable for a given stage + sector type.
 * Returns: { applicable: [...], caution: [...], notApplicable: [...] }
 */
export function getApplicableModels(stage, sectorType) {
  if (sectorType === SECTOR_TYPES.INSURANCE) {
    return {
      applicable:    ['pb', 'pe'],
      weights:       { pb: 3, pe: 2 },
      caution:       ['ps'],
      notApplicable: ['dcf', 'evEbitda', 'graham'],
      note: 'Insurance companies use P/E and P/B as primary valuation metrics. DCF and EV/EBITDA are not applicable.'
    }
  }
  if (sectorType === SECTOR_TYPES.BANK || sectorType === SECTOR_TYPES.NBFC) {
    return {
      applicable:    ['pb', 'pe'],
      weights:       { pb: 3, pe: 2 },
      caution:       ['ps'],
      notApplicable: ['dcf', 'evEbitda', 'graham'],
      note: 'Banks and NBFCs are valued on P/E and P/B. EV-based models are not meaningful for leveraged financial institutions.'
    }
  }
  switch (stage) {
    case 'PRE_REVENUE':
      return {
        // evGrossProfit (flat opProfit x 8, no sector/company basis) dropped —
        // P/S alone remains for this stage.
        applicable:    ['ps'],
        weights:       { ps: 1.5 },
        caution:       ['dcf'],
        notApplicable: ['pe', 'evEbitda', 'pb', 'graham'],
        note: 'Pre-revenue: P/S most relevant. DCF range is very wide.'
      }
    case 'GROWTH':
      // Revenue multiples (P/S), not EV/EBITDA, are the conventional primary
      // lens for early-stage, not-yet-consistently-profitable growth names —
      // EBITDA is often small, negative, or not yet a stable base at this
      // stage, which is exactly why TRANSITION (below) is where EV/EBITDA
      // earns primacy instead, once earnings have actually stabilized. PEG
      // stays available but weighted below ps: it only computes at all for
      // GROWTH-stage names with eps>0 (see valuation.js), the edge case
      // rather than the norm for a stage defined by NOT being consistently
      // profitable yet.
      return {
        applicable:    ['evEbitda', 'ps', 'peg'],
        weights:       { ps: 3, evEbitda: 1.5, peg: 1.5 },
        caution:       ['dcf'],
        notApplicable: ['pe', 'graham', 'pb'],
        note: 'Growth stage: revenue multiples most relevant — EBITDA is often too small or unstable this early. P/E not meaningful yet.'
      }
    case 'TRANSITION':
      return {
        applicable:    ['evEbitda', 'dcf', 'pe', 'ps', 'peg'],
        weights:       { evEbitda: 3, dcf: 2.5, pe: 2, ps: 1, peg: 1.5 },
        caution:       ['graham'],
        notApplicable: [],
        note: 'Transitioning to profitability: blend of revenue and earnings-based models.'
      }
    case 'ESTABLISHED':
    default:
      return {
        applicable:    ['dcf', 'evEbitda', 'pe', 'pb', 'graham'],
        weights:       { dcf: 3, evEbitda: 2.5, pe: 2, pb: 1.5, graham: 1 },
        caution:       ['ps'],
        notApplicable: [],
        note: 'Established: full suite of valuation models applicable.'
      }
  }
}






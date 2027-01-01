
/**
 * src/engine/marketExpectation.js
 *
 * "What growth rate is the market betting on?"
 *
 * Three variants depending on what data is available:
 *   1. Sales-based    — for growth/pre-revenue companies (no reliable earnings)
 *   2. Earnings-based — for mature companies with stable profits
 *   3. FCF-based      — for companies with strong free cash flow history
 *
 * Each solves: given current base metric + market cap + terminal multiple +
 * discount rate + horizon, what annual growth rate justifies current market cap?
 *
 * Then shows a sanity check: across a range of growth rates (5% to 40%),
 * what would the implied market cap be vs current?
 *
 * Default assumptions are justified by sector and stage — not arbitrary.
 */

import { SECTOR_TYPES } from './stage.js'
import { capmCostOfEquity, DEFAULT_RISK_FREE_BY_MARKET, longTermGrowth } from './requiredReturn.js'
import { screenedPeerBand } from './peerBands.js'
import { reverseDcfGrowth, computeWacc } from './valuation.js'
import { TIER } from './methodologyTier.js'
import { activeValue } from './dataQuality.js'
import { latestRealRow, median } from './formulas.js'
import { financialsFromRatioResult } from './peerCompatibility.js'

// ─── Default assumptions by stage + sector ───────────────────────────────────

// opts.{liveRiskFree, beta, market}: threaded from AppContext's shared fetch
// (Phase 8) — null until that resolves, which is fine, this always falls back
// to a usable default. This used to be a flat 4-bucket stage table (12/13/15/
// 18%) that wasn't CAPM at all and ignored the company's own beta entirely —
// the SAME company could get a materially different "required return" here
// than valuation.js's WACC computed for the exact same moment. Discount rate
// stays user-adjustable via its existing slider; only the DEFAULT changes.
//
// `data` (added here) is what lets the sector-table fallback below use the
// SAME granular, ~15-bucket table valuation.js already had — this file used
// to only receive the coarse sectorType enum (bank/nbfc/insurance/default)
// and fell back to one flat number for every other sector: tech, FMCG,
// steel, auto all got the identical "20× P/E, 3.0× sales" default despite
// valuation.js already knowing better for every one of them.
export function getDefaultAssumptions(stage, sectorType, ratios, data = null, opts = {}) {
  // Terminal Sales multiple — what the market will value the company at maturity
  // Based on sector median EV/Sales for mature companies in that sector
  // Screens each peer band against the target's own financials before
  // trusting it for these terminal-multiple anchors — see peerBands.js's
  // screenedPeerBand. opts.ratioResult is the full ratioResult (see the
  // computeWacc comment below for why it's threaded through opts).
  const targetFin = financialsFromRatioResult(opts.ratioResult)
  const salesResult = getSalesMultiple(sectorType, ratios, data, opts.peers, targetFin)
  const terminalSalesMultiple = salesResult.value

  // Terminal PE multiple — what earnings multiple a mature company deserves
  const peResult = getPeMultiple(sectorType, ratios, data, opts.peers, targetFin)
  const terminalPeMultiple = peResult.value

  const market = opts.market ?? 'IN'
  const riskFree = opts.liveRiskFree ?? DEFAULT_RISK_FREE_BY_MARKET[market] ?? DEFAULT_RISK_FREE_BY_MARKET.IN
  const capm = capmCostOfEquity({ riskFreeRate: riskFree, beta: opts.beta, erp: opts.liveErp ?? null, market, betaMeta: opts.betaMeta ?? null })
  const discountRate = capm.r   // pure cost of equity — correct for the Earnings-based variant, which solves against a bare EQUITY target (marketCap).

  // Sales-based, FCF-based and Reverse-DCF all solve against an ENTERPRISE
  // value target (marketCap + net debt) — discounting that at pure cost of
  // equity was a units mismatch (WACC blends in the cheaper, tax-shielded
  // cost of debt; Ke alone overstates the firm-level discount rate whenever
  // there's meaningful debt). Reuses valuation.js's own computeWacc() rather
  // than writing a second, independently-maintained WACC formula here.
  // opts.ratioResult is the FULL ratioResult (not just .ratios) — computeWacc
  // needs marketCap off it (live-price-dependent, no table-native home);
  // totalDebt/interest it now reads straight off `data`'s own table.
  const waccResult = computeWacc(opts.ratioResult, data, {
    liveRiskFree: riskFree, market, erp: opts.liveErp ?? null, beta: opts.beta, betaMeta: opts.betaMeta ?? null,
  })
  // Falls back to the pure cost of equity when a real WACC can't be computed
  // (debt is present but interest expense isn't reported) — decline
  // gracefully to the nearest real number available, don't fabricate a
  // blended rate from nothing.
  const enterpriseDiscountRate = waccResult.wacc ?? discountRate

  // Terminal FCF multiple — was a single flat 18x for every sector alike (and
  // before that, hardcoded inline in the FCF variant with no override path at
  // all). Now anchors on the stock's own actual FCF conversion when a usable
  // one exists, else the sector median table (same two-tier pattern as the
  // Sales/P/E multiples above).
  const fcfResult = getFcfMultiple(sectorType, ratios, data, opts.peers, targetFin)
  const terminalFcfMultiple = fcfResult.value

  return {
    terminalSalesMultiple,
    terminalPeMultiple,
    terminalFcfMultiple,
    discountRate,
    enterpriseDiscountRate,
    horizon: 10,
    // DERIVED when the stock's own actual ratio anchors the multiple; ASSUMED
    // when it falls to the sector/financial table. discountRate and
    // enterpriseDiscountRate are always DERIVED — CAPM/WACC applied to real
    // inputs, no asserted constant in the chain. horizon carries no tier —
    // a structural modeling choice, not a value.
    tiers: {
      terminalSalesMultiple: salesResult.tier,
      terminalPeMultiple:    peResult.tier,
      terminalFcfMultiple:   fcfResult.tier,
      discountRate:          TIER.DERIVED,
      enterpriseDiscountRate: TIER.DERIVED,
    },
    // Rationale strings shown in ⓘ tooltips
    rationale: {
      terminalSalesMultiple: getMultipleRationale('sales', sectorType, terminalSalesMultiple, salesResult.source, salesResult.peerCount, salesResult),
      terminalPeMultiple:    getMultipleRationale('pe',    sectorType, terminalPeMultiple,    peResult.source,    peResult.peerCount, peResult),
      terminalFcfMultiple:   getMultipleRationale('fcf',   sectorType, terminalFcfMultiple,   fcfResult.source,   fcfResult.peerCount, fcfResult),
      discountRate:           getDiscountRationale(stage, discountRate, capm),
      enterpriseDiscountRate: getWaccRationale(enterpriseDiscountRate, waccResult, discountRate),
      horizon:               'Standard investment horizon of 10 years. Long enough to smooth out cycles, short enough to be meaningful. Change to 5 years for faster-moving sectors.'
    }
  }
}

function getSalesMultiple(sectorType, ratios, data, peers, targetFin) {
  // Real peer-median EV/Revenue first — same reasoning as getPeMultiple's
  // peer tier above: not self-referential to what the market is currently
  // pricing THIS stock's own growth at. Only populated on a peer when that
  // ticker has been analyzed before (peersClient.js's enrichFromCache) —
  // peerBand() already returns null below its own minSamples floor, so
  // this simply falls through when too few peers are covered yet. Screened
  // against the target's own financials first (screenedPeerBand) — no
  // profitability gate for EV/Revenue by design, but still checks scale/
  // leverage comparability.
  const pb = screenedPeerBand({ peers, metric: 'evRevenue', targetFin, eligibilityMetric: 'ev_revenue' })
  if (pb?.median > 0) return { value: Math.round(pb.median * 2) / 2, tier: TIER.DERIVED, source: 'peer', peerCount: pb.count, screeningMode: pb.screeningMode, warning: pb.warning }

  // Real EV/Revenue, used as-is (rounded to the nearest 0.5) — never
  // clamped to a band. This used to clamp to [1.5, 8] while still labeling
  // the (silently substituted) boundary value DERIVED, as if it were the
  // real, unmodified figure — exactly the "the model prefers a different
  // number than reality gave it" mistake this codebase removes everywhere
  // else (beta, WACC, targetMultiple's range). Same gate getPeMultiple/
  // getFcfMultiple already use instead: decline to the sector fallback when
  // the reading is too extreme to trust as a proxy for what this company
  // will trade at once mature, rather than distorting the real number.
  const actual = ratios?.evRevenue?.value
  if (actual != null && actual > 0 && actual < 20) return { value: Math.round(actual * 2) / 2, tier: TIER.DERIVED, source: 'own' }

  // Sector median, from the SAME shared table valuation.js uses. Financial
  // sub-types read from sectorMultiples.js's own FINANCIAL_SALES_BY_SECTOR_TYPE
  // (indexed by the already-resolved sectorType, not text-matched) instead of
  // retyping the same numbers here a second time — this file used to carry
  // its own separate copy that happened to agree, with nothing keeping the
  // two in sync if either changed. Both branches here are ASSUMED — flat
  // asserted numbers, no external anchor.
  // No sector table: without a peer or own multiple there is none to use.
  return { value: null, tier: null, source: 'none' }
}

// P/E gets a third, PREFERRED tier the other two multiples can't: real peer
// data. Peer median P/E is real (same peerBand() mechanism valuation.js's
// own P/E model already uses) AND, unlike this stock's own current P/E,
// not self-referential to what the market is currently pricing THIS
// specific stock's growth at — a peer group's median is contaminated by
// sector-wide sentiment at most, not by this one stock's own priced-in
// expectations. Ranked above "own current P/E" for that reason. Sales and
// FCF stay two-tier (own -> sector): peer data for EV/Revenue or EV/FCF
// isn't fetched anywhere in this app (see valuation.js's own comment on
// sectorEvEbDefault) — a real data-availability gap, not a design choice,
// so they don't get a fabricated third tier pretending otherwise.
function getPeMultiple(sectorType, ratios, data, peers, targetFin) {
  const peBand = screenedPeerBand({ peers, metric: 'forwardPe', targetFin, eligibilityMetric: 'pe' })
    || screenedPeerBand({ peers, metric: 'pe', targetFin, eligibilityMetric: 'pe' })
  if (peBand?.median > 0) return { value: Math.round(peBand.median), tier: TIER.DERIVED, source: 'peer', peerCount: peBand.count, screeningMode: peBand.screeningMode, warning: peBand.warning }

  const actual = ratios?.pe?.value
  if (actual != null && actual > 0 && actual < 60) return { value: Math.round(actual), tier: TIER.DERIVED, source: 'own' }
  return { value: null, tier: null, source: 'none' }
}

// EV/FCFF anchor — same two-tier pattern as Sales above: the stock's own
// actual EV/FCFF first (ratios.evFcff — currentSnapshot.js, calibrated on the
// same materialized `fcff` field the base metric uses, not the levered
// Operating-CF-based `fcf`), sector median EV/FCF table (sectorMultiples.js)
// otherwise. Was previously a single flat 18x for every sector alike, with no
// per-company anchor tier at all.
function getFcfMultiple(sectorType, ratios, data, peers, targetFin) {
  // Real peer-median EV/FCFF first — same reasoning as getSalesMultiple's
  // peer tier above. Each peer's evFcff is read straight off ITS OWN cached
  // ratioResult.ratios.evFcff (peersClient.js) — the same ratio computed
  // here for this stock, so peer and own tiers are genuinely comparable.
  // eligibilityMetric 'ev_fcf' currently applies no profitability gate
  // (peerCompatibility.js has no fcfMargin field tracked yet — a real, named
  // gap, not a silent oversight) but still screens scale/leverage
  // comparability.
  const pb = screenedPeerBand({ peers, metric: 'evFcff', targetFin, eligibilityMetric: 'ev_fcf' })
  if (pb?.median > 0) return { value: Math.round(pb.median), tier: TIER.DERIVED, source: 'peer', peerCount: pb.count, screeningMode: pb.screeningMode, warning: pb.warning }

  const actual = ratios?.evFcff?.value
  if (actual != null && actual > 0 && actual < 50) return { value: Math.round(actual), tier: TIER.DERIVED, source: 'own' }
  return { value: null, tier: null, source: 'none' }
}

// Three genuinely different claims depending on source, not one sentence
// trying to cover all of them: 'peer' means a real peer-group median (the
// least circular real anchor available); 'own' means this company's own
// current multiple (real, but carries the growth-premium caveat below);
// 'sector' means no usable real anchor existed and this sector's typical
// range was used instead (no caveat applies — it was never anchored to
// real trading data in the first place). Mixing any two of these framings
// on screen at once previously left it unclear which source actually
// produced the number.
function getMultipleRationale(type, sectorType, value, source, peerCount, result = null) {
  const growthCaveat = ' If today\'s multiple is elevated because the market already expects high growth, using it as the maturity multiple too can understate how much growth is really being priced in.'
  const label = type === 'sales' ? 'Sales' : type === 'fcf' ? 'FCFF' : 'P/E'
  const metricName = type === 'sales' ? 'EV/Revenue' : type === 'fcf' ? 'EV/FCFF' : 'P/E'

  if (source === 'none') return `No ${metricName} to use: no peer median, and its own is missing or too extreme.`
  if (source === 'peer') {
    // A screening fallback (too few peers passed financial eligibility — see
    // peerBands.js's screenedPeerBand) must say so here, not read like a
    // clean screened median.
    const screeningNote = result?.screeningMode === 'fallback_all_confirmed'
      ? ` Screening note: ${result.warning || 'fewer than 3 eligible peers, all confirmed peers were used instead.'}`
      : ''
    return `${value}× ${label} is the MEDIAN current ${metricName} across ${peerCount} real peer compan${peerCount === 1 ? 'y' : 'ies'}, used as a proxy for what this company will trade at once mature. ` +
      `Preferred over this company's own current multiple because a peer median isn't as directly inflated by growth expectations priced into this ONE stock specifically — though a sector-wide re-rating can still affect it.${screeningNote}`
  }
  if (source === 'own') {
    return `${value}× ${label} is this company's OWN current ${metricName}, used as a proxy for what it will trade at once mature (no peer data was available to use the less circular peer-median anchor instead).${growthCaveat}`
  }
  // source === 'sector'
  if (type === 'sales') {
    return `${value}× Sales is the assumed terminal valuation multiple for this sector (no usable current EV/Revenue or peer data to anchor on) — what the market will value this company's revenue at once it matures. ` +
      `Lower for asset-heavy/cyclical sectors (1.5-2×), higher for tech/consumer (4-6×). ` +
      `Increase if you believe the company will command a premium at maturity; decrease for commoditised businesses.`
  }
  if (type === 'fcf') {
    return `${value}× FCFF is the assumed terminal FCFF multiple for this sector (no usable current FCF yield or peer data to anchor on) — what the market will pay per rupee of free cash flow to the firm at maturity. ` +
      `Asset-light, high-conversion sectors (tech, FMCG, pharma) trade richest; capital-intensive sectors (telecom, power, energy) trade lowest. ` +
      `Increase for high-quality, low-capex businesses; decrease for capital-intensive ones.`
  }
  return `${value}× P/E is the assumed terminal earnings multiple for this sector (no usable current P/E or peer data to anchor on). ` +
    `Reflects what the market typically pays for ₹1 of mature earnings in this sector. ` +
    `Increase for high-quality compounders; decrease for cyclical or capital-intensive businesses.`
}

function getDiscountRationale(stage, rate, capm) {
  const pct = (rate * 100).toFixed(0)
  const stageNote = stage === 'PRE_REVENUE' ? ' Pre-revenue, unproven model — treat this as a floor, not a ceiling.'
    : stage === 'GROWTH'     ? ' Growth stage carries real execution uncertainty beyond what beta alone captures.'
    : stage === 'TRANSITION' ? ' Approaching profitability — moderate risk.'
    : ''
  const basis = capm?.label ? ` (${capm.label})` : ''
  return `${pct}% is your required annual return${basis}.${stageNote} ` +
    `Think of this as the minimum return you need to invest here vs a safer alternative. ` +
    `Increase if you want a higher margin of safety; decrease if you trust the business more.`
}

// Sales-based, FCF-based and Reverse-DCF solve against an ENTERPRISE value
// target (market cap + net debt), not bare equity — this needs the blended
// cost of capital (WACC), not the pure cost of equity the Earnings-based
// variant correctly uses for its equity-only target. Named and rationale'd
// separately so the ⓘ tooltip says which rate is which, rather than the
// same "your required return" text implying both are the same number.
function getWaccRationale(rate, waccResult, ke) {
  const pct = (rate * 100).toFixed(1)
  if (waccResult.wacc == null) {
    return `${pct}% — WACC couldn't be computed (debt is present but interest expense isn't reported), ` +
      `so this falls back to the pure cost of equity (${(ke * 100).toFixed(1)}%) used elsewhere in this panel.`
  }
  return `${pct}% is this company's blended cost of capital (WACC) — equity and debt weighted by their ` +
    `market values, debt's cost tax-shielded. Used here rather than the pure cost of equity because this ` +
    `variant solves against an ENTERPRISE value target (market cap + net debt), not bare equity — discounting ` +
    `a firm-level value at cost of equity alone would overstate the rate whenever there's meaningful debt.`
}

// ─── Core solver ──────────────────────────────────────────────────────────────

/**
 * Solve for implied growth rate given:
 *   baseValue     — current Sales or Net Profit (absolute INR/USD)
 *   marketCap     — current market cap
 *   terminalMult  — what multiple we apply to base metric in year N
 *   discountRate  — required annual return
 *   horizon       — years
 *
 * Formula:
 *   futureMarketCap = baseValue × (1+g)^N × terminalMult
 *   presentValue    = futureMarketCap / (1+discountRate)^N
 *   solve: presentValue = marketCap → find g
 */
function solveImpliedGrowth(baseValue, marketCap, terminalMult, discountRate, horizon) {
  if (!baseValue || !marketCap || baseValue <= 0 || marketCap <= 0) return null

  // Rearrange: g = (marketCap × (1+r)^N / (base × mult))^(1/N) - 1
  const g = Math.pow(
    (marketCap * Math.pow(1 + discountRate, horizon)) / (baseValue * terminalMult),
    1 / horizon
  ) - 1

  return isFinite(g) ? g * 100 : null  // return as percentage
}

/**
 * For a given growth rate, what would the present value (implied market cap) be?
 */
function impliedMarketCap(baseValue, growthRate, terminalMult, discountRate, horizon) {
  const futureBase = baseValue * Math.pow(1 + growthRate / 100, horizon)
  const futureMktCap = futureBase * terminalMult
  return futureMktCap / Math.pow(1 + discountRate, horizon)
}

// ─── Sanity check table ───────────────────────────────────────────────────────

function buildSanityTable(baseValue, marketCap, terminalMult, discountRate, horizon, impliedG) {
  // A fixed spread of growth rates (5% to 40%) — not centered on the implied
  // rate — so the row nearest it (isCurrentImplied) shows where it falls
  // relative to the same fixed scale every ticker is measured against.
  const rates = [5, 10, 15, 20, 25, 30, 35, 40]

  return rates.map(g => {
    const pv = impliedMarketCap(baseValue, g, terminalMult, discountRate, horizon)
    const ratio = pv / marketCap  // >1 means undervalued at this growth
    return {
      growthRate: g,
      impliedPV: pv,
      ratio,
      label: ratio > 1.3 ? 'Undervalued' : ratio > 0.9 ? 'Fair' : ratio > 0.6 ? 'Overvalued' : 'Highly overvalued',
      isCurrentImplied: impliedG != null && Math.abs(g - impliedG) < 2.5
    }
  })
}

// ─── Conclusion text ──────────────────────────────────────────────────────────
//
// Deliberately NOT categorized ("conservative"/"aggressive"/"extreme"). A
// fixed growth-rate threshold has no way to know whether 25% is stretched
// (a mature utility) or ordinary (a scaling small-cap off a low base) — that
// judgment needs company/sector context this function doesn't have, so
// asserting one anyway would make the panel look more analytical than it
// actually is. Same reasoning for the "may offer value" / "only invest if"
// language this used to carry: this model computes what's PRICED IN, not
// whether that price is a buy. The text below states three facts only —
// the implied rate and its basis, how it compares with the company's own
// historical growth, and what it compounds to — and leaves the judgment to
// the reader.

/** One purely descriptive sentence: the implied rate and what produced it. */
function describeImplication(impliedG, metricLabel, basisPhrase, horizon) {
  if (impliedG == null) return null
  return `The current price implies approximately ${impliedG.toFixed(1)}% annual ${metricLabel} growth over the next ${horizon} years, based on ${basisPhrase}.`
}

/** What a constant annual rate compounds to over the given horizon, as a multiple. */
function impliedMultipleOverHorizon(impliedG, horizon) {
  if (impliedG == null || !isFinite(impliedG)) return null
  const m = Math.pow(1 + impliedG / 100, horizon)
  return isFinite(m) ? m : null
}

/**
 * The table's own median-YoY and full-period-CAGR readings for a
 * DERIVED_FORMULAS growth entry ('revenueGrowth' or 'netProfitGrowth'),
 * independent of whichever method is actually SELECTED for forecasting
 * (tableGrowthRate collapses to one number per the header's override —
 * this reads both, always, because the Market Expectation comparison wants
 * both the primary and secondary reference regardless of that override).
 * Reads the REPORTED-basis bundle materializeFormulas always writes onto
 * `row[growthKey]`, or its Normalized sibling when basis is 'normalized'
 * and one was actually written — same activeValue pattern every other
 * basis-aware read in this app uses.
 */
function historicalGrowthBundle(data, growthKey, basis) {
  const latest = latestRealRow((data?.reportedIncomeHistory || []).filter(x => !x.synthetic))
  const methods = activeValue(latest, growthKey, basis)?.methods
  return { medianYoY: methods?.medianYoY ?? null, fullPeriodCagr: methods?.fullPeriodCagr ?? null }
}

/**
 * The same two stats for FCFF specifically. FCFF isn't a DERIVED_FORMULAS
 * growth entry (materializeFormulas runs before materializeCustomRows
 * computes `fcff` itself, so a 'fcffGrowth' entry there would always read
 * an unmaterialized field) — computed locally instead, same math
 * (median-of-YoY, endpoint CAGR) as computeGrowthBundle uses for
 * revenue/netProfit, over positive-value years only. A CAGR or median
 * computed through a zero or negative FCFF year isn't a growth RATE, it's
 * a sign change — excluded rather than producing a number that looks
 * precise but means something else.
 */
function fcffHistoricalGrowth(data, basis) {
  const rows = (data?.reportedIncomeHistory || [])
    .filter(r => !r?.synthetic && /^\d{4}$/.test(String(r?.year ?? '').trim()))
    .map(r => ({ year: +r.year, value: activeValue(r, 'fcff', basis)?.value }))
    .filter(p => p.value != null && p.value > 0)
    .sort((a, b) => a.year - b.year)
  if (rows.length < 2) return { medianYoY: null, fullPeriodCagr: null }

  const span = rows[rows.length - 1].year - rows[0].year
  const fullPeriodCagr = span > 0
    ? (Math.pow(rows[rows.length - 1].value / rows[0].value, 1 / span) - 1) * 100
    : null

  const yoy = []
  for (let i = 1; i < rows.length; i++) yoy.push((rows[i].value / rows[i - 1].value - 1) * 100)
  const medianYoY = yoy.length ? median(yoy) : null

  return { medianYoY, fullPeriodCagr }
}

/**
 * Median YoY as the PRIMARY historical comparator, not CAGR — CAGR is
 * endpoint-sensitive (one unusually weak first year or strong final year
 * swings it, especially for FCFF, which can start from a depressed or
 * near-zero base), where a median of every YoY observation reflects the
 * typical year rather than the two years happening to sit at each end.
 * CAGR is kept as secondary context (it answers a different, also real
 * question: total compounding start-to-end), never as the sole basis for
 * a judgment. Returns unavailable — not a misleading number — when there
 * isn't enough usable history to compute a median at all.
 */
function buildHistoricalComparison(impliedG, bundle) {
  if (impliedG == null) return null
  const { medianYoY, fullPeriodCagr } = bundle || {}
  if (medianYoY == null) {
    return { available: false, medianYoY: null, fullPeriodCagr: null, gapVsMedianYoY: null,
      unavailableReason: 'Historical growth not shown — insufficient positive-value history to compute a meaningful comparison.' }
  }
  return {
    available: true,
    medianYoY: +medianYoY.toFixed(1),
    fullPeriodCagr: fullPeriodCagr != null ? +fullPeriodCagr.toFixed(1) : null,
    gapVsMedianYoY: +(impliedG - medianYoY).toFixed(1),
  }
}

// ─── Main function ────────────────────────────────────────────────────────────

export function runMarketExpectation(data, ratioResult, stage, sectorType, overrides = {}, opts = {}) {
  const r   = ratioResult
  const defaults = getDefaultAssumptions(stage, sectorType, r?.ratios, data, {
    liveRiskFree: opts.liveRiskFree ?? null,
    liveErp: opts.liveErp ?? null,
    beta: opts.beta ?? r?.ratios?.beta?.value ?? null,
    betaMeta: opts.betaMeta ?? null,
    market: opts.market ?? 'IN',
    ratioResult: r,   // computeWacc needs the FULL ratioResult (marketCap/totalDebt/interest/cash), not just .ratios
    peers: opts.peers ?? [],   // real peer data for getPeMultiple's peer-median tier
  })
  const assumptions = { ...defaults, ...overrides }
  const { terminalSalesMultiple, terminalPeMultiple, discountRate, horizon } = assumptions
  // A manual discountRate override is one shared "required return" concept
  // from the user's side (the panel's single discount-rate slider) — when
  // set, it replaces BOTH rates uniformly. Otherwise prefer an explicit
  // enterpriseDiscountRate override when the CALLER supplies one (e.g.
  // MarketExpectationPanel.jsx's liveBase, preserving the already-correctly
  // -live-computed WACC across a local "what if" edit) before falling to a
  // fresh default recompute — call sites that don't pass opts.beta/
  // opts.ratioResult would otherwise silently recompute against Yahoo's
  // fallback beta instead of this app's live regression. Left fully
  // un-overridden, the two deliberately differ: discountRate (Ke) for the
  // equity-target Earnings variant, enterpriseDiscountRate (WACC) for the
  // enterprise-value-target Sales/FCF/Reverse-DCF variants — see
  // getDefaultAssumptions.
  const enterpriseDiscountRate = overrides.discountRate ?? overrides.enterpriseDiscountRate ?? defaults.enterpriseDiscountRate

  // revenue/netProfit/fcff/netDebt are all table-native — read directly off
  // the latest real row rather than through the currentSnapshot bundle.
  // price/marketCap have no table-native home (live-price-dependent), stay
  // sourced from ratioResult.
  const incRow = latestRealRow((data?.reportedIncomeHistory || []).filter(x => !x.synthetic))
  const balRow = latestRealRow((data?.balanceHistory || []).filter(x => !x.synthetic))
  const basis = data?.basis

  const price     = r?.price
  const marketCap = r?.marketCap
  const revenue   = activeValue(incRow, 'revenue', basis)?.value
  const netProfit = activeValue(incRow, 'netProfit', basis)?.value
  // FCFF (Free Cash Flow to Firm) — EBIT×(1-tax) + D&A - CapEx - ΔNWC, the
  // unlevered, firm-level cash flow. The FCF-based variant used to read the
  // cashflow table's plain `freeCashFlow` (Operating CF - CapEx) here — a
  // levered figure that already reflects interest paid — while still
  // discounting it against Enterprise Value at WACC, a firm-level target and
  // rate. That's a units mismatch: CFO already nets out interest, so it's
  // closer to cash flow to EQUITY than cash flow to the FIRM, yet it was
  // being solved against an enterprise-value target. FCFF is table-native on
  // the income statement (same materialized field the forward DCF and
  // Reverse DCF below both already read) and is the correct pairing for an
  // EV/WACC solve.
  const fcffValue = activeValue(incRow, 'fcff', basis)?.value

  // Each variant's historical comparison uses THAT variant's own metric —
  // never a different one passed in by mistake (the FCF-based and Reverse
  // DCF variants used to both get handed revenue growth here, mislabeled as
  // "historical FCFF growth", which produced fluent but wrong comparisons).
  const revenueGrowthHist   = historicalGrowthBundle(data, 'revenueGrowth', basis)
  const netProfitGrowthHist = historicalGrowthBundle(data, 'netProfitGrowth', basis)
  const fcffGrowthHist      = fcffHistoricalGrowth(data, basis)
  // EV target for the EV/Sales variant (equity market cap ignores net debt, which
  // overstates sales-implied growth for levered firms). Earnings uses P/E → equity.
  const netDebt = activeValue(balRow, 'netDebt', basis)?.value
  const evTarget = (marketCap != null && netDebt != null) ? marketCap + netDebt : null

const isFinancial = ['insurance', 'bank', 'nbfc'].includes(sectorType)

  const variants = {}

  // ── Sales-based ─────────────────────────────────────────────────────────────
  // Was gating on revenue+marketCap only, but the actual calculation needs
  // evTarget (market cap + net debt), which additionally requires debt AND
  // cash to both be known. When either was missing this rendered as a normal,
  // seemingly-live card with nothing inside it, instead of the same clean N/A
  // treatment the other two variants get when they can't compute.
  if (revenue != null && revenue > 0 && marketCap && evTarget != null && terminalSalesMultiple > 0) {
    // enterpriseDiscountRate (WACC), not discountRate (Ke) — this variant
    // solves against evTarget, an ENTERPRISE value, see the note above.
    const impliedG = solveImpliedGrowth(revenue, evTarget, terminalSalesMultiple, enterpriseDiscountRate, horizon)
    const sanity   = impliedG != null
      ? buildSanityTable(revenue, evTarget, terminalSalesMultiple, enterpriseDiscountRate, horizon, impliedG)
      : null

    variants.sales = {
      applicable: true,
      label: 'Sales-based',
      note: isFinancial
        ? 'For banks/insurers, Sales = Net Interest Income / Premium Income — used here as the cross-check method since Net Profit or FCF analysis may be unavailable or structurally negative for this sector.'
        : 'Best for growth/pre-profit companies. Uses revenue as base.',
      base: revenue,
      baseLabel: 'Current Sales',
      terminalMultiple: terminalSalesMultiple,
      terminalMultipleLabel: `${terminalSalesMultiple}× Sales`,
      impliedGrowth: impliedG,
      impliedMultiple: impliedMultipleOverHorizon(impliedG, horizon),
      sanityTable: sanity,
      conclusion: describeImplication(impliedG, 'sales', `the selected terminal ${terminalSalesMultiple}× EV/Sales multiple`, horizon),
      historicalComparison: buildHistoricalComparison(impliedG, revenueGrowthHist),
      assumptions: {
        terminalMultiple: { value: terminalSalesMultiple, rationale: assumptions.rationale.terminalSalesMultiple, tier: assumptions.tiers.terminalSalesMultiple },
        discountRate:     { value: enterpriseDiscountRate, rationale: assumptions.rationale.enterpriseDiscountRate, tier: assumptions.tiers.enterpriseDiscountRate },
        horizon:          { value: horizon,                rationale: assumptions.rationale.horizon }
      }
    }
  } else {
    variants.sales = {
      applicable: false,
      reason: !(terminalSalesMultiple > 0) ? 'No peer multiple, and its own is missing or too extreme to use — no maturity multiple to solve against (confirm peers to enable this)'
        : revenue == null ? 'Revenue data not available'
        : !(revenue > 0) ? 'Revenue is zero or negative'
        : !marketCap ? 'Market cap not available'
        : 'Debt and/or cash not available — needed to bridge market cap to enterprise value'
    }
  }

  // ── Earnings-based ──────────────────────────────────────────────────────────
  if (netProfit != null && netProfit > 0 && marketCap && terminalPeMultiple > 0) {
    const impliedG = solveImpliedGrowth(netProfit, marketCap, terminalPeMultiple, discountRate, horizon)
    const sanity   = impliedG != null
      ? buildSanityTable(netProfit, marketCap, terminalPeMultiple, discountRate, horizon, impliedG)
      : null

    variants.earnings = {
      applicable: true,
      label: 'Earnings-based',
      note: isFinancial
        ? 'Recommended primary method for banks/insurers — Net Profit is the most reliable base metric for this sector.'
        : 'Best for mature profitable companies. Uses Net Profit as base.',
      base: netProfit,
      baseLabel: 'Current Net Profit',
      terminalMultiple: terminalPeMultiple,
      terminalMultipleLabel: `${terminalPeMultiple}× P/E`,
      impliedGrowth: impliedG,
      impliedMultiple: impliedMultipleOverHorizon(impliedG, horizon),
      sanityTable: sanity,
      conclusion: describeImplication(impliedG, 'net-profit', `the selected terminal ${terminalPeMultiple}× P/E`, horizon),
      historicalComparison: buildHistoricalComparison(impliedG, netProfitGrowthHist),
      assumptions: {
        terminalMultiple: { value: terminalPeMultiple, rationale: assumptions.rationale.terminalPeMultiple, tier: assumptions.tiers.terminalPeMultiple },
        discountRate:     { value: discountRate,        rationale: assumptions.rationale.discountRate,       tier: assumptions.tiers.discountRate },
        horizon:          { value: horizon,              rationale: assumptions.rationale.horizon }
      }
    }
  } else {
    variants.earnings = {
      applicable: false,
      reason: !(terminalPeMultiple > 0) ? 'No peer multiple, and its own is missing or too extreme to use — no maturity multiple to solve against (confirm peers to enable this)'
        : netProfit == null ? 'Net Profit data not available'
        : netProfit <= 0 ? 'Company is loss-making — earnings-based method not applicable'
        : 'Insufficient data'
    }
  }

  // ── FCF-based ────────────────────────────────────────────────────────────────
  // FCFF is firm-level (unlevered, before financing), so it's solved against
  // enterprise value (evTarget = marketCap + net debt), the same bridge the
  // Sales variant uses and for the same reason — equity market cap ignores
  // net debt, which would overstate the implied growth for a levered firm.
  // Base metric is FCFF (see the note on fcffValue above) — the same
  // materialized field the forward DCF and Reverse DCF below both read, so
  // all three "cash flow" lenses in this app now agree on what that means.
  if (fcffValue > 0 && evTarget != null && assumptions.terminalFcfMultiple > 0) {
    // EV/FCFF terminal multiple — enterpriseDiscountRate (WACC), not
    // discountRate (Ke) — see the note on evTarget above; this variant
    // solves against an ENTERPRISE value.
    const termFcfMult = assumptions.terminalFcfMultiple
    const impliedG = solveImpliedGrowth(fcffValue, evTarget, termFcfMult, enterpriseDiscountRate, horizon)
    const sanity   = impliedG != null
      ? buildSanityTable(fcffValue, evTarget, termFcfMult, enterpriseDiscountRate, horizon, impliedG)
      : null

    variants.fcf = {
      applicable: true,
      label: 'FCF-based',
      note: 'Uses Free Cash Flow to Firm (EBIT after tax, plus D&A, minus CapEx and the change in working capital) — the unlevered, firm-level cash flow this variant\'s EV/WACC pairing requires. Solves for a constant 10-year growth rate and an exit multiple; Reverse DCF below uses this same FCFF but fades growth toward a terminal rate instead.',
      base: fcffValue,
      baseLabel: 'Free Cash Flow to Firm',
      terminalMultiple: termFcfMult,
      terminalMultipleLabel: `${termFcfMult}× FCFF`,
      impliedGrowth: impliedG,
      impliedMultiple: impliedMultipleOverHorizon(impliedG, horizon),
      sanityTable: sanity,
      conclusion: describeImplication(impliedG, 'FCFF', `the selected terminal ${termFcfMult}× EV/FCFF multiple`, horizon),
      historicalComparison: buildHistoricalComparison(impliedG, fcffGrowthHist),
      assumptions: {
        terminalMultiple: { value: termFcfMult, rationale: assumptions.rationale.terminalFcfMultiple, tier: assumptions.tiers.terminalFcfMultiple },
        discountRate:     { value: enterpriseDiscountRate, rationale: assumptions.rationale.enterpriseDiscountRate, tier: assumptions.tiers.enterpriseDiscountRate },
        horizon:          { value: horizon,       rationale: assumptions.rationale.horizon }
      }
    }
  } else {
    variants.fcf = {
      applicable: false,
      reason: !(assumptions.terminalFcfMultiple > 0) && fcffValue > 0 ? 'No peer multiple, and its own is missing or too extreme to use — no maturity multiple to solve against (confirm peers to enable this)'
        : fcffValue != null && fcffValue <= 0
        ? (isFinancial
            ? 'FCFF is negative or not a meaningful concept for banks/insurers (interest is their core business, not a financing cost to add back) — use Earnings-based instead.'
            : 'Free Cash Flow to Firm is negative — FCF-based method not applicable')
        : fcffValue == null
        ? 'Free Cash Flow to Firm not available (needs EBIT, D&A, CapEx and the change in working capital — see the data gaps banner)'
        : 'Debt and/or cash not available — needed to bridge market cap to enterprise value'
    }
  }

  // ── Reverse DCF ──────────────────────────────────────────────────────────────
  // The fourth way of asking the same inverse question ("what does the
  // current price already assume?"), but through the FULL DCF fade-to-
  // terminal-growth mechanics — a genuinely different, also legitimate
  // terminal-value convention from the other three variants' flat-growth-
  // then-exit-multiple approach, kept visibly distinct rather than blended
  // in. Uses THIS panel's own WACC (enterpriseDiscountRate), not the
  // Valuation tab's separate DCF WACC — two different tabs computing WACC
  // independently could disagree for no stated reason, but reverseDcfGrowth
  // solves against targetEV (marketCap + totalDebt - cash, an ENTERPRISE
  // value), so it needs a real WACC, not the pure cost of equity — this used
  // to pass discountRate (Ke) here, the same units mismatch fixed on the
  // Sales/FCF variants above.
  // Reverse DCF shares reverseDcfGrowth() with the Valuation tab's forward
  // DCF, and shares fcffValue (computed above) with the FCF-based variant —
  // all three now read the identical materialized FCFF field, so what's
  // shown matches what the math actually uses everywhere it's used.
  if (fcffValue > 0 && price > 0 && marketCap && r?.shares && r?.totalDebt != null) {
    // Its own override key (not shared with the other variants' terminal-
    // multiple overrides, which are a different convention) — editable via
    // the same onAssumptionChange mechanism the panel already uses.
    const market = opts.market ?? 'IN'
    const reverseDcfTermGrowth = overrides.reverseDcfTermGrowth ?? longTermGrowth(opts.liveRiskFree, market)
    const impliedG = reverseDcfGrowth(r, data, { wacc: enterpriseDiscountRate, termGrowth: reverseDcfTermGrowth, projYears: horizon })
    variants.reverseDcf = {
      applicable: impliedG != null,
      label: 'Reverse DCF',
      note: 'Uses the full DCF fade-to-terminal-growth mechanics (perpetuity-growth convention) — unlike the exit-multiple convention the other three variants use, and using this panel\'s own WACC, not the Valuation tab\'s DCF WACC.',
      base: fcffValue,
      baseLabel: 'Free Cash Flow to Firm',
      impliedGrowth: impliedG,
      impliedMultiple: impliedMultipleOverHorizon(impliedG, horizon),
      // The exit-multiple sanity table (buildSanityTable/impliedMarketCap)
      // doesn't translate to a perpetuity-growth DCF — skipped rather than
      // force-fitted onto a convention it wasn't built for.
      sanityTable: null,
      conclusion: describeImplication(impliedG, 'FCFF', `the full DCF fade-to-terminal-growth mechanics (${(reverseDcfTermGrowth * 100).toFixed(1)}% terminal growth)`, horizon),
      historicalComparison: buildHistoricalComparison(impliedG, fcffGrowthHist),
      assumptions: {
        // termGrowth, not terminalMultiple — this variant has no terminal
        // multiple at all (perpetuity-growth convention, not exit-multiple).
        // VariantBlock renders whichever of the two is present.
        termGrowth:   { value: reverseDcfTermGrowth, rationale: `${(reverseDcfTermGrowth * 100).toFixed(1)}% is the terminal growth rate cash flows fade to once the explicit projection window ends — defaults to the same rate DCF's Fair Value model uses.`, tier: TIER.DERIVED },
        discountRate: { value: enterpriseDiscountRate, rationale: assumptions.rationale.enterpriseDiscountRate, tier: assumptions.tiers.enterpriseDiscountRate },
        horizon:      { value: horizon,      rationale: assumptions.rationale.horizon },
      },
    }
    if (impliedG == null) variants.reverseDcf.reason = 'DCF inputs insufficient to solve (needs positive FCF, a real WACC, and a price above what maximal growth could support).'
  } else {
    variants.reverseDcf = {
      applicable: false,
      reason: !(fcffValue > 0) ? 'Free Cash Flow to Firm not available (needs EBIT, D&A, CapEx and the change in working capital — see the data gaps banner)'
        : 'Insufficient data (needs shares outstanding and debt)',
    }
  }

  return { variants, assumptions, marketCap, price }
}
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useApp } from './AppContext.jsx'
import { listRevisions, appendRevision, saveEstimate, currentEstimate, onLiveInputChange } from '../utils/db.js'
import { queuePush } from '../sync/sync.js'
import { buildEstimate, buildJustifiedEstimate, scoreEstimate, sanityCheck } from '../engine/estimate.js'
import { assessFromQuarterly, growthDriftSuggestion, quarterlyRowsFor } from '../engine/quarterlyBridge.js'
import { fetchPeerCandidates } from '../api/peersClient.js'
import { relativePerformance } from '../api/marketRegime.js'
import { getRiskFreeRate, refreshRiskFreeRate, autoRefreshRiskFree } from '../api/riskFreeClient.js'
import { getEquityRiskPremium, refreshEquityRiskPremium } from '../api/erpClient.js'
import { getAiKey } from '../utils/aiKey.js'
import { peerBandFrom, detectRerating } from '../engine/rerating.js'
import { forwardPeBand, pbBand, evMultipleBand } from '../engine/estimate.js'
import { financialsFromRatioResult } from '../engine/peerCompatibility.js'
import { screenedPeerBand } from '../engine/peerBands.js'
import { assessMoatQuality } from '../engine/moatQuality.js'
import { moatGovernanceAdjustment } from '../engine/valuationAdjust.js'
import { adjustedIntrinsicValue } from '../engine/valuation.js'

// Strips rerating.js's own summary wrapper ("The market has repriced this
// to about X×, below/above its usual Y–Z× range — following <cause>.") back
// down to <cause>, repeatedly (bounded at 5 passes — real nesting is never
// more than a couple of accept-cycles deep) — a revision saved by
// FactInputModal's acceptRerating before it stored the underlying cause
// instead of this whole sentence would otherwise nest one call's own
// narration inside the next one's forever. Reading-side fix rather than a
// rewrite of stored data: this runs every time, so it's correct regardless
// of when the underlying revision was written.
function unwrapNestedRerating(reason) {
  if (!reason) return reason
  let current = reason
  for (let i = 0; i < 5; i++) {
    const m = /^The market has (?:paid about|repriced this to about) [\d.]+×.*?—\s*following\s+(.+?)\.?$/s.exec(current)
    if (!m) break
    current = m[1]
  }
  return current
}

/**
 * useEstimate — the live estimate, with your accepted revisions applied.
 *
 * This closes the loop the rest of the design assumed. Until now overrides were
 * function arguments, so a revision made today evaporated on reload: the app
 * could compute an estimate but never actually be corrected, which was the one
 * thing it existed to do.
 *
 * The current override for each lever is simply the most recent revision on it
 * that wasn't dismissed or deferred. Deriving it from the append-only log rather
 * than storing "current overrides" separately means the two can't disagree, and
 * the reasoning behind today's number is always one query away.
 */
/**
 * Cross-instance revision counter.
 *
 * useEstimate is called from more than one component (the dashboard line and the
 * valuation detail), and each call has its own useState. Without a shared signal,
 * committing a revision in one of them reloaded ONLY that copy: the detail screen
 * showed the new estimate while the dashboard kept the old number until a page
 * refresh made both re-read the database. Same data, two answers on screen.
 *
 * Every commit bumps this counter and every instance is subscribed, so they all
 * reload together.
 */
let revisionVersion = 0
const versionListeners = new Set()
function bumpRevisionVersion() {
  revisionVersion++
  for (const fn of versionListeners) fn()
}
function subscribeVersion(fn) {
  versionListeners.add(fn)
  return () => versionListeners.delete(fn)
}
const getVersion = () => revisionVersion

/**
 * Module-level risk-free / ERP state, shared by every useEstimate instance —
 * both are properties of the market, not of a ticker. Stored values only —
 * re-read whenever a value is saved (manual refresh, sync pull) or a refresh
 * fails (so its error note shows).
 */
let rfState = null
let erpState = null
let liveMarket = null
const rfListeners = new Set()
const erpListeners = new Set()

function subscribeRiskFree(fn) { rfListeners.add(fn); return () => rfListeners.delete(fn) }
function getRiskFreeSnapshot() { return rfState }
function subscribeErp(fn) { erpListeners.add(fn); return () => erpListeners.delete(fn) }
function getErpSnapshot() { return erpState }

function readLiveInputs(market) {
  liveMarket = market
  rfState = getRiskFreeRate({ market })
  erpState = getEquityRiskPremium({ market })
  for (const fn of rfListeners) fn()
  for (const fn of erpListeners) fn()
}
onLiveInputChange(() => { if (liveMarket) readLiveInputs(liveMarket) })

export function useEstimate(state, opts = {}) {
  const { recalc } = useApp()
  const [overrides, setOverrides] = useState({})
  const [peers, setPeers] = useState([])
  const [revisions, setRevisions] = useState([])
  const [stored, setStored] = useState(null)      // last frozen estimate, for scoring
  // Which justified form the user has chosen, if they've overridden the sector
  // default. Session-level: a preference about how to read a number, not data.
  const [form, setForm] = useState(null)
  // Risk-free rate for the justified multiple. Null until fetched, and null is a
  // valid outcome — Estimate 1 declines rather than falling back to a made-up
  // rate, since every justified multiple is sensitive to it.

  const version = useSyncExternalStore(subscribeVersion, getVersion, getVersion)

  const ticker = state?.ticker

  const reload = useCallback(async () => {
    if (!ticker) { setOverrides({}); setRevisions([]); return }

    // Declared outside the try so the growth-window lookup below can see it —
    // it was scoped to the block and referenced after, which throws.
    let rows = []
    try {
      rows = await listRevisions({ ticker })
      setRevisions(rows)
      setOverrides(activeOverrides(rows))
    } catch { setOverrides({}) }

    // The dated claim made earlier, so it can be checked against what the price
    // actually did.
    try { setStored(await currentEstimate(ticker)) } catch { setStored(null) }

    // `version` participates so a commit anywhere re-runs this everywhere.
  }, [ticker, version])

  useEffect(() => { reload() }, [reload])

  // Same candidate pool AppContext.jsx feeds valuation.js/marketExpectation.js
  // (NSE sectoral index constituents + this browser's own same-sector
  // analysis history — see peersClient.js), filtered down to what the user
  // has actually confirmed via PeerSelectModal. A candidate the user hasn't
  // reviewed yet has no business feeding App Target's peer-median P/E any
  // more than it feeds Fair Value's — the whole point of the opt-in review
  // step is that index/cache membership isn't itself proof of comparability.
  useEffect(() => {
    if (!ticker) return
    let dead = false
    // state.ticker (the `ticker` var above) is the raw, unresolved user
    // input — fetchSectorConstituents needs the exchange-suffixed symbol
    // (state.data.ticker, set by normalizeYahoo) to check NSE membership.
    const peerTicker = state?.data?.ticker || ticker
    fetchPeerCandidates({ ticker: peerTicker, meta: state?.data?.meta, sectorType: state?.sectorType }).then(list => {
      if (dead) return
      const confirmed = new Set(state?.data?.confirmedPeers || [])
      setPeers(list.filter(p => confirmed.has(p.symbol)))
    })
    return () => { dead = true }
  }, [ticker, state?.data?.meta, state?.sectorType, state?.data?.confirmedPeers])

  // Stock against its sector and the market — the reading that separates an
  // industry-wide de-rating from a company-specific one.
  const [relative, setRelative] = useState(null)
  useEffect(() => {
    if (!ticker || !state?.data?.priceHistory?.length) return
    let dead = false
    relativePerformance({
      priceHistory: state.data.priceHistory,
      meta: state.data.meta, sectorType: state.sectorType,
    }).then(r => { if (!dead) setRelative(r) }).catch(() => {})
    return () => { dead = true }
  }, [ticker, state?.data?.priceHistory, state?.sectorType])

  // One rate for the whole app, shared across every hook instance.
  //
  // useEstimate is mounted by five components, and each previously ran its own
  // effect — five requests a minute for a number that moves a few basis points
  // a month. The rate is also market-wide, so per-ticker fetching was wrong in
  // principle as well as wasteful: it only depends on whether the market is
  // Indian or US.
  const market = state?.data?.currency === 'INR' ? 'IN' : 'US'
  const riskFreeShared = useSyncExternalStore(subscribeRiskFree, getRiskFreeSnapshot, getRiskFreeSnapshot)
  const erpShared = useSyncExternalStore(subscribeErp, getErpSnapshot, getErpSnapshot)

  useEffect(() => { readLiveInputs(market); autoRefreshRiskFree({ market }) }, [market])

  // Click-only. Refetches whichever of rate / ERP is missing or stale (the rate
  // alone if neither is), so one button covers both without spending a call on
  // a value that's fine.
  const refreshRate = useCallback(async () => {
    const userKey = opts?.userKey || getAiKey()
    const rf = getRiskFreeRate({ market }), erp = getEquityRiskPremium({ market })
    const needRf = rf.rate == null || rf.stale, needErp = erp.erp == null || erp.stale
    await Promise.all([
      (needRf || !needErp) && refreshRiskFreeRate({ market, userKey }),
      needErp && refreshEquityRiskPremium({ market, userKey }),
    ])
  }, [market, opts?.userKey])

  const peerBand = peerBandFrom(peers, financialsFromRatioResult(state?.ratioResult))
  // Lenders are valued on book: the peer-weight slider blends toward the
  // confirmed peers' P/B (buildLenderEstimate).
  const pbPeerBand = screenedPeerBand({ peers, metric: 'pb', targetFin: financialsFromRatioResult(state?.ratioResult), eligibilityMetric: 'pb' })

  // Every function called below this point — assessFromQuarterly,
  // buildJustifiedEstimate/averagePayoutPct, buildEstimate, forwardPeBand,
  // detectRerating — now resolves the reported/normalized toggle itself,
  // internally, given the ticker's own raw stored history plus a `basis`
  // option (see estimate.js's resolveHistoryBasis, targetMultiple.js's
  // yearlyObservations, justifiedMultiple.js's averagePayoutPct,
  // quarterlyBridge.js's assessFromQuarterly, rerating.js's detectRerating).
  // This used to be done by hand, once, right here, building a pre-corrected
  // copy every one of those functions then trusted blindly — duplicated
  // again in PositionsPanel.jsx, and silently wrong for anything that ever
  // forgot the step. Just the raw tables now.
  const rawIncomeHistory = state?.data?.reportedIncomeHistory || []
  const rawBalanceHistory = state?.data?.balanceHistory || []
  const basis = state?.data?.basis

  // Quarterly results → guidance verdict. Both halves of this were built and
  // never joined: rows sat in `quarterlyData` and nothing read them, so a
  // company could miss guidance three quarters running with no bar moving.
  const guidanceAssessment = assessFromQuarterly(quarterlyRowsFor(state?.data, state?.quarterlyData), {
    guidance: state?.guidance,
    modelGrowth: guidedGrowthOf(state) ?? cagrOf(state),
    incomeHistory: rawIncomeHistory,
    basis,
  })

  // ESTIMATE 1 — what the fundamentals justify. Independent of price history,
  // so it stands where the market-based one can't.
  const justifiedOpts = {
    sectorType: state?.sectorType,
    form,
    // riskFreeShared, not riskFree — the per-hook state was replaced by shared
    // module state and this reference was left behind, so Estimate 1 received
    // null for the rate and reported a missing key even when one was set.
    riskFreeRate: opts?.riskFreeRate ?? riskFreeShared?.rate ?? null,
    equityRiskPremium: opts?.equityRiskPremium ?? erpShared?.erp ?? null,
    // assumptions.beta first — this app's own regression (AppContext's
    // SET_LIVE_BETA), the same override slot DCF/Market Expectation already
    // read. Falls back to Yahoo's reported figure only when that regression
    // hasn't resolved or lacked enough overlapping history.
    beta: state?.assumptions?.beta ?? state?.data?.meta?.beta ?? state?.technicals?.beta ?? null,
    betaMeta: state?.computedBeta ?? null,
    incomeHistory: rawIncomeHistory,
    balanceHistory: rawBalanceHistory,
    cashflowHistory: state?.data?.cashflowHistory || [],
    quarterlyHistory: state?.data?.quarterlyHistory || [],
    basis,
  }
  const justified = state?.ratioResult ? buildJustifiedEstimate(state.ratioResult, justifiedOpts) : null

  // The same two valuations with Moat & Quality applied (valuationAdjust.js) —
  // shown beside the originals, never replacing them: the moat sets how long
  // returns stay above the cost of equity, governance concerns add a premium
  // to it. The market-based estimate is left as is: what the market pays
  // already reflects its own view of both.
  const mq = state?.ratioResult ? assessMoatQuality(state.data, state.ratioResult, {
    holdings: state.holdingsData || null, arData: state.arData || null, sectorType: state.sectorType || null,
    costOfCapital: state.valuation?.assumptions?.wacc != null ? state.valuation.assumptions.wacc * 100 : null,
  }) : null
  const adj = moatGovernanceAdjustment(mq)
  const adjusted = adj ? {
    adj,
    justified: buildJustifiedEstimate(state.ratioResult, { ...justifiedOpts, kePremium: adj.kePremium, advantageYears: adj.advantageYears }),
    dcf: adjustedIntrinsicValue(state.data, state.ratioResult, state.valuation, state.assumptions || {}, adj),
  } : null

  // ESTIMATE 2 — what the market has been paying.
  const estimate = state?.ratioResult ? buildEstimate(state.ratioResult, {
    sectorType: state.sectorType,
    guidedGrowth: guidedGrowthOf(state),
    guidedMargin: guidedMarginOf(state),
    guidanceFiscalYear: state.guidance?.revenueGuidance?.fiscalYear || null,
    guidanceExpired: ['resolved', 'withdrawn'].includes(state.guidance?.revenueGuidance?.status),
    // No growthWindowYears here — resolveGrowthBasis (estimate.js) reads
    // ratioResult.ratios.revCagr directly, which is already computed from
    // the shared, global growth window (AppContext's growthWindowYears via
    // calcRatios) the main slider drives. A second, hook-local copy of the
    // window used to be threaded through here, but nothing downstream ever
    // read it, and being per-component useState it couldn't have reached
    // this instance from the slider's instance anyway.
    growthOverride:   overrides.growth   ?? null,
    // Where the override came from. "Your revision" was shown even for a change
    // the app applied automatically from a news item, which reads as though the
    // user had typed it.
    overrideLabel: overrideSourceLabel(revisions, 'growth'),
    growthOverrideTrigger: overrideTrigger(revisions, 'growth'),
    marginOverride:   overrides.margin   ?? null,
    multipleOverride: overrides.multiple ?? null,
    multipleMetric: overrideMetric(revisions),
    priceHistory:   state.data?.priceHistory   || [],
    incomeHistory:  rawIncomeHistory,
    balanceHistory: rawBalanceHistory,
    quarterlyHistory: state.data?.quarterlyHistory || [],
    basis,
    peerBand,
    // 0-1, how much peerBand pulls the own-history fitted multiple — a
    // per-ticker judgment call the user sets via PeerWeightSlider, not
    // something the engine infers. Defaults to 0 (peers have no effect),
    // persisted the same way growthWindowYears/confirmedPeers are.
    peerWeight: state.data?.peerWeight ?? 0,
    pbPeerBand,
  }) : null

  // Re-rating check runs against the same band AND THE SAME METRIC the
  // estimate itself uses — this comment always said so, but the code below
  // it didn't actually do it: it built a P/E band unconditionally, even for
  // a lender/insurer whose own estimate (buildLenderEstimate) is entirely
  // P/B-based. That produced a re-rating flag answering a question about a
  // ratio the ticker's own valuation doesn't use at all — a P/E "de-rating"
  // shown directly beside a P/B-based target range, with nothing on screen
  // explaining they're different numbers. estimate.model (set by each of
  // estimate.js's sector-specific builders) is what actually determines the
  // ratio here, not sectorType directly, since it reflects what the
  // estimate ACTUALLY resolved to (a lender-sector ticker whose own
  // buildLenderEstimate failed still falls through to the plain P/E chain).
  const rrModel = estimate?.model
  let band = null, reratingMetric = 'pe'
  let reratingUnsupportedReason = null
  if (rrModel === 'ev-ebitda' || rrModel === 'ev-sales') {
    reratingMetric = rrModel
    const evRaw = evMultipleBand(state?.data?.priceHistory || [], rawIncomeHistory, state?.data?.balanceHistory || [],
      { metric: rrModel, normBasis: basis, currentYearGrowth: estimate?.growth ?? null })
    band = evRaw || null
    if (!band) reratingUnsupportedReason = 'Not enough matched price/financial history to measure an EV band for this company.'
  } else if (rrModel === 'lender') {
    reratingMetric = 'pb'
    const pbRaw = pbBand(state?.data?.priceHistory || [], state?.data?.balanceHistory || [], rawIncomeHistory, { regime: false, currentYearGrowth: estimate?.growth ?? null })
    band = pbRaw || null
  } else {
    const bandRaw = forwardPeBand(state?.data?.priceHistory || [], rawIncomeHistory, { normBasis: basis })
    // forwardPeBand now returns a diagnostic object when it can't build a band;
    // treating that as a band would compare a multiple against undefined edges.
    band = bandRaw?.insufficient ? null : bandRaw
  }
  // Does anything explain the current deviation? A revision applied in the last
  // couple of months, or a quarterly verdict, is a cause — and a cause makes the
  // waiting period pointless, because it's the confirmation the wait was
  // substituting for.
  const RECENT_MS = 75 * 86400000
  const recentRevision = revisions.find(r =>
    r.disposition === 'revised' && (Date.now() - r.createdAt) < RECENT_MS)
  const cause = recentRevision
    ? { type: recentRevision.trigger || 'revision',
        // unwrapNestedRerating strips FactInputModal's own former bug (now
        // fixed at the write side too — see acceptRerating's comment) where
        // accepting a re-rating proposal stored the full generated summary
        // ("The market has repriced this to about X×... following <cause>")
        // as the revision's reason instead of just <cause>. A revision
        // written before that fix still has the nested text sitting in
        // IndexedDB; this un-nests it on read (bounded, handles more than
        // one level of accidental nesting) rather than requiring a
        // destructive rewrite of stored data to fix a display artifact.
        label: unwrapNestedRerating(recentRevision.reason) || 'a revision you applied',
        at: recentRevision.createdAt,
        // The revision's own sourceItem (title/url/date) is captured and
        // saved when a news fact is applied (ValuationPanel.jsx's
        // applyItem/FactInputModal) — carried through here so a re-rating
        // explained by that revision can actually be verified, not just
        // asserted. Previously dropped at exactly this step: the headline
        // text made it into the flag, the URL that would let a user check
        // it did not.
        sourceItem: recentRevision.sourceItem || null }
    : (guidanceAssessment?.verdict === 'miss' || guidanceAssessment?.verdict === 'beat')
    ? { type: 'results',
        label: `results that ${guidanceAssessment.verdict === 'beat' ? 'beat' : 'missed'} the plan`,
        at: Date.now() }
    : null

  // Weighted-average share count the company itself used for its latest
  // EPS — profit ÷ EPS, same derivation resolveDilution/buildLenderEstimate
  // already use elsewhere, since normalize.js stores no per-year share
  // count field directly.
  const rr = state?.ratioResult
  const shares = (rr?.netProfit > 0 && rr?.eps > 0) ? rr.netProfit / rr.eps : (rr?.shares || null)

  // detectRerating's own doc comment covers what currentEps is overloaded to
  // mean per metric — read here the SAME way each estimate builder itself
  // reads the equivalent figure, so the "current" reading and the estimate
  // it's being compared against are never built from two different numbers.
  const reratingCurrentValue =
    reratingMetric === 'pb' ? (rr?.ratios?.bookPerShare?.value ?? rr?.bookPerShare ?? null)
    : reratingMetric === 'ev-ebitda' ? (rr?.ebitda ?? null)
    : reratingMetric === 'ev-sales' ? (rr?.revenue ?? null)
    : rr?.eps

  // Current net debt (EV − market cap, both already computed and stored on
  // every ratioResult by ratios.js) — only meaningful for the EV metrics,
  // where price alone isn't the per-share fundamental it is for P/E/P/B and
  // has to be converted into an enterprise value first.
  const reratingNetDebt = (rr?.ev != null && rr?.marketCap != null) ? rr.ev - rr.marketCap : null

  const reratingRaw = reratingUnsupportedReason
    ? { detected: false, reason: reratingUnsupportedReason }
    : (!overrides.multiple && band)
    ? detectRerating(state?.data?.priceHistory || [], rawIncomeHistory, band,
        // growth passed so the current reading is put on the same FORWARD basis
        // as the band; without it the comparison is trailing-vs-forward.
        // currentEps comes straight from ratioResult, already basis-resolved,
        // so it takes precedence over detectRerating's own fallback anyway —
        // basis is still passed for when that fallback is what actually runs.
        // quarterlyHistory/shares let detectRerating prefer a mid-year
        // quarterly run-rate over that same stale-annual currentEps/latestEps
        // fallback chain, same reasoning as justifiedMultiple.js's
        // determineROEStart for ROE — applies to 'pe' and both EV metrics;
        // a book-value equivalent doesn't apply the same way (see
        // detectRerating's own comment).
        { peerBand, currentEps: reratingCurrentValue, growth: estimate?.growth ?? null,
          quarterlyHistory: state?.data?.quarterlyHistory || [], shares, netDebt: reratingNetDebt,
          relative, cause, basis, metric: reratingMetric })
    : { detected: false, reason: overrides.multiple ? 'You have already set a multiple' : 'No band yet' }

  // When the App Target already prices on its recent multiples (the market
  // repriced it), a re-rating to a multiple inside that range adds nothing and
  // isn't shown — unless something explains it (results, guidance, a news item
  // or document), which stays visible. Any other is shown with the range the
  // App Target is using, so adopting it is a choice made knowing that.
  const inUse = estimate?.regime && estimate?.multiples
  const proposal = reratingRaw?.proposal?.multiple
  const rerating = !(reratingRaw?.detected && inUse) ? reratingRaw
    : (!reratingRaw.cause && proposal >= estimate.multiples.low && proposal <= estimate.multiples.high)
    ? { detected: false, reason: `Already reflected: the App Target uses ${estimate.multiples.low}–${estimate.multiples.high}× from its last 12 months` }
    : { ...reratingRaw, inUse: { low: estimate.multiples.low, high: estimate.multiples.high } }

  // How the last frozen estimate has fared. 'in-range' / 'above' / 'below',
  // plus whether its horizon has run out.
  // Standing check against the price, fair value and consensus. Every failure
  // so far was a model-choice error that was obvious once the number sat beside
  // the other two — this makes that comparison automatic rather than dependent
  // on someone noticing.
  const sanity = sanityCheck(estimate, {
    price: state?.ratioResult?.price,
    // The real Fair Value headline (primaryModel's own value), not
    // rangeLow/rangeHigh's midpoint — those are the min/max across every
    // extrinsic model (how much the models disagree), not a range around
    // Fair Value, and averaging them produced a number that didn't match
    // what's actually shown as Fair Value anywhere else on the page.
    fairValue: state?.valuation?.fairValue > 0 ? state.valuation.fairValue : null,
    analystTarget: state?.analystTarget || null,
  })

  const score = (stored?.estimate && state?.ratioResult?.price)
    ? scoreEstimate(stored.estimate, state.ratioResult.price) : null

  // Mechanical revision proposal from reported results — a fact, so it can
  // propose a NUMBER rather than asking for one. Still one tap, never silent.
  // A revenue run-rate against the estimate's growth — only where that growth
  // IS revenue growth. A lender's is book growth (ROE × retention), which its
  // model already takes from the current year's profit run-rate.
  const quarterlySuggestion = (!overrides.growth && guidanceAssessment && estimate?.model !== 'lender')
    ? growthDriftSuggestion(guidanceAssessment, estimate?.growth ?? null) : null

  // Items already applied, dismissed or deferred — so a handled headline doesn't
  // resurface on the next poll.
  const handledKeys = new Set(revisions.map(r => r.sourceKey).filter(Boolean))

  /**
   * Record a revision and re-apply. `disposition` is 'revised' | 'dismissed' |
   * 'deferred' | 'cleared' — 'cleared' explicitly stops overriding a lever
   * (see activeOverrides above) rather than restoring a specific prior value.
   *
   * A growth revision — from any source (quarterly drift, a news fact, a
   * manually-resolved conflict) — used to only reach App Target's own growth
   * ladder via the revision log below. DCF's near-term window
   * (nearTermGrowth/nearTermYears) stayed completely unaware a revision ever
   * happened, even though it's the exact mechanism built for this. Every
   * source that produces a growth revision funnels through this ONE
   * function, so the fix lives here once rather than needing to be repeated
   * at each call site (auto-apply, manual tap, and conflict-resolution all
   * already call this same commit()).
   *
   * `entry.years` is the duration THIS fact/signal itself supports (a
   * contract's delivery period, a capacity ramp) — never assumed beyond what
   * was actually stated. Clearing resets nearTermGrowth to null (DCF's own
   * "no near-term window" state, see valuation.js) rather than replaying
   * whatever value preceded the override — the same reasoning as
   * activeOverrides not falling back to an earlier stored number.
   * Dismiss/defer use a different disposition and never reach either branch.
   */
  const commit = useCallback(async (entry) => {
    if (!ticker) return null
    const rec = await appendRevision({ ...entry, ticker })
    queuePush(`revisions:${rec.id}`, rec)
    await reload()
    bumpRevisionVersion()      // every other instance reloads too

    if (entry.lever === 'growth' && entry.disposition === 'revised' && entry.newValue != null) {
      // No duration stated by the source itself -> the minimum (1 year), same
      // "unspecified means assume the least, not the most" rule applied
      // everywhere else this session — a longer window only ever appears
      // when something explicitly says so.
      const years = (entry.years > 0) ? entry.years : 1
      recalc({ nearTermGrowth: entry.newValue, nearTermYears: years }, {})
    } else if (entry.lever === 'growth' && entry.disposition === 'cleared') {
      recalc({ nearTermGrowth: null, nearTermYears: 0 }, {})
    }

    return rec
  }, [ticker, reload, recalc])

  /** Freeze the current estimate as a dated claim. */
  const freeze = useCallback(async (trigger = 'manual') => {
    if (!ticker || !estimate?.ok) return null
    return saveEstimate(ticker, estimate, { trigger })
  }, [ticker, estimate])

  // Levers with an unresolved deferred item still hanging over them. A bar reads
  // this to show "under review" and clears only when every open item on that
  // lever has a disposition.
  const deferredLevers = [...new Set(
    revisions.filter(r => r.disposition === 'deferred' && r.lever).map(r => r.lever))]

  return {
    estimate, overrides, revisions, peers, peerBand, pbPeerBand, rerating,
    guidanceAssessment, quarterlySuggestion, score, stored, relative, sanity,
    justified, adjusted, form, setForm,
    riskFree: riskFreeShared, refreshRate, erp: erpShared,
    handledKeys, deferredLevers,
    commit, freeze, reload,
  }
}

/**
 * Latest applied revision per lever. Dismissed and deferred rows are skipped for
 * VALUE purposes but stay in the log — a deferred item still holds its bar open,
 * and a dismissal is itself worth keeping ("someone looked and judged it
 * immaterial" is different from "nobody looked").
 *
 * Both functions below stop at the first 'cleared' row for a lever rather
 * than skipping past it to an older 'revised' one. Not stopping there was a
 * real bug: it meant "clear this override" could silently resurrect
 * whatever number preceded it instead of landing on "no override" — and the
 * numbers involved are exactly the ones being cleared because they were
 * already wrong (a stale or duplicate-applied news figure), so falling back
 * to an even older one from the same source is no improvement.
 */
/** How an applied override should be described, from the log entry that set it. */
export function overrideSourceLabel(revisions = [], lever = 'growth') {
  const r = [...revisions]
    .filter(x => x.lever === lever && (x.disposition === 'revised' || x.disposition === 'cleared'))
    .sort((a, b) => b.createdAt - a.createdAt)[0]
  if (!r || r.disposition === 'cleared') return null
  switch (r.trigger) {
    case 'news-auto':      return 'applied automatically from news'
    case 'quarterly-auto': return 'applied automatically from results'
    case 'news':           return 'from a news item you applied'
    case 'quarterly':      return 'from quarterly results'
    case 'rerating':       return 'from a re-rating you accepted'
    default:               return 'set by you'
  }
}

/** The kind of multiple (pb, pe, ev-ebitda, ev-sales) the standing multiple override is, or null. */
export function overrideMetric(revisions = []) {
  const r = [...revisions].filter(x => x.lever === 'multiple' && (x.disposition === 'revised' || x.disposition === 'cleared'))
    .sort((a, b) => b.createdAt - a.createdAt)[0]
  return r?.disposition === 'revised' ? (r.metric || null) : null
}

/** What set the standing override for a lever ('quarterly-auto', 'news', 'manual'…), or null. */
export function overrideTrigger(revisions = [], lever = 'growth') {
  const r = [...revisions]
    .filter(x => x.lever === lever && (x.disposition === 'revised' || x.disposition === 'cleared'))
    .sort((a, b) => b.createdAt - a.createdAt)[0]
  return !r || r.disposition === 'cleared' ? null : (r.trigger || 'manual')
}

export function activeOverrides(revisions = []) {
  const out = {}
  const decided = new Set()
  const sorted = [...revisions].sort((a, b) => b.createdAt - a.createdAt)
  for (const r of sorted) {
    if (!r.lever || decided.has(r.lever)) continue
    if (r.disposition === 'cleared') {
      decided.add(r.lever)   // explicit "use the real default" — stop here
    } else if (r.disposition === 'revised') {
      if (r.newValue != null && isFinite(r.newValue)) {
        out[r.lever] = r.newValue
        decided.add(r.lever)
      }
      // A 'revised' row with no usable value shouldn't occur; if it does,
      // keep looking backward rather than treating the lever as settled.
    }
  }
  return out
}

function guidedGrowthOf(state) {
  const g = state?.guidance?.revenueGuidance
  if (g && g.status !== 'resolved' && g.status !== 'withdrawn' && g.unit === 'growthPct' && g.value != null) return g.value / 100
  const n = state?.assumptions?.nearTermGrowth
  return (n != null && isFinite(n)) ? n : null
}

/** Trailing growth, for the model-basis comparison when nobody has guided. */
function cagrOf(state) {
  const r = state?.ratioResult?.ratios || {}
  const pct = r.revCagr?.value
  return pct != null && isFinite(pct) ? pct / 100 : null
}

function guidedMarginOf(state) {
  const m = state?.guidance?.marginGuidance
  if (m && m.status !== 'resolved' && m.status !== 'withdrawn' && m.value != null) return m.value / 100
  return null
}

/**
 * src/engine/rerating.js — has the market permanently changed what it will pay?
 *
 * This is the failure mode the estimate can't see on its own. Growth and margin
 * changes eventually show up in reported numbers; a re-rating never does. The
 * observed multiple band keeps describing the old regime, so the estimate goes
 * on calling a stock cheap while it de-rates — the range says "cheap" all the
 * way down and is technically correct about a world that stopped existing.
 *
 * Two measurable readings, neither of which is a judgment call:
 *
 *   SUSTAINED DEVIATION — the market has traded outside the historical band for
 *   long enough that "temporary" stops being a reasonable description.
 *
 *   PEER-RELATIVE — did the whole sector re-rate, or just this company? Those
 *   have different odds of reverting, and only peers can tell them apart.
 *
 * What deliberately isn't automated is the first few weeks. Nothing distinguishes
 * a panic from a permanent repricing in real time, so the detector stays quiet
 * until a deviation has persisted, and always reports how long it has held so
 * the user is accepting a measured fact rather than a hunch.
 */

const round = (v, d = 1) => (v == null || !isFinite(v) ? null : +v.toFixed(d))
import { peerBand, screenedPeerBand } from './peerBands.js'
import { activeValue } from './dataQuality.js'
import { extrapolatedCurrentYearMetric } from './formulas.js'

const DAY = 86400000

// How long a deviation must persist before it counts as a re-rating — but ONLY
// when nothing explains it. Time is a substitute for evidence: with no visible
// cause, duration is the only way to tell a bad month from a permanent change.
// Where a cause exists — a result, a policy change, a news item the user has
// acted on — the cause IS the evidence and waiting is just delay. See
// `opts.cause` below.
const MIN_MONTHS_UNEXPLAINED = 3
// How far outside the band counts as "outside" at all — a multiple grazing the
// edge of its own historical range is unremarkable.
const MIN_DEVIATION = 0.08

/**
 * @param priceHistory  daily closes
 * @param incomeHistory annual rows (for forward EPS by year)
 * @param band          { low, median, high } — from forwardPeBand for
 *                       metric:'pe' (the default), pbBand for metric:'pb',
 *                       or evMultipleBand for metric:'ev-ebitda'/'ev-sales'.
 *                       Whichever it is, it must be built on the SAME
 *                       metric as `band` and `opts.currentEps` — see
 *                       opts.metric below.
 * @param peerBand      { median, ... } optional
 * @param opts.metric   'pe' (default), 'pb', 'ev-ebitda', or 'ev-sales' —
 *                       which ratio this check is actually run on.
 *                       Introduced because App Target itself doesn't
 *                       always use P/E: a lender/insurer's own estimate
 *                       (buildLenderEstimate) is P/B-based, a capital-
 *                       intensive/cyclical one can be EV/EBITDA-based, and
 *                       a pre-profit one EV/Sales-based — running this
 *                       check on P/E regardless produced a re-rating flag
 *                       answering a question about a ratio the ticker's
 *                       own valuation doesn't even use.
 *                       For 'pb', opts.currentEps means "current book
 *                       value per share" and opts.growth means "book
 *                       growth" (ROE × retention).
 *                       For 'ev-ebitda'/'ev-sales', opts.currentEps means
 *                       "current EBITDA" or "current revenue" (a whole-
 *                       company AGGREGATE, not per-share — both of these
 *                       divide an enterprise value by a whole-company
 *                       fundamental), opts.growth is the forward growth
 *                       rate for that fundamental, opts.shares converts
 *                       price into market cap, and opts.netDebt completes
 *                       the enterprise-value numerator (treated as one
 *                       roughly-current snapshot, not a daily series — a
 *                       balance-sheet figure, same simplification pbBand/
 *                       evMultipleBand already make for the historical
 *                       band itself).
 *                       The quarterly-extrapolation preference below
 *                       applies to 'pe' (net profit) and both EV metrics
 *                       (EBITDA or revenue) — book value has no equivalent
 *                       "extrapolate from partial quarters" concept the
 *                       same way an income-statement line does (it
 *                       compounds via retained earnings across a full
 *                       year, not a run-rate), so 'pb' always uses
 *                       opts.currentEps as given.
 */
export function detectRerating(priceHistory = [], incomeHistory = [], band = null, opts = {}) {
  // Default params only cover `undefined` — a caller passing an explicit
  // `null` (a realistic shape for unset state in this app) would bypass them.
  priceHistory = priceHistory || []
  incomeHistory = incomeHistory || []
  const { peerBand = null, currentEps = null, monthsWindow = 6, basis,
          quarterlyHistory = [], shares = null, metric = 'pe', netDebt = null } = opts
  if (!band?.median || !(band.median > 0)) {
    return { detected: false, reason: 'No historical multiple band to compare against' }
  }
  const isEv = metric === 'ev-ebitda' || metric === 'ev-sales'
  const fundamentalName = metric === 'pb' ? 'book value' : metric === 'ev-sales' ? 'revenue' : metric === 'ev-ebitda' ? 'EBITDA' : 'EPS'

  // The band this is compared against is a FORWARD one (price over NEXT year's
  // fundamental), so the current reading has to be forward too. Measuring
  // today's price against today's figure produces a trailing multiple, and
  // the gap between trailing and forward is roughly the growth rate — so a
  // growing company would read as permanently "re-rated upward" and the
  // detector would fire on arithmetic rather than on anything the market did.
  // Bands are point-in-time trailing (pointInTime.js): today's multiple is
  // then today's price over the latest PUBLISHED figure — no run-rate, no
  // growth step, the same basis as every day in the band.
  const trailingBand = band.basis === 'trailing'
  let trailingValue = currentEps
  let trailingValueSource = currentEps != null ? 'current' : 'latest annual'
  if (metric === 'pe') {
    trailingValue = currentEps ?? latestEps(incomeHistory, basis)
    if (shares > 0 && !trailingBand) {
      const extrap = extrapolatedCurrentYearMetric({ quarterlyHistory, basis, metric: 'netProfit' })
      if (extrap) { trailingValue = extrap.value / shares; trailingValueSource = extrap.source }
    }
  } else if (isEv && !trailingBand) {
    const qMetric = metric === 'ev-sales' ? 'revenue' : 'ebitda'
    const extrap = extrapolatedCurrentYearMetric({ quarterlyHistory, basis, metric: qMetric })
    if (extrap) { trailingValue = extrap.value; trailingValueSource = extrap.source }
  }
  if (!(trailingValue > 0)) return { detected: false, reason: `No ${fundamentalName} to measure the current multiple` }
  if (isEv && !(shares > 0)) return { detected: false, reason: 'No share count to convert price into enterprise value' }
  const g = trailingBand ? 0 : opts.growth
  if (g == null || !isFinite(g)) {
    // Without a growth rate the two aren't comparable at all; saying so beats
    // reporting a re-rating that is really just the growth gap.
    return { detected: false, reason: 'No growth rate available to compare like with like' }
  }
  // Structural floor, not a plausibility judgment: 1+g must stay positive for
  // the forward fundamental — and so a multiple off it — to mean anything at
  // all. Below this the math is undefined, not merely unusual. An unusual-
  // but-computable g (a real -40% collapse, a real +80% recovery) is used
  // as-is and flagged below, not hidden — a measured number beats a guess
  // about whether it's trustworthy.
  if (!(g > -1)) {
    return { detected: false, reason: `Growth rate (${round(g * 100, 0)}%) makes forward ${fundamentalName} non-positive — can't compute a multiple from it` }
  }
  // Flagged, not gated: this is real, measured data even when it sits well
  // outside a typical range — the caller decides whether to trust it, the
  // detector doesn't decide for them by hiding the reading.
  const growthUnusual = g > 0.6 || g < -0.3
  const forwardValue = trailingValue * (1 + g)

  const cutoff = Date.now() - monthsWindow * 30 * DAY
  const recent = (priceHistory || [])
    .filter(p => p?.date && p.close > 0 && Date.parse(p.date) >= cutoff)
    .map(p => ({
      t: Date.parse(p.date),
      // isEv: today's enterprise value (price × shares + net debt) over the
      // forward fundamental, instead of a plain per-share ratio — the one
      // real formula difference EV-based metrics need; everything else in
      // this function (the band comparison, duration check, cause,
      // summary) is already written generically enough to not care which
      // ratio produced this number.
      pe: isEv ? (p.close * shares + (netDebt ?? 0)) / forwardValue : p.close / forwardValue,
    }))
    .filter(p => isFinite(p.t) && p.pe > 0)
    .sort((a, b) => a.t - b.t)

  if (recent.length === 0) {
    return { detected: false, reason: 'Not enough recent prices to judge a re-rating' }
  }
  // A median is the most sample-efficient statistic there is — real even from
  // a thin window — so it's computed and disclosed as thin rather than the
  // reading being withheld below some invented day-count.
  const thinReading = recent.length < 30

  const median = q(recent.map(r => r.pe), 0.5)
  const below = median < band.low
  const above = median > band.high
  if (!below && !above) {
    return { detected: false, current: round(median), band, thin: thinReading,
             reason: 'Trading within its usual multiple range' }
  }

  const edge = below ? band.low : band.high
  const deviation = (median - edge) / edge
  if (Math.abs(deviation) < MIN_DEVIATION) {
    return { detected: false, current: round(median), band, thin: thinReading, reason: 'Only marginally outside its range' }
  }

  // How long has it stayed on this side? Walk back to the last close that was
  // inside the band — that's when the regime changed.
  let sinceMs = null
  for (let i = recent.length - 1; i >= 0; i--) {
    const inside = recent[i].pe >= band.low && recent[i].pe <= band.high
    if (inside) { sinceMs = recent[i].t; break }
  }
  const heldDays = sinceMs ? Math.round((Date.now() - sinceMs) / DAY)
                           : Math.round((Date.now() - recent[0].t) / DAY)
  const heldMonths = heldDays / 30

  // A known cause removes the waiting period entirely. Requiring 90 days after a
  // regulator restricts a business line, or after results reset what the company
  // earns, is waiting for confirmation of something already confirmed.
  // A cause explains the move only if the multiple was still inside its range
  // shortly before it (60 days: results and news reach the app after the
  // event). One that left the range months before the cause didn't move on it.
  const causeGraceMs = 60 * DAY
  const cause = opts.cause && (opts.cause.at == null || (sinceMs != null && sinceMs >= opts.cause.at - causeGraceMs))
    ? opts.cause : null
  if (!cause && heldMonths < MIN_MONTHS_UNEXPLAINED) {
    return { detected: false, current: round(median), band, heldDays, thin: thinReading,
             reason: `Outside its range for ${Math.round(heldDays)} days with nothing explaining it — ` +
                     `too soon to tell a drawdown from a re-rating` }
  }

  // Sector index. Peers give a snapshot of what comparable companies trade at;
  // the index says whether the whole sector actually MOVED. A stock that
  // de-rated alongside its industry is in a different situation from one that
  // de-rated alone, and only the index distinguishes them.
  let sectorContext = null
  if (opts.relative?.sectorPct != null) {
    const { sectorPct, marketPct, vsSector, sectorName } = opts.relative
    const sectorFell = sectorPct <= -5
    sectorContext = {
      sectorName, sectorPct, marketPct, vsSector,
      sectorWide: below ? sectorFell : sectorPct >= 5,
      label: below
        ? (sectorFell
            ? `${sectorName || 'The sector'} is down ${Math.abs(round(sectorPct))}% too — this looks industry-wide`
            : `${sectorName || 'The sector'} is ${sectorPct >= 0 ? 'up' : 'down'} ${Math.abs(round(sectorPct))}% — the de-rating is specific to this company`)
        : `${sectorName || 'The sector'} is ${sectorPct >= 0 ? 'up' : 'down'} ${Math.abs(round(sectorPct))}% over the same period`,
    }
  }

  // Peer context. A sector-wide move is more likely to persist; a lone one is
  // more likely to mean-revert. The detector reports which, and doesn't pretend
  // to know the odds beyond that.
  let peerContext = null
  if (peerBand?.median > 0) {
    const vsPeers = (median - peerBand.median) / peerBand.median
    peerContext = {
      peerMedian: round(peerBand.median),
      vsPeersPct: round(vsPeers * 100),
      sectorWide: Math.abs(vsPeers) < 0.15,
      label: Math.abs(vsPeers) < 0.15
        ? 'Peers are on similar multiples — this looks sector-wide'
        : vsPeers < 0
        ? 'Peers trade higher — this is specific to this company'
        : 'Peers trade lower — this company is the outlier on the upside',
    }
  }

  return {
    detected: true,
    direction: below ? 'de-rated' : 're-rated up',
    current: round(median),
    band,
    deviationPct: round(deviation * 100),
    heldDays, heldMonths: round(heldMonths, 0),
    cause,
    peerContext, sectorContext,
    // The growth rate this reading's forward fundamental is built on —
    // always shown, not just when it's unusual, so the basis for "current"
    // is never a black box. growthUnusual flags rather than hides an
    // extreme-but-real reading.
    growthUsedPct: round(g * 100, 0),
    growthUnusual,
    // Same disclosure for the trailing side of the same ratio — whether
    // "current" reflects a mid-year quarterly run-rate or fell back to the
    // latest annual figure, same as justifiedMultiple.js's roeStartSource.
    trailingValueSource,
    metric,
    thin: thinReading,
    proposal: {
      multiple: round(median, 1),
      label: `Adopt ${round(median, 1)}× as the base multiple`,
    },
    summary: (cause
      ? `The market has repriced this to about ${round(median, 1)}×, ${below ? 'below' : 'above'} its usual ` +
        `${band.low}–${band.high}× range — following ${cause.label}.`
      : `The market has paid about ${round(median, 1)}× for ${Math.round(heldMonths)} months, ` +
        `${below ? 'below' : 'above'} the ${band.low}–${band.high}× range this stock used to trade in.`)
      + (growthUnusual ? ` (based on a ${round(g * 100, 0)}% growth rate, well outside a typical range — check this before acting on it.)` : '')
      + (thinReading ? ` (based on only ${recent.length} recent trading days, a thinner sample than usual.)` : ''),
  }
}

/**
 * Median peer multiple, for the second anchor. Thin wrapper over the shared
 * peerBand() (src/engine/peerBands.js) — preserves this exact original
 * per-peer forward-then-trailing fallback (each peer individually uses its
 * OWN forward P/E if it has one, else its trailing P/E), a different, equally
 * valid strategy from valuation.js's separate-pass approach ("try every
 * peer's forward P/E as one pool first, only fall back to trailing P/E as a
 * second pool if that doesn't yield enough"). Unchanged signature, unchanged
 * behavior, zero callers touched.
 */
export function peerBandFrom(peers = [], targetFin = null) {
  const withFallback = (peers || []).map(p => ({ ...p, pe: p.forwardPe ?? p.pe }))
  // Screened when the caller has the target's own financials to screen
  // against — estimate.js's whole multiple ladder ultimately reads this
  // (App Target's peer fallback rungs), which previously used every
  // confirmed peer at full, unweighted strength regardless of whether that
  // peer was even a financially sane comparison for this stock. Falls back
  // to the plain, unscreened band (old behavior) only when no targetFin is
  // supplied at all, so this stays a safe drop-in for any caller not yet
  // updated to pass one.
  if (!targetFin) return peerBand(withFallback, 'pe')
  return screenedPeerBand({ peers: withFallback, metric: 'pe', targetFin, eligibilityMetric: 'pe' })
}

function latestEps(incomeHistory = [], basis) {
  const val = t => (t && typeof t === 'object' ? t.value : t)
  for (let i = incomeHistory.length - 1; i >= 0; i--) {
    const e = val(activeValue(incomeHistory[i], 'eps', basis))
    if (e > 0) return e
  }
  return null
}

function q(sorted, p) {
  const a = [...sorted].sort((x, y) => x - y)
  return a[Math.min(a.length - 1, Math.floor(p * a.length))]
}

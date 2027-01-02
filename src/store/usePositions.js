import { useCallback, useEffect, useState } from 'react'
import {
  savePosition, listPositions, getPosition, closePosition, deletePosition,
  saveEstimate, currentEstimate, saveExitPlanForTicker,
} from '../utils/db.js'
import { queuePush } from '../sync/sync.js'
import { useSync } from '../sync/SyncProvider.jsx'
import { buildEstimate } from '../engine/estimate.js'
import { activeValue } from '../engine/dataQuality.js'
import { rebuildSnapshot } from '../engine/snapshotRebuild.js'
import { fetchRegimeOn, fetchMarketRegime } from '../api/marketRegime.js'
import { analyzeTicker } from './analyzeTicker.js'

// estimate.js's buildEstimate takes incomeHistory as a plain parameter and
// doesn't know about normalization — this resolves the basis once, from
// reportedIncomeHistory (the one real table), the same way useEstimate.js's
// own activeIncomeHistory does. Built fresh wherever it's needed, never
// attached to state.data, never persisted.
function activeIncomeHistory(data) {
  return (data?.reportedIncomeHistory || []).map(row => ({
    ...row,
    netProfit: activeValue(row, 'netProfit', data?.basis),
    eps: activeValue(row, 'eps', data?.basis),
    revenue: activeValue(row, 'revenue', data?.basis),
  }))
}

// Same reasoning as activeIncomeHistory, for the balance side: every
// call site here paired the resolved income history with a RAW
// balanceHistory, so totalEquity (targetMultiple.js/estimate.js's pbBand
// both read it directly off a balance row) never respected a
// restatement even after everything else did.
function activeBalanceHistory(data) {
  return (data?.balanceHistory || []).map(row => ({
    ...row,
    totalEquity: activeValue(row, 'totalEquity', data?.basis),
  }))
}

/**
 * usePositions — the read/write layer for stocks the user actually owns.
 *
 * One lot per record, never one per ticker: buying the same stock three times
 * gives three records, each with its own price, date and snapshot. Averaging
 * them into a single holding would destroy the very thing the "since you bought"
 * comparison needs — what was true at each purchase.
 */
export function usePositions(ticker) {
  const [positions, setPositions] = useState([])
  const [loading, setLoading] = useState(true)
  // pullAll() writes pulled positions straight into IndexedDB, with no way to
  // reach back into whatever usePositions() instances are already mounted —
  // this hook only ever re-read the DB on mount / when `ticker` changed, so a
  // sync that landed AFTER the landing page was already showing (the normal
  // case: sign in from an already-open tab) left it on stale data until
  // something else — navigating away and back — happened to remount it.
  const { lastPulledAt } = useSync()

  const refresh = useCallback(async () => {
    setLoading(true)
    try { setPositions(await listPositions(ticker ? { ticker } : {})) }
    catch { setPositions([]) }
    finally { setLoading(false) }
  }, [ticker])

  useEffect(() => { refresh() }, [refresh, lastPulledAt])

  return { positions, loading, refresh }
}

/**
 * Freeze what the app believed at the moment of purchase.
 *
 * This is the whole reason a position is more than a price and a date. None of
 * it can be reconstructed later: the financials move on, and re-deriving "what
 * we thought in February" from August's data would be a fiction dressed as a
 * record. Captured live or not at all.
 *
 * `isLate` marks a position added well after the buy date — the snapshot then
 * describes today, not the purchase, and every comparison built on it has to say
 * so rather than quietly implying it observed something it didn't.
 */
export function buildSnapshot({ state, buyDate, regime }) {
  const { ratioResult, data, valuation, quality, marketExpectation, assumptions } = state || {}
  const now = Date.now()
  const LATE_MS = 7 * 86400000

  const est = ratioResult ? buildEstimate(ratioResult, {
    sectorType: state?.sectorType,
    currency: state?.data?.currency,
    guidedGrowth: (assumptions?.nearTermGrowth != null && isFinite(assumptions.nearTermGrowth))
      ? assumptions.nearTermGrowth : null,
    priceHistory:   data?.priceHistory   || [],
    incomeHistory:  activeIncomeHistory(data),
    balanceHistory: activeBalanceHistory(data),
  }) : null

  return {
    takenAt: now,
    isLate: buyDate != null && (now - buyDate) > LATE_MS,
    price: ratioResult?.price ?? null,
    estimate: est?.ok ? {
      low: est.target.low, base: est.target.base, high: est.target.high,
      growthPct: est.growthPct, marginPct: est.marginPct,
      multipleBase: est.multiples?.base ?? null,
      basisSummary: est.basisSummary,
    } : null,
    qualityScore: quality?.score ?? null,
    fairValue: valuation?.fairValue ?? valuation?.fairValueRange ?? null,
    marketImpliedGrowth: valuation?.impliedGrowth
      ?? marketExpectation?.variants?.sales?.impliedGrowth
      ?? marketExpectation?.variants?.earnings?.impliedGrowth ?? null,
    sectorType: state?.sectorType ?? null,
    currency: data?.currency ?? null,
    // Market conditions entered in. Without these a holding's return can't be
    // separated from the market's — up 18% in a market that rose 11% is a very
    // different result from the same 18% in a flat one.
    vix: regime?.vix ?? null,
    indexLevel: regime?.indexChangePct != null ? (regime.indexLevel ?? null) : (regime?.indexLevel ?? null),
    missing: regime?.missing?.length ? regime.missing : undefined,
  }
}

/** Record a purchase, freezing the snapshot at the same moment. */
export async function recordBuy({ ticker, name, shares, buyPrice, buyDate, note, state }) {
  const when = buyDate || Date.now()
  // Regime at the moment of purchase — today's reading for a same-day entry, the
  // historical one for a back-dated lot. Never blocks the save: a position that
  // fails to record because a volatility index was unreachable would be absurd.
  let regime = null
  try {
    const indian = /\.(NS|BO)$/i.test(ticker || '')
    const isRecentEnough = (Date.now() - when) <= 2 * 86400000
    regime = isRecentEnough ? await fetchMarketRegime({ indian })
                            : await fetchRegimeOn(when, { indian })
  } catch { /* recorded as unavailable */ }

  // Back-dated by more than a week: the buy form promises "the app will
  // rebuild what its estimate would have been on that date from the
  // financials and prices of the time" — without this, that promise was
  // never kept. recordBuy only ever called buildSnapshot(), which stamps
  // TODAY's numbers with the chosen date, so a lot added months late looked
  // exactly like one captured live at purchase. Fetched independently of the
  // live `state`, since a back-dated add (especially bulk-add) typically has
  // no analysis for this ticker in memory at all.
  const BACKDATED_MS = 7 * 86400000
  let snapshot = null
  if ((Date.now() - when) > BACKDATED_MS) {
    try {
      const analysis = await analyzeTicker(ticker)
      snapshot = analysis ? rebuildSnapshot(analysis, when, regime) : null
    } catch { /* fall through to the live/stub snapshot below */ }
  }
  if (!snapshot) snapshot = buildSnapshot({ state, buyDate: when, regime })

  const rec = await savePosition({
    ticker, name: name || null,
    shares: Number(shares) || 0,
    buyPrice: Number(buyPrice) || 0,
    buyDate: when,
    note: note || null,
    snapshot,
  })
  if (rec) queuePush(`positions:${rec.id}`, rec)

  // Persist the estimate too, if this ticker doesn't already have a live one.
  // A purchase is exactly the moment a dated claim becomes worth keeping, and
  // without one there's nothing for a later "was this right?" to compare against.
  try {
    if (state?.ratioResult && !(await currentEstimate(ticker))) {
      const est = buildEstimate(state.ratioResult, {
        sectorType: state.sectorType,
        currency: state.data?.currency,
        guidedGrowth: (state.assumptions?.nearTermGrowth != null && isFinite(state.assumptions.nearTermGrowth))
          ? state.assumptions.nearTermGrowth : null,
        priceHistory:   state.data?.priceHistory   || [],
        incomeHistory:  activeIncomeHistory(state.data),
        balanceHistory: activeBalanceHistory(state.data),
      })
      if (est.ok) await saveEstimate(ticker, est, { trigger: 'purchase' })
    }
  } catch { /* the position is the important part — never block it on this */ }

  return rec
}

/**
 * Record a sale, allocated FIFO across the lots held for a ticker.
 *
 * FIFO is the convention (and what Indian capital-gains treatment assumes), so
 * there is nothing for the user to choose — the oldest shares are the ones sold.
 * What DOES need handling is a sale that doesn't line up with lot boundaries:
 * selling 50 when the oldest lot holds 40 closes that lot and takes 10 from the
 * next one.
 *
 * A partially sold lot is SPLIT rather than edited down: the sold portion
 * becomes its own closed record with the original buy price and date, and the
 * remainder stays open. That keeps the realised gain on those 10 shares in the
 * history instead of quietly rewriting the lot as though they were never bought.
 */
export async function recordSell(ticker, { sellPrice, sellDate, shares, exitReason, exitNote } = {}) {
  const t = String(ticker || '').toUpperCase()
  const open = (await listPositions({ ticker: t, status: 'open' }))
    .sort((a, b) => (a.buyDate || 0) - (b.buyDate || 0))    // oldest first
  if (open.length === 0) return { closed: [], remaining: 0 }

  const held = open.reduce((s, p) => s + (Number(p.shares) || 0), 0)
  let toSell = shares != null && +shares > 0 ? Math.min(+shares, held) : held
  const when  = sellDate || Date.now()
  const price = sellPrice != null ? Number(sellPrice) : null
  const closed = []

  // Conditions at the moment of exit — the sell-side twin of the buy
  // snapshot. exitReason/exitNote capture WHY; this captures everything else
  // that was true at the time, because that's what makes a pattern across
  // sales findable later ("I keep selling right before a re-rating", "I sell
  // too early relative to my own fair value") instead of unfalsifiable memory.
  const exitSnapshot = await buildExitSnapshot(t, price, when)

  for (const lot of open) {
    if (toSell <= 0) break
    const lotShares = Number(lot.shares) || 0
    if (lotShares <= 0) continue

    if (toSell >= lotShares) {
      // Whole lot goes.
      let rec = await closePosition(lot.id, { sellPrice: price, sellDate: when, sharesSold: lotShares })
      if (rec) rec = await savePosition({ ...rec, exitReason, exitNote, exitSnapshot })
      if (rec) { queuePush(`positions:${rec.id}`, rec); closed.push(rec) }
      toSell -= lotShares
    } else {
      // Split: a closed record for the sold part, the rest stays open.
      const sold = await savePosition({
        ...lot,
        id: undefined,                       // new record
        shares: toSell,
        status: 'closed',
        sellPrice: price, sellDate: when, sharesSold: toSell,
        exitReason: exitReason || null, exitNote: exitNote || null, exitSnapshot,
        splitFrom: lot.id,
        createdAt: undefined,
      })
      const remainder = await savePosition({ ...lot, shares: lotShares - toSell })
      if (sold)      { queuePush(`positions:${sold.id}`, sold); closed.push(sold) }
      if (remainder) queuePush(`positions:${remainder.id}`, remainder)
      toSell = 0
    }
  }

  return { closed, remaining: held - (shares != null ? Math.min(+shares, held) : held) }
}

/**
 * Freeze what was true at the moment of SALE — the exit-side twin of
 * buildSnapshot(). Fetched independently of whatever ticker happens to be
 * loaded in the dashboard (via analyzeTicker, cache-first): a sale is
 * recorded from the portfolio-wide holdings list at least as often as from
 * the stock's own page, so relying on live in-memory state would leave most
 * sales with an empty snapshot.
 */
async function buildExitSnapshot(ticker, sellPrice, whenMs) {
  let analysis = null
  try { analysis = await analyzeTicker(ticker) } catch { /* named in missing[] below */ }

  let regime = null
  try {
    const indian = /\.(NS|BO)$/i.test(ticker || '')
    const isRecentEnough = (Date.now() - whenMs) <= 2 * 86400000
    regime = isRecentEnough ? await fetchMarketRegime({ indian })
                            : await fetchRegimeOn(whenMs, { indian })
  } catch { /* named in missing[] below */ }

  const { ratioResult, data, valuation, quality, marketExpectation, sectorType } = analysis || {}
  const price = sellPrice ?? ratioResult?.price ?? null
  const fairValue = valuation?.fairValue ?? null

  const missing = []
  if (!analysis) missing.push('analysis unavailable for this ticker at time of sale')
  if (regime?.missing?.length) missing.push(...regime.missing)

  return {
    takenAt: Date.now(),
    price,
    // The single most useful number for "did I sell too early/late": where
    // the sale price sat against the app's own fair value at that moment.
    vsFairValuePct: (fairValue > 0 && price > 0) ? ((price - fairValue) / fairValue) * 100 : null,
    fairValue,
    qualityScore: quality?.score ?? null,
    marketImpliedGrowth: valuation?.impliedGrowth
      ?? marketExpectation?.variants?.sales?.impliedGrowth
      ?? marketExpectation?.variants?.earnings?.impliedGrowth ?? null,
    sectorType: sectorType ?? null,
    currency: data?.currency ?? null,
    vix: regime?.vix ?? null,
    indexLevel: regime?.indexLevel ?? null,
    missing: missing.length ? missing : undefined,
  }
}

/**
 * What a FIFO sale of `shares` would actually consume, without writing anything.
 * Lets the sell form show the breakdown before the user commits, which matters
 * when a sale spans lots bought at different prices — the realised gain isn't
 * obvious from the average.
 */
export function previewFifo(lots, shares) {
  const open = (lots || [])
    .filter(p => p.status !== 'closed')
    .sort((a, b) => (a.buyDate || 0) - (b.buyDate || 0))
  const held = open.reduce((s, p) => s + (Number(p.shares) || 0), 0)
  let left = shares != null && +shares > 0 ? Math.min(+shares, held) : held
  const take = []
  for (const lot of open) {
    if (left <= 0) break
    const n = Math.min(left, Number(lot.shares) || 0)
    if (n > 0) take.push({ lot, shares: n, whole: n === Number(lot.shares) })
    left -= n
  }
  return { take, held, selling: (shares != null && +shares > 0) ? Math.min(+shares, held) : held }
}

export async function removePosition(id) {
  await deletePosition(id)
  // A tombstone, not `null` — putSyncableRecord's `!record` guard silently
  // discarded a bare `null`, so the delete never reached another device and
  // a removed lot would resurrect on its next pull. See sync.js pullAll.
  queuePush(`positions:${id}`, { __deleted: true, id })
}

/**
 * Give a position a baseline it never got.
 *
 * A lot added through bulk entry has no snapshot: there was no analysis in
 * memory at the time, so nothing was frozen. Bar 1 compares today's
 * estimate-to-price gap against the gap at purchase, so without one it stays
 * permanently unavailable — the stocks entered on day one would be the only
 * ones that never show it.
 *
 * Backfilling uses today's numbers and is marked `isLate`, because that is what
 * it is: a baseline starting now, not a reconstruction of what was true when the
 * shares were bought. The UI says so rather than implying the app saw something
 * it didn't.
 */
export async function backfillSnapshot(position, analysis) {
  if (!position || position.snapshot?.estimate) return null      // already has one
  if (!analysis?.ratioResult) return null

  const est = buildEstimate(analysis.ratioResult, {
    sectorType: analysis.sectorType,
    currency: analysis.data?.currency,
    priceHistory:   analysis.data?.priceHistory   || [],
    incomeHistory:  activeIncomeHistory(analysis.data),
    balanceHistory: activeBalanceHistory(analysis.data),
  })
  if (!est?.ok) return null

  const rec = await savePosition({
    ...position,
    snapshot: {
      ...(position.snapshot || {}),
      takenAt: Date.now(),
      isLate: true,                 // baseline starts now, not at purchase
      backfilled: true,
      price: analysis.ratioResult.price ?? null,
      currency: analysis.data?.currency ?? position.snapshot?.currency ?? null,
      estimate: {
        low: est.target.low, base: est.target.base, high: est.target.high,
        growthPct: est.growthPct, marginPct: est.marginPct,
        multipleBase: est.multiples?.base ?? null,
        basisSummary: est.basisSummary,
      },
      qualityScore: analysis.quality?.score ?? position.snapshot?.qualityScore ?? null,
      marketImpliedGrowth: analysis.valuation?.impliedGrowth ?? null,
    },
  })
  if (rec) queuePush(`positions:${rec.id}`, rec)
  return rec
}

/**
 * Move a lot's purchase date, and rebuild its baseline to match.
 *
 * Changing the date alone would be close to useless: the recorded estimate would
 * still be whatever was captured when the position was ADDED, so every
 * comparison would stay flat while wearing a convincingly old date — worse than
 * an obvious placeholder, because it looks like a real six-month result.
 *
 * So the snapshot is reconstructed from data as it stood on the new date, and
 * anything unavailable for that date is named rather than filled in.
 */
export async function updatePositionDate(id, newDateMs) {
  const rec = await getPosition(id)
  if (!rec || !isFinite(newDateMs)) return null

  let snapshot = rec.snapshot
  try {
    const analysis = await analyzeTicker(rec.ticker)
    if (analysis) {
      const indian = /\.(NS|BO)$/i.test(rec.ticker || '')
      let regimeOn = null
      try { regimeOn = await fetchRegimeOn(newDateMs, { indian }) } catch { /* named below */ }
      const rebuilt = rebuildSnapshot(analysis, newDateMs, regimeOn)
      if (rebuilt) snapshot = rebuilt
    }
  } catch { /* keep the existing snapshot rather than lose the date change */ }

  const updated = await savePosition({ ...rec, buyDate: newDateMs, snapshot })
  if (updated) queuePush(`positions:${updated.id}`, updated)
  return updated
}

/**
 * Rebuild every position's purchase baseline against the CURRENT engine, each
 * on its own buyDate. Snapshots are frozen at the moment they're taken —
 * `buildEstimate` fixes made after a position was added never reach it on
 * their own, so a snapshot taken under an older, since-corrected version of
 * the routing logic stays wrong indefinitely and silently skews every drift
 * and exit-review comparison built on it. This is the batch form of what
 * updatePositionDate already does for one position when its date changes;
 * here every position gets it, on its existing date, closed ones included
 * since reviewExit's estimateVerdict also reads pos.snapshot.
 */
export async function rebuildAllSnapshots(onProgress) {
  const all = await listPositions()
  const analysisCache = {}
  let updated = 0
  for (let i = 0; i < all.length; i++) {
    const rec = all[i]
    onProgress?.(i + 1, all.length)
    if (!rec || !isFinite(rec.buyDate)) continue
    try {
      if (!(rec.ticker in analysisCache)) analysisCache[rec.ticker] = await analyzeTicker(rec.ticker)
      const analysis = analysisCache[rec.ticker]
      if (!analysis) continue
      const indian = /\.(NS|BO)$/i.test(rec.ticker || '')
      let regimeOn = null
      try { regimeOn = await fetchRegimeOn(rec.buyDate, { indian }) } catch { /* optional */ }
      const rebuilt = rebuildSnapshot(analysis, rec.buyDate, regimeOn)
      if (rebuilt) {
        const saved = await savePosition({ ...rec, snapshot: rebuilt })
        if (saved) { queuePush(`positions:${saved.id}`, saved); updated++ }
      }
    } catch { /* leave this one's existing snapshot alone */ }
  }
  return { total: all.length, updated }
}

/**
 * The exit plan for a HOLDING: an optional stop, an optional target, and any
 * threshold overrides. Keyed by ticker, not by lot id — a stop-loss is a
 * decision about the position, not about whichever lot happened to be
 * lots[0] when it was set. Binding it to a lot id meant a routine partial
 * sale (closing that exact lot) or backdating an earlier purchase (which
 * becomes the new lots[0]) silently orphaned the alert: it just stopped
 * being evaluated, with no warning that the shares were still held.
 */
export async function saveExitPlan(ticker, plan) {
  const rec = await saveExitPlanForTicker(ticker, plan)
  if (rec) queuePush(`exitPlans:${rec.ticker}`, rec)
  return rec
}

/** Cost, value and P/L for a lot at the current price. */
export function positionMath(pos, currentPrice) {
  const shares = Number(pos?.shares) || 0
  const buy    = Number(pos?.buyPrice) || 0
  const cost   = shares * buy
  const isOpen = pos?.status !== 'closed'
  const exit   = isOpen ? currentPrice : (pos?.sellPrice ?? currentPrice)
  if (!(cost > 0) || exit == null) return { cost, value: null, pnl: null, pnlPct: null, isOpen }
  const value = shares * exit
  return { cost, value, pnl: value - cost, pnlPct: ((exit - buy) / buy) * 100, isOpen }
}

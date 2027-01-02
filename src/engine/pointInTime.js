/**
 * src/engine/pointInTime.js — the one way every historical multiple is measured:
 * point-in-time trailing. Each day's price is set against the latest annual
 * figure that had been published by that day, never one published later, so a
 * band runs right up to today and carries no hindsight.
 *
 * A year's figures count from 60 days after its year end: SEBI LODR Regulation
 * 33(3) requires listed companies to publish audited annual results within 60
 * days of the financial year end. A figure stands for one year, until the next
 * year's would have been published; a missing year leaves a gap rather than
 * stretching an older figure over it.
 *
 * Bands are the last 5 years' mean ± 1 standard deviation — the standard
 * "P/E band" (P/B band, EV/EBITDA band) chart.
 */
import { filterRelativeOutliers } from './spread.js'

export const RESULTS_LAG_DAYS = 60
export const BAND_YEARS = 5
const DAY = 86400000
const YEAR = 365.25 * DAY
const round = (v, d = 2) => (v == null || !isFinite(v) ? null : +v.toFixed(d))

/** When fiscal year `fy`'s annual figures were public. */
export function publishedAt(fy, fyEndMonth = 3) {
  return Date.UTC(fy, fyEndMonth, 0) + RESULTS_LAG_DAYS * DAY
}

/**
 * Pairs each close with the fiscal year whose figures were the latest public
 * ones that day. `closes` sorted ascending by `t`; `years` the fiscal years
 * that have a figure. @returns [{ t, close, fy }]
 */
export function pairWithPublished(closes, years, fyEndMonth = 3) {
  const ys = [...new Set((years || []).filter(y => y != null))].sort((a, b) => a - b)
  const out = []
  let i = -1
  for (const c of closes) {
    while (i + 1 < ys.length && publishedAt(ys[i + 1], fyEndMonth) <= c.t) i++
    if (i < 0) continue
    const fy = ys[i]
    if (c.t >= publishedAt(fy + 1, fyEndMonth)) continue    // the next year's figures are missing: no stale pairing
    out.push({ t: c.t, close: c.close, fy })
  }
  return out
}

/** Closes as { t, close }, sorted. */
export function closesOf(priceHistory) {
  return (priceHistory || [])
    .filter(p => p?.date && p.close > 0)
    .map(p => ({ t: Date.parse(p.date), close: p.close }))
    .filter(p => isFinite(p.t))
    .sort((a, b) => a.t - b.t)
}

/** The last `years` years of observations ({ t, m }); all of them when years is null. */
export function lastYears(obs, years = BAND_YEARS) {
  if (!obs.length || years == null) return obs
  const tEnd = obs[obs.length - 1].t
  return obs.filter(o => o.t >= tEnd - years * YEAR)
}

/**
 * Mean ± 1 SD of the multiples, after the relative outlier filter. `median`
 * carries the mean too, for callers that read the band's centre by that name.
 * @returns { low, median, high, mean, sd, samples, thin, spanYears } or null
 */
export function meanSdBand(values, { digits = 2, minSamples = 20 } = {}) {
  const cleaned = filterRelativeOutliers(values.filter(v => v > 0 && isFinite(v)), { multiple: 4, minKeep: minSamples })
  if (cleaned.length < minSamples) return null
  const mean = cleaned.reduce((s, v) => s + v, 0) / cleaned.length
  const sd = Math.sqrt(cleaned.reduce((s, v) => s + (v - mean) ** 2, 0) / cleaned.length)
  const lowest = Math.min(...cleaned)
  return {
    low: round(Math.max(mean - sd, lowest), digits), median: round(mean, digits), high: round(mean + sd, digits),
    mean: round(mean, digits), sd: round(sd, digits), samples: cleaned.length,
    thin: cleaned.length < 250,     // under a year of trading days
  }
}

/** Years an observation set spans. */
export const spanOf = obs => (obs.length ? round((obs[obs.length - 1].t - obs[0].t) / YEAR, 1) : 0)

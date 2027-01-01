/**
 * src/engine/valuationAdjust.js — what Moat & Quality mean for the price.
 *
 * Shown beside the original figures, never in place of them:
 *   governance → a premium on the cost of equity. Serious concerns (promoters
 *     with over 25% of their shares pledged, money flowing out to the group
 *     above 5% of net worth) add 1.5 pts each; moderate ones (pledge 10–25% or
 *     rising, promoters selling down, heavy trading or royalty with the group,
 *     loans to it below market rates) add 0.5 pts each; 2.5 pts at most.
 *   moat → the competitive-advantage period: how long returns stay above the
 *     cost of equity before fading to it (Very Wide 15 years, Wide 10,
 *     Narrow 5, None 1).
 * The same two inputs feed the justified multiple and the DCF.
 */

export const ADVANTAGE_YEARS = { 'Very Wide': 15, Wide: 10, Narrow: 5, None: 1 }
export const KE_PREMIUM = { serious: 1.5, moderate: 0.5, cap: 2.5 }

/** @param mq assessMoatQuality() result → { advantageYears, kePremium, kePremiumPts, concerns, … } or null */
export function moatGovernanceAdjustment(mq) {
  if (!mq?.moat) return null
  const concerns = mq.metrics?.governance || []
  const serious = concerns.filter(c => c.level === 'serious').length
  const moderate = concerns.filter(c => c.level === 'moderate').length
  const kePremiumPts = Math.min(KE_PREMIUM.cap, serious * KE_PREMIUM.serious + moderate * KE_PREMIUM.moderate)
  const moatTier = mq.moat.tier
  // No returns history to judge the moat by: leave it out (the original fade
  // stays) rather than reading missing data as "no moat".
  const moatMeasured = mq.moat.evidenced !== false || mq.moat.source === 'override'
  return {
    moatTier, moatMeasured, qualityTier: mq.quality?.tier ?? null,
    advantageYears: moatMeasured ? (ADVANTAGE_YEARS[moatTier] ?? ADVANTAGE_YEARS.Narrow) : null,
    kePremiumPts, kePremium: kePremiumPts / 100,
    concerns,
    // What the governance premium could see — an unchecked item is not a clean one.
    checked: { pledge: !!mq.metrics?.pledge, relatedParty: !!mq.metrics?.rpt, promoterHolding: !!mq.metrics?.promoterTrend },
  }
}

/** One line for the UI: "Wide moat → 10-yr advantage · +0.5% cost of equity (pledge 12%)". */
export function adjustmentLabel(adj) {
  if (!adj) return null
  const gov = adj.kePremiumPts > 0
    ? `+${adj.kePremiumPts}% cost of equity (${adj.concerns.map(c => c.text).join('; ')})`
    : 'no governance premium'
  const moat = adj.advantageYears != null ? `${adj.moatTier} moat → ${adj.advantageYears}-yr advantage period` : 'moat not measurable — advantage period unchanged'
  return `${moat} · ${gov}`
}

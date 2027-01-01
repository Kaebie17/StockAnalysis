/**
 * buildBlockSummary(state) — packages the dashboard HIGHLIGHTS for the AI verdict.
 *
 * Scope: every figure shown in the SummaryStrip for each pillar (valuation,
 * fundamentals, technicals, market expectation), PLUS the full inner qualitative
 * read from Block 5 (Moat & Quality) — tiers, implication, evidence, and any
 * document/guidance context. Analyst targets are deliberately excluded (they
 * aren't derived from our models). No opinion flags — just what the user sees —
 * so the AI can weigh the signals and reconcile agreements/disagreements itself.
 */
import { assessMoatQuality } from './moatQuality.js'

export function buildBlockSummary(state, extra = {}) {
  if (!state?.valuation || !state?.ratioResult) return null
  const { valuation: v, quality: q, technicals: t, marketExpectation: me, ratioResult: r, data } = state
  const num = x => (x == null || isNaN(x) ? null : +(+x).toFixed(2))

  // v.topModels / v.fvRangeLow / v.fvRangeHigh never existed on what
  // runValuation() actually returns (models/rangeLow/rangeHigh/primaryModel) —
  // this was silently building an empty AI-verdict payload for every stock.
  // "Most relevant" = the same stage/sector weight ordering the fair-value
  // primary-model pick uses, so the verdict sees the same ranking the panel does.
  const weights = v.modelMeta?.weights || {}
  const models = Object.entries(v.models || {})
    .filter(([, x]) => x?.value != null)
    .sort(([a], [b]) => (weights[b] ?? 0) - (weights[a] ?? 0))
    .slice(0, 2)
    .map(([k, x]) => ({
      model: k, fairValue: num(x.value),
      vsCmpPct: r.price ? num(((x.value - r.price) / r.price) * 100) : null,
    }))
  const allModels = Object.entries(v.models || {})
    .filter(([, x]) => x?.value != null)
    .map(([k, x]) => ({ model: k, fairValue: num(x.value) }))

  const meVar = k => {
    const x = me?.variants?.[k]
    return x?.applicable && x.impliedGrowth != null ? num(x.impliedGrowth) : null
  }

  return {
    company: {
      name: data?.name || state.ticker, ticker: state.ticker, sector: data?.meta?.sector,
      stage: state.stage, currency: data?.currency,
    },
    price: num(r.price),
    marketCap: num(r.marketCap),

    // ── VALUATION highlight ──
    valuation: {
      signal: v.signal,
      fairValueRange: [num(v.rangeLow), num(v.rangeHigh)],
      basedOnModels: models,          // two most relevant + fair value + %vs CMP
      allModelFairValues: allModels,
      upsidePct: num(v.upside),
      peRatio: num(r.ratios?.pe?.value),
      evEbitda: num(r.ratios?.evEbitda?.value),
    },

    // ── THE OTHER PRICE RANGES ──
    // Four ranges now appear on screen and the verdict previously saw only fair
    // value, so it reasoned about one number while the user compared four.
    // Their agreement or disagreement is the most useful thing on the page:
    // fair value asks what the numbers say the business is worth, Estimate 1
    // what the fundamentals justify paying, Estimate 2 what the market has
    // actually been paying, and consensus what the Street expects.
    estimate1: extra.justified?.ok ? {
      // A single deterministic formula output for one (r, g, payout) — no
      // natural range the way a peer comparable or a DCF scenario has, so
      // this is a point value, not a [low, high] pair.
      value: num(extra.justified.target.base),
      basis: extra.justified.multipleLabel,
      multiple: extra.justified.multiples?.base,
      form: extra.justified.form,
      requiredReturnPct: extra.justified.requiredReturnPct,
      growthPct: extra.justified.growthPct,
      description: 'What the fundamentals justify — derived from growth, returns and payout, independent of price history.',
    } : (extra.justified ? { unavailable: extra.justified.note } : null),

    estimate2: extra.estimate?.ok ? {
      range: [num(extra.estimate.target.low), num(extra.estimate.target.high)],
      basis: extra.estimate.multipleLabel,
      multiple: extra.estimate.multiples?.base,
      model: extra.estimate.model || 'standard',
      growthPct: extra.estimate.growthPct,
      marginPct: extra.estimate.marginPct,
      reliable: extra.sanity?.reliable !== false,
      caution: extra.sanity?.issues?.[0] ?? null,
      description: "What the market has been paying — this stock's own multiple applied to projected earnings.",
    } : (extra.estimate ? { unavailable: extra.estimate.note } : null),

    analystConsensus: extra.analystTarget?.low > 0 ? {
      range: [num(extra.analystTarget.low), num(extra.analystTarget.high)],
      count: extra.analystTarget.count ?? null,
      description: 'Published analyst targets, for comparison only.',
    } : null,

    // ── FUNDAMENTALS highlight ──
    fundamentals: q ? {
      score: q.score, label: q.label,
      roePct: num(r.ratios?.roe?.value),
      netMarginPct: num(r.ratios?.netMargin?.value),
      freeCashFlow: r.fcf != null ? (r.fcf > 0 ? 'positive' : 'negative') : null,
    } : null,

    // ── TECHNICALS highlight ──
    technicals: t?.available ? {
      score: t.score, label: t.label,
      rsi: t.indicators?.rsi ?? null,
      goldenCross: !!t.signals?.goldenCross,
      deathCross: !!t.signals?.deathCross,
      volume: t.indicators?.volume?.ratio > 1.2 ? 'above avg'
            : t.indicators?.volume?.ratio < 0.8 ? 'below avg' : 'avg',
    } : null,

    // ── MARKET EXPECTATION highlight ── growth the CURRENT PRICE implies, by method.
    // No fixed "aggressive/moderate/conservative" band here — that judgment
    // needs company/sector context this app doesn't have (see
    // marketExpectation.js's own note). The real comparison the engine DOES
    // have — implied rate vs THIS company's own historical median YoY
    // growth — is passed through instead, so the AI reasons from an actual
    // company-specific fact rather than a fabricated universal threshold.
    marketExpectation: {
      primaryImpliedGrowthPct: num(me?.primary?.impliedGrowth),
      primaryMethod: me?.primary?.label ?? null,
      impliedMultipleOverHorizon: num(me?.primary?.impliedMultiple),
      historicalMedianYoYPct: me?.primary?.historicalComparison?.available
        ? num(me.primary.historicalComparison.medianYoY) : null,
      gapVsHistoricalMedianPp: me?.primary?.historicalComparison?.available
        ? num(me.primary.historicalComparison.gapVsMedianYoY) : null,
      reverseDcfImpliedGrowthPct: num(v.impliedGrowth),
      salesBasedImpliedGrowthPct: meVar('sales'),
      earningsBasedImpliedGrowthPct: meVar('earnings'),
      fcfBasedImpliedGrowthPct: meVar('fcf'),
    },

    // Context for the implied numbers above.
    recentActualGrowth: {
      revenueCagrPct: num(r.ratios?.revCagr?.value),
      earningsYoYPct: num(r.ratios?.npGrowthYoY?.value),
    },

    // ── MOAT & QUALITY (Block 5) — full qualitative read, recomputed from state ──
    moatQuality: moatQualityPayload(state, r),

    guidance: v.assumptions?.nearTermGrowth != null ? {
      guidedGrowthPct: num(v.assumptions.nearTermGrowth * 100),
      years: v.assumptions.nearTermYears,
    } : null,
  }
}

function moatQualityPayload(state, r) {
  try {
    const costOfCapital = state.valuation?.assumptions?.wacc != null
      ? state.valuation.assumptions.wacc * 100 : null
    const mq = assessMoatQuality(state.data, r, {
      holdings: state.holdingsData, arData: state.arData,
      sectorType: state.sectorType || null, costOfCapital,
    })
    const n = x => (x == null || isNaN(x) ? null : +(+x).toFixed(2))
    const m = mq.metrics
    return {
      moatTier: mq.moat.tier,
      qualityTier: mq.quality.tier,
      implicationForValuation: mq.implication,
      governanceIncluded: { pledge: !!mq.metrics.pledge, relatedParty: !!mq.metrics.rpt },
      evidence: {
        moat: mq.moat.evidence.map(e => e.text),
        quality: mq.quality.evidence.map(e => e.text),
      },
      keyMetrics: {
        roceMedianPct: n(m.roce.median),
        roceConsistencyPct: m.roce.hitRate,
        marginTrend: m.grossMargin.median != null ? m.grossMargin.trend : m.opMargin.trend,
        roeMedianPct: n(m.roe.median),
        fcfConversionPct: n(m.fcfConv),
        deRatio: n(m.de),
        interestCoverage: n(m.icr),
        incrementalReturns: m.incRoce.quality,
        dilution: m.dilution.trend,
        pledge: m.pledge ? { pct: m.pledge.last, encumberedPct: m.pledge.level, changeInYearPts: m.pledge.move, asOf: m.pledge.asOf } : null,
        promoterHolding: m.promoterTrend ? { pct: m.promoterTrend.last, changeInYearPts: m.promoterTrend.move, asOf: m.promoterTrend.asOf } : null,
        relatedParty: m.rpt?.present ? { summary: m.rpt.text || null, pctOfRevenue: m.rpt.level, asOf: m.rpt.asOf } : null,
        governanceConcerns: (m.governance || []).map(g => `${g.level}: ${g.text}`),
      },
      qualitativeContext: qualContext(state.arData),
      notAvailable: mq.dataFlags.filter(f => f !== 'governance_locked'),
    }
  } catch { return null }
}

function qualContext(arData) {
  if (!arData) return null
  const pick = k => (arData[k]?.text ? { text: String(arData[k].text).slice(0, 300), asOf: arData[k].asOf || null } : null)
  const ctx = {
    outlook: pick('outlook'), pli: pick('pli'), initiatives: pick('initiatives'), runway: pick('runway'),
    pledgeTrend: (arData.pledgeTrend || []).map(x => ({ asOf: x.asOf, pct: x.pct })),
    rptTrend: (arData.rptTrend || []).map(x => ({ asOf: x.asOf, pctOfRevenue: x.pctOfRevenue })),
  }
  const any = ctx.outlook || ctx.pli || ctx.initiatives || ctx.runway || ctx.pledgeTrend.length || ctx.rptTrend.length
  return any ? ctx : null
}

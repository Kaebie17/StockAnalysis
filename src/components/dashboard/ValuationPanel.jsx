import { adjustmentLabel } from '../../engine/valuationAdjust.js'
import React, { useState, useRef } from 'react'
import { useApp } from '../../store/AppContext.jsx'
import { fmtPct, fmtPctPlain } from '../../utils/format.js'
import { useEstimate, overrideSourceLabel } from '../../store/useEstimate.js'
import FactInputModal from './FactInputModal.jsx'
import DocReadModal from './DocReadModal.jsx'
import { setManualGuidance } from '../../engine/reconcileDocs.js'
import { rankEvidence } from '../../engine/evidence.js'
import { activeGuidance } from '../../engine/guidanceTracking.js'
import { lastReported } from '../../api/docReadClient.js'
import { useNewsFacts, keyOf, leverOf } from '../../store/useNewsFacts.js'
import { computeFact } from '../../engine/factImpact.js'
import { extractSegmentShares } from '../../engine/segmentShare.js'
import { TIER } from '../../engine/methodologyTier.js'
import ProvenanceTag from '../ProvenanceTag.jsx'

// Dot bar: 5 dots, filled based on upside magnitude
// Green dots = upside, red dots = downside
function DotBar({ upside, max = 40 }) {
  if (upside == null) return <span className="text-slate-600 text-xs">—</span>
  const filled = Math.round(Math.min(Math.abs(upside) / max * 5, 5))
  const isUp   = upside >= 0
  const col    = isUp ? 'text-bull' : 'text-bear'
  const dots   = Array.from({ length: 5 }, (_, i) =>
    <span key={i} className={i < filled ? col : 'text-navy-700'}>●</span>
  )
  return <span className="font-mono tracking-tight text-sm">{dots}</span>
}

const MODEL_DISPLAY = {
  dcf:          { name: 'DCF (10yr)',        weight: '●●●' },
  pe:           { name: 'P/E Based',         weight: '●●○' },
  evEbitda:     { name: 'EV/EBITDA',         weight: '●●○' },
  pb:           { name: 'P/B Based',         weight: '●○○' },
  ps:           { name: 'P/S Based',         weight: '●○○' },
  graham:       { name: 'Graham Number',     weight: '●○○' },
  peg:          { name: 'PEG (growth)',      weight: '●●○' },
}

// Same boundary valuation.js's own EXTRINSIC_MODELS draws — peer/sector
// relative models vs. DCF's cash-flow discounting and Graham/PEG's fixed
// heuristics. The summary rows below this table (Consensus/Fair Value,
// Intrinsic Value, Heuristic checks) already keep these apart; this table
// listed all seven in one undifferentiated sequence, which is the one place
// that separation never reached.
const EXTRINSIC_MODEL_KEYS = ['pe', 'pb', 'evEbitda', 'ps']
const OTHER_MODEL_KEYS = ['dcf', 'graham', 'peg']

export default function ValuationPanel({ open, onClose }) {
  const { state, recalc } = useApp()
  const { valuation, ratioResult, data } = state
  const [showSliders, setShowSliders] = useState(false)
  const [localAssumptions, setLocalAssumptions] = useState({})

  if (!open || !valuation) return null

  const cur      = data?.currency === 'INR' ? '₹' : '$'
  const price    = ratioResult?.price
  const { models, modelMeta, fairValue, rangeLow, rangeHigh, upside,
          signal, intrinsicValue, secondaryChecks, assumptions } = valuation

  const updateAssumption = (key, value) => {
    const next = { ...localAssumptions, [key]: value }
    setLocalAssumptions(next)
    recalc(next, {})
  }

  const restoreDefaults = () => {
    setLocalAssumptions({})
    recalc({}, {})   // empty → engine recomputes per-company derived defaults (CAPM WACC etc.)
  }

  const signalColor = signal === 'UNDERVALUED' ? 'text-bull'
    : signal === 'OVERVALUED' ? 'text-bear' : 'text-neutral'

  // Grouped, not one flat sequence — see EXTRINSIC_MODEL_KEYS above.
  const modelGroups = [
    { label: 'Extrinsic — Peer/Sector Relative', keys: EXTRINSIC_MODEL_KEYS },
    { label: 'Intrinsic & Heuristic', keys: OTHER_MODEL_KEYS },
  ]

  return (
    <div className="card space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold text-white">⚖️ Valuation Detail</h2>
        <button onClick={onClose} className="text-slate-500 hover:text-white text-xl leading-none">✕</button>
      </div>

      {/* Sector/stage note */}
      {modelMeta?.note && (
        <div className="text-xs text-slate-400 bg-navy-800/60 px-3 py-2 rounded-lg">
          ℹ️ {modelMeta.note}
        </div>
      )}

      {/* How the Estimate line is built. Lives here rather than in the ⓘ next to
          the number: showing the working takes more room than a tooltip should
          occupy, and someone who has opened the valuation detail is the person
          who actually wants it. Collapsed by default so it doesn't push the
          model table down the page. */}
      <TwoEstimates state={state} />

      <EstimateExplainer state={state} />

      {/* Revisions live next to the working, not in a separate screen: the
          number, how it was derived, and what has been changed about it are one
          subject. */}
      <EstimateRevisions state={state} />

            {/* Model list — stacked cards on mobile, aligned columns on desktop */}
      <div className="space-y-0">
        {/* Header row — desktop only */}
        <div className="hidden sm:grid sm:grid-cols-[1fr_auto_auto_auto_auto] sm:gap-3 border-b border-navy-700 text-xs text-slate-400 py-2 font-medium">
          <span>Model</span>
          <span className="text-right w-20">Fair Value</span>
          <span className="text-right w-16">vs CMP</span>
          <span className="w-16"></span>
          <span className="text-right w-8">Wt</span>
        </div>

        {modelGroups.map(group => (
          <div key={group.label}>
            <div className="text-[10px] uppercase tracking-wide text-slate-600 pt-2 pb-1">
              {group.label}
            </div>
            {group.keys.map(key => {
              const meta   = MODEL_DISPLAY[key]
              const result = models[key]
              const fv     = result?.value
              const note   = result?.note
              const up     = fv != null && price ? ((fv - price) / price) * 100 : null
              const isNA   = modelMeta?.notApplicable?.includes(key)
              const isCaution = modelMeta?.caution?.includes(key)

              const label = isNA
                ? <span className="line-through text-slate-600">{meta.name}</span>
                : isCaution
                ? <span>{key === 'dcf' ? `DCF (${assumptions?.projYears ?? 10}yr)` : meta.name} <span className="text-neutral">⚠</span></span>
                : (key === 'dcf' ? `DCF (${assumptions?.projYears ?? 10}yr)` : meta.name)

              const fvText = fv != null ? cur + fv.toFixed(0) : isNA ? 'N/A' : '—'
              const upText = up != null ? fmtPct(up) : '—'
              const upColor = up == null ? 'text-slate-500' : up >= 0 ? 'text-bull' : 'text-bear'

              return (
                <div key={key}
                  title={note || ''}
                  className={`border-b border-navy-800/40 py-2 text-xs
                              flex flex-col gap-1
                              sm:grid sm:grid-cols-[1fr_auto_auto_auto_auto] sm:gap-3 sm:items-center
                              ${isNA ? 'opacity-25' : ''}`}>
                  {/* Mobile: name + weight dots on line 1 */}
                  <div className="flex items-center justify-between sm:block">
                    <span className="text-slate-300">{label}</span>
                    <span className="text-slate-600 font-mono sm:hidden">{meta.weight}</span>
                  </div>
                  {/* Mobile: fair value + vs CMP on line 2 (full width, no wrap) */}
                  <div className="flex items-center justify-between gap-3 sm:contents">
                    <span className="font-mono text-white whitespace-nowrap tabular-nums sm:text-right sm:w-20 flex items-center justify-end gap-1">
                      {fvText}
                      <ProvenanceTag tier={result?.tier} compact />
                    </span>
                    <span className={`font-mono font-semibold whitespace-nowrap tabular-nums sm:text-right sm:w-16 ${upColor}`}>
                      {upText}
                    </span>
                    <span className="hidden sm:block sm:w-16"><DotBar upside={up} /></span>
                    <span className="hidden sm:block sm:text-right sm:w-8 text-slate-600 font-mono">{meta.weight}</span>
                  </div>
                </div>
              )
            })}
          </div>
        ))}
      </div>

      {/* Consensus row — Fair Value means ONE thing: peer/sector relative
          valuation (P/E, P/B, EV/EBITDA, P/S). DCF and Graham are genuinely
          different methods and are never blended into this number or its
          range — they get their own rows below instead. */}
      <div className="flex flex-wrap items-center justify-between gap-2 py-2 px-3 bg-navy-800/50 rounded-lg">
        <div>
          <div className="flex items-center text-xs text-slate-400">
            Range: {rangeLow && rangeHigh
              ? (rangeLow === rangeHigh
                  ? <span className="font-mono text-slate-300 ml-1">{cur}{rangeLow.toFixed(0)}</span>
                  : <span className="font-mono text-slate-300 ml-1">{cur}{rangeLow.toFixed(0)} – {cur}{rangeHigh.toFixed(0)}</span>)
              : <span className="ml-1">—</span>}
            <span className="text-slate-600 ml-1">(lowest to highest peer/sector model)</span>
          </div>
        </div>
        <div className="text-right">
          <span className={`font-bold text-sm ${signalColor}`}>
            {upside != null ? `${upside >= 0 ? '+' : ''}${upside.toFixed(1)}% upside` : signal}
          </span>
        </div>
      </div>

      {/* Intrinsic Value (DCF) — a different question from Fair Value above
          ("what do peers/sector pay" vs "what do this company's own cash
          flows justify"), so it gets its own row rather than competing to be
          the headline number. */}
      {intrinsicValue && (
        <div className="flex items-center justify-between gap-2 py-2 px-3 bg-navy-800/30 rounded-lg">
          <span className="text-xs text-slate-400">Intrinsic Value <span className="text-slate-600">(DCF)</span></span>
          <span className="font-mono text-sm text-white flex items-center gap-1">
            {cur}{intrinsicValue.value.toFixed(0)}
            <ProvenanceTag tier={intrinsicValue.tier} compact />
          </span>
        </div>
      )}
      {intrinsicValue && <IntrinsicAdjusted state={state} cur={cur} base={intrinsicValue.value} />}

      {/* Secondary heuristic checks — Graham and PEG are simple formulas with
          no required-return/CAPM rigor behind them (a fixed sanity ceiling;
          "fair P/E = growth rate"), shown as supporting reference points, not
          peers of DCF's or Fair Value's analysis. */}
      {(secondaryChecks?.graham || secondaryChecks?.peg) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 px-3 bg-navy-800/20 rounded-lg text-xs">
          <span className="text-slate-600">Heuristic checks:</span>
          {secondaryChecks.graham && (
            <span className="text-slate-400">Graham <span className="font-mono text-slate-300">{cur}{secondaryChecks.graham.value.toFixed(0)}</span>
              <ProvenanceTag tier={secondaryChecks.graham.tier} compact /></span>
          )}
          {secondaryChecks.peg && (
            <span className="text-slate-400">PEG <span className="font-mono text-slate-300">{cur}{secondaryChecks.peg.value.toFixed(0)}</span>
              <ProvenanceTag tier={secondaryChecks.peg.tier} compact /></span>
          )}
        </div>
      )}

      {/* Edit Assumptions / Restore Defaults */}
      <div className="flex items-center gap-3">
        <button onClick={() => setShowSliders(!showSliders)}
          className="text-xs text-accent hover:text-accent-light">
          {showSliders ? '▲ Hide' : '▼ Edit Assumptions ✎'}
        </button>
        {showSliders && (
          <button onClick={restoreDefaults}
            className="text-xs text-slate-500 hover:text-slate-300">
            ↺ Restore Defaults
          </button>
        )}
      </div>

      {showSliders && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
          {/* WACC, Terminal Growth and FCF Growth used to be sliders here
              too, tagged DERIVED. That tag was the tell: they aren't
              judgment calls the way a sector multiple is. WACC is now a
              real CAPM computation off this app's own beta regression;
              Terminal Growth is a flat, disclosed market-level convention
              with no per-company discretion to exercise; FCF Growth already
              defaulted to the same measured revenue CAGR every other
              consumer uses, and DECLINES (no invented flat 8%) when that
              can't be measured — the same "fail rather than substitute"
              discipline this whole app applies elsewhere. A free-drag
              slider let a user override any of these with an arbitrary
              number, bypassing exactly that discipline. Sensitivity to
              WACC/growth is still visible — see the DCF Sensitivity grid
              below, which sweeps a real, derived range around the actual
              computed values instead of an arbitrary manual one. Only
              genuine judgment calls remain editable here: what THIS sector
              should trade at has no computable answer.
          */}
          {[
            { key: 'sectorPe',   label: 'Sector P/E',       min: 5,   max: 60, step: 1,   pct: false, def: 20, tier: TIER.ASSUMED },
            { key: 'sectorEvEb', label: 'Sector EV/EBITDA', min: 4,   max: 30, step: 0.5, pct: false, def: 12, tier: TIER.ASSUMED },
            { key: 'sectorPs',   label: 'Sector EV/Sales',  min: 0.5, max: 10, step: 0.5, pct: false, def: 3, tier: TIER.ASSUMED },
          ].map(s => {
            const seed = assumptions[s.key] ?? valuation.defaults?.[s.key]
            const curVal = s.pct
              ? ((localAssumptions[s.key] ?? seed ?? s.def / 100) * 100)
              : (localAssumptions[s.key] ?? seed ?? s.def)
            const display = s.pct ? curVal.toFixed(1) + '%' : curVal.toFixed(s.key === 'sectorPe' ? 0 : 1) + '×'
            return (
              <div key={s.key}>
                <div className="flex justify-between text-xs text-slate-400 mb-1">
                  <span className="flex items-center gap-1">{s.label}<ProvenanceTag tier={s.tier} compact /></span>
                  <span className="text-white font-mono">{display}</span>
                </div>
                <input type="range" min={s.min} max={s.max} step={s.step} value={curVal}
                  onChange={e => updateAssumption(s.key, s.pct ? parseFloat(e.target.value) / 100 : parseFloat(e.target.value))}
                  className="w-full accent-accent" />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/**
 * Plain-language walkthrough of the Estimate line.
 *
 * Four multiplications with the real numbers filled in, because "forward EPS
 * times a multiple band" is only obvious to someone who already knows what it
 * means. Anyone who can follow "it sells X, keeps Y% of it, split across Z
 * shares, and buyers pay N times that" can decide whether they agree with the
 * assumptions — which is the whole reason to show the working.
 */
function EstimateExplainer({ state }) {
  const [open, setOpen] = useState(false)
  const [showSteps, setShowSteps] = useState(false)
  // Was hand-rolling its own buildEstimate() call with 4 of the ~14 options
  // TwoEstimates/useEstimate actually apply (growth window, accepted
  // revisions, peer band, guidance, the pre-normalisation history for the
  // multiple band) — so the moment a user committed any revision, this
  // walkthrough explained a DIFFERENT number than the one sitting right
  // above it. Sharing the same hook is the fix: same inputs, same number,
  // and it stays in sync with revisions the same way TwoEstimates does
  // (useEstimate's docblock: multiple call sites, one shared revision
  // counter, so a commit anywhere reloads all of them together).
  const { estimate: est, peerBand } = useEstimate(state)
  const data = state?.data
  if (!state?.ratioResult || !est) return null

  const inr  = data?.currency === 'INR'
  const cur  = inr ? '₹' : '$'
  const unit = inr ? 'Cr' : 'M'
  const div  = inr ? 1e7 : 1e6
  const n  = v => (v == null ? '—' : Number(v).toLocaleString('en-IN', { maximumFractionDigits: v < 100 ? 1 : 0 }))
  const big = v => (v == null ? '—' : Number(v / div).toLocaleString('en-IN', { maximumFractionDigits: 0 }))

  return (
    <div className="bg-navy-800/40 rounded-lg overflow-hidden">
      <button onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-3 py-2 text-xs text-slate-300 hover:text-white">
        <span>🎯 How the Estimate is calculated</span>
        <span className="text-slate-500">{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-3 text-xs">
          {!est.ok ? (
            <p className="text-slate-400">{est.note}</p>
          ) : (
            <>
              {(() => {
                // Which per-share (or company-level, for the EV models)
                // metric this estimate actually earns/rests on — the
                // walkthrough used to assume EPS unconditionally, which
                // read as blank ("₹—") for lender/EV-EBITDA/EV-Sales
                // results (they use bookPerShare/ebitda/revenue instead)
                // and, worse, would have shown a P/E-style single
                // multiplication for EV-EBITDA/EV-Sales even once the
                // right number was plugged in — those two need the actual
                // enterprise-value bridge (× multiple, less net debt, ÷
                // shares), not a direct per-share multiply, since EBITDA
                // and revenue are company-level figures, not per-share ones.
                const isEv = est.model === 'ev-ebitda' || est.model === 'ev-sales'
                const metric = est.model === 'lender'
                  ? { nowLabel: 'What it\'s worth now', nowNoun: 'book value per share', now: est.bookPerShare,
                      forwardLabel: 'What it should be worth next year', forward: est.forwardBook, forwardNoun: 'per share',
                      fmt: n }
                  : est.model === 'ev-ebitda'
                  ? { nowLabel: 'What it earns now', nowNoun: 'EBITDA', now: est.ebitda,
                      forwardLabel: 'What it should earn next year', forward: est.forwardEbitda, forwardNoun: `${unit}`,
                      fmt: big }
                  : est.model === 'ev-sales'
                  ? { nowLabel: 'What it sells now', nowNoun: 'revenue', now: est.revenue,
                      forwardLabel: 'What it should sell next year', forward: est.forwardRevenue, forwardNoun: `${unit}`,
                      fmt: big }
                  : { nowLabel: 'What it earns now', nowNoun: 'profit per share', now: est.eps,
                      forwardLabel: 'What it should earn next year', forward: est.forwardEps, forwardNoun: 'per share',
                      fmt: n }

                return (
                  <>
                    <div className="space-y-2">
                      {est.projRevenue != null ? (
                        <>
                          <Step n="1" title="What it sells next year">
                            Growing at <span className="text-accent">{est.growthPct}%</span> ({est.growthLabel}),
                            revenue reaches <span className="text-slate-300">{cur}{big(est.projRevenue)} {unit}</span>.
                          </Step>
                          <Step n="2" title="What it keeps as profit">
                            At a <span className="text-accent">{est.marginPct}%</span> margin ({est.marginLabel}),
                            that's <span className="text-slate-300">{cur}{big(est.projProfit)} {unit}</span> of profit.
                            {est.marginTrendPct != null && Math.abs(est.marginTrendPct) >= 1 && (
                              <span className={est.marginTrendPct < 0 ? 'text-bear' : 'text-bull'}>
                                {' '}Margin has moved {est.marginTrendPct > 0 ? '+' : ''}{est.marginTrendPct} pts over 3 years.
                              </span>
                            )}
                            {/* The waterfall computes this margin from several
                                independent drivers rather than assuming one flat
                                rate — engine already exposes them (est.waterfallDrivers),
                                but nothing rendered them, so there was no way to
                                see WHICH driver (EBITDA margin, D&A, interest,
                                other income, tax) actually produced a given
                                margin, only the end result. */}
                            {est.waterfallDrivers && (
                              <ul className="mt-1 text-[11px] text-slate-600 space-y-0.5">
                                <li>EBITDA margin {est.waterfallDrivers.ebitdaMarginPct}% ({est.waterfallDrivers.ebitdaMarginSource})</li>
                                {est.waterfallDrivers.daToRevenuePct != null && (
                                  <li>D&A {est.waterfallDrivers.daToRevenuePct}% of revenue</li>
                                )}
                                {est.waterfallDrivers.netInterestToRevenuePct != null && (
                                  <li>Net interest {est.waterfallDrivers.netInterestToRevenuePct}% of revenue</li>
                                )}
                                {est.waterfallDrivers.otherIncomeToRevenuePct > 0 && (
                                  <li>Other income {est.waterfallDrivers.otherIncomeToRevenuePct}% of revenue ({est.waterfallDrivers.otherIncomeSource})</li>
                                )}
                                <li>Tax rate {est.waterfallDrivers.taxRatePct}% ({est.waterfallDrivers.taxRateSource})</li>
                              </ul>
                            )}
                          </Step>
                          <Step n="3" title="Split across the shares">
                            {est.dilutionPct > 0.1
                              ? <>Share count is growing {est.dilutionPct}% a year, so profit is split more ways: </>
                              : est.dilutionPct < -0.1
                              ? <>Share count is shrinking {Math.abs(est.dilutionPct)}% a year (buybacks), so profit is split fewer ways: </>
                              : <>Share count is steady, so that's </>}
                            <span className="text-slate-300">{cur}{n(est.forwardEps)}</span> per share.
                          </Step>
                        </>
                      ) : (
                        <>
                          <Step n="1" title={metric.nowLabel}>
                            <span className="text-slate-300">{cur}{metric.fmt(metric.now)}{isEv ? ` ${unit}` : ''}</span> of {metric.nowNoun}.
                          </Step>
                          <Step n="2" title={metric.forwardLabel}>
                            Growing at <span className="text-accent">{est.growthPct}%</span> ({est.growthLabel}) →{' '}
                            <span className="text-slate-300">{cur}{metric.fmt(metric.forward)}</span> {metric.forwardNoun}.
                            {est.model == null && est.epsPath?.startsWith('EPS compounded') && (
                              <span className="text-neutral"> Margins assumed unchanged — no revenue/profit history to project them from.</span>
                            )}
                          </Step>
                        </>
                      )}
                      <Step n={est.projRevenue != null ? '4' : '3'} title={isEv ? 'What buyers pay for that' : 'What buyers pay for those earnings'}>
                        Using {est.multipleLabel}: <span className="text-slate-300">{est.multiples.low}×</span> to{' '}
                        <span className="text-slate-300">{est.multiples.high}×</span>.
                      </Step>
                      {est.ownPeerBlend && (
                        <div className="mt-1.5 text-[11px] bg-navy-800/40 rounded-lg px-2.5 py-2 space-y-1">
                          <div className="text-slate-400">Own-history: <span className="text-slate-300">
                            {est.ownPeerBlend.own.low}×–{est.ownPeerBlend.own.high}×</span> (base {est.ownPeerBlend.own.base}×)</div>
                          <div className="text-slate-400">Peer-derived: <span className="text-slate-300">
                            {est.ownPeerBlend.peer.low}×–{est.ownPeerBlend.peer.high}×</span> (median {est.ownPeerBlend.peer.median}×,{' '}
                            {est.ownPeerBlend.peer.count} peer{est.ownPeerBlend.peer.count === 1 ? '' : 's'}
                            {est.ownPeerBlend.peer.screeningMode === 'fallback_all_confirmed' ? ' — screening fallback' : ''})</div>
                          <div className="text-slate-400">Blended @ {Math.round(est.ownPeerBlend.weight * 100)}% peer weight:{' '}
                            <span className="text-accent">{est.multiples.low}×–{est.multiples.high}×</span></div>
                          <div className={est.ownPeerBlend.premiumPct >= 30 || est.ownPeerBlend.premiumPct <= -30 ? 'text-neutral' : 'text-slate-500'}>
                            Peer premium to own-history: {est.ownPeerBlend.premiumPct >= 0 ? '+' : ''}{est.ownPeerBlend.premiumPct}%
                          </div>
                        </div>
                      )}
                    </div>

                    {isEv ? (
                      <div className="bg-navy-900/60 rounded px-3 py-2 space-y-1 font-mono text-[11px]">
                        <div className="text-slate-500">
                          {metric.nowNoun} × multiple = enterprise value, less net debt ({cur}{big(est.forwardNetDebt)} {unit}), ÷ {n(est.shares)} shares:
                        </div>
                        <div>({cur}{big(metric.forward)} {unit} × {est.multiples.low}× − {cur}{big(est.forwardNetDebt)} {unit}) ÷ shares = <span className="text-white">{cur}{n(est.target.low)}</span></div>
                        <div>({cur}{big(metric.forward)} {unit} × {est.multiples.base}× − {cur}{big(est.forwardNetDebt)} {unit}) ÷ shares = <span className="text-white">{cur}{n(est.target.base)}</span> <span className="text-slate-500">← middle</span></div>
                        <div>({cur}{big(metric.forward)} {unit} × {est.multiples.high}× − {cur}{big(est.forwardNetDebt)} {unit}) ÷ shares = <span className="text-white">{cur}{n(est.target.high)}</span></div>
                      </div>
                    ) : (
                      <div className="bg-navy-900/60 rounded px-3 py-2 space-y-1 font-mono text-[11px]">
                        <div className="text-slate-500">Multiply the last two together:</div>
                        <div>{cur}{metric.fmt(metric.forward)} × {est.multiples.low}× = <span className="text-white">{cur}{n(est.target.low)}</span></div>
                        <div>{cur}{metric.fmt(metric.forward)} × {est.multiples.base}× = <span className="text-white">{cur}{n(est.target.base)}</span> <span className="text-slate-500">← middle</span></div>
                        <div>{cur}{metric.fmt(metric.forward)} × {est.multiples.high}× = <span className="text-white">{cur}{n(est.target.high)}</span></div>
                      </div>
                    )}
                  </>
                )
              })()}

              {(est.multipleBasis === 'observed' || est.multipleBasis === 'conditional-own') && (
                <p className="text-slate-500">
                  The high and low ignore the most extreme 15% of days at each end — one panic
                  sell-off or one frenzy shouldn't set the range. These are <em>forward</em>
                  {' '}multiples: what buyers paid for earnings that hadn't arrived yet, which is
                  the only kind that can fairly be applied to a projection.
                  {est.multipleBasis === 'conditional-own' && (
                    <> Only years whose growth/ROE resembled this forecast were used — see the range's own label above.</>
                  )}
                </p>
              )}

              {/* A regression-based adjustment (this stock's own ROE/growth vs.
                  its multiple) is tried before falling back to this plain
                  historical band — its reasoning (why it wasn't trusted: R²
                  too low, too few years, or a year excluded for having no
                  overlapping price history) used to be computed and silently
                  discarded whenever this band won instead. Surfaced here the
                  same way Justified Multiples already discloses its own
                  working, rather than a second, differently-shaped narrative. */}
              {est.multipleSteps?.length > 0 && (
                <div>
                  <button onClick={() => setShowSteps(v => !v)}
                    className="text-[10px] text-slate-500 hover:text-slate-300">
                    {showSteps ? '▲' : '▼'} why this range, not a fitted one
                  </button>
                  {showSteps && (
                    <ul className="mt-1 space-y-0.5">
                      {est.multipleSteps.map((s, i) => (
                        <li key={i} className="text-[10px] text-slate-500">{s}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {/* This message named the wrong cause and the wrong number: it
                  said "not enough price history" and "25%", but a 'current'
                  basis now comes from the band-rejection guard and widens by
                  20%. The engine already writes the accurate reason into
                  multipleLabel, so it is shown rather than re-described here —
                  a hardcoded explanation of a computed state goes stale the
                  moment the computation changes, which is what happened. */}
              {est.multipleBasis === 'current' && (
                <p className="text-neutral">
                  ⚠ {est.multipleLabel}. A weaker basis than a measured band, so the range is
                  wider and less certain.
                </p>
              )}
              {est.multipleBasis === 'peer' && (
                <p className="text-neutral">
                  ⚠ {est.multipleLabel}. Peers are a reasonable stand-in, but they are other
                  companies — this stock may deserve a different multiple.
                </p>
              )}
              {est.financeability && (
                <p className="text-neutral">⚠ {est.financeability.note}</p>
              )}

              <div className="border-t border-navy-700/60 pt-2 space-y-1.5">
                <p className="text-slate-400 font-medium">What can break this</p>
                <p className="text-slate-500">
                  <span className="text-slate-400">Margins move.</span>{' '}
                  {est.projRevenue != null
                    ? `We used ${est.marginPct}% because that's roughly what it's been keeping. If costs rise faster than sales, profit lands below ${cur}${big(est.projProfit)} ${unit} and the whole range shifts down.`
                    : 'We assumed profit grows exactly as fast as the business. If costs rise faster, it earns less and the range shifts down.'}
                </p>
                <p className="text-slate-500">
                  <span className="text-slate-400">Buyers can permanently change their mind.</span>{' '}
                  If something structural shifts — a rule change, a lost advantage — people may
                  simply stop paying {est.multiples.base}× and settle lower for good. The range would
                  keep saying "cheap" while the price kept falling, because it's built on how this
                  stock <em>used to be</em> valued.
                </p>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function Step({ n, title, children }) {
  return (
    <div className="flex gap-2">
      <span className="shrink-0 w-4 h-4 rounded-full bg-navy-700 text-slate-300 text-[10px] flex items-center justify-center mt-0.5">{n}</span>
      <div>
        <div className="text-slate-400">{title}</div>
        <div className="text-slate-500">{children}</div>
      </div>
    </div>
  )
}

/**
 * EstimateRevisions — the correction loop, and the log of what's been corrected.
 *
 * Without this the estimate could be computed but never actually revised:
 * overrides were function arguments that vanished on reload. Every entry here is
 * an append-only row, so today's number always carries its reasoning with it.
 */
function EstimateRevisions({ state }) {
  const { setQualInputs, setTemporaryQuarter } = useApp()
  const tempQuarters = new Set(state.data?.temporaryQuarters || [])
  const [open, setOpen] = useState(false)
  const [factOpen, setFactOpen] = useState(false)
  const [docOpen, setDocOpen] = useState(false)
  const [seedItem, setSeedItem] = useState(null)
  const {
    estimate, overrides, revisions, rerating, commit, peerBand,
    guidanceAssessment, quarterlySuggestion, score, handledKeys, deferredLevers, relative,
  } = useEstimate(state)

  // growthDriftSuggestion() returns a fresh object on every render (never
  // memoized), so the auto-apply effect below saw its dependency "change" on
  // every render until overrides.growth caught up asynchronously — several
  // renders can happen in that window, each re-firing the effect and
  // committing the SAME suggestion again. This tracks the last suggestion
  // actually committed (by its content, not its object reference) so a
  // reference-different-but-value-identical re-render can't double-apply it.
  const lastAppliedSuggestionRef = useRef(null)

  // The user removed this exact suggestion (a 'cleared' growth row after the
  // row that applied it) — it isn't auto-applied again, only from a click.
  const quarterlyRemoved = !!quarterlySuggestion && (() => {
    const rows = revisions.filter(x => x.lever === 'growth').sort((a, b) => b.createdAt - a.createdAt)
    const applied = rows.findIndex(x => x.disposition === 'revised' && x.newValue === quarterlySuggestion.to)
    return applied > 0 && rows.slice(0, applied).some(x => x.disposition === 'cleared')
  })()

  const r = state.ratioResult
  const ctx = r ? {
    revenue: r.revenue, netProfit: r.netProfit, totalAssets: r.totalAssets,
    growth: estimate?.growth ?? null,
    margin: estimate?.marginPct != null ? estimate.marginPct / 100 : null,
    // Both lines, so a guided operating or gross margin can be converted to the
    // net figure the model runs on using this company's own ratio — rather than
    // being applied as if it were already net.
    netMargin: r.ratios?.netMargin?.value != null ? r.ratios.netMargin.value / 100 : null,
    opMargin:  r.ratios?.operatingMargin?.value != null ? r.ratios.operatingMargin.value / 100 : null,
    nim: r.ratios?.nim?.value ?? null,
    // For deriving a segment's share of revenue rather than asking for it.
    incomeHistory: state.data?.reportedIncomeHistory || [],
    // Segment percentages named in the annual report text — step 2 of the
    // precedence chain. Parsed here rather than stored, since the AR text is
    // already in state and the parse is cheap.
    arSegments: React.useMemo(
      () => extractSegmentShares(arTextOf(state.arData)), [state.arData]),
    userShares: state.guidance?.segmentShares || {},
    currency: state.data?.currency,
    // From state, not state.data: computeAll returns sectorType at the top
    // level and normalize never writes it onto `data`. Reading the wrong one
    // silently made every company look STANDARD — which hid the NIM fact type
    // for banks and let lender-specific classification fall through.
    sectorType: state.sectorType,
    // The year guidance horizons are counted from.
    baseFiscalYear: lastReported(state.data)?.fiscalYear || null,
  } : null

  // News is read for facts automatically — this is the main path, not the paste
  // box. Items already handled are filtered out so a dealt-with headline doesn't
  // come back every three minutes.
  const { actionable, incomplete, loading } = useNewsFacts(
    state.ticker, state.data?.name, ctx, handledKeys)

  // overrides is already "what's active right now, per lever" — activeOverrides()
  // in useEstimate.js stops at the most recent 'cleared' marker rather than
  // falling through to an earlier stored number, so a cleared lever simply
  // isn't a key here. No separate history scan needed to answer this.
  // Documents the user handed over (DocReadModal). Each fact is priced here,
  // against today's figures, by the same fact types news and manual entry use.
  const guidance = state.guidance || {}
  const docReads = guidance.docReads || []
  const docItems = []
  for (const doc of docReads) {
    doc.facts.forEach((f, i) => {
      const key = `doc:${doc.id}:f${i}`
      if (handledKeys.has(key)) return
      const impact = ctx ? computeFact(f.typeId, f.fields, ctx) : null
      docItems.push({ key, doc, fact: f, item: { title: f.quote, url: null, date: doc.at },
        impact: impact && !impact.error && !impact.note ? impact : null,
        problem: impact?.error || null, info: impact?.note || null })
    })
  }
  // What to use when several statements speak to growth (engine/evidence.js).
  const evidence = rankEvidence(docReads, activeGuidance(state.guidance), ctx || {})
  for (const a of docItems) a.rank = evidence.roleOf(a.key)
  const docWithdrawn = docReads.flatMap(doc => doc.withdrawn.map((w, i) => ({ key: `doc:${doc.id}:w${i}`, doc, w })))
    .filter(x => !handledKeys.has(x.key))
  const saveGuidance = patch => setQualInputs({ guidance: { ...(state.guidance || {}), ...patch } })

  const levers = Object.keys(overrides)
  const pending = actionable.length + incomplete.length + docItems.length + docWithdrawn.length

  // A conflicting forecast is presented, not applied. Keeping the current
  // assumption is recorded too — "someone looked and stayed" is a different fact
  // from "nobody looked", and only the log can tell them apart later.
  const keepCurrent = (a) => commit({
    lever: 'growth', disposition: 'dismissed', trigger: 'news',
    factType: a.parsed.typeId, reason: `Kept current assumption over: ${a.item.title}`,
    sourceKey: a.key,
  })

  // A fully-specified news fact used to be applied without asking — the
  // reasoning was "the guards make it safe, not the prompt" (factImpact
  // rejects inputs that fail a sanity check against the company's own
  // numbers). In practice that let a single news item silently override the
  // standing growth/margin assumption everywhere in the app with nothing on
  // screen distinguishing "the app decided this passed its guardrails" from
  // "you reviewed and chose this" — worth a tap regardless of how
  // well-specified the fact is. Every actionable item now requires an
  // explicit apply, same as the conflict-fact case already did.
  const applyItem = React.useCallback(async (a) => {
    const entries = [a.impact, a.impact.second].filter(Boolean)
    for (const imp of entries) {
      await commit({
        lever: imp.lever, oldValue: imp.from ?? null, newValue: imp.to, years: imp.years ?? null,
        disposition: 'revised', trigger: 'news',
        factType: a.parsed.typeId, factFields: a.parsed.fields, steps: imp.steps,
        reason: a.item.title, sourceKey: a.key,
        sourceItem: { title: a.item.title, url: a.item.url, date: a.item.date },
      })
    }
  }, [commit])

  // Applying guidance from a document also makes it the yardstick quarterly
  // results are tracked against (guidanceTracking.js).
  const applyDocItem = async (a) => {
    const entries = [a.impact, a.impact.second].filter(Boolean)
    for (const imp of entries) {
      await commit({
        lever: imp.lever, oldValue: imp.from ?? null, newValue: imp.to, years: imp.years ?? null,
        disposition: 'revised', trigger: 'document',
        factType: a.fact.typeId, factFields: a.fact.fields, steps: imp.steps,
        reason: `${a.doc.title}: ${a.fact.quote}`, sourceKey: a.key,
        sourceItem: { title: `${a.doc.title}: ${a.fact.quote}`, url: null, date: a.doc.at },
      })
    }
    const f = a.fact.fields
    if (a.fact.typeId === 'growth_guidance' && f.fiscalYear && f.scope !== 'segment' && f.scope !== 'macro') {
      saveGuidance({ revenueGuidance: f.mode === 'target'
        ? { fiscalYear: f.fiscalYear, value: f.targetRevenue, unit: 'absolute', status: 'live', source: a.doc.title, at: Date.now() }
        : { fiscalYear: f.fiscalYear, value: +f.growthPct, unit: 'growthPct', status: 'live', source: a.doc.title, at: Date.now() } })
    }
    if (a.fact.typeId === 'margin_guidance' && a.impact?.lever === 'margin') {
      // Stored as the net margin it converts to — what the model runs on.
      saveGuidance({ marginGuidance: { fiscalYear: f.fiscalYear || null, value: a.impact.to * 100,
        stated: `${f.targetPct}% ${f.marginKind}`, status: 'live', source: a.doc.title, at: Date.now() } })
    }
  }

  const disposeDocItem = (a, disposition) => commit({
    lever: leverOf(a.fact.typeId), disposition, trigger: 'document',
    factType: a.fact.typeId, reason: `${a.doc.title}: ${a.fact.quote}`, sourceKey: a.key,
  })

  // Guidance management says it will miss stops being the yardstick.
  const markWithdrawn = async (x) => {
    const key = x.w.metric === 'revenue' ? 'revenueGuidance' : 'marginGuidance'
    const cur = guidance[key]
    saveGuidance({ [key]: cur && (!x.w.fiscalYear || cur.fiscalYear === x.w.fiscalYear)
      ? { ...cur, status: 'withdrawn', withdrawnAt: Date.now(), withdrawnBy: x.doc.title }
      : { fiscalYear: x.w.fiscalYear, value: null, was: x.w.was, status: 'withdrawn', withdrawnAt: Date.now(), withdrawnBy: x.doc.title } })
    await commit({ lever: null, disposition: 'noted', trigger: 'document', sourceKey: x.key,
      reason: `${x.doc.title}: ${x.w.fiscalYear || ''} ${x.w.metric} guidance withdrawn${x.w.was ? ` (was ${x.w.was})` : ''}` })
  }

  const addNotesToOutlook = (doc) => {
    const date = new Date(doc.at).toISOString().slice(0, 10)
    const block = `${doc.title} (${date}):\n` + doc.notes.map(n => `• ${n.topic ? `${n.topic}: ` : ''}${n.text}`).join('\n')
    const prev = state.arData?.outlook?.text || ''
    setQualInputs({
      arData: setManualGuidance(state.arData, 'outlook', prev ? `${block}\n\n${prev}` : block, date),
      guidance: { ...(state.guidance || {}), docReads: docReads.map(d => (d.id === doc.id ? { ...d, notesAdded: true } : d)) },
    })
  }
  const removeDoc = (doc) => {
    if (!window.confirm(`Remove "${doc.title}"? Revisions already applied from it stay.`)) return
    saveGuidance({ docReads: docReads.filter(d => d.id !== doc.id) })
  }

  // Removing an override commits an explicit "stop overriding this lever"
  // marker rather than replaying whatever number preceded it. Chain-based
  // undo (restore x.oldValue) depended on that stored value being correct —
  // but a stale or duplicate-applied entry can have oldValue equal to
  // newValue, which made undo silently do nothing (the exact failure this
  // replaces). Clearing always lands on the engine's own freshly-computed
  // default (revenue CAGR, 3-yr average margin, etc. — see activeOverrides
  // in useEstimate.js, which treats 'cleared' as authoritative and does not
  // fall through to an earlier stored number), regardless of history.
  const clearOverride = (lever) => commit({
    lever, disposition: 'cleared', trigger: 'cleared',
    reason: `Cleared — back to the app's own computed default`,
  })

  // Dismiss and defer are logged, not just hidden. "Someone looked and judged it
  // immaterial" is a different fact from "nobody looked", and only the log can
  // tell them apart later.
  const disposeItem = (a, disposition) => commit({
    lever: leverOf(a.parsed.typeId), disposition, trigger: 'news',
    factType: a.parsed.typeId, reason: a.item.title, sourceKey: a.key,
    sourceItem: { title: a.item.title, url: a.item.url, date: a.item.date },
  })

  // Reported results are the most mechanical input there is — actual revenue
  // against a standing assumption, no interpretation anywhere in it. Asking
  // permission to act on arithmetic the app has already done, from numbers the
  // user pasted themselves, is the same mistake as the news prompt was.
  React.useEffect(() => {
    if (!quarterlySuggestion || quarterlyRemoved) return
    // Guard by CONTENT, checked synchronously before the async commit starts —
    // a content-identical suggestion re-rendered with a fresh object reference
    // (see lastAppliedSuggestionRef above) must not re-trigger commit() even
    // though the effect's own dependency array sees it as "changed".
    const signature = `${quarterlySuggestion.lever}:${quarterlySuggestion.from}:${quarterlySuggestion.to}`
    if (lastAppliedSuggestionRef.current === signature) return
    lastAppliedSuggestionRef.current = signature

    let cancelled = false
    ;(async () => {
      if (cancelled) return
      await commit({
        lever: quarterlySuggestion.lever, years: quarterlySuggestion.years ?? null,
        oldValue: quarterlySuggestion.from, newValue: quarterlySuggestion.to,
        disposition: 'revised', trigger: 'quarterly-auto',
        steps: quarterlySuggestion.steps, reason: quarterlySuggestion.reason,
      })
    })()
    return () => { cancelled = true }
    // Once committed, the override exists and growthDriftSuggestion returns null
    // (it is gated on !overrides.growth), so this stops recomputing a truthy
    // suggestion at all once that catches up — the ref above only covers the
    // async gap until it does.
  }, [quarterlySuggestion, quarterlyRemoved, commit])

  const applyQuarterly = () => commit({
    lever: quarterlySuggestion.lever, years: quarterlySuggestion.years ?? null,
    oldValue: quarterlySuggestion.from, newValue: quarterlySuggestion.to,
    disposition: 'revised', trigger: 'quarterly-manual',
    steps: quarterlySuggestion.steps, reason: quarterlySuggestion.reason,
  })

  return (
    <div className="bg-navy-800/40 rounded-lg overflow-hidden">
      <button onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-3 py-2 text-xs text-slate-300 hover:text-white">
        <span>
          📌 Events &amp; revisions
          {levers.length > 0 && <span className="text-accent ml-1.5">{levers.length} applied</span>}
          {pending > 0 && <span className="text-neutral ml-1.5">· {pending} to review</span>}
          {deferredLevers.length > 0 && <span className="text-neutral ml-1.5">· {deferredLevers.join(', ')} under review</span>}
        </span>
        <span className="text-slate-500">{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div className="px-3 pb-3 space-y-3 text-xs">
          {/* How the last frozen estimate has actually fared. */}
          {score && (
            <div className="bg-navy-900/60 rounded px-2.5 py-2 text-[11px]">
              <span className="text-slate-500">Last estimate, {score.elapsedDays}d ago: </span>
              <span className={score.outcome === 'below-range' ? 'text-bear'
                : score.outcome === 'above-range' ? 'text-bull' : 'text-slate-300'}>
                price is {score.outcome === 'in-range' ? 'inside the range'
                  : score.outcome === 'above-range' ? 'above the range' : 'below the range'}
              </span>
              <span className="text-slate-600"> ({score.vsBasePct >= 0 ? '+' : ''}{score.vsBasePct}% vs base)</span>
              {!score.matured && <span className="text-slate-600"> · still within its horizon</span>}
            </div>
          )}

          {/* Reported results — applied on arrival, shown here only in passing. */}
          {quarterlySuggestion && (
            <div className="border border-accent/40 rounded-lg p-2.5 space-y-1">
              <div className="text-[11px] text-slate-300">📊 {quarterlySuggestion.reason}</div>
              {quarterlySuggestion.steps.map((x, i) => (
                <div key={i} className="text-[11px] text-slate-500">{x}</div>
              ))}
              {quarterlyRemoved ? (
                <div className="text-[11px] text-slate-500">
                  You removed this ·{' '}
                  <button onClick={applyQuarterly} className="text-accent hover:text-accent-light">
                    Apply growth {(quarterlySuggestion.from * 100).toFixed(1)}% → {(quarterlySuggestion.to * 100).toFixed(1)}%
                  </button>
                </div>
              ) : (
                <div className="text-[11px] text-slate-500">
                  applying — growth {(quarterlySuggestion.from * 100).toFixed(1)}% → {(quarterlySuggestion.to * 100).toFixed(1)}%
                </div>
              )}
            </div>
          )}

          {guidanceAssessment && !quarterlySuggestion && (
            <div className="text-[11px] text-slate-500">📊 {guidanceAssessment.note}</div>
          )}

          {/* Complete items are applied on arrival; this is only ever a brief
              flash before they move into the log below. */}
          {actionable.map(a => (
            evidence.newsRole(a.parsed.typeId).role === 'check'
              ? <CheckFact key={a.key} label="Order / contract" quote={a.item.title}
                  why={evidence.newsRole(a.parsed.typeId).why} onNoted={() => disposeItem(a, 'dismissed')} />
              : a.impact?.conflict
              ? <ConflictFact key={a.key} a={a}
                  onUse={() => applyItem(a)} onKeep={() => keepCurrent(a)} />
              : <NewsFact key={a.key} a={a}
                  onApply={() => applyItem(a)}
                  onDefer={() => disposeItem(a, 'deferred')}
                  onDismiss={() => disposeItem(a, 'dismissed')} />
          ))}

          {/* Items that matter but don't state their size — these hold a bar open. */}
          {incomplete.map(a => (
            <NewsFact key={a.key} a={a}
              onOpen={() => { setSeedItem(a.item); setFactOpen(true) }}
              onDefer={() => disposeItem(a, 'deferred')}
              onDismiss={() => disposeItem(a, 'dismissed')} />
          ))}

          {loading && pending === 0 && <p className="text-[11px] text-slate-600">Checking news…</p>}

          {rerating?.detected && (
            <div className="text-[11px] text-neutral bg-neutral/10 rounded px-2 py-1.5">
              ⚑ {rerating.summary}
              {rerating.sectorContext && (
                <div className="text-slate-400 mt-0.5">{rerating.sectorContext.label}</div>
              )}
              {/* rerating.cause.sourceItem (useEstimate.js) is the same
                  {title,url,date} shape a news item's own seedItem carries —
                  without setting it here, this button opened the modal with
                  seedItem left at whatever it last was (often null), so the
                  actual article behind "following <headline>" was never
                  shown, even though its URL was sitting right there on the
                  applied revision that caused this flag in the first place. */}
              <button onClick={() => { setSeedItem(rerating.cause?.sourceItem || null); setFactOpen(true) }}
                className="text-accent hover:text-accent-light ml-1">review</button>
            </div>
          )}
          {peerBand && (
            <div className="text-[11px] text-slate-500">
              Peers trade at {peerBand.low}–{peerBand.high}× (median {peerBand.median}×, {peerBand.count} companies)
            </div>
          )}

          {docReads.map(doc => {
            const items = docItems.filter(a => a.doc.id === doc.id)
            const wd = docWithdrawn.filter(x => x.doc.id === doc.id)
            return (
              <div key={doc.id} className="space-y-1.5">
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="text-slate-300">📄 {doc.title}</span>
                  <span className="text-slate-600">{new Date(doc.at).toLocaleDateString()}</span>
                  <button onClick={() => removeDoc(doc)} className="ml-auto text-[10px] text-slate-600 hover:text-bear">remove</button>
                </div>
                {wd.map(x => (
                  <div key={x.key} className="rounded-lg p-2.5 space-y-1 border border-neutral/40 bg-neutral/5">
                    <div className="text-[11px] text-slate-300">⚑ {x.w.fiscalYear} {x.w.metric} guidance withdrawn{x.w.was ? ` — was ${x.w.was}` : ''}</div>
                    <div className="text-[10px] text-slate-500 italic">"{x.w.quote}"</div>
                    <div className="flex items-center gap-3 pt-0.5">
                      <button onClick={() => markWithdrawn(x)} className="text-[11px] text-accent hover:text-accent-light">Stop tracking it</button>
                      <button onClick={() => commit({ lever: null, disposition: 'dismissed', trigger: 'document', sourceKey: x.key, reason: `${doc.title}: kept ${x.w.fiscalYear} guidance` })}
                        className="text-[11px] text-slate-600 hover:text-bear ml-auto">Not material</button>
                    </div>
                  </div>
                ))}
                {items.map(a => a.rank.role !== 'use' ? (
                  <CheckFact key={a.key} label={FACT_LABEL[a.fact.typeId] || a.fact.typeId} quote={a.fact.quote}
                    why={a.rank.why} superseded={a.rank.role === 'superseded'}
                    onNoted={() => disposeDocItem(a, 'dismissed')} />
                ) : (
                  <DocFact key={a.key} a={a}
                    onApply={() => applyDocItem(a)}
                    onOpen={() => { setSeedItem(a.item); setFactOpen(true) }}
                    onDefer={() => disposeDocItem(a, 'deferred')}
                    onDismiss={() => disposeDocItem(a, 'dismissed')} />
                ))}
                {doc.notes.length > 0 && (
                  <details className="rounded-lg border border-navy-700 px-2.5 py-1.5">
                    <summary className="text-[11px] text-slate-400 cursor-pointer">
                      {doc.notes.length} note{doc.notes.length > 1 ? 's' : ''} — no figure to apply
                      {doc.notesAdded && <span className="text-slate-600"> · in Outlook</span>}
                    </summary>
                    <div className="space-y-1 pt-1.5">
                      {doc.notes.map((n, i) => (
                        <div key={i} className="text-[11px]">
                          <span className="text-slate-300">{n.topic}{n.kind === 'temporary' ? ' (temporary)' : ''}: </span>
                          <span className="text-slate-400">{n.text}</span>
                          {n.kind === 'temporary' && n.quarter && (
                            <button onClick={() => setTemporaryQuarter(n.quarter, !tempQuarters.has(n.quarter))}
                              className="ml-1.5 text-accent hover:text-accent-light">
                              {tempQuarters.has(n.quarter) ? `✓ ${n.quarter} left out of run-rates — undo` : `Leave ${n.quarter} out of run-rates`}
                            </button>
                          )}
                        </div>
                      ))}
                      {!doc.notesAdded && (
                        <button onClick={() => addNotesToOutlook(doc)} className="text-[11px] text-accent hover:text-accent-light">
                          Add to Outlook (feeds Quality &amp; Moat and the AI verdict)
                        </button>
                      )}
                    </div>
                  </details>
                )}
              </div>
            )
          })}

          <div className="flex items-center gap-4">
            <button onClick={() => setDocOpen(true)} className="text-[11px] text-accent hover:text-accent-light">
              📄 Read a document
            </button>
            <button onClick={() => { setSeedItem(null); setFactOpen(true) }}
              className="text-[11px] text-accent hover:text-accent-light">
              + Record something else
            </button>
          </div>

          {levers.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-navy-700/60">
              <div className="text-[10px] uppercase tracking-wide text-slate-600">Active overrides</div>
              {levers.map(lever => (
                <div key={lever} className="flex items-center gap-2 text-[11px]">
                  <span className="text-slate-400 capitalize shrink-0">{lever}</span>
                  <span className="font-mono text-slate-300 shrink-0">{fmtLever(lever, overrides[lever])}</span>
                  <span className="text-slate-600 truncate">{overrideSourceLabel(revisions, lever)}</span>
                  <button onClick={() => clearOverride(lever)}
                    className="text-[10px] text-slate-500 hover:text-bear ml-auto shrink-0">
                    remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <FactInputModal
        open={factOpen} onClose={() => { setFactOpen(false); setSeedItem(null) }}
        ctx={ctx} rerating={rerating} onCommit={commit} sourceItem={seedItem} />
      <DocReadModal open={docOpen} onClose={() => setDocOpen(false)}
        data={state.data} sectorType={state.sectorType}
        onRead={doc => saveGuidance({ docReads: [doc, ...docReads] })} />
    </div>
  )
}

/**
 * One news-derived item. Actionable ones show the computed change and wait
 * for an explicit tap to apply; incomplete ones name the missing fact and
 * open the form to supply it.
 */
function NewsFact({ a, onApply, onOpen, onDefer, onDismiss }) {
  const high = a.severity === 'high'
  return (
    <div className={`rounded-lg p-2.5 space-y-1.5 border ${
      high ? 'border-neutral/40 bg-neutral/5' : 'border-navy-700'}`}>
      <div className="text-[11px] text-slate-300">{high && '⚑ '}{a.item.title}</div>

      {a.impact?.lever ? (
        <>
          {a.impact.steps.map((s, i) => <div key={i} className="text-[10px] text-slate-500">{s}</div>)}
          <div className="text-[11px]">
            <span className="text-slate-500 capitalize">{a.impact.lever}</span>{' '}
            <span className="font-mono text-slate-400">{fmtLever(a.impact.lever, a.impact.from)}</span>
            <span className="text-slate-600"> → </span>
            <span className={`font-mono ${a.impact.to > a.impact.from ? 'text-bull' : 'text-bear'}`}>
              {fmtLever(a.impact.lever, a.impact.to)}
            </span>
          </div>
        </>
      ) : (
        <div className="text-[10px] text-neutral">
          Needs {a.parsed.missing.map(m => m.ask).join(', ')} before it can be priced.
        </div>
      )}

      <div className="flex items-center gap-3 pt-0.5">
        {a.impact?.lever
          ? <button onClick={onApply} className="text-[11px] text-accent hover:text-accent-light">Apply</button>
          : <button onClick={onOpen} className="text-[11px] text-accent hover:text-accent-light">Add the missing bit</button>}
        <button onClick={onDefer} className="text-[11px] text-slate-500 hover:text-slate-300">Defer</button>
        <button onClick={onDismiss} className="text-[11px] text-slate-600 hover:text-bear ml-auto">Not material</button>
      </div>
    </div>
  )
}

const FACT_LABEL = { growth_guidance: 'Revenue guidance', margin_guidance: 'Margin guidance', contract: 'Contract',
  order_book: 'Order book', capacity: 'Capacity', capex: 'Capex', subsidy: 'Subsidy', input_cost: 'Input cost',
  segment_loss: 'Business line lost', nim_change: 'NIM' }

/** A statement a stronger one already covers: shown with the reason, not priced. */
function CheckFact({ label, quote, why, superseded, onNoted }) {
  return (
    <div className="rounded-lg p-2.5 space-y-1 border border-navy-700/60">
      <div className="text-[11px] text-slate-400">{label} · <span className="text-slate-500">{superseded ? 'superseded' : 'cross-check'}</span></div>
      {quote && <div className="text-[10px] text-slate-600 italic">"{quote}"</div>}
      {why && <div className="text-[10px] text-slate-400">{why}</div>}
      <button onClick={onNoted} className="text-[11px] text-slate-500 hover:text-slate-300">Noted</button>
    </div>
  )
}

/** One fact read from a document: its quote, what it changes, and the buttons. */
function DocFact({ a, onApply, onOpen, onDefer, onDismiss }) {
  const label = FACT_LABEL[a.fact.typeId] || a.fact.typeId
  return (
    <div className="rounded-lg p-2.5 space-y-1.5 border border-navy-700">
      <div className="text-[11px] text-slate-300">{label}</div>
      <div className="text-[10px] text-slate-500 italic">"{a.fact.quote}"</div>
      {a.impact?.lever ? (
        <>
          {a.impact.steps.map((s, i) => <div key={i} className="text-[10px] text-slate-500">{s}</div>)}
          {a.rank?.extra && <div className="text-[10px] text-slate-400">{a.rank.extra}</div>}
          <div className="text-[11px]">
            <span className="text-slate-500 capitalize">{a.impact.lever}</span>{' '}
            <span className="font-mono text-slate-400">{fmtLever(a.impact.lever, a.impact.from)}</span>
            <span className="text-slate-600"> → </span>
            <span className={`font-mono ${a.impact.to > a.impact.from ? 'text-bull' : 'text-bear'}`}>
              {fmtLever(a.impact.lever, a.impact.to)}
            </span>
          </div>
        </>
      ) : a.info ? (
        <div className="text-[10px] text-slate-400">{a.info}</div>
      ) : (
        <div className="text-[10px] text-neutral">{a.problem || "Can't be priced from what the document states."}</div>
      )}
      <div className="flex items-center gap-3 pt-0.5">
        {a.impact?.lever
          ? <button onClick={onApply} className="text-[11px] text-accent hover:text-accent-light">Apply</button>
          : !a.info && <button onClick={onOpen} className="text-[11px] text-accent hover:text-accent-light">Fill it in</button>}
        <button onClick={onDefer} className="text-[11px] text-slate-500 hover:text-slate-300">Defer</button>
        <button onClick={onDismiss} className="text-[11px] text-slate-600 hover:text-bear ml-auto">Not material</button>
      </div>
    </div>
  )
}

function fmtLever(lever, v) {
  if (v == null) return '—'
  return lever === 'multiple' ? `${(+v).toFixed(1)}×` : `${(v * 100).toFixed(1)}%`
}

/**
 * A forecast that contradicts the standing assumption.
 *
 * Shown rather than applied, because neither side wins on principle: the
 * assumption is measured history and stale by construction, the forecast is
 * forward-looking but from a party with no accountability. The app has extracted
 * both, identified that they collide, and computed what either would mean — the
 * remaining step is a judgement, and one tap either way records it.
 */
function ConflictFact({ a, onUse, onKeep }) {
  const cf = a.impact.conflict
  return (
    <div className="rounded-lg p-2.5 space-y-2 border border-neutral/40 bg-neutral/5">
      <div className="text-[11px] text-slate-300">{a.item.title}</div>
      <div className="grid grid-cols-2 gap-2">
        <button onClick={onKeep}
          className="text-left rounded px-2 py-1.5 border border-navy-700 hover:border-slate-500 transition-colors">
          <div className="text-[11px] text-slate-300">Keep {cf.currentPct}%</div>
          <div className="text-[10px] text-slate-600">{cf.currentLabel}</div>
        </button>
        <button onClick={onUse}
          className="text-left rounded px-2 py-1.5 border border-accent/50 hover:border-accent transition-colors">
          <div className="text-[11px] text-accent">Use {cf.proposedPct}%</div>
          <div className="text-[10px] text-slate-600">{cf.proposedLabel}</div>
        </button>
      </div>
      <div className="text-[10px] text-slate-600">{a.impact.steps[2]}</div>
    </div>
  )
}

const sign = v => (v == null ? '—' : (v >= 0 ? '+' : '') + v)

/** Whatever AR text is available, flattened for segment extraction. */
function arTextOf(arData) {
  if (!arData) return ''
  if (typeof arData === 'string') return arData
  const parts = []
  if (arData.text) parts.push(arData.text)
  if (Array.isArray(arData.blocks)) {
    for (const b of arData.blocks) parts.push(typeof b === 'string' ? b : (b?.text || ''))
  }
  for (const v of Object.values(arData)) {
    if (typeof v === 'string' && v.length > 200) parts.push(v)
  }
  return parts.join('\n')
}

/**
 * Justified multiples and the app's own estimate.
 *
 * They answer different questions and are not two versions of one number:
 * justified multiples are a VALUATION — what the fundamentals say the business
 * is worth now, sitting alongside fair value as a second route to the same
 * question. The app target is a PROJECTION — where the price may go, from
 * what the market has paid applied to projected earnings.
 *
 * The form picker belongs to the valuation, because several forms can be
 * simultaneously valid for one company. The sector default is a rule rather than
 * a score, so it can be inspected and overridden; switching it recomputes
 * locally and triggers nothing else.
 */
// "Moat & governance ₹X (+n%) · Wide moat → 10-yr advantage · +0.5% cost of equity (…)"
function AdjustedLine({ cur, value, upside, base, detail, adj }) {
  const diff = base > 0 ? Math.round(((value - base) / base) * 100) : null
  return (
    <div className="mt-1 pl-2 border-l-2 border-accent/40">
      <div className="flex items-baseline justify-between gap-2 min-w-0">
        <span className="text-[11px] text-slate-400 shrink-0">With moat &amp; governance</span>
        <span className="font-mono text-slate-200 text-right">
          {cur}{Math.round(value).toLocaleString('en-IN')}
          {upside != null && (
            <span className={`ml-1.5 text-[11px] ${upside >= 0 ? 'text-bull' : 'text-bear'}`}>{upside >= 0 ? '+' : ''}{upside}%</span>
          )}
          {diff != null && diff !== 0 && <span className="ml-1.5 text-[10px] text-slate-500">({diff > 0 ? '+' : ''}{diff}% vs original)</span>}
        </span>
      </div>
      <div className="text-[10px] text-slate-600 mt-0.5">{adjustmentLabel(adj)}{detail ? ` · ${detail}` : ''}</div>
      {!(adj.checked.pledge && adj.checked.relatedParty && adj.checked.promoterHolding) && (
        <div className="text-[10px] text-neutral mt-0.5">
          Governance only partly checked — {[!adj.checked.pledge && 'no pledge data', !adj.checked.relatedParty && 'no related-party data',
            !adj.checked.promoterHolding && 'no shareholding history'].filter(Boolean).join(', ')}. Missing data adds no premium; it isn't a clean result.
        </div>
      )}
    </div>
  )
}

function IntrinsicAdjusted({ state, cur, base }) {
  const { adjusted } = useEstimate(state)
  if (!adjusted?.dcf) return null
  const w = state.valuation?.assumptions?.wacc
  return (
    <div className="px-3 -mt-1">
      <AdjustedLine cur={cur} value={adjusted.dcf.value} base={base}
        upside={state.ratioResult?.price > 0 ? Math.round(((adjusted.dcf.value - state.ratioResult.price) / state.ratioResult.price) * 1000) / 10 : null}
        detail={`WACC ${(w * 100).toFixed(1)}% → ${(adjusted.dcf.wacc * 100).toFixed(1)}%, growth fades to terminal over ${adjusted.dcf.fadeYears} years (was 5)`}
        adj={adjusted.adj} />
    </div>
  )
}

function TwoEstimates({ state }) {
  const { estimate, justified, adjusted, form, setForm, sanity, riskFree, erp, refreshRate } = useEstimate(state)
  const cur = state.data?.currency === 'INR' ? '₹' : '$'
  const n = v => (v == null ? '—' : Math.round(v).toLocaleString('en-IN'))
  const [showSteps, setShowSteps] = useState(false)

  if (!estimate && !justified) return null

  return (
    <div className="bg-navy-800/40 rounded-lg p-3 space-y-2.5 text-xs">
      {/* Estimate 1 */}
      <div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="text-slate-500 shrink-0 flex items-center gap-1">
            Justified Multiples
            {justified?.ok && <ProvenanceTag tier={justified.tier} compact />}
          </span>
          {justified?.ok ? (
            <span className="font-mono text-slate-200 text-right">
              {cur}{n(justified.target.base)}
              {justified.upside?.base != null && (
                <span className={`ml-1.5 text-[11px] ${justified.upside.base >= 0 ? 'text-bull' : 'text-bear'}`}>
                  {justified.upside.base >= 0 ? '+' : ''}{justified.upside.base}%
                </span>
              )}
            </span>
          ) : <span className="text-slate-600 text-[11px] text-right">not available</span>}
        </div>
        <div className="text-[10px] text-slate-600 mt-0.5">
          {justified?.ok
            ? `${justified.multipleLabel} ${justified.multiples.base}× on current ${justified.baseLabel} · ${justified.requiredReturnLabel}`
            : (justified?.note || 'Fundamentals-based')}
          {riskFree?.asOf && justified?.ok && (
            <span className="text-slate-700"> · rate as of {riskFree.asOf}</span>
          )}
        </div>
        {/* The same valuation with Moat & Quality applied — beside the original, not instead of it. */}
        {adjusted?.justified?.ok && (
          <AdjustedLine cur={cur} value={adjusted.justified.target.base} upside={adjusted.justified.upside?.base}
            base={justified?.ok ? justified.target.base : null}
            detail={`${adjusted.justified.multipleLabel} ${adjusted.justified.multiples.base}× · ${adjusted.justified.requiredReturnLabel}`}
            adj={adjusted.adj} />
        )}
        {(riskFree?.stale || riskFree?.rate == null || erp?.stale || erp?.erp == null) && (
          <div className="text-[10px] text-neutral mt-0.5">
            {riskFree?.note} {erp?.note}
            <button onClick={() => refreshRate?.()} title="Uses your Gemini key"
              className="text-accent hover:text-accent-light ml-1.5">↻ refresh</button>
          </div>
        )}

        {/* Form picker — only where more than one form applies. */}
        {justified?.ok && justified.availableForms?.length > 1 && (
          <div className="flex flex-wrap gap-1 mt-1.5">
            {justified.availableForms.map(f => (
              <button key={f} onClick={() => setForm(f === form ? null : f)}
                className={`text-[10px] px-1.5 py-0.5 rounded border transition-colors ${
                  justified.form === f
                    ? 'border-accent/60 text-accent bg-navy-800'
                    : 'border-navy-700 text-slate-500 hover:text-slate-300'}`}>
                {FORM_SHORT[f] || f}
              </button>
            ))}
          </div>
        )}

        {/* The derivation was already computed (justified.multipleSteps) but
            never rendered anywhere — surfacing it here rather than adding a
            second, separate narrative. */}
        {justified?.ok && justified.multipleSteps?.length > 0 && (
          <div className="mt-1.5">
            <button onClick={() => setShowSteps(v => !v)}
              className="text-[10px] text-slate-500 hover:text-slate-300">
              {showSteps ? '▲' : '▼'} why
            </button>
            {showSteps && (
              <ul className="mt-1 space-y-0.5">
                {justified.multipleSteps.map((s, i) => (
                  <li key={i} className="text-[10px] text-slate-500">{s}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {/* Estimate 2 */}
      <div className="pt-2 border-t border-navy-800">
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="text-slate-500 shrink-0">App Target</span>
          {estimate?.ok ? (
            <span className={`font-mono text-right ${
              sanity?.reliable === false ? 'text-slate-500 line-through decoration-neutral/60' : 'text-slate-200'}`}>
              {cur}{n(estimate.target.low)} – {cur}{n(estimate.target.high)}
              {estimate.upside?.base != null && (
                <span className={`ml-1.5 text-[11px] ${estimate.upside.base >= 0 ? 'text-bull' : 'text-bear'}`}>
                  {estimate.upside.base >= 0 ? '+' : ''}{estimate.upside.base}%
                </span>
              )}
            </span>
          ) : <span className="text-slate-600 text-[11px] text-right">not available</span>}
        </div>
        <div className="text-[10px] text-slate-600 mt-0.5">
          {estimate?.ok ? `Market-based · ${estimate.multipleLabel}` : (estimate?.note || 'Market-based')}
        </div>
      </div>
    </div>
  )
}

const FORM_SHORT = { pe: 'P/E', pb: 'P/B', evEbitda: 'EV/EBITDA', evSales: 'EV/Sales' }

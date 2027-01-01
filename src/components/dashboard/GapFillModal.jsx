import React, { useState, useEffect, useMemo } from 'react'
import { findMissingBaseMetrics, TABLE_INFO , expandHintsForTable } from '../../engine/dataGaps.js'
import { tagPastedRows, screenerVintages } from '../../utils/pasteParser.js'
import { readTable, tagLineItems } from '../../engine/sections.js'
import { useApp } from '../../store/AppContext.jsx'
import LineSummary from './LineSummary.jsx'
import Modal from '../Modal.jsx'

const STEP_ICON = { income: '📊', balance: '⚖️', cashflow: '💵' }

const screenerUrl = (ticker) =>
  ticker
    ? `https://www.screener.in/company/${ticker.replace(/\.(NS|BO)$/i, '').toUpperCase()}/consolidated/`
    : null

// Screener reports financials in ₹ Crore; the app stores absolute currency.
// Scale pasted numbers for Indian tickers so they line up with Yahoo data.
// Screener reports in ₹ Crore; the app stores absolute currency. Scale pasted
// numbers when the loaded stock is INR (Indian). Uses currency (reliable) with
// the exchange suffix as a fallback — the raw ticker often lacks .NS/.BO.
const pasteScale = (currency, ticker) =>
  (currency === 'INR' || /.(NS|BO)$/i.test(ticker || '')) ? 1e7 : 1

export default function GapFillModal({ open, onClose, ratioResult, ticker, onApply }) {
  const { state: appState } = useApp()
  const currency = appState?.data?.currency
  const data     = appState?.data
  // Stable plan captured when the modal opens. We must NOT drive the wizard off
  // the live ratioResult — it shrinks as gaps get filled, which previously made
  // the step indexing and the "all done" check break mid-flow.
  const [plan, setPlan] = useState({ tables: [], byTable: {} })
  const [stepIdx, setStepIdx]     = useState(0)
  const [pasteText, setPasteText] = useState('')
  const [preview, setPreview]     = useState(null)
  const [completed, setCompleted] = useState({})
  const [finished, setFinished]   = useState(false)
  // Same choice as AddHistoryModal, previously missing here entirely — this
  // wizard's own steps are only ever driven by what's MISSING, but a paste
  // made to fill one gap can easily be the whole table, which also touches
  // fields that already have a value. Gap fill (default) protects a value
  // from a PRIOR PASTE; a non-pasted one (Yahoo, a scrape, any
  // 'derived'/'cross-source' fill) gets overwritten even under Gap Fill —
  // see MERGE_PASTED's actual merge rule. Replace overwrites everything
  // that overlaps regardless of its status, with the same confirmation
  // before it runs.
  const [pasteMode, setPasteMode] = useState('gapFill')
  const overwrite = pasteMode === 'replace'

  // (Re)initialise every time the modal is opened.
  useEffect(() => {
    if (!open) return
    const { byTable } = findMissingBaseMetrics(ratioResult, data)
    const tables = Object.keys(byTable)
    setPlan({ tables, byTable })
    setStepIdx(0)
    setPasteText('')
    setPreview(null)
    setCompleted({})
    setFinished(tables.length === 0)
    setPasteMode('gapFill')
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  // Live view of what is still missing — used only to relabel a step, never to
  // resize the wizard.
  // `data` matters: capex and cogs live on the history rows, not on ratioResult.
  // Without it they read as permanently missing.
  const gaps = useMemo(
    () => findMissingBaseMetrics(ratioResult, data),
    [ratioResult, data]
  )
  const liveByTable = gaps.byTable

  if (!open) return null

  const { tables } = plan
  const currentTable  = tables[stepIdx]
  const tableInfo     = currentTable ? TABLE_INFO[currentTable] : null
  // Prefer the live missing-list for this table (fields a prior step may have
  // already resolved drop off), falling back to the snapshot.
  const currentMissing = (liveByTable[currentTable] || plan.byTable[currentTable] || [])
  const isLastStep    = stepIdx >= tables.length - 1
  const url           = screenerUrl(ticker)
  const expandHints   = expandHintsForTable(gaps, currentTable)

  const handleParse = () => {
    setPreview(readTable(pasteText, currentTable))
  }

  const advance = () => {
    setPasteText('')
    setPreview(null)
    if (isLastStep) setFinished(true)
    else setStepIdx(i => i + 1)
  }

  const handleConfirmStep = () => {
    // A rejected paste (wrong table / quarterly) parses to zero rows. Applying it
    // would blank the step rather than fill it. The warning is already on screen.
    if (!preview || preview.rejected) return
    if (overwrite && !window.confirm(
      `Replace mode will overwrite every matching field in this table with this paste's values — including anything manually corrected earlier. This can't be undone. Continue?`
    )) return
    const scale = pasteScale(currency, ticker)
    const vintageByYear = screenerVintages(preview.rows.map(x => x.year), currentTable)
    const tagged = tagPastedRows(preview.rows, currentTable, { scale, src: 'screener', vintageByYear })
    onApply(currentTable, tagged, { overwrite, lines: tagLineItems(preview.lineItems, scale, { src: 'screener', vintageByYear }) })
    setCompleted(prev => ({ ...prev, [currentTable]: true }))
    advance()
  }

  const handleSkipStep = () => advance()

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Fill missing data"
      subtitle={!finished ? `Step ${stepIdx + 1} of ${tables.length}` : null}
    >
        {/* Step progress dots */}
        {!finished && (
          <div className="flex gap-1.5">
            {tables.map((t, i) => (
              <div key={t}
                className={`h-1.5 flex-1 rounded-full ${
                  completed[t] ? 'bg-bull' : i === stepIdx ? 'bg-accent' : 'bg-navy-800'
                }`} />
            ))}
          </div>
        )}

        {!finished && currentTable ? (
          <>
            {/* What's needed this step */}
            <div className="bg-navy-800/50 rounded-lg p-3 space-y-1">
              <div className="text-sm font-medium text-white flex items-center gap-2">
                <span>{STEP_ICON[currentTable]}</span>
                {tableInfo.name} table
              </div>
              {(() => {
                const hard = currentMissing.filter(m => !m.soft)
                const soft = currentMissing.filter(m => m.soft)
                return (
                  <>
                    {hard.length > 0 && (
                      <p className="text-xs text-slate-400">
                        Missing: {hard.map(m => m.label).join(', ')}
                      </p>
                    )}
                    {soft.length > 0 && (
                      <p className="text-xs text-slate-500">
                        Optional — replaces an estimate if you have it: {soft.map(m => m.label).join(', ')}
                      </p>
                    )}
                  </>
                )
              })()}
            </div>

            {/* Step 1: open Screener */}
            <div className="space-y-2">
              <p className="text-xs text-slate-400">
                1. Open Screener, find the <strong className="text-slate-300">{tableInfo.screenerSection}</strong> table,
                select it and copy (the whole table, including the year headers)
              </p>

              {/* Some metrics are only visible once a row is expanded. Name the
                  exact "+" to click, and only for the ones actually missing —
                  we can't click it ourselves (it's someone else's website, and
                  the browser won't let us reach into that tab). */}
              {expandHints.length > 0 && (
                <div className="rounded border border-accent/30 bg-accent/5 px-2 py-1.5 space-y-1">
                  {expandHints.map(h => (
                    <p key={h.expand} className="text-xs text-slate-300">
                      Click the <strong className="text-accent">+</strong> on the{' '}
                      <strong className="text-accent">{h.expand}</strong> row first — it reveals{' '}
                      <strong>{h.metrics.join(', ')}</strong>
                      <span className="text-slate-500"> (needed for {h.needs.join('; ')})</span>
                    </p>
                  ))}
                </div>
              )}
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer"
                   className="btn-ghost text-sm w-full inline-flex items-center justify-center">
                  Open Screener for {ticker} →
                </a>
              ) : (
                <p className="text-xs text-bear">No ticker available to open Screener.</p>
              )}
            </div>

            {/* Step 2: paste */}
            <div className="space-y-2">
              <p className="text-xs text-slate-400">2. Paste it here</p>
              {/* Clear below the box, not above — see AddHistoryModal. Font
                  stays xs so the paste keeps its column width. */}
              <textarea
                value={pasteText}
                onChange={e => { setPasteText(e.target.value); setPreview(null) }}
                placeholder="Paste the copied table here..."
                rows={5}
                className="w-full bg-navy-800 border border-navy-700 rounded-lg px-3 py-2
                           text-xs font-mono text-slate-200 placeholder-slate-600
                           focus:outline-none focus:border-accent resize-none"
              />
              {pasteText.trim().length > 0 && (
                <div className="flex justify-end">
                  <button type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => { setPasteText(''); setPreview(null) }}
                    className="text-[11px] px-2 py-1 rounded border border-navy-700 text-slate-400 hover:text-bear hover:border-bear/50 transition-colors">
                    ✕ Clear
                  </button>
                </div>
              )}
            </div>

            {!preview && (
              <button
                onClick={handleParse}
                disabled={!pasteText.trim()}
                className="btn-primary text-sm w-full disabled:opacity-40 disabled:cursor-not-allowed">
                Parse
              </button>
            )}

            {/* Preview */}
            {preview && (
              <div className="space-y-2">
                {preview.warnings.length > 0 && (
                  <div className="bg-bear/10 border border-bear/30 rounded-lg p-2 text-xs text-bear">
                    {preview.warnings.map((w, i) => <p key={i}>{w}</p>)}
                  </div>
                )}
                {preview.rows.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-max min-w-full text-xs">
                      <thead>
                        <tr className="border-b border-navy-700">
                          <th className="text-left py-1 text-slate-500 sticky left-0 bg-navy-900 pr-2 min-w-[11rem]">Field</th>
                          {preview.years.map(y => (
                            <th key={y} className="text-right py-1 text-slate-500 px-2 whitespace-nowrap min-w-[6.5rem]">{y}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {currentMissing.map(m => (
                          <tr key={m.metric} className="border-b border-navy-800/50">
                            <td className="py-1 text-slate-300 sticky left-0 bg-navy-900 pr-2 min-w-[11rem]">{m.label}</td>
                            {preview.rows.map((row, i) => (
                              <td key={i} className="text-right py-1 px-2 font-mono whitespace-nowrap min-w-[6.5rem]">
                                {row[m.metric] != null
                                  ? <span className="text-white">{row[m.metric].toLocaleString()}</span>
                                  : <span className="text-slate-600">—</span>}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <LineSummary lineItems={preview.lineItems} />
                <p className="text-xs text-slate-500">Values shown as pasted (₹ Crore for Screener). Check against your Screener tab before confirming.</p>

                <div className="rounded-lg bg-navy-800/40 px-3 py-2 space-y-1.5">
                  <div className="flex gap-3">
                    {[['gapFill', 'Gap fill'], ['replace', 'Replace']].map(([m, lbl]) => (
                      <label key={m} className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
                        <input type="radio" name="gapFillPasteMode" checked={pasteMode === m} onChange={() => setPasteMode(m)} />
                        {lbl}
                      </label>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    {pasteMode === 'replace'
                      ? "Replace will overwrite every matching field with this paste's values, including anything corrected by hand. You'll be asked to confirm before it runs."
                      : 'Gap fill (default) only adds values where nothing exists yet — anything already set, however it got there, is left untouched.'}
                  </p>
                </div>

                <div className="flex gap-2">
                  <button onClick={() => setPreview(null)} className="btn-ghost text-sm flex-1">
                    ↺ Try again
                  </button>
                  <button
                    onClick={handleConfirmStep}
                    disabled={preview.matchedCount === 0 && !preview.lineItems?.length}
                    className="btn-primary text-sm flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
                    Looks good, add it
                  </button>
                </div>
              </div>
            )}

            {!preview && (
              <button onClick={handleSkipStep} className="text-xs text-slate-500 hover:text-slate-300 w-full text-center">
                Skip this table
              </button>
            )}
          </>
        ) : (
          <div className="text-center py-6 space-y-3">
            <div className="text-3xl">✅</div>
            <p className="text-sm text-slate-300">All set — data added and recalculated.</p>
            <button onClick={onClose} className="btn-primary text-sm">Done</button>
          </div>
        )}
    </Modal>
  )
}


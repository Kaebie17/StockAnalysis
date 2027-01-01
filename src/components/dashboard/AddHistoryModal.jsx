import React, { useState, useEffect } from 'react'
import { tagPastedRows, isReportedCell, screenerVintages } from '../../utils/pasteParser.js'
import { readTable, tagLineItems } from '../../engine/sections.js'
import { readFinancialWorkbook } from '../../utils/workbookImport.js'
import WorkbookImport from './WorkbookImport.jsx'
import { splitScreenerPage, screenerWorkbook } from '../../utils/screenerPage.js'
import { bookmarkletFor } from '../../utils/bookmarklet.js'
import { readXbrl, isXbrl } from '../../utils/xbrlImport.js'
import { readShp, isShp } from '../../utils/shpImport.js'
import { addPledgeRow, addRptRow } from '../../engine/reconcileDocs.js'
import { expandHints as expandersFor, METRICS } from '../../engine/metrics.js'
import { parseHoldings } from '../../engine/parseHoldings.js'
import { useApp } from '../../store/AppContext.jsx'
import LineSummary from './LineSummary.jsx'
import Modal from '../Modal.jsx'

const ALL_METRICS = Object.keys(METRICS)

const TABLES = [
  // The "+" tips come from the dictionary (src/engine/metrics.js), not from
  // whatever someone remembered. Every metric behind an expander is listed there
  // with its parent row, so this can never drift out of date the way the old
  // hand-written "expand the Expenses row" tip did — that one named the only
  // expander anyone had noticed, and missed cash and capex entirely.
  { key: 'income',   label: 'Profit & Loss',  icon: '📊',
    hint: 'Revenue, Operating Profit, Net Profit, EPS, Interest, Depreciation.', expanders: 'income' },
  // Quarterly is the same P&L rows sliced by quarter. It's what makes an
  // in-year read possible at all — the annual table can't say anything about
  // how the current year is tracking until the year is over.
  { key: 'quarterly', label: 'Quarterly Results', icon: '🗓️',
    hint: 'Same rows as P&L, one column per quarter. Switch Screener to the quarterly view.', expanders: 'income' },
  { key: 'balance',  label: 'Balance Sheet',  icon: '⚖️',
    hint: 'Total Assets, Total Equity, Total Debt.', expanders: 'balance' },
  { key: 'cashflow', label: 'Cash Flow',      icon: '💵',
    hint: 'Operating Cash Flow, Free Cash Flow.', expanders: 'cashflow' },
  { key: 'holdings', label: 'Shareholding',   icon: '👥', hint: 'Quarter row + Promoters row (promoter holding %)' },
]

const FIELD_LABELS = {
  income:   { revenue: 'Revenue', operatingProfit: 'Operating Profit', depreciation: 'Depreciation', interest: 'Interest', netProfit: 'Net Profit', eps: 'EPS', dividendPayout: 'Dividend Payout %',
              otherIncome: 'Other Income', profitBeforeTax: 'Profit Before Tax',
              exceptionalItems: 'Exceptional Items', exceptionalItemsAT: 'Exceptional Items (After Tax)',
              profitExclExceptional: 'Profit excl. Exceptional Items', profitForEPS: 'Profit for EPS',
              profitForPE: 'Profit for PE', profitFromAssociates: 'Profit from Associates',
              minorityInterest: 'Minority Share' },
  balance:  { equityCapital: 'Equity Capital', reserves: 'Reserves', totalEquity: 'Total Equity', totalDebt: 'Total Debt', totalAssets: 'Total Assets' },
  cashflow: { operatingCF: 'Operating Cash Flow', freeCashFlow: 'Free Cash Flow' },
}
// Quarterly previews the same fields as the annual P&L — same rows, different
// column periods — so it reuses that label set rather than duplicating it.
FIELD_LABELS.quarterly = FIELD_LABELS.income

const screenerUrl = (ticker) =>
  ticker ? `https://www.screener.in/company/${ticker.replace(/\.(NS|BO)$/i, '').toUpperCase()}/consolidated/` : null

const pasteScale = (currency, ticker) =>
  (currency === 'INR' || /.(NS|BO)$/i.test(ticker || '')) ? 1e7 : 1

/**
 * "Add more history" — one paste surface for everything Screener gives. Paste
 * whichever tables you have (P&L / Balance / Cash Flow / Shareholding), hit Parse
 * all, review, and one confirm routes each to where it belongs: financials extend
 * the history series, promoter holding is saved to the store (Block-5 gate input).
 */
export default function AddHistoryModal({ open, onClose, ticker, onApplyAll, focusTable = null, zIndexClass, initialWorkbook = null }) {
  const { state: appState, setQualInputs } = useApp()
  const currency = appState?.data?.currency
  const [pasteText, setPasteText] = useState({ income: '', quarterly: '', balance: '', cashflow: '', holdings: '' })
  const [results, setResults] = useState(null)      // { income:{…}, …, holdings:{ok,…} }
  const [applied, setApplied] = useState(false)
  const [xlsxNote, setXlsxNote] = useState(null)   // error from reading an uploaded workbook
  const [workbook, setWorkbook] = useState(null)   // tables found in it, previewed page by page
  // Gap fill is the safe default and always available, not just conditionally
  // shown when an overlap happens to exist — it never overwrites a field that
  // already has a value, regardless of that value's origin (auto-fetched,
  // pasted earlier, or hand-corrected through the data-table editor). That
  // means it needs no special case for "first paste on an empty ticker" vs.
  // "adding a new year to an existing one" — on an empty table every cell is
  // missing, so gap fill already behaves as a full population; once anything
  // exists, it only fills the blanks. Replace is the explicit, visibly
  // destructive alternative — confirmed before it runs (see handleConfirm).
  const [pasteMode, setPasteMode] = useState('gapFill')
  const overwrite = pasteMode === 'replace'

  // Scroll to the table the caller asked for. A data-quality flag names where
  // the answer lives, and dropping the user at the top of a five-table modal
  // makes them hunt for it.
  useEffect(() => {
    if (!open || !focusTable) return
    const id = setTimeout(() => {
      document.getElementById(`paste-table-${focusTable}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 120)
    return () => clearTimeout(id)
  }, [open, focusTable])

  useEffect(() => {
    if (!open) return
    setPasteText({ income: '', quarterly: '', balance: '', cashflow: '', holdings: '' })
    setResults(null)
    setApplied(false)
    setXlsxNote(null)
    setWorkbook(initialWorkbook)   // a page handed over by the Screener bookmark
    setPasteMode('gapFill')
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!open) return null
  const url = screenerUrl(ticker)

  // Any .xlsx — Screener's export or a company's own workbook. Its tables are
  // previewed one page each (WorkbookImport) and applied through the same
  // onApplyAll merge as a paste.
  const loadXlsx = async (file) => {
    if (!file) return
    setXlsxNote(null)
    try {
      // An NSE/BSE XBRL filing (.xml) — two years of statements and their notes,
      // or a shareholding pattern (.xml, or the exchange's inline .html).
      if (/\.(xml|html?)$/i.test(file.name)) {
        const text = await file.text()
        if (isShp(text)) {
          const shp = readShp(text)
          if (!shp) throw new Error('No shareholding figures found in that filing.')
          setWorkbook({ source: 'shp', company: shp.company, fileName: `${shp.company || file.name} — shareholding pattern`, ignored: 0,
            tables: [{ id: 'shp-holdings', kind: 'holdings', sheet: 'NSE/BSE filing', title: `Shareholding pattern${shp.asOf ? ` · ${shp.asOf}` : ''}`, shp }] })
          return
        }
        if (!isXbrl(text)) throw new Error("That XML file isn't an XBRL filing.")
        const wb = readXbrl(text, file.name)
        if (!wb.tables.length) throw new Error('No annual or quarterly statements found in that filing.')
        setWorkbook({ ...wb, fileName: `${wb.company || file.name}${wb.basis ? ` (${wb.basis.toLowerCase()})` : ''} — XBRL` })
        return
      }
      setWorkbook({ ...(await readFinancialWorkbook(await file.arrayBuffer())), fileName: file.name })
    } catch (e) {
      setXlsxNote({ ok: false, msg: e?.message || 'Could not read that file.' })
    }
  }
  // Shareholding from the preview: Screener's quarterly table, or one quarter
  // from an NSE/BSE shareholding-pattern filing. Pledge goes to the pledge trend.
  const applyHoldings = (t) => {
    let arData = appState.arData
    if (t.holdings) {
      const h = t.holdings
      for (const p of h.pledgeSeries || []) arData = addPledgeRow(arData, { asOf: p.q, pct: p.pct, source: 'Screener shareholding' })
      setQualInputs({
        holdingsData: { promoterSeries: h.promoterSeries, fiiSeries: h.fiiSeries || [], diiSeries: h.diiSeries || [],
          quarters: h.quarters, savedAt: Date.now() },
        ...(h.pledgeSeries?.length ? { arData } : {}),
      })
    } else if (t.shp) {
      const r = t.shp
      const patch = {}
      if (r.pledgePct != null && r.asOf) patch.arData = addPledgeRow(arData, { asOf: r.asOf, pct: r.pledgePct, encumberedPct: r.encumberedPct, source: 'Shareholding pattern filing' })
      // The filing's holdings fill their quarter where Screener's table lacks it.
      const prev = appState.holdingsData || { promoterSeries: [], fiiSeries: [], diiSeries: [] }
      const fill = (series = [], pct) => (pct == null || !r.asOf || series.some(p => p.q === r.asOf) ? series
        : [...series, { q: r.asOf, pct }].sort((a, b) => Date.parse(`1 ${a.q}`) - Date.parse(`1 ${b.q}`)))
      const next = { promoterSeries: fill(prev.promoterSeries, r.promoterPct), fiiSeries: fill(prev.fiiSeries, r.fiiPct), diiSeries: fill(prev.diiSeries, r.diiPct) }
      if (['promoterSeries', 'fiiSeries', 'diiSeries'].some(k => next[k] !== (prev[k] || []))) {
        patch.holdingsData = { ...prev, ...next, quarters: next.promoterSeries.map(p => p.q), savedAt: Date.now() }
      }
      if (Object.keys(patch).length) setQualInputs(patch)
    }
  }

  // A data-quality flag names exactly one table where the answer lives — showing
  // the other four alongside it just makes the user hunt for the one that
  // matters. General "Add more history" (no focusTable) still gets everything.
  // A hint that doesn't match a real table key falls back to everything too,
  // rather than silently rendering zero paste boxes.
  const focusedMatch = focusTable ? TABLES.filter(t => t.key === focusTable) : []
  const visibleTables = focusedMatch.length ? focusedMatch : TABLES
  const focusLabel = focusedMatch.length ? focusedMatch[0].label : null

  // What's actually stored right now, per table, keyed by year — so the
  // preview can say which parsed fields are new vs. already set (and would
  // be silently kept unless Overwrite is checked) instead of leaving that
  // invisible until after confirming.
  const existingHistoryFor = (tableType) => {
    if (tableType === 'quarterly') return appState?.data?.quarterlyHistory || []
    if (tableType === 'income')
      return appState?.data?.reportedIncomeHistory || appState?.data?.incomeHistory || []
    if (tableType === 'balance')  return appState?.data?.balanceHistory  || []
    if (tableType === 'cashflow') return appState?.data?.cashflowHistory || []
    return []
  }
  const existingVal = (tableType, year, field) => {
    const row = existingHistoryFor(tableType).find(r => r.year === year)
    const v = row?.[field]
    return v && typeof v === 'object' ? v.value : v
  }
  // A pasted figure always beats a non-pasted one (Yahoo, a scrape, any
  // 'derived'/'cross-source' fill) even under Gap Fill — see MERGE_PASTED's
  // actual merge rule (AppContext.jsx). Gap Fill only protects a field a
  // PRIOR PASTE already set. This mirrors that exact rule so the preview
  // shows what will really happen, not just "is anything here already."
  const existingIsPasted = (tableType, year, field) => {
    const row = existingHistoryFor(tableType).find(r => r.year === year)
    return isReportedCell(row?.[field])
  }

  const handleParseAll = () => {
    const out = {}
    for (const t of TABLES) {
      const text = pasteText[t.key].trim()
      if (!text) continue
      out[t.key] = t.key === 'holdings' ? parseHoldings(text)
        : readTable(text, t.key)
    }
    setResults(out)
  }

  const handleConfirm = () => {
    if (!results) return
    // Replace is deliberately, visibly destructive — confirmed here, once,
    // right before it actually runs, rather than relying on the radio choice
    // alone to carry that weight. Same pattern as the existing "delete cached
    // data and re-fetch" confirmation elsewhere in the app (Header.jsx).
    if (overwrite && !window.confirm(
      `Replace mode will overwrite every matching field shown above with this paste's values — including anything manually corrected earlier. This can't be undone. Continue?`
    )) return
    // Annual financials AND quarterly → the same history-series path.
    // Quarterly used to be routed to a separate, disconnected store
    // (Block-5 `quarterlyData`, never actually consumed anywhere in the
    // app) specifically to avoid corrupting reportedIncomeHistory — that
    // risk was real (a Q2 revenue figure sitting in a year slot reads as a
    // catastrophic collapse to every consumer that reads incomeHistory as
    // full years), but the fix is a genuinely separate history array
    // (data.quarterlyHistory, keyed by period, never merged into
    // reportedIncomeHistory), not a separate STORAGE MECHANISM entirely.
    // `onApplyAll`'s MERGE_PASTED reducer already keys by `${tableType}History`
    // generically, so routing 'quarterly' through here writes to
    // quarterlyHistory automatically, with zero reducer changes needed.
    for (const [tableType, result] of Object.entries(results)) {
      if (tableType === 'holdings') continue
      if (result.matchedCount > 0 || result.lineItems?.length) {
        const scale = pasteScale(currency, ticker)
        const vintageByYear = screenerVintages(result.rows.map(x => x.year), tableType)
        onApplyAll(tableType, tagPastedRows(result.rows, tableType, { scale, src: 'screener', vintageByYear }), { overwrite, lines: tagLineItems(result.lineItems, scale, { src: 'screener', vintageByYear }) })
      }
    }
    // Shareholding → store (promoter holding, Block-5 gate input)
    const h = results.holdings
    if (h?.ok && h.promoterSeries?.length) {
      setQualInputs({
        holdingsData: {
          promoterSeries: h.promoterSeries,
          fiiSeries: h.fiiSeries || [],
          diiSeries: h.diiSeries || [],
          quarters: h.quarters,
          savedAt: Date.now(),
        },
      })
    }
    setApplied(true)
  }

  const handleClose = () => {
    setPasteText({ income: '', quarterly: '', balance: '', cashflow: '', holdings: '' })
    setResults(null); setApplied(false); onClose()
  }

  const anyPasted = Object.values(pasteText).some(t => t.trim().length > 0)
  const finMatched = results
    ? Object.entries(results).filter(([k]) => k !== 'holdings').reduce((s, [, r]) => s + (r.matchedCount || 0) + (r.lineItems?.length || 0), 0)
    : 0
  const holdingsOk = results?.holdings?.ok
  const totalOk = finMatched + (holdingsOk ? 1 : 0)

  // How many parsed fields already have a stored value — computed once so
  // both the checkbox copy and the per-cell preview styling agree, and so
  // it's visible BEFORE confirming rather than discovered never, since the
  // fill-only default leaves no trace of what it skipped.
  let overlapCount = 0
  if (results) {
    for (const [k, r] of Object.entries(results)) {
      if (k === 'holdings' || !r.rows?.length) continue
      for (const row of r.rows) {
        for (const [f, v] of Object.entries(row)) {
          if (f === 'year' || v == null) continue
          if (existingVal(k, row.year, f) != null) overlapCount++
        }
      }
    }
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={workbook && !applied ? `Import ${workbook.fileName}` : focusLabel ? `Re-paste ${focusLabel}` : 'Add more history'}
      subtitle={focusLabel
        ? 'Expand the sub-rows Screener collapses by default, then paste the table again.'
        : 'Paste any Screener tables — financials extend history, shareholding feeds Quality & Moat'}
      widthClass="sm:max-w-4xl"
      zIndexClass={zIndexClass}
    >
        {!applied && workbook ? (
          <WorkbookImport workbook={workbook} isInr={pasteScale(currency, ticker) === 1e7}
            existingVal={existingVal} existingIsPasted={existingIsPasted}
            existingRow={Object.assign((t, y) => existingHistoryFor(t).find(r => r.year === y), { years: t => existingHistoryFor(t).map(r => r.year) })}
            existingLines={t => (appState?.data?.customFields || []).filter(f => f.line && f.table === t)}
            onCancel={() => setWorkbook(null)}
            onApply={(items, replace, extras = []) => {
              for (const it of items) onApplyAll(it.type, it.rows, { overwrite: replace, lines: it.lines, ytd: it.ytd })
              for (const t of extras) t.kind === 'rpt'
                ? setQualInputs({ arData: addRptRow(appState.arData, t.rpt) })
                : applyHoldings(t)
              setWorkbook(null); setApplied(true)
            }} />
        ) : !applied ? (
          <>
            {url ? (
              <a href={url} target="_blank" rel="noopener noreferrer"
                 className="btn-ghost text-sm w-full inline-flex items-center justify-center">
                Open Screener for {ticker} →
              </a>
            ) : (
              <p className="text-xs text-bear">No ticker available to open Screener.</p>
            )}
            <p className="text-xs text-slate-500">
              {focusLabel
                ? `Copy the ${focusLabel} table and paste it below.`
                : 'Copy whichever tables you want to add, paste each into its box. Fill only the ones you have.'}
            </p>

            {!focusLabel && (
              <div className="space-y-1">
                <label className="btn-ghost text-sm w-full inline-flex items-center justify-center cursor-pointer">
                  📄 Or upload a file: Excel (Screener export or the company's own) or an NSE/BSE XBRL filing (.xml)
                  <input type="file" accept=".xlsx,.xml,.html,.htm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/xml,application/xml"
                    className="hidden" onChange={e => { loadXlsx(e.target.files?.[0]); e.target.value = '' }} />
                </label>
                {xlsxNote && <p className={`text-xs ${xlsxNote.ok ? 'text-bull' : 'text-bear'}`}>{xlsxNote.msg}</p>}
              </div>
            )}

            {!focusLabel && (
              <div className="rounded-lg border border-navy-700 p-2.5 space-y-2">
                <div className="text-xs text-slate-300 font-medium">Whole Screener page at once</div>
                <BookmarkSetup />
                <textarea rows={2} placeholder="…or select the whole Screener page (Ctrl+A, Ctrl+C) and paste it here"
                  className="w-full bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-xs text-slate-300 font-mono"
                  onChange={e => {
                    const wb = screenerWorkbook(splitScreenerPage(e.target.value), 'Screener page (pasted)')
                    if (wb?.tables.length) { setWorkbook(wb); setXlsxNote(null) }
                    else if (e.target.value.trim()) setXlsxNote({ ok: false, msg: "No Screener tables found — copy the whole company page, headings included." })
                  }} />
              </div>
            )}

            <div className="space-y-3">
              {visibleTables.map(t => (
                <div key={t.key} id={`paste-table-${t.key}`}
                     className={`space-y-1 scroll-mt-4 rounded-lg transition-colors ${
                       focusTable === t.key ? 'ring-1 ring-accent/50 p-2 -m-2' : ''}`}>
                  <div className="flex items-center gap-2 text-xs">
                    <span>{t.icon}</span>
                    <span className="font-medium text-slate-300">{t.label}</span>
                    {results?.[t.key] && (
                      <span className={parsedOk(results[t.key], t.key) ? 'text-bull' : 'text-bear'}>
                        {parsedNote(results[t.key], t.key)}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-600 space-y-0.5">
                    <p>{t.hint}</p>
                    {/* Which "+" to click, straight from the dictionary. The old
                        hard-written tip named only the Expenses row — the one
                        expander anyone had noticed — and missed cash and capex. */}
                    {expandersFor(ALL_METRICS, t.key).map(h => (
                      <p key={h.expand} className="text-accent/80">
                        Click the <strong>+</strong> on <strong>{h.expand}</strong> before copying — it reveals {h.metrics.join(', ')}
                      </p>
                    ))}
                  </div>
                  {t.key !== 'holdings' && <LineSummary lineItems={results?.[t.key]?.lineItems} />}
                  {/* Font stays at xs: a 16px monospace blob shows barely half
                      the columns, which defeats the point of eyeballing the
                      paste before confirming. Mobile will zoom on focus as a
                      result, so Clear sits BELOW the box instead of above it —
                      the zoom scrolls the focused field into view and anything
                      under it comes along, whereas the old position above the
                      field was pushed off-screen. */}
                  <textarea
                    value={pasteText[t.key]}
                    onChange={e => { setPasteText(prev => ({ ...prev, [t.key]: e.target.value })); setResults(null) }}
                    placeholder={`Paste ${t.label} table here (optional)...`}
                    rows={3}
                    className="w-full bg-navy-800 border border-navy-700 rounded-lg px-3 py-2 text-xs font-mono text-slate-200 placeholder-slate-600 focus:outline-none focus:border-accent resize-none" />
                  {pasteText[t.key].trim().length > 0 && (
                    <div className="flex justify-end">
                      <button type="button"
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => { setPasteText(prev => ({ ...prev, [t.key]: '' })); setResults(null) }}
                        className="text-[11px] px-2 py-1 rounded border border-navy-700 text-slate-400 hover:text-bear hover:border-bear/50 transition-colors">
                        ✕ Clear
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>

            {!results && (
              <button onClick={handleParseAll} disabled={!anyPasted}
                className="btn-primary text-sm w-full disabled:opacity-40 disabled:cursor-not-allowed">
                Parse all
              </button>
            )}

            {results && (
              <>

                {/* Financial preview */}
                {Object.entries(results).map(([k, r]) => {
                  if (k === 'holdings' || !r.rows?.length || r.matchedCount === 0) return null
                  const labels = FIELD_LABELS[k] || {}
                  const present = Object.keys(labels).filter(f => r.rows.some(row => row[f] != null))
                  if (present.length === 0) return null
                  return (
                    <div key={k} className="space-y-1">
                      <div className="text-xs font-medium text-slate-300">{TABLES.find(t => t.key === k)?.label} — parsed values</div>
                      <div className="overflow-x-auto">
                        <table className="w-max min-w-full text-xs">
                          <thead><tr className="border-b border-navy-700">
                            <th className="text-left py-1 text-slate-500 sticky left-0 bg-navy-900 pr-2 min-w-[11rem]">Field</th>
                            {r.years.map(y => <th key={y} className="text-right py-1 text-slate-500 px-2 whitespace-nowrap min-w-[6.5rem]">{y}</th>)}
                          </tr></thead>
                          <tbody>
                            {present.map(f => (
                              <tr key={f} className="border-b border-navy-800/50">
                                <td className="py-1 text-slate-300 sticky left-0 bg-navy-900 pr-2 min-w-[11rem]">{labels[f]}</td>
                                {r.rows.map((row, i) => {
                                  const ex = existingVal(k, row.year, f)
                                  const has = ex != null
                                  // Matches MERGE_PASTED's real rule: a pasted value
                                  // always wins over a non-pasted one, gap-fill or
                                  // not — only a PRIOR PASTE is protected here.
                                  const willOverwrite = overwrite || !existingIsPasted(k, row.year, f)
                                  const kept = has && !willOverwrite
                                  const replacing = has && willOverwrite && row[f] != null && ex !== row[f]
                                  const title = kept ? `Already ${ex.toLocaleString()} (your own earlier paste) — kept (check Overwrite to replace)`
                                    : replacing ? `Replaces ${ex.toLocaleString()}${overwrite ? '' : ' (not from a paste, so Gap Fill replaces it too)'}` : ''
                                  return (
                                    <td key={i} className="text-right py-1 px-2 font-mono whitespace-nowrap min-w-[6.5rem]" title={title}>
                                      {row[f] != null
                                        ? <span className={kept ? 'text-slate-600 line-through' : replacing ? 'text-accent' : 'text-white'}>
                                            {row[f].toLocaleString()}
                                          </span>
                                        : <span className="text-slate-600">—</span>}
                                    </td>
                                  )
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )
                })}

                {/* Holdings preview */}
                {results.holdings && (
                  <div className={`text-xs rounded-lg px-3 py-2 ${results.holdings.ok ? 'bg-navy-800/50 text-slate-300' : 'bg-bear/10 text-bear'}`}>
                    {results.holdings.ok
                      ? `Promoter holding: ${results.holdings.promoterSeries[0].pct}% → ${results.holdings.promoterSeries[results.holdings.promoterSeries.length - 1].pct}% over ${results.holdings.quarters.length} quarters`
                      : results.holdings.note}
                  </div>
                )}

                <div className="rounded-lg bg-navy-800/40 px-3 py-2 space-y-1.5">
                  <div className="flex gap-3">
                    {[['gapFill', 'Gap fill'], ['replace', 'Replace']].map(([m, lbl]) => (
                      <label key={m} className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
                        <input type="radio" name="pasteMode" checked={pasteMode === m} onChange={() => setPasteMode(m)} />
                        {lbl}
                      </label>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    {pasteMode === 'replace'
                      ? overlapCount > 0
                        ? `Replace will overwrite ${overlapCount} field${overlapCount > 1 ? 's' : ''} already set (shown struck through) with this paste's values, including anything corrected by hand. You'll be asked to confirm before it runs.`
                        : "Replace will overwrite matching fields with this paste's values wherever they overlap — nothing overlaps yet for what's parsed above."
                      : 'Gap fill only adds values where nothing exists yet — anything already set, however it got there, is left untouched.'}
                  </p>
                </div>

                <p className="text-xs text-slate-500">
                  Financial fields recognized: {finMatched}{holdingsOk ? ' · promoter holding parsed' : ''}. Check against your Screener tab before confirming.
                </p>
                <div className="flex gap-2">
                  <button onClick={() => setResults(null)} className="btn-ghost text-sm flex-1">↺ Try again</button>
                  <button onClick={handleConfirm} disabled={totalOk === 0}
                    className="btn-primary text-sm flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
                    Looks good, add it
                  </button>
                </div>
              </>
            )}
          </>
        ) : (
          <div className="text-center py-6 space-y-3">
            <div className="text-3xl">✅</div>
            <p className="text-sm text-slate-300">Data added and recalculated.</p>
            <button onClick={handleClose} className="btn-primary text-sm">Done</button>
          </div>
        )}
    </Modal>
  )
}

function parsedOk(r, key) {
  return key === 'holdings' ? r.ok : (r.matchedCount > 0 || r.lineItems?.length > 0)
}
function parsedNote(r, key) {
  if (key === 'holdings') return r.ok ? '✓ promoter holding parsed' : '✗ ' + r.note
  if (r.rejected) return '✗ ' + (r.warnings?.[0] || 'not accepted')
  if (key === 'quarterly' && r.matchedCount > 0) {
    // Quarters covered matters more here than field count: the point of this
    // table is how much of the current year has actually reported.
    const fys = [...new Set(r.rows.map(x => x.fiscalYear).filter(Boolean))]
    return `✓ ${r.rows.length} quarters${fys.length ? ` (${fys.join(', ')})` : ''}`
  }
  const lines = r.lineItems?.length ? ` + ${r.lineItems.length} filing line${r.lineItems.length > 1 ? 's' : ''}` : ''
  return (r.matchedCount > 0 || lines) ? `✓ ${r.matchedCount} fields parsed${lines}` : '✗ nothing recognized'
}

/**
 * The "Send to app" bookmark. On a computer it is dragged to the bookmarks
 * bar; on a phone its code is copied into a bookmark's address.
 */
function BookmarkSetup() {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const code = bookmarkletFor(window.location.origin)
  // Set outside React: React warns on javascript: links.
  const linkRef = el => { if (el) el.setAttribute('href', code) }
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); setCopied(true); setTimeout(() => setCopied(false), 2000) }
    catch { window.prompt('Copy this bookmark code:', code) }
  }
  return (
    <div className="text-xs space-y-1.5">
      <p className="text-slate-400">
        With the <strong>📥 Send to app</strong> bookmark, one tap on a Screener company page expands every row and brings all five tables here.
        <button onClick={() => setOpen(o => !o)} className="ml-1 text-accent hover:text-accent-light">{open ? 'Hide setup' : 'Set it up'}</button>
      </p>
      {open && (
        <div className="space-y-1.5 text-slate-400 bg-navy-800/50 rounded p-2">
          <p><strong className="text-slate-300">Computer:</strong> drag this to your bookmarks bar →{' '}
            <a ref={linkRef} onClick={e => e.preventDefault()} draggable
              className="inline-block rounded bg-accent/20 border border-accent/50 px-2 py-0.5 text-accent cursor-grab">📥 Send to app</a>
          </p>
          <p><strong className="text-slate-300">Phone:</strong> bookmark any page, edit that bookmark, name it <em>Send to app</em> and replace its address with the code.{' '}
            <button onClick={copy} className="text-accent hover:text-accent-light">{copied ? 'Copied ✓' : 'Copy code'}</button>
          </p>
          <p className="text-slate-500">Then open the company on screener.in (logged in, consolidated or standalone as you want) and tap the bookmark. Android Chrome: type "Send to app" in the address bar and pick the bookmark.</p>
        </div>
      )}
    </div>
  )
}

import React, { useState } from 'react'
import { tagPastedRows, SKIP_SCALE } from '../../utils/pasteParser.js'
import { readTable, tagLineItems, itemsFromLines, sectionLabel, OTHER } from '../../engine/sections.js'
import { isReportedCell, figureWins, screenerVintages } from '../../utils/pasteParser.js'
import { tableToText, UNITS, TYPES } from '../../utils/workbookImport.js'
import { METRICS } from '../../engine/metrics.js'
import { splitQuarters } from '../../utils/quarterSplit.js'

// Row keys that say which period a row is, not a figure.
const PERIOD_KEYS = new Set(['year', 'period', 'quarterIndex', 'fiscalYear', 'fiscalYearFull', 'assumedIndianFY'])
// One figure per statement to check the units against what the app already holds.
const CHECK_FIELD = { income: 'revenue', balance: 'totalAssets', cashflow: 'operatingCF' }

/**
 * Paged preview for an uploaded workbook — one page per table found, then a
 * review page. Each page shows the guessed statement type and units (both
 * changeable), what the parser matched, rows to map, and a warning when the
 * figures are a power of ten away from what the app already has.
 */
export default function WorkbookImport({
  workbook, isInr, existingVal, existingIsPasted, existingRow, existingLines, onApply, onCancel,
}) {
  const { tables } = workbook
  const [page, setPage] = useState(0)                 // tables.length = review page
  const [settings, setSettings] = useState(() =>
    Object.fromEntries(tables.map(t => [t.id, { type: t.kind || t.type, unit: t.unit || 'crore' }])))
  const [mode, setMode] = useState('gapFill')

  const display = isInr ? { value: 1e7, label: '₹ Cr' } : { value: 1e6, label: 'million' }
  const set = (id, patch) => setSettings(prev => ({ ...prev, [id]: { ...prev[id], ...patch } }))

  // A filing's half-year, nine-month and full-year P&L, for splitting into quarters.
  const spans = (workbook.spans || []).map(sp => ({ ...sp, parsed: readTable(sp.fixedText, 'quarterly', sp.readOpts || {}) }))
  const splitNotes = []
  const parsed = Object.fromEntries(tables.map(t => {
    const { type, unit } = settings[t.id]
    if (type === 'skip' || t.kind) return [t.id, null]
    let r = t.fixedText === '' ? { rows: [], lineItems: [], matchedCount: 0 } : readTable(t.fixedText || tableToText(t), type, t.readOpts || {})
    const scale = UNITS[unit]?.value ?? 1
    // Quarters the filing implies: the span less the quarters known for the rest of it.
    if (type === 'quarterly' && spans.length) {
      const sp = splitQuarters({ ...r, scale }, spans, y => existingRow?.('quarterly', y))
      splitNotes.push(...sp.notes)
      r = { ...r, rows: sp.rows, lineItems: sp.lineItems, matchedCount: Math.max(r.matchedCount || 0, sp.rows.length) }
    }
    // Median ratio of this sheet's figure to the app's own, over overlapping periods.
    const f = CHECK_FIELD[type]
    const ratios = f ? (r.rows || []).map(row => {
      const ex = existingVal(type, row.year, f)
      return row[f] != null && ex ? Math.abs((row[f] * scale) / ex) : null
    }).filter(x => x > 0).sort((a, b) => a - b) : []
    const ratio = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null
    // Items the filing doesn't state but its lines add up to (a lender's
    // Expenses), shown in the preview as the app will build them.
    const built = itemsFromLines(r.lineItems)
    const rows = (r.rows || []).map(row => {
      const add = {}
      for (const [k, ys] of Object.entries(built)) if (row[k] == null && ys[row.year] != null) add[k] = ys[row.year]
      return { ...row, ...add }
    })
    const fromLines = new Set(Object.keys(built).filter(k => (r.rows || []).some(row => row[k] == null && built[k][row.year] != null)))
    return [t.id, { ...r, previewRows: rows, fromLines, scale, ratio }]
  }))

  const note = [workbook.note, ...splitNotes].filter(Boolean).join(' ') || null
  const included = tables.filter(t => !t.kind && settings[t.id].type !== 'skip' && (parsed[t.id]?.matchedCount > 0 || parsed[t.id]?.lineItems?.length > 0))
  // Shareholding and related-party pages: imported or not, each on its own.
  const extras = tables.filter(t => t.kind && settings[t.id].type !== 'skip' && !undated(t))
  const applyCount = included.length + extras.length
  const dupes = Object.entries(included.reduce((acc, t) => ({ ...acc, [settings[t.id].type]: (acc[settings[t.id].type] || 0) + 1 }), {}))
    .filter(([, n]) => n > 1).map(([type]) => TYPES[type])

  // Where these figures come from, for the merge's source order (figureWins).
  const originFor = (type, r) => workbook.source === 'xbrl' ? { src: 'filing', vintage: workbook.vintage || null }
    : { src: 'screener', vintageByYear: screenerVintages((r?.rows || []).map(x => x.year), type) }
  const apply = () => {
    if (mode === 'replace' && !window.confirm(
      'Replace mode will overwrite every matching field with this workbook\'s values — including anything corrected by hand. This can\'t be undone. Continue?'
    )) return
    onApply(included.map(t => ({
      type: settings[t.id].type,
      rows: tagPastedRows(parsed[t.id].rows, settings[t.id].type, { scale: parsed[t.id].scale, ...originFor(settings[t.id].type, parsed[t.id]) }),
      lines: tagLineItems(parsed[t.id].lineItems, parsed[t.id].scale, originFor(settings[t.id].type, parsed[t.id])),
      // The year to date, kept until the quarters it pins down are filled (quarterSplit resolveYtd).
      ...(settings[t.id].type === 'quarterly' && spans.length ? { ytd: spans.map(sp => ytdOf(sp, parsed[t.id].scale, workbook.vintage)) } : {}),
    })), mode === 'replace', extras)
  }

  const steps = (
    <div className="flex items-center gap-1.5 flex-wrap">
      {tables.map((t, i) => (
        <button key={t.id} onClick={() => setPage(i)} title={`${t.sheet}${t.title ? ` — ${t.title}` : ''}`}
          className={`h-2 rounded-full transition-all ${i === page ? 'w-6 bg-accent' : 'w-2 ' + (settings[t.id].type === 'skip' ? 'bg-navy-700' : 'bg-slate-500')}`} />
      ))}
      <button onClick={() => setPage(tables.length)} title="Review and apply"
        className={`h-2 rounded-full transition-all ${page === tables.length ? 'w-6 bg-accent' : 'w-2 bg-bull/60'}`} />
      <span className="text-[11px] text-slate-500 ml-1">
        {page < tables.length ? `Table ${page + 1} of ${tables.length}` : 'Review'}
      </span>
    </div>
  )

  const nav = (
    <div className="flex gap-2 pt-1">
      <button onClick={() => (page === 0 ? onCancel() : setPage(page - 1))} className="btn-ghost text-sm flex-1">
        {page === 0 ? '✕ Cancel' : '← Back'}
      </button>
      {page < tables.length
        ? <button onClick={() => setPage(page + 1)} className="btn-primary text-sm flex-1">
            {page === tables.length - 1 ? 'Review →' : 'Next table →'}
          </button>
        : <button onClick={apply} disabled={!applyCount || dupes.length > 0}
            className="btn-primary text-sm flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
            Apply {applyCount} table{applyCount === 1 ? '' : 's'}
          </button>}
    </div>
  )

  // ── Review page ────────────────────────────────────────────────────────────
  if (page === tables.length) {
    return (
      <div className="space-y-3">
        {steps}
        {note && <p className="text-[11px] text-slate-500">{note}</p>}
        <div className="text-xs text-slate-400">
          {workbook.company ? <>From <span className="text-slate-200">{workbook.company}</span>. </> : null}
          {workbook.ignored > 0 && `${workbook.ignored} other table${workbook.ignored === 1 ? '' : 's'} had no recognisable rows and ${workbook.ignored === 1 ? 'is' : 'are'} left out.`}
        </div>
        <div className="space-y-1.5">
          {tables.map((t, i) => {
            const s = settings[t.id], r = parsed[t.id]
            if (t.kind) {
              const on = s.type !== 'skip'
              return (
                <button key={t.id} onClick={() => setPage(i)}
                  className="w-full text-left rounded-lg bg-navy-800/40 hover:bg-navy-800 px-3 py-2 text-xs flex items-center gap-2">
                  <span className={on ? 'text-bull' : 'text-slate-600'}>{on ? '✓' : '—'}</span>
                  <span className="flex-1 min-w-0 truncate text-slate-300">{t.sheet} · {t.title}</span>
                  <span className="text-slate-400 shrink-0">{!on ? 'not imported' : undated(t) ? "date unreadable — won't be saved" : t.kind === 'rpt' ? rptSummary(t.rpt) : holdingsSummary(t)}</span>
                </button>
              )
            }
            const on = s.type !== 'skip' && (r?.matchedCount > 0 || r?.lineItems?.length > 0)
            return (
              <button key={t.id} onClick={() => setPage(i)}
                className="w-full text-left rounded-lg bg-navy-800/40 hover:bg-navy-800 px-3 py-2 text-xs flex items-center gap-2">
                <span className={on ? 'text-bull' : 'text-slate-600'}>{on ? '✓' : '—'}</span>
                <span className="flex-1 min-w-0 truncate text-slate-300">
                  {t.sheet}{t.title ? ` · ${t.title}` : ''}{t.basis ? ` · ${t.basis}` : ''}
                </span>
                <span className="text-slate-400 shrink-0">
                  {on ? `${TYPES[s.type]} · ${planSummary(planTable(s.type, r, mode, existingRow, existingLines, originFor(s.type, r)))}` : "not imported"}
                </span>
              </button>
            )
          })}
        </div>
        {dupes.length > 0 && (
          <p className="text-xs text-bear">
            More than one table is set to {dupes.join(', ')}. Set all but one to "Don't import".
          </p>
        )}
        <div className="rounded-lg bg-navy-800/40 px-3 py-2 space-y-1.5">
          <div className="flex gap-3">
            {[['gapFill', 'Gap fill'], ['replace', 'Replace']].map(([m, lbl]) => (
              <label key={m} className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
                <input type="radio" name="wbMode" checked={mode === m} onChange={() => setMode(m)} />
                {lbl}
              </label>
            ))}
          </div>
          <p className="text-[11px] text-slate-500">
            {mode === 'replace'
              ? 'Replace overwrites matching fields with this workbook\'s values, including anything corrected by hand, and its lines become each year\'s breakdown.'
              : 'Gap fill keeps the better source for every figure and every year\'s breakdown: your own edits, then exchange filings (a later filing first — it carries restatements), then Screener, then the app\'s own fetched or calculated figures. It also fills anything missing.'}
          </p>
        </div>
        {nav}
      </div>
    )
  }

  // ── One table per page ─────────────────────────────────────────────────────
  const t = tables[page]
  const s = settings[t.id]
  if (t.kind) {
    return (
      <div className="space-y-3">
        {steps}
        {note && <p className="text-[11px] text-slate-500">{note}</p>}
        <div className="text-xs">
          <div className="text-slate-200 font-medium">{t.title}</div>
          <div className="text-slate-500">{t.sheet}</div>
        </div>
        <label className="text-[11px] text-slate-400 space-y-1 block">
          <span>This table is</span>
          <select value={s.type} onChange={e => set(t.id, { type: e.target.value })}
            className="input-field text-xs bg-navy-900 w-full">
            <option value={t.kind}>{t.kind === 'rpt' ? 'Related-party transactions' : 'Shareholding'}</option>
            <option value="skip">Don't import</option>
          </select>
        </label>
        {s.type === 'skip'
          ? <p className="text-xs text-slate-500">Not imported.</p>
          : <>
              {undated(t) && <p className="text-xs rounded-lg border border-bear/40 bg-bear/10 px-2.5 py-1.5 text-bear">
                The filing's date couldn't be read, so this can't be placed in a quarter and won't be saved. Send the file to have the reader fixed.
              </p>}
              {t.kind === 'rpt' ? <RptPreview r={t.rpt} /> : <HoldingsPreview t={t} />}
            </>}
        {nav}
      </div>
    )
  }
  const r = parsed[t.id]
  const prow = r?.previewRows || r?.rows || []
  const fields = r ? [...new Set(prow.flatMap(row => Object.keys(row)))].filter(k => !PERIOD_KEYS.has(k) && prow.some(row => row[k] != null)) : []
  const shown = v => (v == null ? null : v)
  const unitsOff = r?.ratio != null && (r.ratio > 5 || r.ratio < 0.2)
  const offBy = unitsOff ? Math.round(Math.log10(r.ratio)) : 0

  return (
    <div className="space-y-3">
      {steps}
      {note && <p className="text-[11px] text-slate-500">{note}</p>}
      <div className="text-xs">
        <div className="text-slate-200 font-medium">{t.title || t.sheet}</div>
        <div className="text-slate-500">
          Sheet "{t.sheet}"{t.basis ? ` · ${t.basis}` : ''}
          {t.periods ? ` · ${t.periods.length} periods` : ''}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="text-[11px] text-slate-400 space-y-1">
          <span>This table is</span>
          <select value={s.type} onChange={e => set(t.id, { type: e.target.value })}
            className="input-field text-xs bg-navy-900 w-full">
            {Object.entries(TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="text-[11px] text-slate-400 space-y-1">
          <span>Figures are in</span>
          <select value={s.unit} onChange={e => set(t.id, { unit: e.target.value })}
            disabled={!!t.fixedText} className="input-field text-xs bg-navy-900 w-full disabled:opacity-60">
            {Object.entries(UNITS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
        </label>
      </div>
      <p className={`text-[11px] ${t.unit ? 'text-slate-500' : 'text-neutral'}`}>
        {t.unit ? `Units read from the sheet: "${t.unitText}".` : 'The sheet doesn\'t say its units — check before applying.'}
        {' '}EPS and % rows are never scaled.
      </p>

      {t.autoSkipped && s.type === 'skip' && (
        <p className="text-[11px] text-slate-500">Set to "Don't import" because another table of the same kind was found{t.basis === 'standalone' ? ' (the consolidated one is used)' : ''}. Change the type to use this one instead.</p>
      )}
      {unitsOff && (
        <p className="text-xs rounded-lg border border-bear/40 bg-bear/10 px-2.5 py-1.5 text-bear">
          These figures are about {10 ** Math.abs(offBy)}× {offBy > 0 ? 'larger' : 'smaller'} than what the app already has for the same years — the units are probably wrong.
        </p>
      )}
      {r?.warnings?.length > 0 && <p className="text-[11px] text-neutral">{r.warnings.join(' ')}</p>}

      {s.type === 'skip' ? (
        <p className="text-xs text-slate-500">Not imported. {t.rows ? `${t.rows.length} rows in this table.` : ''}</p>
      ) : r ? (
        <PlanView plan={planTable(s.type, r, mode, existingRow, existingLines, originFor(s.type, r))} display={display} mode={mode} />
      ) : null}
      {nav}
    </div>
  )
}

// A year-to-date column in the app's units, for data.pendingYtd.
function ytdOf(sp, scale, vintage) {
  const row = {}
  for (const [k, v] of Object.entries(sp.parsed.rows?.[0] || {})) row[k] = typeof v === 'number' && !PERIOD_KEYS.has(k) && !SKIP_SCALE.has(k) ? v * scale : v
  const lines = (sp.parsed.lineItems || []).map(l => ({ ...l, values: Object.fromEntries(Object.entries(l.values || {}).map(([y, v]) => [y, l.unscaled ? v : v * scale])) }))
  return { start: sp.start, end: sp.end, vintage, row, lines }
}

// A filing page whose date couldn't be read: nothing to file it under.
const undated = t => (t.shp && !t.shp.asOf) || (t.rpt && !t.rpt.asOf)

function holdingsSummary(t) {
  if (t.shp) return [t.shp.promoterPct != null && `promoters ${t.shp.promoterPct}%`, t.shp.pledgePct != null && `pledge ${t.shp.pledgePct}%`].filter(Boolean).join(' · ') || 'shareholding'
  const h = t.holdings
  return `${h.promoterSeries.length} quarters${h.pledgeSeries?.length ? ' + pledge' : ''}`
}

// What the shareholding page brings in: Screener's quarterly table, or one
// quarter from an NSE/BSE shareholding-pattern filing.
function HoldingsPreview({ t }) {
  if (t.shp) {
    const r = t.shp
    return (
      <div className="text-xs text-slate-300 space-y-1">
        <div>As of <span className="text-white">{r.asOf || 'unknown date'}</span>{r.company ? ` · ${r.company}` : ''}</div>
        <div>Promoter holding: <span className="text-white">{r.promoterPct != null ? `${r.promoterPct}%` : '—'}</span>
          {r.fiiPct != null && <> · FIIs <span className="text-white">{r.fiiPct}%</span></>}
          {r.diiPct != null && <> · DIIs <span className="text-white">{r.diiPct}%</span></>}</div>
        <div>Promoter shares pledged: <span className="text-white">{r.pledgePct != null ? `${r.pledgePct}%` : 'not in the filing'}</span>
          {r.pledgePct === 0 && /^(no|false)$/i.test(r.pledgeDeclared || '') && <span className="text-slate-500"> (declared none)</span>}</div>
        {r.encumberedPct != null && <div>All encumbrances: <span className="text-white">{r.encumberedPct}%</span></div>}
        <p className="text-[11px] text-slate-500">Pledge is a share of the promoters' own holding. It feeds the promoter pledge check in Quality &amp; Moat.</p>
      </div>
    )
  }
  const h = t.holdings
  const rows = [['Promoters', h.promoterSeries], ['FIIs', h.fiiSeries], ['DIIs', h.diiSeries], ['Pledged', h.pledgeSeries]].filter(([, ser]) => ser?.length)
  const qs = h.promoterSeries.map(p => p.q).slice(-8)
  return (
    <div className="overflow-x-auto">
      <table className="w-max min-w-full text-xs">
        <thead><tr className="border-b border-navy-700">
          <th className="text-left py-1 text-slate-500 pr-2">%</th>
          {qs.map(q => <th key={q} className="text-right py-1 text-slate-500 px-2 whitespace-nowrap">{q}</th>)}
        </tr></thead>
        <tbody>
          {rows.map(([label, ser]) => (
            <tr key={label} className="border-b border-navy-800/50">
              <td className="py-1 text-slate-300 pr-2">{label}</td>
              {qs.map(q => <td key={q} className="text-right py-1 px-2 font-mono text-white">{ser.find(p => p.q === q)?.pct ?? '—'}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-[10px] text-slate-600 mt-1">Latest {qs.length} quarters shown; all {h.promoterSeries.length} are imported.</p>
    </div>
  )
}

const CAT_LABEL = {
  funding: 'Funding from the group — not scored', treasury: 'Deposits / bank balances with the group — not scored',
  outflow: 'Money out to the group — against net worth', trade: 'Trading with the group — against revenue',
  royalty: 'Royalty / brand fees — against revenue', people: 'Directors, managers, staff funds, CSR — not scored',
  other: 'Other — not scored',
}
const cr = v => (v == null ? '—' : Math.round(v).toLocaleString('en-IN'))

function rptSummary(r) {
  return `out ${r.outflowPct ?? '—'}% of net worth · trade ${r.tradePct ?? '—'}% of revenue`
}

// A results filing's related-party transactions, grouped by which way the money moves.
function RptPreview({ r }) {
  const cats = Object.keys(CAT_LABEL).filter(c => r.rows.some(x => x.category === c))
  return (
    <div className="text-xs space-y-2">
      <div className="text-slate-300 space-y-0.5">
        <div>Money out to the group: <span className="text-white">{r.outflowPct ?? '—'}%</span> of net worth (flag above 5%)</div>
        <div>Trading with the group: <span className="text-white">{r.tradePct ?? '—'}%</span> of revenue (flag above 10%)</div>
        {r.royaltyPct > 0 && <div>Royalty to the group: <span className="text-white">{r.royaltyPct}%</span> of revenue (flag above 2%)</div>}
        <div className="text-slate-500">Against this filing's {r.asOf || ''} revenue ₹{cr(r.revenue)} Cr and net worth ₹{cr(r.netWorth)} Cr.</div>
      </div>
      {cats.map(c => (
        <div key={c}>
          <div className="text-[11px] text-slate-400">{CAT_LABEL[c]}</div>
          <table className="w-full text-[11px]">
            <tbody>
              {r.rows.filter(x => x.category === c).map(x => (
                <tr key={x.n} className="border-b border-navy-800/50">
                  <td className="py-0.5 pr-2 text-slate-300">{x.counterparty}<span className="text-slate-500"> · {x.details || x.type}</span></td>
                  <td className="py-0.5 text-right font-mono text-slate-300 whitespace-nowrap" title="During the period">{cr(x.amount)}</td>
                  <td className="py-0.5 pl-2 text-right font-mono text-slate-500 whitespace-nowrap" title="Balance at period end">{x.closing != null ? cr(x.closing) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      <p className="text-[10px] text-slate-600">₹ Cr: during the period · balance at period end. It feeds the related-party check in Quality &amp; Moat.</p>
    </div>
  )
}

// ── What Apply will do, figure by figure — the same rules as the merge
// (AppContext MERGE_PASTED): Gap fill keeps a reported figure and a year's
// existing breakdown; Replace takes the file's. Only changes are listed.
const near = (a, b, f) => Math.abs(a - b) <= Math.max(Math.abs(a) * 0.005, SKIP_SCALE.has(f) ? 0.01 : 5e6)

export function planTable(type, r, mode, existingRow, existingLines, origin = {}) {
  const replace = mode === 'replace'
  const incFor = y => ({ status: 'pasted', src: origin.src, vintage: origin.vintageByYear?.[y] ?? origin.vintage ?? null })
  let curYear = null
  const wins = cell => replace || figureWins(incFor(curYear), cell)
  // The best-sourced figure standing for a year's item (its figure, unless
  // this file sets it, or a line under it) — same as the merge.
  const bestFor = (ex, section, setHere) => [!setHere && isReportedCell(ex[section]) ? ex[section] : null,
    ...prior.filter(p => p.section === section).map(p => ex[p.key])].filter(c => c?.value != null)
    .reduce((best, c) => (best == null || figureWins(c, best) ? c : best), null)
  const plan = { changes: [], same: 0, kept: [], aside: 0, unused: [], lineCount: 0 }
  const scaleOf = f => (SKIP_SCALE.has(f) ? 1 : r.scale)
  const importKeys = new Set((r.lineItems || []).map(l => l.key))
  const prior = (existingLines?.(type) || []).filter(f => !importKeys.has(f.key) && f.section && f.section !== OTHER)
  const built = itemsFromLines(r.lineItems)
  // Old pasted figures with no recorded source: dated as Screener's, as the merge does.
  const dates = screenerVintages(existingRow?.years?.(type) || (r.rows || []).map(x => x.year), type)
  const datedOld = (row, y) => {
    const out = {}
    for (const [k, c] of Object.entries(row)) out[k] = c && typeof c === 'object' && c.status === 'pasted' && !c.src && !c.vintage && dates[y] ? { ...c, src: 'screener', vintage: dates[y] } : c
    return out
  }
  const judge = (label, year, abs, cell, f) => {
    const ex = cell?.value
    if (ex == null && abs === 0) plan.same++                      // a filed zero where the app has nothing: no news
    else if (ex == null) plan.changes.push({ label, year, to: abs, from: null, f })
    else if (near(ex, abs, f)) plan.same++
    else if (wins(cell)) plan.changes.push({ label, year, to: abs, from: ex, f })
    else plan.kept.push({ label, year, to: abs, from: ex, f })
  }
  for (const row of r.rows || []) {
    curYear = row.year
    const ex = datedOld(existingRow?.(type, row.year) || {}, row.year)
    for (const [f, v] of Object.entries(row)) {
      if (PERIOD_KEYS.has(f) || v == null || typeof v !== 'number') continue
      judge(METRICS[f]?.label || f, row.year, v * scaleOf(f), ex[f], f)
    }
    // Items the file builds from its lines (a lender's Expenses)
    for (const [k, ys] of Object.entries(built)) {
      if (row[k] != null || ys[row.year] == null) continue
      const best = bestFor(ex, k, false)
      const coveredHere = best != null && !wins(best)
      if (coveredHere) { ex[k]?.value != null && near(ex[k].value, ys[row.year] * r.scale, k) ? plan.same++ : plan.kept.push({ label: `${METRICS[k]?.label || k} (from its lines)`, year: row.year, to: ys[row.year] * r.scale, from: ex[k]?.value ?? null, f: k }) }
      else judge(`${METRICS[k]?.label || k} (from its lines)`, row.year, ys[row.year] * r.scale, ex[k]?.status === 'fromLines' || !isReportedCell(ex[k]) ? { ...ex[k], status: 'calculated' } : ex[k], k)
    }
  }
  for (const l of r.lineItems || []) {
    plan.lineCount++
    if (!l.section || l.section === OTHER) { plan.unused.push(l.label); continue }
    for (const [year, v] of Object.entries(l.values || {})) {
      if (v == null) continue
      curYear = year
      const ex = datedOld(existingRow?.(type, year) || {}, year)
      const best = bestFor(ex, l.section, (r.rows || []).some(x => x.year === year && x[l.section] != null))
      const covered = best != null && !wins(best)
      if (covered) { plan.aside++; continue }
      judge(`${l.label} (under ${sectionLabel(l.section)})`, year, l.unscaled ? v : v * r.scale, ex[l.key], l.unscaled ? 'eps' : l.key)
    }
  }
  return plan
}

function planSummary(p) {
  return p.changes.length ? `${p.changes.length} to add or update` : 'nothing changes'
}

function PlanView({ plan, display, mode }) {
  const [open, setOpen] = useState(null)
  const fmt = (v, f) => (v == null ? '—' : (SKIP_SCALE.has(f) ? v : v / display.value).toLocaleString('en-IN', { maximumFractionDigits: 2 }))
  const counts = [
    plan.same > 0 && ['same', `${plan.same} already in the app and matching`],
    plan.kept.length > 0 && ['kept', `${plan.kept.length} differ — the app's figure is from a higher or later source and is kept`],
    plan.aside > 0 && ['aside', `${plan.aside} line figures left out — that year's breakdown is from a higher or later source`],
    plan.unused.length > 0 && ['unused', `${plan.unused.length} lines stored, not used in calculations`],
  ].filter(Boolean)
  return (
    <div className="space-y-2 text-xs">
      <div className="text-slate-400 space-y-0.5">
        {counts.map(([k, text]) => (
          <div key={k}>
            {text}
            {(k === 'kept' || k === 'unused') && (
              <button onClick={() => setOpen(open === k ? null : k)} className="ml-1.5 text-[11px] text-slate-500 hover:text-slate-300">{open === k ? 'hide' : 'show'}</button>
            )}
          </div>
        ))}
        {open === 'unused' && <div className="text-[11px] text-slate-500 pl-2">{plan.unused.join(' · ')}</div>}
        {open === 'kept' && (
          <div className="text-[11px] text-slate-500 pl-2 space-y-0.5">
            {plan.kept.map((c, i) => <div key={i}>{c.label} {c.year}: app {fmt(c.from, c.f)}, file {fmt(c.to, c.f)}</div>)}
            <div className="text-slate-600">Replace would take the file's figures.</div>
          </div>
        )}
      </div>
      {plan.changes.length ? (
        <div>
          <div className="text-slate-300 mb-1">Will be {mode === 'replace' ? 'written' : 'added or updated'} ({plan.changes.length})</div>
          <table className="w-full text-xs">
            <thead><tr className="border-b border-navy-700 text-slate-500">
              <th className="text-left py-1 pr-2 font-normal">{display.label}</th>
              <th className="text-right py-1 px-2 font-normal">Period</th>
              <th className="text-right py-1 px-2 font-normal">App now</th>
              <th className="text-right py-1 pl-2 font-normal">From file</th>
            </tr></thead>
            <tbody>
              {plan.changes.map((c, i) => (
                <tr key={i} className="border-b border-navy-800/50">
                  <td className="py-1 pr-2 text-slate-300">{c.label}</td>
                  <td className="py-1 px-2 text-right text-slate-500 whitespace-nowrap">{c.year}</td>
                  <td className="py-1 px-2 text-right font-mono text-slate-500 whitespace-nowrap">{c.from == null ? 'none' : fmt(c.from, c.f)}</td>
                  <td className="py-1 pl-2 text-right font-mono text-white whitespace-nowrap">{fmt(c.to, c.f)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="text-slate-500">Nothing in this table changes the app's figures.</p>}
    </div>
  )
}

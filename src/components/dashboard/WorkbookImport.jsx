import React, { useState } from 'react'
import { tagPastedRows, SKIP_SCALE } from '../../utils/pasteParser.js'
import { readTable, tagLineItems, itemsFromLines } from '../../engine/sections.js'
import { tableToText, UNITS, TYPES } from '../../utils/workbookImport.js'
import { METRICS } from '../../engine/metrics.js'
import LineSummary from './LineSummary.jsx'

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
  workbook, isInr, existingVal, existingIsPasted, onApply, onCancel,
}) {
  const { tables } = workbook
  const [page, setPage] = useState(0)                 // tables.length = review page
  const [settings, setSettings] = useState(() =>
    Object.fromEntries(tables.map(t => [t.id, { type: t.kind || t.type, unit: t.unit || 'crore' }])))
  const [mode, setMode] = useState('gapFill')

  const display = isInr ? { value: 1e7, label: '₹ Cr' } : { value: 1e6, label: 'million' }
  const set = (id, patch) => setSettings(prev => ({ ...prev, [id]: { ...prev[id], ...patch } }))

  const parsed = Object.fromEntries(tables.map(t => {
    const { type, unit } = settings[t.id]
    if (type === 'skip' || t.kind) return [t.id, null]
    const r = readTable(t.fixedText || tableToText(t), type, t.readOpts || {})
    const scale = UNITS[unit]?.value ?? 1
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

  const included = tables.filter(t => !t.kind && settings[t.id].type !== 'skip' && (parsed[t.id]?.matchedCount > 0 || parsed[t.id]?.lineItems?.length > 0))
  // Shareholding and related-party pages: imported or not, each on its own.
  const extras = tables.filter(t => t.kind && settings[t.id].type !== 'skip' && !undated(t))
  const applyCount = included.length + extras.length
  const dupes = Object.entries(included.reduce((acc, t) => ({ ...acc, [settings[t.id].type]: (acc[settings[t.id].type] || 0) + 1 }), {}))
    .filter(([, n]) => n > 1).map(([type]) => TYPES[type])

  const apply = () => {
    if (mode === 'replace' && !window.confirm(
      'Replace mode will overwrite every matching field with this workbook\'s values — including anything corrected by hand. This can\'t be undone. Continue?'
    )) return
    onApply(included.map(t => ({
      type: settings[t.id].type,
      rows: tagPastedRows(parsed[t.id].rows, settings[t.id].type, { scale: parsed[t.id].scale }),
      lines: tagLineItems(parsed[t.id].lineItems, parsed[t.id].scale),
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
        {workbook.note && <p className="text-[11px] text-slate-500">{workbook.note}</p>}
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
                  {on ? `${TYPES[s.type]} · ${r.matchedCount} items + ${r.lineItems?.length || 0} lines · ${UNITS[s.unit].label}` : "not imported"}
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
              : 'Gap fill only adds values where nothing exists yet, or where the existing value was calculated or fetched rather than pasted or imported. A year that already has an item\'s breakdown keeps it; this file\'s lines for that item and year are left out, so nothing is counted twice.'}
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
        {workbook.note && <p className="text-[11px] text-slate-500">{workbook.note}</p>}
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
      {workbook.note && <p className="text-[11px] text-slate-500">{workbook.note}</p>}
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

      {r && s.type !== 'skip' && <LineSummary lineItems={r.lineItems} />}

      {s.type === 'skip' ? (
        <p className="text-xs text-slate-500">Not imported. {t.rows ? `${t.rows.length} rows in this table.` : ''}</p>
      ) : !fields.length ? (
        <p className="text-xs text-neutral">No rows in this table are one of the app's items{r?.lineItems?.length ? ' — its lines are listed above and are kept as their own rows' : ''}.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-max min-w-full text-xs">
            <thead><tr className="border-b border-navy-700">
              <th className="text-left py-1 text-slate-500 sticky left-0 bg-navy-900 pr-2 min-w-[11rem]">Field ({display.label})</th>
              {prow.map(row => <th key={row.year} className="text-right py-1 text-slate-500 px-2 whitespace-nowrap">{row.year}</th>)}
            </tr></thead>
            <tbody>
              {fields.map(f => (
                <tr key={f} className="border-b border-navy-800/50">
                  <td className="py-1 text-slate-300 sticky left-0 bg-navy-900 pr-2">
                    {METRICS[f]?.label || f}
                    {r.fromLines?.has(f) && <span className="text-[10px] text-slate-500"> · from its lines</span>}
                  </td>
                  {prow.map((row, i) => {
                    const v = shown(row[f])
                    const abs = v == null ? null : (SKIP_SCALE.has(f) ? v : v * r.scale)
                    const ex = existingVal(s.type, row.year, f)
                    // Same figure the app already has (to rounding): nothing changes.
                    const same = ex != null && abs != null && Math.abs(ex - abs) <= Math.max(Math.abs(ex) * 0.005, SKIP_SCALE.has(f) ? 0.01 : display.value * 0.5)
                    const kept = !same && ex != null && mode !== 'replace' && existingIsPasted(s.type, row.year, f)
                    const replacing = !same && ex != null && !kept && abs != null
                    const out = abs == null ? null : (SKIP_SCALE.has(f) ? abs : abs / display.value)
                    return (
                      <td key={i} className="text-right py-1 px-2 font-mono whitespace-nowrap"
                        title={ex != null ? `App has ${(SKIP_SCALE.has(f) ? ex : ex / display.value).toLocaleString('en-IN', { maximumFractionDigits: 2 })}${kept ? ' (from an earlier paste — kept under Gap fill)' : ''}` : ''}>
                        {out == null ? <span className="text-slate-600">—</span>
                          : <span className={same ? 'text-slate-400' : kept ? 'text-slate-600 line-through' : replacing ? 'text-accent' : 'text-white'}>
                              {out.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                            </span>}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-[10px] text-slate-600 mt-1">White = new · grey = same as the app has · accent = replaces a different value · struck through = not imported, Gap fill keeps the app's figure (hover to see it).</p>
        </div>
      )}
      {nav}
    </div>
  )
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

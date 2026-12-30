import React, { useEffect, useMemo, useState } from 'react'
import { useApp } from '../../store/AppContext.jsx'
import { useEstimate } from '../../store/useEstimate.js'
import { METRICS } from '../../engine/metrics.js'
import { SKIP_SCALE } from '../../utils/pasteParser.js'
import { OTHER, metricsTable, sectionLabel, placementNote } from '../../engine/sections.js'
import { getTickerSnapshot, saveTickerSnapshot } from '../../utils/db.js'

/**
 * "Figures changed since you last looked" — compares this ticker's statement
 * figures and line placements with the last set the user acknowledged, and
 * says what moved and why (an import, an edit, a line placed by AI for another
 * company, …), with the App Target / Justified Multiples change it caused.
 * Nothing changes from here except the acknowledgement, and undoing a
 * repository placement for this company only.
 *
 * Kept per device. The first visit just records a baseline.
 */
const TABLES = ['income', 'quarterly', 'balance', 'cashflow']
const TABLE_NAME = { income: 'P&L', quarterly: 'Quarterly', balance: 'Balance Sheet', cashflow: 'Cash Flow' }
const histOf = (data, t) => (t === 'income' ? (data?.reportedIncomeHistory || data?.incomeHistory) : data?.[`${t}History`]) || []

function snapshotOf(data, estimate, justified) {
  const values = {}
  for (const t of TABLES) {
    const keys = Object.keys(METRICS).filter(k => METRICS[k].table === metricsTable(t))
    for (const row of histOf(data, t)) {
      for (const k of keys) {
        const v = row?.[k]?.value
        if (v != null && isFinite(v)) values[`${t}|${row.year}|${k}`] = v
      }
    }
  }
  const lines = {}
  for (const f of data?.customFields || []) {
    if (f.line) lines[f.key] = { section: f.section ?? null, label: f.label, table: f.table }
  }
  const est = {
    appTarget: estimate?.ok ? estimate.target?.base ?? null : null,
    justified: justified?.ok ? justified.target?.base ?? null : null,
  }
  return { values, lines, est }
}

const differs = (a, b) => (a == null) !== (b == null) || (a != null && Math.abs(a - b) > Math.max(Math.abs(a), Math.abs(b)) * 1e-3)

export default function ChangeNotice() {
  const { state, moveLine } = useApp()
  const { estimate, justified } = useEstimate(state)
  const data = state?.data
  const ticker = (data?.ticker || state?.ticker || '').toUpperCase()
  const [prev, setPrev] = useState(undefined)       // undefined = loading, null = none stored
  const [stable, setStable] = useState(null)
  const [open, setOpen] = useState(false)

  const cur = useMemo(() => (data ? snapshotOf(data, estimate, justified) : null), [data, estimate, justified])
  const curKey = cur ? JSON.stringify(cur) : ''

  useEffect(() => {
    setPrev(undefined); setStable(null); setOpen(false)
    if (!ticker) return
    let live = true
    getTickerSnapshot(ticker).then(s => { if (live) setPrev(s) })
    return () => { live = false }
  }, [ticker])

  // Wait for the figures to settle (revisions, peers and the live rate load
  // after the first render) before comparing.
  useEffect(() => {
    if (!cur || state?.status !== 'success') return
    const t = setTimeout(() => setStable(cur), 2500)
    return () => clearTimeout(t)
  }, [curKey, state?.status]) // eslint-disable-line react-hooks/exhaustive-deps

  const diff = useMemo(() => {
    if (!stable || !prev) return null
    const fig = []
    // An item this ticker never had a figure for (a newly added item, e.g.
    // Expenses) is new structure, not a changed figure.
    const prevFields = new Set(Object.keys(prev.values || {}).map(k => { const [t, , f] = k.split('|'); return `${t}|${f}` }))
    for (const k of new Set([...Object.keys(prev.values || {}), ...Object.keys(stable.values)])) {
      const [t, , f] = k.split('|')
      if (!(k in (prev.values || {})) && !prevFields.has(`${t}|${f}`) && f === 'expenses') continue
      const a = prev.values?.[k], b = stable.values[k]
      if (differs(a, b)) fig.push({ k, a, b })
    }
    const moved = [], added = [], removed = []
    for (const [key, l] of Object.entries(stable.lines)) {
      const p = prev.lines?.[key]
      if (!p) { if (l.section !== OTHER) added.push(l) }
      else if (p.section !== l.section) moved.push({ key, ...l, from: p.section })
    }
    for (const [key, l] of Object.entries(prev.lines || {})) if (!stable.lines[key] && l.section !== OTHER) removed.push(l)
    const est = ['appTarget', 'justified'].map(k => ({ k, a: prev.est?.[k], b: stable.est?.[k] }))
      .filter(e => e.a != null && e.b != null && Math.abs(e.b - e.a) > Math.abs(e.a) * 0.005)
    return { fig, moved, added, removed, est }
  }, [stable, prev])

  // First visit: record a baseline. Targets alone moving (peers loading, a
  // price-led input) refreshes the stored targets without a notice.
  useEffect(() => {
    if (!stable || prev === undefined || !ticker) return
    if (prev === null) { saveTickerSnapshot(ticker, stable).then(() => setPrev(stable)); return }
    if (diff && !diff.fig.length && !diff.moved.length && !diff.added.length && !diff.removed.length
      && JSON.stringify(prev.est) !== JSON.stringify(stable.est)) {
      const next = { ...prev, est: stable.est }
      saveTickerSnapshot(ticker, next).then(() => setPrev(next))
    }
  }, [stable, prev, diff, ticker])

  if (!diff || (!diff.fig.length && !diff.moved.length && !diff.added.length && !diff.removed.length)) return null

  const div = data?.currency === 'INR' ? 1e7 : 1e6
  const unit = data?.currency === 'INR' ? 'Cr' : 'M'
  const fmt = (k, v) => {
    if (v == null) return '—'
    const field = k.split('|')[2]
    return SKIP_SCALE.has(field) ? v.toFixed(2) : Math.round(v / div).toLocaleString()
  }
  const figLabel = k => { const [t, y, f] = k.split('|'); return `${METRICS[f]?.label || f} ${y}${t === 'quarterly' ? ' (Q)' : t === 'income' ? '' : ` · ${TABLE_NAME[t]}`}` }
  const curFields = Object.fromEntries((data?.customFields || []).filter(f => f.line).map(f => [f.key, f]))
  const acknowledge = () => saveTickerSnapshot(ticker, stable).then(() => setPrev(stable))
  const sym = data?.currency === 'INR' ? '₹' : '$'
  const summary = [
    diff.fig.length && `${diff.fig.length} figure${diff.fig.length > 1 ? 's' : ''}`,
    diff.moved.length && `${diff.moved.length} line${diff.moved.length > 1 ? 's' : ''} moved`,
    diff.added.length && `${diff.added.length} new line${diff.added.length > 1 ? 's' : ''}`,
    diff.removed.length && `${diff.removed.length} line${diff.removed.length > 1 ? 's' : ''} removed`,
  ].filter(Boolean).join(', ')

  return (
    <div className="rounded-xl border border-neutral/40 bg-neutral/10 px-3 py-2 text-xs space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-slate-200 font-medium">Figures changed since you last looked at {ticker}</span>
        <span className="text-slate-400">— {summary}</span>
        {diff.est.map(e => (
          <span key={e.k} className="text-slate-300 font-mono">
            {e.k === 'appTarget' ? 'App Target' : 'Justified'}: {sym}{Math.round(e.a).toLocaleString()} → {sym}{Math.round(e.b).toLocaleString()}
          </span>
        ))}
        <span className="flex-1" />
        <button onClick={() => setOpen(o => !o)} className="text-accent hover:text-accent-light">{open ? 'Hide' : 'Details'}</button>
        <button onClick={acknowledge} className="rounded bg-navy-700 px-2 py-0.5 text-slate-200 hover:bg-navy-600">Keep — mark as seen</button>
      </div>
      {open && (
        <div className="space-y-1 max-h-72 overflow-y-auto">
          {diff.moved.map(m => {
            const f = curFields[m.key]
            const note = f ? placementNote(f) : null
            const byRepo = f && f.placedBy !== 'user'
            return (
              <div key={m.key} className="flex flex-wrap items-center gap-2">
                <span className="text-slate-300">"{m.label}" moved {sectionLabel(m.from)} → {sectionLabel(m.section)}</span>
                {note && <span className="text-slate-500">({note})</span>}
                {byRepo && (
                  <button onClick={() => moveLine(m.key, m.from)} className="text-accent hover:text-accent-light">Undo for {ticker}</button>
                )}
              </div>
            )
          })}
          {diff.added.length > 0 && (
            <p className="text-slate-400">New lines: {diff.added.slice(0, 8).map(l => `"${l.label}" → ${sectionLabel(l.section)}`).join(', ')}{diff.added.length > 8 ? ` and ${diff.added.length - 8} more` : ''}</p>
          )}
          {diff.removed.length > 0 && (
            <p className="text-slate-400">Removed lines: {diff.removed.slice(0, 8).map(l => `"${l.label}"`).join(', ')}{diff.removed.length > 8 ? ` and ${diff.removed.length - 8} more` : ''}</p>
          )}
          {diff.fig.slice(0, 30).map(d => (
            <div key={d.k} className="flex gap-2 font-mono">
              <span className="flex-1 font-sans text-slate-400">{figLabel(d.k)}</span>
              <span className="text-slate-300">{fmt(d.k, d.a)} → {fmt(d.k, d.b)}{SKIP_SCALE.has(d.k.split('|')[2]) ? '' : ` ${unit}`}</span>
            </div>
          ))}
          {diff.fig.length > 30 && <p className="text-slate-500">and {diff.fig.length - 30} more figures</p>}
        </div>
      )}
    </div>
  )
}

import React, { useState } from 'react'
import { dateKey } from '../../engine/reconcileDocs.js'

/**
 * Data-table tabs for who owns the company and what it does with them:
 *   HoldingsTab — promoter / FII / DII / public holding by quarter, and the
 *                 share of promoter holding pledged
 *   RptTab      — related-party transactions by quarter, split by which way
 *                 the money moves, with each quarter's transactions
 * Both read state.holdingsData / state.arData; readings come in through
 * Add more history (Screener shareholding, NSE shareholding-pattern and
 * results filings) or a document read.
 */

// 'Sep 2026', 'FY25', 'Q2 FY27' → sortable
const when = q => { const t = Date.parse(`1 ${q}`); return Number.isFinite(t) ? t / 864e5 : dateKey(q) }
const byWhen = (a, b) => when(a) - when(b)
const pct = v => (v == null ? '—' : `${Math.round(v * 100) / 100}%`)
const cr = v => (v == null ? '—' : v.toLocaleString('en-IN', { maximumFractionDigits: Math.abs(v) < 10 ? 2 : 0 }))

function Grid({ cols, rows, onRemove }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-max min-w-full text-xs">
        <thead>
          <tr className="border-b border-navy-700">
            <th className="text-left py-1 text-slate-500 sticky left-0 bg-navy-900 pr-2 min-w-[12rem]" />
            {cols.map(c => (
              <th key={c} className="text-right py-1 px-2 text-slate-500 whitespace-nowrap">
                {c}
                {onRemove?.(c) && (
                  <button onClick={onRemove(c)} title={`Remove the ${c} reading`} className="ml-1 text-slate-600 hover:text-bear">✕</button>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.label} className={`border-b border-navy-800/50 ${r.band ? 'bg-navy-800/40' : ''}`}>
              <td className={`py-1 pr-2 sticky left-0 bg-navy-900 ${r.sub ? 'pl-5 text-slate-400' : 'text-slate-200'}`} title={r.title || ''}>{r.label}</td>
              {cols.map(c => (
                <td key={c} className={`text-right py-1 px-2 font-mono whitespace-nowrap ${r.tone?.(r.get(c)) || 'text-white'}`} title={r.tip?.(c) || ''}>
                  {r.fmt(r.get(c))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function HoldingsTab({ holdings, arData, onRemovePledge }) {
  const h = holdings || {}
  const pledge = arData?.pledgeTrend || []
  const at = (series, q) => (series || []).find(p => p.q === q)?.pct ?? null
  const cols = [...new Set([...(h.promoterSeries || []), ...(h.fiiSeries || []), ...(h.diiSeries || [])].map(p => p.q)
    .concat(pledge.map(p => p.asOf)).filter(Boolean))].sort(byWhen)
  if (!cols.length) {
    return <p className="text-xs text-slate-500">No shareholding yet. Send Screener's page with the bookmark, or upload the NSE shareholding-pattern file (Shareholding link above) in Add more history.</p>
  }
  const pledgeAt = q => pledge.find(p => p.asOf === q)
  const publicAt = q => {
    const [p, f, d] = [at(h.promoterSeries, q), at(h.fiiSeries, q), at(h.diiSeries, q)]
    return p != null && f != null && d != null ? Math.max(0, 100 - p - f - d) : null
  }
  const rows = [
    { label: 'Promoters', get: q => at(h.promoterSeries, q), fmt: pct, band: true },
    { label: 'Pledged', sub: true, title: 'Share of the promoters\' own holding that is pledged', get: q => pledgeAt(q)?.pct ?? null, fmt: pct,
      tone: v => (v == null ? 'text-slate-600' : v > 20 ? 'text-bear' : v > 0 ? 'text-neutral' : 'text-bull'),
      tip: q => (pledgeAt(q) ? `From ${pledgeAt(q).source || 'a filing'}` : '') },
    { label: 'FIIs', get: q => at(h.fiiSeries, q), fmt: pct },
    { label: 'DIIs', get: q => at(h.diiSeries, q), fmt: pct },
    { label: 'Public & others', title: '100% less promoters, FIIs and DIIs', get: publicAt, fmt: pct, tone: v => (v == null ? 'text-slate-600' : 'text-slate-300') },
  ]
  return (
    <div className="space-y-2">
      <Grid cols={cols} rows={rows} onRemove={q => (pledgeAt(q) ? () => onRemovePledge(q) : null)} />
      <p className="text-[10px] text-slate-600">% of the company's shares; Pledged is % of the promoters' own shares (above 20% counts against Quality). ✕ removes that quarter's pledge reading.</p>
    </div>
  )
}

const CATS = [
  ['outflow', 'Money out to the group', 'Loans, advances, investments and guarantees given to the group'],
  ['trade', 'Trading with the group', 'Goods and services bought from or sold to the group'],
  ['royalty', 'Royalty / brand fees', 'Paid to the group'],
  ['funding', 'Funding from the group', 'Borrowings from the group and their interest — not scored'],
  ['treasury', 'Deposits with the group', 'Deposits and bank balances with a group bank — not scored'],
  ['people', 'Directors, staff funds, CSR', 'Not scored'],
  ['other', 'Other', 'Not scored'],
]

export function RptTab({ arData, onRemove }) {
  const trend = [...(arData?.rptTrend || [])].sort((a, b) => byWhen(a.asOf, b.asOf))
  const [open, setOpen] = useState(null)
  if (!trend.length) {
    return <p className="text-xs text-slate-500">No related-party readings yet. Upload a results filing XBRL (Results link above) in Add more history, or read an annual report.</p>
  }
  const cols = trend.map(r => r.asOf)
  const row = q => trend.find(r => r.asOf === q)
  const flag = limit => v => (v == null ? 'text-slate-600' : v > limit ? 'text-bear' : 'text-bull')
  const rows = [
    { label: 'Money out to the group', title: '% of net worth — above 5% is a red flag', get: q => row(q)?.outflowPct, fmt: v => (v == null ? '—' : `${pct(v)} of net worth`), tone: flag(5), band: true },
    { label: 'Trading with the group', title: '% of revenue — above 10% counts against', get: q => row(q)?.tradePct, fmt: v => (v == null ? '—' : `${pct(v)} of revenue`), tone: flag(10) },
    { label: 'Royalty to the group', title: '% of revenue — above 2% counts against', get: q => row(q)?.royaltyPct, fmt: v => (v == null ? '—' : `${pct(v)} of revenue`), tone: flag(2) },
    { label: 'Funding from the group', title: 'Balance at period end, ₹ Cr — not scored', get: q => row(q)?.fundingClosing, fmt: v => (v == null ? '—' : `₹${cr(v)} Cr`), tone: () => 'text-slate-300' },
    { label: 'Deposits with the group', title: 'Balance at period end, ₹ Cr — not scored', get: q => row(q)?.treasuryClosing, fmt: v => (v == null ? '—' : `₹${cr(v)} Cr`), tone: () => 'text-slate-300' },
    { label: 'All related party (annual report)', title: 'A document read gives one figure: % of revenue', get: q => (row(q)?.outflowPct == null ? row(q)?.pctOfRevenue : null), fmt: v => (v == null ? '—' : `${pct(v)} of revenue`), tone: flag(10) },
  ].filter(r => cols.some(q => r.get(q) != null && (r.label !== 'Royalty to the group' || r.get(q) > 0)))
  const latestWithItems = [...trend].reverse().find(r => r.items?.length)
  const shown = open ? trend.find(r => r.asOf === open) : latestWithItems
  return (
    <div className="space-y-3">
      <Grid cols={cols} rows={rows} onRemove={q => () => onRemove(q)} />
      {shown?.items?.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
            <span>Transactions in</span>
            {trend.filter(r => r.items?.length).map(r => (
              <button key={r.asOf} onClick={() => setOpen(r.asOf)}
                className={`rounded px-1.5 py-0.5 ${r.asOf === shown.asOf ? 'bg-accent/20 text-accent-light' : 'bg-navy-800 hover:bg-navy-700'}`}>{r.asOf}</button>
            ))}
            <span className="text-slate-600">₹ Cr · during the period · balance at period end</span>
          </div>
          {CATS.filter(([k]) => shown.items.some(x => x.category === k)).map(([k, label, note]) => (
            <div key={k}>
              <div className="text-[11px] text-slate-400">{label} <span className="text-slate-600">· {note}</span></div>
              <table className="w-full text-[11px]">
                <tbody>
                  {shown.items.filter(x => x.category === k).map((x, i) => (
                    <tr key={i} className="border-b border-navy-800/50">
                      <td className="py-0.5 pr-2 text-slate-300">{x.counterparty}<span className="text-slate-500"> · {x.what}</span></td>
                      <td className="py-0.5 text-right font-mono text-slate-300 whitespace-nowrap">{cr(x.amount)}</td>
                      <td className="py-0.5 pl-2 text-right font-mono text-slate-500 whitespace-nowrap">{x.closing != null ? cr(x.closing) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}
      <p className="text-[10px] text-slate-600">Each results filing adds its quarter; percentages are against that quarter's revenue and net worth. ✕ removes that quarter's reading.</p>
    </div>
  )
}

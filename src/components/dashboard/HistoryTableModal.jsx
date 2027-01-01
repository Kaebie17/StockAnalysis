import React, { useState, useEffect, useRef, useSyncExternalStore } from 'react'
import { useApp } from '../../store/AppContext.jsx'
import { HoldingsTab, RptTab } from './OwnershipTabs.jsx'
import { removeTrendRow } from '../../engine/reconcileDocs.js'
import { METRICS, TABLE_SHAPE } from '../../engine/metrics.js'
import { SKIP_SCALE, parseRestatementRows } from '../../utils/pasteParser.js'
import { parseExcerpt, proposalToEdit } from '../../engine/parseExcerpt.js'
import { activeValue } from '../../engine/dataQuality.js'
import { availableTargets, listFormulas, fieldLabel, fieldHistory, assignmentsForField, consumersOf, INPUT_FORMULAS, computedRowEquation, formulaTerms, SUSTAINABLE_GROWTH_KEY } from '../../engine/formulas.js'
import { marketOf } from '../../engine/requiredReturn.js'
import { getRiskFreeRate, refreshRiskFreeRate } from '../../api/riskFreeClient.js'
import { getEquityRiskPremium, refreshEquityRiskPremium } from '../../api/erpClient.js'
import { getAiKey } from '../../utils/aiKey.js'
import { OTHER, sectionsFor, sectionLabel, sectionChecks, layoutFor, learnedEntries, builtinEntries, onRepoChange, getRepoVersion, metricsTable } from '../../engine/sections.js'
import { saveRepoEntries, deleteRepoEntry } from '../../utils/db.js'
import { aiPlaceUnplaced } from '../../api/lineAiClient.js'
import Modal from '../Modal.jsx'
import AddHistoryModal from './AddHistoryModal.jsx'
import { screenerWorkbook } from '../../utils/screenerPage.js'
import { clearPendingImport } from '../../utils/pendingImport.js'

/**
 * HistoryTableModal — click-to-edit view of the actual stored history.
 *
 * Two problems this fixes, both from the same root cause: nothing in the app
 * ever showed the raw reportedIncomeHistory/balanceHistory/cashflowHistory
 * rows, so every correction this far has gone through a paste-and-map flow
 * (copy text, paste, parse, pick a target, confirm) even for a single wrong
 * cell — and the only way to verify what actually got stored was IndexedDB
 * console archaeology.
 *
 * Cells are always editable (Excel-style: click, type, blur/Enter commits to
 * LOCAL pending state) but nothing reaches the store until "Save changes" —
 * that confirmation step is the guard, not a locked/unlocked mode toggle.
 * A direct cell edit always just sets the value (no Gap fill/Replace choice
 * needed here, unlike a bulk paste): clicking a cell already shows exactly
 * what's there to overwrite, or that it's blank, which is the same
 * visibility a paste's overlap preview exists to provide in the first place.
 *
 * Rows shown:
 *   - every metrics.js field for the selected statement that has at least
 *     one populated year (the TABLE_SHAPE signature fields always show too,
 *     even blank, since those are the ones a user is most likely to want to
 *     fill in first)
 *   - every custom row (data.customFields) for this statement
 *   - a handful of READ-ONLY computed rows for context (YoY, margins, the
 *     Normalized siblings if anything's been normalized) — surfacing what
 *     ratios.js/dataQuality.js already compute, not new calculations.
 */

// Tabs that aren't a financial statement: no sections, no lines to drag in.
const NOT_STATEMENTS = new Set(['holdings', 'rpt', 'formulas', 'repo'])

const TABLES = [
  { key: 'income',    label: 'P&L',        icon: '📊' },
  // Same P&L field set as `income`, sliced by quarter instead of by fiscal
  // year — stored in its own quarterlyHistory array (histKeyFor below),
  // never merged into reportedIncomeHistory, so every consumer that reads
  // that as full years is unaffected. See metricsTableFor's own note on why
  // field lookups below redirect quarterly -> income.
  { key: 'quarterly', label: 'Quarterly',  icon: '🗓️' },
  { key: 'balance',   label: 'Balance',    icon: '⚖️' },
  { key: 'cashflow',  label: 'Cash Flow',  icon: '💵' },
  // Who owns the company (with pledge) and its related-party dealings, by quarter.
  { key: 'holdings',  label: 'Shareholding', icon: '👥' },
  { key: 'rpt',       label: 'Related party', icon: '🤝' },
  { key: 'formulas',  label: 'Formulas',   icon: '🧮' },
  { key: 'repo',      label: 'Repository', icon: '📚' },
]

// metrics.js has no separate field dictionary for 'quarterly' — it's the
// same P&L rows as 'income', just sliced by quarter (see metrics.js's own
// TABLE_SHAPE.quarterly comment). Every METRICS[key].table lookup in this
// file needs to redirect quarterly -> income to find those field
// definitions; the HISTORY ARRAY itself still resolves separately via
// histKeyFor (quarterlyHistory, never reportedIncomeHistory).
const metricsTableFor = table => table === 'quarterly' ? 'income' : table

const val = t => (t && typeof t === 'object' ? t.value : t)
const histKeyFor = table => table === 'income' ? 'reportedIncomeHistory' : `${table}History`

function slugify(label) {
  return String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'row'
}

// A custom row's key is just its (slugified) label — no generated suffix —
// so duplicate labels are the ONE thing that must be blocked at creation
// (see AddRowForm/MergeRowsForm): once a key exists, it never needs to
// change again even as the row keeps getting picked up by new restatements
// or formula assignments, so there's nothing a stable, human-legible key
// costs here that a synthetic one would have bought instead.
function keyCollision(data, slug) {
  if (METRICS[slug]) return true
  return (data?.customFields || []).some(f => f.key === slug)
}

// One-line summary of everything a field currently feeds, across both
// restatement targets and computed-row terms — replaces the old single
// "feeds X" note, which could only ever describe one destination.
//
// A computed row's terms all live directly in data.fieldAssignments now —
// there's no separate "live default" layer to merge in any more (that
// existed only for the old code-declared bucket shapes); this is a plain
// read of what's actually assigned.
function assignmentSummary(data, field) {
  const list = assignmentsForField(data, field).filter(a => !a.removed)
  if (!list.length) return null
  return list.map(a => {
    const sign = (a.sign ?? 1) > 0 ? '+' : '−'
    if (a.kind === 'restatement') return `${sign} feeds ${fieldLabel(data, a.target)}`
    const formula = listFormulas(data).find(f => f.key === a.formula && f.kind !== 'restatement')
    const side = a.bucket === 'numerator' ? ' (numerator)' : a.bucket === 'denominator' ? ' (denominator)' : ''
    return `${sign} feeds ${formula?.label ?? a.formula}${side}`
  }).join('; ')
}

export default function HistoryTableModal({ open, onClose, initialFocus, pendingImport = null }) {
  const { state, editHistoryCells, addCustomField, removeCustomField, mergeCustomFields, setGrowthMethodWindow, moveFieldAssignment, moveLine, applyPastedTable, setQualInputs } = useApp()
  useSyncExternalStore(onRepoChange, getRepoVersion)   // re-render when the repository changes
  const data = state?.data
  const currency = data?.currency
  const div  = currency === 'INR' ? 1e7 : 1e6
  const unit = currency === 'INR' ? 'Cr' : 'M'

  const [table, setTable] = useState('income')
  // Pending, unsaved cell edits: { [`${year}|${field}`]: string as typed }
  const [pending, setPending] = useState({})
  const [editingKey, setEditingKey] = useState(null)
  const [addingRow, setAddingRow] = useState(false)
  const [merging, setMerging] = useState(false)
  // Set by a row's "what does this feed" nav button (EditableRow) — lets the
  // Formulas tab open with that field's own assignment editor already open,
  // instead of just landing on an undifferentiated list.
  const [focusField, setFocusField] = useState(null)
  const [showUnplaced, setShowUnplaced] = useState(false)
  const [addHistoryOpen, setAddHistoryOpen] = useState(false)
  useEffect(() => { if (open && pendingImport) setAddHistoryOpen(true) }, [open, pendingImport])
  const [aiState, setAiState] = useState(null)        // { busy } | { note } after "Place with AI"
  // The last output value the user actually saw for each formula, per
  // basis: { [formulaKey]: { reported, normalized } } — session-only
  // (plain component state, never persisted to data/storage), and
  // deliberately NOT reset by the effect below: it survives closing and
  // reopening this modal within the same page session, and only resets on
  // an actual reload. A formula's output renders red whenever it differs
  // from this stored watermark — ANY change (new data arriving, an edit,
  // a bucket reassignment, a genuine restatement), not specifically
  // normalization — since the point is noticing something changed at all,
  // not just why. A loose, low-precision "have you looked since this
  // changed" check, not a durable per-value audit trail.
  const [lastSeenOutputs, setLastSeenOutputs] = useState({})

  // Row-tag drag-and-drop (rewire which row a formula term reads from) —
  // a toast + one-click Undo rather than a before-the-fact confirmation:
  // the mechanism can't tell a deliberate rewire from a fat-fingered one
  // (both are equally "valid" drops), so the safety net is a cheap-to-use
  // revert after the fact, not friction on every drop. { message, undo }.
  const [dropToast, setDropToast] = useState(null)
  useEffect(() => {
    if (!dropToast) return
    const t = setTimeout(() => setDropToast(null), 8000)
    return () => clearTimeout(t)
  }, [dropToast])

  // Hover-over-a-tab-header-mid-drag auto-switch — the standard drag-into-
  // folder pattern, since a plain mouse drag can't otherwise cross a tab
  // boundary. Skipped while there are unsaved cell edits on the current
  // tab, rather than firing the tab-switch confirm() dialog mid-drag
  // (a blocking native dialog during an active HTML5 drag session behaves
  // unreliably across browsers) — the drag simply can't switch tabs until
  // those are saved or discarded.
  const tabHoverTimer = useRef(null)
  const clearTabHover = () => { if (tabHoverTimer.current) { clearTimeout(tabHoverTimer.current); tabHoverTimer.current = null } }
  const onTabDragEnter = (key) => {
    if (key === table || NOT_STATEMENTS.has(key) || pendingCount > 0) return
    clearTabHover()
    tabHoverTimer.current = setTimeout(() => { setTable(key); tabHoverTimer.current = null }, 600)
  }

  // initialFocus (optional): { table, field } — a caller outside this
  // modal (a data-quality flag's "normalize this year →" link) pointing
  // straight at the concerned row, on the concerned statement, instead of
  // opening a separate normalize flow. Same focusField state the Formulas
  // tab's own nav buttons already set — reused here to also highlight the
  // matching row (and its Normalized sibling) in the ordinary grid.
  // Deliberately depends on `open` alone, not `initialFocus` — the caller
  // passes a fresh object literal every render, and re-running this on
  // every such render (rather than only the closed→open transition) would
  // keep yanking the user back to the focused field even after they'd
  // navigated elsewhere inside the modal.
  useEffect(() => {
    if (!open) return
    setTable(initialFocus?.table ?? 'income'); setPending({}); setEditingKey(null); setAddingRow(false); setMerging(false)
    setFocusField(initialFocus?.field ?? null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const goToFormulas = (field) => { setFocusField(field); setTable('formulas') }

  if (!open || !data) return null

  // Row-tag drag-and-drop: dropping a formula's term-tag onto `toField`
  // rewires that ONE term to read from toField instead — see
  // MOVE_FIELD_ASSIGNMENT's own comment for why this is one dispatch, not a
  // remove-then-add pair. toTable is always the CURRENT tab, since that's
  // where the drop physically landed (cross-tab drops switch tabs first —
  // see onTabDragEnter — so by the time a drop fires, `table` already IS
  // the target's table).
  const runMove = (fromField, toField, formula, bucket, toTable, role) => {
    moveFieldAssignment(fromField, toField, formula, bucket, toTable, role)
  }
  const handleDropAssignment = (payload, toField, toLabel) => {
    if (!payload || payload.fromField === toField) return
    const fromLabel = fieldLabel(data, payload.fromField)
    const roleNote = payload.role === 'weight' ? ' (weight)' : ''
    runMove(payload.fromField, toField, payload.formula, payload.bucket, table, payload.role)
    setDropToast({
      message: `${payload.formulaLabel}'s ${fromLabel} term${roleNote} now reads ${toLabel}`,
      undo: () => runMove(toField, payload.fromField, payload.formula, payload.bucket, payload.fromTable, payload.role),
    })
  }

  const history = data[histKeyFor(table)] || (table === 'income' ? data.incomeHistory : []) || []
  const years = [...new Set(history.map(r => String(r?.year)).filter(Boolean))].sort()
  // A handful of computed rows (Gross Profit, PBT, Tax, EBITDA, EBIT, Free
  // Cash Flow) share a key with a real metrics.js field — Screener sometimes
  // reports them directly, so materializeCustomRows only fills them in when
  // absent (see its own doc comment). Excluded here so they render as ONE
  // row (the tracked one, via shownTrackedKeys below) instead of twice —
  // the Formulas tab still shows their equation regardless, since it reads
  // straight off data.customFields, not this filtered view.
  const tableCustom = (data.customFields || []).filter(f => f.table === table && !METRICS[f.key])
  // Filing lines (src/engine/sections.js) render under their section; the rest
  // of the custom rows (your own rows, formulas) keep their place at the end.
  const lineFields = tableCustom.filter(f => f.line)
  const customFields = tableCustom.filter(f => !f.line)
  const linesBySection = {}
  for (const f of lineFields) (linesBySection[f.section ?? '__unplaced'] ||= []).push(f)
  const checks = NOT_STATEMENTS.has(table) ? {} : sectionChecks(data, table)

  const trackedKeys = Object.keys(METRICS).filter(k => METRICS[k].table === metricsTableFor(table))
  const signatureKeys = TABLE_SHAPE[table]?.signature || []
  const populatedKeys = trackedKeys.filter(k => history.some(r => val(r?.[k]) != null))
  // Signature fields always shown (even blank) so there's an obvious place
  // to click and start filling them in; every other tracked field only
  // appears once it actually has something in it, so an all-blank ticker
  // doesn't render sixty empty rows nobody asked for.
  const shownTrackedKeys = trackedKeys.filter(k => signatureKeys.includes(k) || populatedKeys.includes(k) || linesBySection[k]?.length)
  // Merge candidates for this statement — reported/tracked rows with data,
  // same as custom rows: there's no reason merge should be custom-only, a
  // reported field's values live the exact same way (row[key].value) and
  // MERGE_CUSTOM_FIELDS already sums/strips by key generically either way.
  const mergeCandidates = [
    ...shownTrackedKeys.map(k => ({ key: k, label: METRICS[k]?.label || k, table })),
    ...lineFields.filter(f => f.section !== OTHER).map(f => ({ key: f.key, label: `${f.label} (${sectionLabel(f.section)})`, table: f.table })),
    ...customFields.map(f => ({ key: f.key, label: f.label, table: f.table })),
  ]

  const cellKey = (year, field) => `${year}|${field}`

  // A row's Normalized cell is edited through this SAME grid, not a
  // separate mechanism — addressed with a virtual field name carrying this
  // suffix so pending-state/dirty-tracking/cellKey all work unmodified;
  // every place that needs the REAL underlying key (display formatting,
  // committed-value lookup, the actual save) strips it via baseField.
  const NORM_SUFFIX = '::normalized'
  const isNormField = f => f.endsWith(NORM_SUFFIX)
  const baseField = f => isNormField(f) ? f.slice(0, -NORM_SUFFIX.length) : f

  // A 'ratio'-mode computed row (every margin, ROA/ROCE/ROE, D/E, ICR, Net
  // Debt/EBITDA, Effective Tax Rate) is a percentage or a multiple, not a
  // Crore/Million-scaled amount — dividing it by `div` the way every money
  // row on this grid is displayed would round it straight to 0. Looked up
  // off the ticker's FULL customFields (not the table's locally deduped
  // list above), since mode is metadata that exists regardless of whether
  // this key also happens to be a tracked field.
  const isRatioField = field => ['ratio', 'priceRatio', 'closePrice'].includes((data.customFields || []).find(f => f.key === baseField(field))?.mode)
  const displayOf = (field, raw) => {
    if (raw == null) return ''
    // Screener shows every line whole (Cr, no paise) — a few fields (COGS
    // from a "Material Cost %" label, Gross Profit derived from it) are
    // legitimately computed as revenue × a percentage and land on a real
    // fraction of a crore, not a formatting artifact — but this grid still
    // shows whole crores for every scaled field, same convention as the
    // source. The full precision is unaffected in storage/ratio math; this
    // only rounds what's DISPLAYED here.
    if (SKIP_SCALE.has(baseField(field))) return String(raw)
    if (isRatioField(field)) return String(Math.round(raw * 100) / 100)
    return String(Math.round(raw / div))
  }
  const parseInput = (field, text) => {
    const t = text.trim()
    if (t === '') return null
    const n = Number(t)
    if (!isFinite(n)) return undefined   // invalid — caller should ignore
    return (SKIP_SCALE.has(baseField(field)) || isRatioField(field)) ? n : n * div
  }

  const committedFor = (year, field) => {
    const row = history.find(r => String(r?.year) === year)
    const key = isNormField(field) ? `${baseField(field)}Normalized` : field
    return val(row?.[key])
  }

  const cellText = (year, field) => {
    const k = cellKey(year, field)
    if (k in pending) return pending[k]
    return displayOf(field, committedFor(year, field))
  }

  const isDirty = (year, field) => cellKey(year, field) in pending
  const pendingCount = Object.keys(pending).length

  const commitCell = (year, field, text) => {
    setPending(prev => {
      const committed = committedFor(year, field)
      const committedText = displayOf(field, committed)
      const next = { ...prev }
      if (text === committedText) delete next[cellKey(year, field)]
      else next[cellKey(year, field)] = text
      return next
    })
  }

  const saveChanges = () => {
    const edits = []
    for (const [k, text] of Object.entries(pending)) {
      const [year, field] = k.split('|')
      const parsed = parseInput(field, text)
      if (parsed === undefined) continue   // invalid typed value — skip, don't save garbage
      edits.push({ year, field: baseField(field), value: parsed, normalized: isNormField(field) })
    }
    if (edits.length) editHistoryCells(table, edits)
    setPending({}); setEditingKey(null)
  }

  const discardChanges = () => { setPending({}); setEditingKey(null) }

  // ── Read-only computed rows — context only, nothing new is calculated ──
  const computedRows = []
  if (table === 'income') {
    const seriesOf = field => years.map(y => val(history.find(r => String(r.year) === y)?.[field]))
    const yoyRow = (field, label, anchor) => {
      const series = seriesOf(field)
      const cells = years.map((y, i) => {
        const prev = series[i - 1], cur = series[i]
        return (prev != null && prev !== 0 && cur != null) ? ((cur / prev - 1) * 100) : null
      })
      if (cells.every(c => c == null)) return null
      return { label, cells, fmt: v => v == null ? null : `${v.toFixed(1)}%`, anchor }
    }
    // Operating Margin/Net Margin used to be computed right here, inline,
    // from raw (never basis-resolved) values — superseded below by the
    // same 'ratio' formulas every other consumer reads, which actually
    // respect normalization.
    ;[
      yoyRow('revenue', 'Revenue YoY', 'revenue'),
      yoyRow('netProfit', 'Net Profit YoY', 'netProfit'),
    ].forEach(r => r && computedRows.push(r))

    // Net Profit/EPS Normalized no longer get a separate read-only display
    // here — materializeIncomeNormalization (dataQuality.js, called from
    // computeAll) already writes netProfitNormalized/epsNormalized onto
    // the row itself (auto-derived from disclosed exceptional items, or a
    // manual entry), so they render through the SAME editable Normalized
    // row every other tracked field gets below, reading that exact field —
    // this used to be a second, redundant display of the identical number.
  }
  // Every shown row's Normalized sibling now renders as its own EDITABLE
  // row right beneath it (see the EditableRow calls with NORM_SUFFIX,
  // below) — always present, not conditional on already having a
  // contribution, since the whole point is a place to type one in. That
  // supersedes the old read-only, contribution-gated audit row this block
  // used to build.
  // NWC/PBT/EBITDA/every margin/ROE/FCFF/etc. used to be pushed here as a
  // separate "computed" row layer, anchored under whichever raw field they
  // read most naturally as an extension of — they're `computed: true`
  // custom fields now (see formulas.js's STANDARD_FORMULA_ROWS), so they
  // already render through the ordinary customFields row loop below, in
  // whatever position a custom row normally sorts, same as any other row
  // in the table. Nothing left to inject here.

  // Group computed rows under whichever shown row they're anchored to, so
  // they render immediately below it (Revenue, then Revenue YoY; EBITDA,
  // then EBITDA Margin) instead of in one undifferentiated block at the
  // bottom. Anything with no anchor, or whose anchor isn't actually a row
  // shown on this statement, falls through to the leftover bucket at the
  // very end — the same place every computed row used to render.
  const computedRowsByAnchor = {}
  const leftoverComputedRows = []
  const shownRowKeys = new Set([...shownTrackedKeys, ...customFields.map(f => f.key)])
  for (const r of computedRows) {
    if (r.anchor && shownRowKeys.has(r.anchor)) (computedRowsByAnchor[r.anchor] ??= []).push(r)
    else leftoverComputedRows.push(r)
  }
  const renderComputedRow = r => (
    <tr key={r.label} className="border-b border-navy-800/50">
      <td className="py-1 text-slate-500 italic sticky left-0 bg-navy-900 pr-2 min-w-[11rem]">{r.label}</td>
      {r.cells.map((v, i) => (
        <td key={i} className="text-right py-1 px-2 font-mono text-slate-500 whitespace-nowrap min-w-[6.5rem]">
          {r.fmt(v) ?? '—'}
        </td>
      ))}
    </tr>
  )

  // ── Filing lines under their sections ──
  const onLineDrop = section => key => moveLine(key, section)
  const labelCount = lineFields.reduce((acc, f) => ({ ...acc, [f.normalizedLabel]: (acc[f.normalizedLabel] || 0) + 1 }), {})
  const renderLine = (f, depth = 1) => (
    <EditableRow key={f.key} field={f.key} years={years} indent={depth}
      label={(labelCount[f.normalizedLabel] > 1 && f.context?.heading ? `${f.label} · ${f.context.heading}` : f.label)
        + ((f.sign ?? 1) < 0 && f.section && f.section !== OTHER ? ' (−)' : '')}
      cellText={cellText} isDirty={isDirty} editingKey={editingKey} setEditingKey={setEditingKey}
      commitCell={commitCell} cellKey={cellKey}
      focused={focusField === f.key}
      consumers={consumersOf(data, f.key)} table={table}
      onDropAssignment={payload => handleDropAssignment(payload, f.key, f.label)}
      dragLine={f.key} onDropLine={onLineDrop(f.section ?? null)} dropSection={f.section ?? null}
      onTouchDropLine={moveLine}
      onRemove={() => { if (window.confirm(`Remove "${f.label}" and its values? A later import of the same filing brings it back.`)) removeCustomField(f.key) }}
    />
  )
  const renderChecks = section => {
    const list = checks[section]
    if (!list?.length) return null
    return (
      <tr className="border-b border-navy-800/50">
        <td colSpan={years.length + 1} className="py-1 pl-4 text-[11px] text-neutral">
          ⚠ {list.slice(0, 3).map(c => c.message).join(' · ')}{list.length > 3 ? ` · +${list.length - 3} more` : ''}
        </td>
      </tr>
    )
  }
  const groupHeader = (section, title, extra, collapsed, onToggle) => (
    <GroupRow colSpan={years.length + 1} onDropLine={onLineDrop(section)} section={section}>
      <button type="button" onClick={onToggle} className="text-slate-300 font-medium">
        {onToggle ? (collapsed ? '▸ ' : '▾ ') : ''}{title}
      </button>
      {extra}
    </GroupRow>
  )
  // One item: its row (the block's header when it has lines or items under it,
  // carrying the totals), its warnings, its lines, its normalized and computed
  // rows, then the items listed under it in the statement layout.
  const shown = new Set(shownTrackedKeys)
  const renderItem = (field, depth, children = []) => {
    const kids = children.filter(c => shown.has(c))
    const lines = linesBySection[field] || []
    const label = METRICS[field]?.label || field
    return (
      <React.Fragment key={field}>
        <EditableRow label={label} field={field} years={years} indent={depth}
          bold={lines.length > 0 || kids.length > 0}
          cellText={cellText} isDirty={isDirty} editingKey={editingKey} setEditingKey={setEditingKey}
          commitCell={commitCell} cellKey={cellKey}
          assignmentNote={assignmentSummary(data, field)}
          onNavigate={() => goToFormulas(field)}
          focused={focusField === field}
          consumers={consumersOf(data, field)} table={table}
          onDropAssignment={payload => handleDropAssignment(payload, field, label)}
          onDropLine={onLineDrop(field)} dropSection={field} fromLines={history.some(r => r?.[field]?.status === 'fromLines')}
          div={div} reportedValueFor={y => committedFor(y, field)} excerptField={`${field}${NORM_SUFFIX}`}
          adjustedText={y => { const t = cellText(y, `${field}${NORM_SUFFIX}`); return t && t !== cellText(y, field) ? t : null }}
        />
        {renderChecks(field)}
        {lines.map(f => renderLine(f, depth + 1))}
        {(computedRowsByAnchor[field] || []).map(renderComputedRow)}
        {kids.map(c => renderItem(c, depth + 1))}
      </React.Fragment>
    )
  }
  // A block shows when its item or any item under it has something to show.
  const blocks = layoutFor(table).filter(b => shown.has(b.key) || b.children.some(c => shown.has(c)))

  const reviewCount = learnedEntries().filter(e => e.status === 'auto').length
  const unplacedLines = linesBySection.__unplaced || []
  const runAi = async () => {
    setAiState({ busy: true })
    const r = await aiPlaceUnplaced({ data, table, ticker: data?.ticker || state?.ticker, userKey: getAiKey() })
    setAiState({ note: r.error ? `AI: ${r.error}` : `AI placed ${r.placed} line${r.placed === 1 ? '' : 's'}${r.unsure ? `, ${r.unsure} it couldn't tell — still unplaced` : ''}. They're in the Repository tab for review.` })
  }

  return (
    <>
    <Modal
      open={open}
      onClose={onClose}
      dismissible={!addHistoryOpen}
      title="Data table"
      subtitle={`As-reported history, editable cell by cell. Values in ${currency === 'INR' ? '₹' : '$'}${unit} unless noted. Nothing is saved until you confirm.`}
      widthClass="sm:max-w-4xl"
      footer={
        <div className="flex items-center justify-between w-full gap-3">
          <span className="text-xs text-slate-500">
            {pendingCount > 0 ? `${pendingCount} unsaved change${pendingCount > 1 ? 's' : ''}` : 'No unsaved changes'}
          </span>
          <div className="flex gap-2">
            {pendingCount > 0 && (
              <button onClick={discardChanges} className="btn-ghost text-sm">Discard</button>
            )}
            <button onClick={saveChanges} disabled={pendingCount === 0}
              className="btn-primary text-sm disabled:opacity-40 disabled:cursor-not-allowed">
              Save changes
            </button>
          </div>
        </div>
      }
    >
      <button onClick={() => setAddHistoryOpen(true)}
        className="btn-ghost text-sm w-full inline-flex items-center justify-center">
        ＋ Add more history (paste or Excel upload)
      </button>
      <NseFilingLinks ticker={data?.ticker || state?.ticker} />
      <div className="flex gap-2">
        {TABLES.map(t => (
          <button key={t.key}
            onClick={() => { if (pendingCount > 0 && !window.confirm('Switching statements discards unsaved edits on this one. Continue?')) return; setTable(t.key); setPending({}); setEditingKey(null); setAiState(null); if (t.key !== 'formulas') setFocusField(null) }}
            onDragEnter={() => onTabDragEnter(t.key)}
            onDragOver={e => e.preventDefault()}
            onDragLeave={clearTabHover}
            onDrop={clearTabHover}
            className={'flex-1 py-1.5 rounded-lg text-xs border ' + (table === t.key ? 'border-accent bg-navy-800 text-white' : 'border-navy-700 text-slate-400')}>
            {t.icon} {t.label}{t.key === 'repo' && reviewCount > 0 ? <span className="ml-1 text-accent">({reviewCount})</span> : null}
          </button>
        ))}
      </div>

      {dropToast && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-accent/40 bg-navy-800 px-3 py-2 text-xs text-slate-200">
          <span>{dropToast.message}</span>
          <button
            onClick={() => { dropToast.undo(); setDropToast(null) }}
            className="shrink-0 text-accent hover:text-accent-light font-medium">
            Undo
          </button>
        </div>
      )}

      {table === 'holdings' ? (
        <HoldingsTab holdings={state?.holdingsData} arData={state?.arData}
          onRemovePledge={q => window.confirm(`Remove the ${q} pledge reading?`) && setQualInputs({ arData: removeTrendRow(state?.arData, 'pledgeTrend', q) })} />
      ) : table === 'rpt' ? (
        <RptTab arData={state?.arData}
          onRemove={q => window.confirm(`Remove the ${q} related-party reading?`) && setQualInputs({ arData: removeTrendRow(state?.arData, 'rptTrend', q) })} />
      ) : table === 'repo' ? (
        <RepoTab ticker={data?.ticker || state?.ticker} data={data} moveLine={moveLine} />
      ) : table === 'formulas' ? (
        <FormulasTab data={data} div={div} focusField={focusField}
          setGrowthMethodWindow={setGrowthMethodWindow}
          lastSeenOutputs={lastSeenOutputs} setLastSeenOutputs={setLastSeenOutputs} />
      ) : (
        <>
      {years.length === 0 ? (
        <p className="text-xs text-slate-500">No {TABLES.find(t => t.key === table)?.label} history stored yet for this ticker.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-max min-w-full text-xs">
            <thead>
              <tr className="border-b border-navy-700">
                <th className="text-left py-1 text-slate-500 sticky left-0 bg-navy-900 pr-2 min-w-[11rem]">Field</th>
                {years.map(y => (
                  <th key={y} className="text-right py-1 text-slate-500 px-2 font-mono whitespace-nowrap min-w-[6.5rem]">
                    {y}
                    {table === 'quarterly' && (data.temporaryQuarters || []).includes(String(y)) && (
                      <span className="block text-[9px] font-sans text-neutral" title="A document called this quarter a temporary hit — left out of current-year run-rates">temporary</span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {blocks.map(b => renderItem(b.key, 0, b.children))}
              {customFields.map(f => (
                <React.Fragment key={f.key}>
                  <EditableRow label={f.label} field={f.key} years={years}
                    cellText={cellText} isDirty={isDirty} editingKey={editingKey} setEditingKey={setEditingKey}
                    commitCell={commitCell} cellKey={cellKey}
                    onRemove={() => {
                      if (window.confirm(`Remove "${f.label}" and all its values? This can't be undone.`)) removeCustomField(f.key)
                    }}
                    assignmentNote={assignmentSummary(data, f.key)}
                    onNavigate={() => goToFormulas(f.key)}
                    focused={focusField === f.key}
                    consumers={consumersOf(data, f.key)} table={table}
                    onDropAssignment={payload => handleDropAssignment(payload, f.key, f.label)}
                    div={div} reportedValueFor={y => committedFor(y, f.key)} excerptField={`${f.key}${NORM_SUFFIX}`}
                    adjustedText={y => { const t = cellText(y, `${f.key}${NORM_SUFFIX}`); return t && t !== cellText(y, f.key) ? t : null }}
                  />
                  {(computedRowsByAnchor[f.key] || []).map(renderComputedRow)}
                </React.Fragment>
              ))}
              {leftoverComputedRows.map(renderComputedRow)}
              {unplacedLines.length > 0 && groupHeader(null, `Unplaced (${unplacedLines.length})`, (
                <span className="ml-2 inline-flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-slate-500">drag a line onto its item (on a phone: press and hold, then drag), or</span>
                  <button type="button" onClick={runAi} disabled={aiState?.busy}
                    className="rounded bg-navy-700 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-navy-600 disabled:opacity-50">
                    {aiState?.busy ? 'Asking AI…' : `🤖 Place ${unplacedLines.length} with AI`}
                  </button>
                </span>
              ), !showUnplaced, () => setShowUnplaced(v => !v))}
              {aiState?.note && (
                <tr><td colSpan={years.length + 1} className="py-1 pl-4 text-[11px] text-slate-400">{aiState.note}</td></tr>
              )}
              {showUnplaced && unplacedLines.map(renderLine)}
            </tbody>
          </table>
        </div>
      )}

      {!addingRow && !merging && (
        <div className="flex gap-4">
          <button onClick={() => setAddingRow(true)} className="text-xs text-accent hover:text-accent-light">
            + Add row
          </button>
          {mergeCandidates.length >= 2 && (
            <button onClick={() => setMerging(true)} className="text-xs text-accent hover:text-accent-light">
              ⇄ Merge rows
            </button>
          )}
        </div>
      )}

      {merging && (
        <MergeRowsForm
          data={data}
          fields={mergeCandidates}
          onCancel={() => setMerging(false)}
          onMerge={(sourceKeys, opts) => {
            mergeCustomFields(table, sourceKeys, opts)
            setMerging(false)
          }}
        />
      )}

      {addingRow && (
        <AddRowForm
          data={data}
          table={table}
          years={years}
          div={div}
          onCancel={() => setAddingRow(false)}
          onCreateCustom={({ key, label, assignments, valuesByYear }) => {
            // The row's own value is the magnitude as entered — never
            // pre-multiplied by any assignment's sign. Sign lives only as
            // metadata on the assignment, applied when a target's Normalized
            // figure (or a formula's bucket sum) is derived — so what's
            // SHOWN in this row always matches what was typed, whether or
            // not it feeds anything.
            addCustomField({ key, label, table }, assignments)
            const edits = Object.entries(valuesByYear)
              .filter(([, v]) => v !== '')
              .map(([year, v]) => ({ year, field: key, value: Number(v) * div }))
            if (edits.length) editHistoryCells(table, edits)
            setAddingRow(false)
          }}
        />
      )}
        </>
      )}
    </Modal>
    <AddHistoryModal open={addHistoryOpen} onClose={() => { setAddHistoryOpen(false); if (pendingImport) clearPendingImport() }}
      ticker={state?.ticker} onApplyAll={applyPastedTable} zIndexClass="z-[60]"
      initialWorkbook={pendingImport ? screenerWorkbook(pendingImport.tables,
        `Screener — ${pendingImport.name || pendingImport.symbol}${pendingImport.consolidated ? ' (consolidated)' : ''}`) : null} />
    </>
  )
}

function EditableRow({ label, field, years, cellText, isDirty, editingKey, setEditingKey, commitCell, cellKey, onRemove, assignmentNote, onNavigate, muted, focused, div, reportedValueFor, consumers, table, onDropAssignment, indent, dragLine, onDropLine, dropSection, onTouchDropLine, fromLines, bold, excerptField, adjustedText }) {
  const touchRef = useTouchLineDrag(dragLine, onTouchDropLine)
  const [showPaste, setShowPaste] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [pasteWarning, setPasteWarning] = useState('')
  // Which formulas read THIS row, expanded inline — collapsed by default so
  // a table with dozens of rows doesn't turn into a wall of chips nobody
  // asked to see. Each chip is a drag SOURCE (rewire that one term to read
  // a different row); every row's own <tr>, tagged or not, is a drop
  // TARGET — any row can become a term's new source, not just ones that
  // already have consumers.
  const [showConsumers, setShowConsumers] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const hasConsumers = consumers && consumers.length > 0

  // Bulk-correct THIS row across every year in one go — e.g. a tracked
  // field that already has data but needs redoing wholesale (mixed-sign
  // CapEx, a whole column that was mis-scaled) instead of cell-by-cell.
  // Same shape as any paste in the app (a year header, then one row of
  // values); reuses parseRestatementRows as-is. Stages into the same
  // pending state a single cell edit would — still gated behind Save
  // changes, so a bad paste costs nothing until confirmed.
  //
  // A pasted TABLE isn't the only thing that lands here — AR/report PROSE
  // ("net profit for FY2022 grew to ₹450 Cr after excluding a one-off gain
  // of ₹50 Cr") never parses as one, but is exactly what a Normalized row
  // wants filled from. Falls back to parseExcerpt (formerly NormalizeModal-
  // only) for that case — WHICH field is already known here (this row), so
  // only the year/mode/value need extracting, not which P&L line.
  const fillFromPaste = () => {
    const parsed = parseRestatementRows(pasteText)
    const row = parsed.rows?.[0]
    if (!row) {
      const proposal = parseExcerpt(pasteText)
      if (proposal.year && proposal.mode != null && years.includes(proposal.year)) {
        const reported = reportedValueFor ? reportedValueFor(proposal.year) : null
        const edit = proposalToEdit(proposal, reported)
        if (edit?.newValue != null) {
          const display = SKIP_SCALE.has(field) ? edit.newValue : edit.newValue / (div || 1)
          commitCell(proposal.year, excerptField || field, String(Math.round(display * 100) / 100))
          setPasteText('')
          setPasteWarning(`Staged FY${proposal.year} from the excerpt (${proposal.mode}${proposal.mode === 'percent' ? ` ${proposal.percent}%` : ''}) — review the figure, then click Save changes to commit.`)
          return
        }
      }
      setPasteWarning(parsed.warnings?.[0] || (proposal.note && proposal.year ? proposal.note : 'Could not find a year header and a row of values, or a readable excerpt, in that paste.'))
      return
    }
    let matched = 0
    const ignored = []
    for (const [y, v] of Object.entries(row.byYear)) {
      // Round off any parser float noise (e.g. a percent-derived figure)
      // before staging it — a Screener/AR figure is whole or 2dp at most,
      // never a long tail of binary-float digits.
      if (years.includes(y)) { commitCell(y, field, String(Math.round(v * 100) / 100)); matched++ }
      else ignored.push(y)
    }
    if (matched === 0) {
      setPasteWarning(`None of the pasted years match this row's years (${years.join(', ')}).`)
      return
    }
    setPasteText('')
    if (ignored.length) setPasteWarning(`Staged ${matched} year(s) — click Save changes to commit. Ignored year(s) not in this table: ${ignored.join(', ')}.`)
    else { setPasteWarning(''); setShowPaste(false) }
  }

  return (
    <>
    <tr
      className={'border-b border-navy-800/50' + (focused ? ' bg-accent/10' : '') + (dragOver ? ' bg-accent/20' : bold && !indent ? ' bg-navy-800' : '')}
      data-line-drop={onDropLine ? (dropSection ?? '') : undefined}
      onDragOver={(onDropAssignment || onDropLine) ? e => { e.preventDefault(); setDragOver(true) } : undefined}
      onDragLeave={(onDropAssignment || onDropLine) ? () => setDragOver(false) : undefined}
      onDrop={(onDropAssignment || onDropLine) ? e => {
        e.preventDefault(); setDragOver(false)
        // A filing line dropped here moves into this row's section.
        const lineKey = e.dataTransfer.getData('application/x-line')
        if (lineKey) { if (onDropLine && lineKey !== field) onDropLine(lineKey); return }
        if (!onDropAssignment) return
        let payload = null
        try { payload = JSON.parse(e.dataTransfer.getData('application/json')) } catch { /* not one of our chips */ }
        if (payload) onDropAssignment(payload)
      } : undefined}
    >
      <td className={'py-1 sticky left-0 pr-2 min-w-[11rem] ' + (indent >= 2 ? 'pl-9 ' : indent ? 'pl-5 ' : '') + (dragLine ? 'max-w-[16rem] cursor-grab ' : '') + (focused ? 'bg-accent/10' : dragOver ? 'bg-accent/20' : bold && !indent ? 'bg-navy-800' : 'bg-navy-900') + ' ' + (muted ? 'text-slate-500 italic' : dragLine ? 'text-slate-400' : bold ? 'text-slate-100 font-semibold' : 'text-slate-300')}
        ref={dragLine ? touchRef : undefined}
        style={dragLine ? { WebkitTouchCallout: 'none', WebkitUserSelect: 'none', userSelect: 'none' } : undefined}
        draggable={!!dragLine}
        title={dragLine ? 'Drag onto another item to move this line (on a phone: press and hold, then drag)' : undefined}
        onDragStart={dragLine ? e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-line', dragLine) } : undefined}>
        {label}
        {fromLines && (
          <span className="ml-1 text-[10px] text-neutral" title="Years with no reported figure are the sum of the lines below">Σ</span>
        )}
        {!dragLine && (
          <button onClick={() => { setShowPaste(s => !s); setPasteWarning('') }}
            title="Bulk-fill this row from a paste" className="ml-1 text-slate-600 hover:text-accent">📋</button>
        )}
        {onNavigate && (
          <button onClick={onNavigate}
            title={assignmentNote ? 'Go to its formula assignment' : 'Assign this row to a target or formula'}
            className="ml-1 text-slate-600 hover:text-accent">{assignmentNote ? '🔗' : '🧮'}</button>
        )}
        {onRemove && (
          <button onClick={onRemove} title="Remove this row" className="ml-1 text-slate-600 hover:text-bear">✕</button>
        )}
        {hasConsumers && (
          <button onClick={() => setShowConsumers(s => !s)}
            title="Which formulas read this row — drag one onto another row to reassign it"
            className="ml-1 text-[10px] align-middle rounded-full border border-navy-600 px-1.5 py-0.5 text-slate-400 hover:border-accent hover:text-accent">
            🏷️ {consumers.length}
          </button>
        )}
      </td>
      {years.map(y => {
        const k = cellKey(y, field)
        const editing = editingKey === k
        const text = cellText(y, field)
        const dirty = isDirty(y, field)
        return (
          <td key={y} className="text-right py-0.5 px-1 min-w-[6.5rem]">
            {editing ? (
              <input
                autoFocus
                type="text"
                inputMode="decimal"
                defaultValue={text}
                onBlur={e => { commitCell(y, field, e.target.value); setEditingKey(null) }}
                onKeyDown={e => {
                  if (e.key === 'Enter') e.target.blur()
                  if (e.key === 'Escape') { setEditingKey(null) }
                }}
                className="w-full bg-navy-800 border border-accent rounded px-1.5 py-1 text-xs font-mono text-white text-right focus:outline-none"
              />
            ) : (
              <button
                onClick={() => setEditingKey(k)}
                className={`w-full text-right px-1.5 py-1 rounded font-mono whitespace-nowrap hover:bg-navy-800/60 ${dirty ? 'text-accent' : text ? 'text-white' : 'text-slate-600'}`}
                title={dirty ? 'Unsaved edit — click to change' : 'Click to edit'}>
                {text || '—'}
              </button>
            )}
            {!editing && adjustedText?.(y) && (
              <div className="px-1.5 -mt-1 text-[10px] font-mono text-neutral" title="Adjusted (normalized) figure — formulas use this">adj {adjustedText(y)}</div>
            )}
          </td>
        )
      })}
    </tr>
    {showConsumers && hasConsumers && (
      <tr className="border-b border-navy-800/50">
        <td colSpan={years.length + 1} className="py-1.5">
          {/* max-w constrains this row so flex-wrap actually wraps to
              multiple lines instead of extending indefinitely — the
              enclosing table sits in an overflow-x-auto container with no
              width of its own to wrap against, so without this the chips
              just grew the table wider rather than stacking. Pushing later
              rows down when it wraps is expected and fine. */}
          <div className="flex flex-wrap items-center gap-1.5 pl-1 max-w-[min(90vw,72rem)]">
            <span className="text-[10px] text-slate-500">Used by:</span>
            {consumers.map((c, i) => (
              <span
                key={i}
                draggable
                onDragStart={e => {
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('application/json', JSON.stringify({
                    fromField: field, formula: c.formula, formulaLabel: c.formulaLabel,
                    bucket: c.bucket, fromTable: table, role: c.role,
                  }))
                }}
                title={c.role === 'weight'
                  ? `Drag to reassign — currently the weight on ${c.formulaLabel}'s term`
                  : `Drag to reassign — currently ${(c.sign ?? 1) < 0 ? 'subtracted from' : 'added to'} ${c.formulaLabel}${c.bucket && c.bucket !== 'terms' ? ` (${c.bucket})` : ''}`}
                className="cursor-grab active:cursor-grabbing text-[11px] rounded-full border border-navy-600 bg-navy-800 px-2 py-0.5 text-slate-300 hover:border-accent hover:text-accent">
                {c.formulaLabel}{c.role === 'weight' ? ' (weight)' : c.bucket && c.bucket !== 'terms' ? ` (${c.bucket})` : ''}
              </span>
            ))}
          </div>
        </td>
      </tr>
    )}
    {showPaste && (
      <tr className="border-b border-navy-800/50">
        <td colSpan={years.length + 1} className="py-2">
          <div className="space-y-1.5 rounded-lg border border-navy-700 bg-navy-900/60 p-2">
            <textarea
              value={pasteText}
              onChange={e => { setPasteText(e.target.value); setPasteWarning('') }}
              rows={2}
              placeholder={`Paste a year header, then one row of values, e.g.\n${years.slice(0, 3).join('\t')}\n450\t600\t720`}
              className="w-full bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-xs font-mono text-slate-200 placeholder-slate-600 focus:outline-none focus:border-accent resize-none" />
            {pasteWarning && <p className="text-[11px] text-neutral">{pasteWarning}</p>}
            <div className="flex gap-2">
              <button type="button" onClick={() => setShowPaste(false)} className="btn-ghost text-xs flex-1">Cancel</button>
              <button type="button" onClick={fillFromPaste} disabled={!pasteText.trim()}
                className="btn-primary text-xs flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
                Stage from paste
              </button>
            </div>
          </div>
        </td>
      </tr>
    )}
    </>
  )
}

// Every place a row can feed, for ONE statement — every valid restatement
// target on this table (dynamic: any field with data, or a custom row —
// see availableTargets), plus every EXISTING TERM of every computed formula
// row (NWC, PBT, EBITDA, ...) — picking one attaches the new row as an
// ADDITIONAL term alongside it, inheriting its sign (formulaTerms,
// formulas.js), never replacing or altering the term it's attached to. One
// flat list so a single dropdown covers all kinds; `value` round-trips
// through parseDestination below.
function destinationOptions(data, table) {
  const out = []
  for (const t of availableTargets(data)) {
    if (t.table !== table) continue
    out.push({ value: `restatement:${t.key}`, label: t.label })
  }
  for (const formula of listFormulas(data)) {
    if (formula.kind !== 'computed' || formula.table !== table) continue
    for (const term of formulaTerms(data, formula.key)) {
      out.push({ value: `formula:${formula.key}:${term.bucket}:${term.sign}`, label: `${formula.label} → ${term.label}` })
    }
  }
  return out
}
function parseDestination(value) {
  const [kind, a, b, c] = String(value).split(':')
  return kind === 'restatement' ? { kind, target: a } : { kind, formula: a, bucket: b, sign: c ? Number(c) : undefined }
}

/**
 * A field can feed several targets/formula-buckets at once (message 24 in
 * the design discussion — "each field can be used in multiple formulas") —
 * this generalizes the old single target+sign dropdown into a growable
 * list, reusing the same "+ add another" pattern Merge Rows already used
 * for picking several source rows. Used both by AddRowForm (a not-yet-
 * created row) and FormulasTab (an existing field's live assignment list).
 */
function AssignmentListEditor({ options, rows, onChange }) {
  const addRow = () => onChange([...rows, { destination: '', sign: 1 }])
  const setRow = (i, patch) => onChange(rows.map((r, idx) => idx === i ? { ...r, ...patch } : r))
  const removeRow = (i) => onChange(rows.filter((_, idx) => idx !== i))
  // Selecting a formula-term destination pre-fills the sign with the
  // attached-to term's own sign (still editable) — a restatement target has
  // no such term to inherit from, so its sign is left as-is.
  const pickDestination = (i, value) => {
    const d = parseDestination(value)
    setRow(i, d.sign != null ? { destination: value, sign: d.sign } : { destination: value })
  }
  return (
    <div className="space-y-1.5">
      {rows.map((r, i) => (
        <div key={i} className="flex gap-2 items-center">
          <select value={r.destination} onChange={e => pickDestination(i, e.target.value)}
            className="flex-1 bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-xs text-slate-200">
            <option value="">No normalization (reference only)</option>
            {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select value={r.sign} onChange={e => setRow(i, { sign: Number(e.target.value) })} disabled={!r.destination}
            className="bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-xs text-slate-200 disabled:opacity-40">
            <option value={1}>+ add</option>
            <option value={-1}>− subtract</option>
          </select>
          {rows.length > 1 && (
            <button type="button" onClick={() => removeRow(i)} className="text-slate-600 hover:text-bear text-xs">✕</button>
          )}
        </div>
      ))}
      <button type="button" onClick={addRow} className="text-[11px] text-accent hover:text-accent-light">
        + Add another assignment
      </button>
    </div>
  )
}

// Custom line items only — a tracked metrics.js field with no data yet
// already shows up the moment it's populated (or, for a signature field,
// is shown blank from the start), so there was never a real gap this form's
// old "tracked field" option filled.
function AddRowForm({ data, table, years, onCancel, onCreateCustom }) {
  const [label, setLabel] = useState('')
  const [assignRows, setAssignRows] = useState([{ destination: '', sign: 1 }])
  const [values, setValues] = useState({})
  const [showPaste, setShowPaste] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [pasteWarning, setPasteWarning] = useState('')

  const destOptions = destinationOptions(data, table)
  const slug = slugify(label)
  const labelTaken = label.trim().length > 0 && keyCollision(data, slug)

  // Bulk-fill the per-year boxes below from a paste, instead of typing into
  // each one — same shape every other paste surface in the app already
  // uses (a year header row, then one row of label + values), reusing
  // parseRestatementRows as-is rather than a new one-off parser. Only the
  // FIRST data row is used: this form creates one row at a time.
  const fillFromPaste = () => {
    const parsed = parseRestatementRows(pasteText)
    const row = parsed.rows?.[0]
    if (!row) {
      setPasteWarning(parsed.warnings?.[0] || 'Could not find a year header and a row of values in that paste.')
      return
    }
    const matched = {}
    const ignoredYears = []
    for (const [y, v] of Object.entries(row.byYear)) {
      if (years.includes(y)) matched[y] = String(Math.round(v * 100) / 100)
      else ignoredYears.push(y)
    }
    if (Object.keys(matched).length === 0) {
      setPasteWarning(`None of the pasted years match this table's years (${years.join(', ')}).`)
      return
    }
    setValues(v => ({ ...v, ...matched }))
    setPasteText('')
    if (ignoredYears.length) {
      // Leave the paste box open so this note stays visible — hiding it
      // immediately (the clean-match path below) would flash and vanish it.
      setPasteWarning(`Filled ${Object.keys(matched).length} year(s). Ignored year(s) not in this table: ${ignoredYears.join(', ')}.`)
    } else {
      setPasteWarning(''); setShowPaste(false)
    }
  }

  const canSubmit = label.trim().length > 0 && !labelTaken

  return (
    <div className="rounded-lg bg-navy-800/40 px-3 py-3 space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-slate-300">New custom line item</span>
        <button type="button" onClick={onCancel} className="text-slate-500 hover:text-bear text-xs">✕ Cancel</button>
      </div>

      <input value={label} onChange={e => setLabel(e.target.value)} placeholder="Row label — e.g. Indemnification asset"
        className={'w-full bg-navy-800 border rounded px-2 py-1.5 text-xs text-slate-200 ' + (labelTaken ? 'border-bear' : 'border-navy-700')} />
      {labelTaken && (
        <p className="text-[11px] text-bear">A row named "{label.trim()}" already exists — pick a different name.</p>
      )}
      <AssignmentListEditor options={destOptions} rows={assignRows} onChange={setAssignRows} />
      {assignRows.some(r => r.destination) && (
        <p className="text-[11px] text-slate-500">
          Values entered below are applied to what's picked above immediately on create, same as pasting them through the restatement tool.
        </p>
      )}

      <div className="flex items-center justify-between">
        <span className="text-[10px] text-slate-500">Values ({years.join(', ')})</span>
        <button type="button" onClick={() => { setShowPaste(s => !s); setPasteWarning('') }}
          className="text-[11px] text-accent hover:text-accent-light">
          {showPaste ? 'Cancel paste' : '📋 Paste values'}
        </button>
      </div>

      {showPaste && (
        <div className="space-y-1.5 rounded-lg border border-navy-700 bg-navy-900/60 p-2">
          <textarea
            value={pasteText}
            onChange={e => { setPasteText(e.target.value); setPasteWarning('') }}
            rows={3}
            placeholder={'Paste a year header, then one row of values — same as any Screener paste, e.g.\n2022\t2023\t2024\n600\t400\t900'}
            className="w-full bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-xs font-mono text-slate-200 placeholder-slate-600 focus:outline-none focus:border-accent resize-none" />
          {pasteWarning && <p className="text-[11px] text-neutral">{pasteWarning}</p>}
          <button type="button" onClick={fillFromPaste} disabled={!pasteText.trim()}
            className="btn-primary text-xs w-full disabled:opacity-40 disabled:cursor-not-allowed">
            Fill values from paste
          </button>
        </div>
      )}

      <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${years.length}, minmax(4rem,1fr))` }}>
        {years.map(y => (
          <div key={y}>
            <label className="text-[10px] text-slate-500 block">{y}</label>
            <input type="text" inputMode="decimal" value={values[y] ?? ''}
              onChange={e => setValues(v => ({ ...v, [y]: e.target.value }))}
              placeholder="—"
              className="w-full bg-navy-800 border border-navy-700 rounded px-1.5 py-1 text-xs font-mono text-slate-200" />
          </div>
        ))}
      </div>

      <div className="flex gap-2">
        <button onClick={onCancel} className="btn-ghost text-xs flex-1">Cancel</button>
        <button
          disabled={!canSubmit}
          onClick={() => {
            const assignments = assignRows
              .filter(r => r.destination)
              .map(r => {
                const d = parseDestination(r.destination)
                if (d.kind === 'restatement') return { kind: 'restatement', target: d.target, sign: r.sign }
                // The term resolves against the row it's attached to, not
                // necessarily this new row's own table — an explicit
                // override is only needed when they differ (see
                // rowForTerm, formulas.js).
                const formulaTable = listFormulas(data).find(f => f.key === d.formula)?.table
                return { kind: 'formula', formula: d.formula, bucket: d.bucket, sign: r.sign, table: formulaTable !== table ? table : undefined }
              })
            onCreateCustom({ key: slug, label: label.trim(), assignments, valuesByYear: values })
          }}
          className="btn-primary text-xs flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
          Create row
        </button>
      </div>
    </div>
  )
}

/**
 * MergeRowsForm — combine several rows on this statement into one (e.g.
 * several restatement-tool rows that all landed as separate entries) into a
 * single, more readable row. Available for ANY row with data on this
 * statement, tracked/reported fields included, not just custom ones —
 * MERGE_CUSTOM_FIELDS (AppContext.jsx) sums and strips by key generically
 * either way, reading row[key].value the same way regardless of whether the
 * key is a metrics.js field or a custom one.
 *
 * Two initial dropdowns (every candidate row on this statement is an option
 * in both), with "+ add another row" to bring in more than two. Then either
 * "merge into a new row" (name it) or "merge into one of the selected rows"
 * (pick which — it keeps its own name and whatever it already fed; only its
 * values change). A new merged row inherits whatever the FIRST selected
 * source was feeding (MERGE_CUSTOM_FIELDS, AppContext.jsx). The merged value
 * per year is just the sum of whatever the selected rows currently hold
 * that year — computed fresh in the reducer from their live values, not
 * from anything cached here.
 */
function MergeRowsForm({ data, fields, onCancel, onMerge }) {
  const [slots, setSlots] = useState(['', ''])
  const [mode, setMode] = useState('new')
  const [destKey, setDestKey] = useState('')
  const [newLabel, setNewLabel] = useState('')

  const selectedKeys = [...new Set(slots.filter(Boolean))]
  const newSlug = slugify(newLabel)
  const newLabelTaken = mode === 'new' && newLabel.trim().length > 0 && keyCollision(data, newSlug)
  const canSubmit = selectedKeys.length >= 2 && (mode === 'new' ? (newLabel.trim().length > 0 && !newLabelTaken) : !!destKey)

  const setSlot = (i, key) => setSlots(prev => prev.map((s, idx) => idx === i ? key : s))

  return (
    <div className="rounded-lg bg-navy-800/40 px-3 py-3 space-y-2.5">
      <p className="text-[11px] text-slate-500">Pick two or more rows to combine into one.</p>

      {slots.map((s, i) => (
        <select key={i} value={s} onChange={e => setSlot(i, e.target.value)}
          className="w-full bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-xs text-slate-200">
          <option value="">Row {i + 1}…</option>
          {fields.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
        </select>
      ))}
      <button type="button" onClick={() => setSlots(prev => [...prev, ''])}
        disabled={slots.length >= fields.length}
        className="text-[11px] text-accent hover:text-accent-light disabled:opacity-40 disabled:cursor-not-allowed">
        + Add another row to merge
      </button>

      <div className="flex gap-3 pt-1">
        {[['new', 'Merge into new row'], ['existing', 'Merge into this row']].map(([m, lbl]) => (
          <label key={m} className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
            <input type="radio" name="mergeMode" checked={mode === m} onChange={() => setMode(m)} />
            {lbl}
          </label>
        ))}
      </div>

      {mode === 'new' ? (
        <>
          <input value={newLabel} onChange={e => setNewLabel(e.target.value)} placeholder="Name for the merged row"
            className={'w-full bg-navy-800 border rounded px-2 py-1.5 text-xs text-slate-200 ' + (newLabelTaken ? 'border-bear' : 'border-navy-700')} />
          {newLabelTaken && (
            <p className="text-[11px] text-bear">A row named "{newLabel.trim()}" already exists — pick a different name.</p>
          )}
        </>
      ) : (
        selectedKeys.length >= 2 && (
          <select value={destKey} onChange={e => setDestKey(e.target.value)}
            className="w-full bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-xs text-slate-200">
            <option value="">Which row keeps its name?</option>
            {selectedKeys.map(k => <option key={k} value={k}>{fields.find(f => f.key === k)?.label}</option>)}
          </select>
        )
      )}

      <div className="flex gap-2">
        <button onClick={onCancel} className="btn-ghost text-xs flex-1">Cancel</button>
        <button
          disabled={!canSubmit}
          onClick={() => {
            if (mode === 'new') {
              const first = fields.find(f => f.key === selectedKeys[0])
              const newField = { key: newSlug, label: newLabel.trim(), table: first?.table }
              onMerge(selectedKeys, { mode: 'new', newField })
            } else {
              onMerge(selectedKeys, { mode: 'existing', destKey })
            }
          }}
          className="btn-primary text-xs flex-1 disabled:opacity-40 disabled:cursor-not-allowed">
          Merge
        </button>
      </div>
    </div>
  )
}

/**
 * FormulasTab — read-only display of every computed formula this ticker
 * has (NWC, PBT, EBITDA, every margin, ROE, FCFF, ...), plus growth/CAGR
 * and the two AI-fetched market inputs. The row itself IS the definition
 * now (a `computed: true` custom field, its terms in data.fieldAssignments
 * — see formulas.js's STANDARD_FORMULA_ROWS/materializeCustomRows), so
 * there's nothing to edit here: the equation (field names only — the
 * per-item numbers are one click away in the statement tabs) and the
 * latest output are just read straight off it. Editing happens through the
 * data table itself — add/remove a term the same way any custom row's
 * contributors are edited, or attach a new row to an existing formula at
 * creation time (AddRowForm's assignment list).
 */
function FormulasTab({ data, div, focusField, setGrowthMethodWindow, lastSeenOutputs, setLastSeenOutputs }) {
  // Every formula with a real bucket structure ('derived' — NWC, Capital
  // Employed, Net Debt — and 'fallback' — Gross Profit, Profit Before Tax,
  // Tax, EBITDA), no matter how trivial or how often the fallback never
  // even fires: this tab is the one place to scan all of them and see
  // which are actually normalized (the output goes red — see FormulaRow)
  // without checking each one's row in three different statement tabs.
  // 'restatement' formulas (revenue, interest, capex, ...) stay excluded —
  // those are plain reported fields with a single implicit bucket, already
  // fully visible via their own row's "feeds X" note and "(Normalized)"
  // audit row; nothing here would add to that.
  const formulas = listFormulas(data).filter(f => f.kind !== 'restatement')
  const fmtNum = v => v == null ? '—' : Math.round(v / div).toLocaleString()
  const focusAssignments = focusField ? assignmentsForField(data, focusField) : []

  const isFocused = (formula) => focusAssignments.some(a => a.formula === formula.key)

  return (
    <div className="space-y-2">
      {focusField && (
        <div className="rounded-lg border border-accent/50 bg-accent/10 px-3 py-2 text-xs text-slate-200">
          Focused on <strong>{fieldLabel(data, focusField)}</strong> — its current assignments are highlighted below.
        </div>
      )}
      {INPUT_FORMULAS.map(formula => (
        <InputFormulaRow key={formula.key} data={data} formula={formula} />
      ))}
      {formulas.map(formula => (
        formula.kind === 'growth' ? (
          <React.Fragment key={formula.key}>
            <GrowthMethodRow data={data} formula={formula} methodKey="fullPeriodCagr" label="Full-period CAGR"
              setGrowthMethodWindow={setGrowthMethodWindow}
              lastSeen={lastSeenOutputs[formula.key]}
              markSeen={(basis, value) => setLastSeenOutputs(prev => ({ ...prev, [formula.key]: { ...prev[formula.key], [basis]: value } }))} />
            <GrowthMethodRow data={data} formula={formula} methodKey="medianYoY" label="Median YoY"
              setGrowthMethodWindow={setGrowthMethodWindow}
              lastSeen={lastSeenOutputs[formula.key]}
              markSeen={(basis, value) => setLastSeenOutputs(prev => ({ ...prev, [formula.key]: { ...prev[formula.key], [basis]: value } }))} />
            <GrowthMethodRow data={data} formula={formula} methodKey="recentMedianYoY" label="Recent median YoY"
              setGrowthMethodWindow={setGrowthMethodWindow}
              lastSeen={lastSeenOutputs[formula.key]}
              markSeen={(basis, value) => setLastSeenOutputs(prev => ({ ...prev, [formula.key]: { ...prev[formula.key], [basis]: value } }))} />
          </React.Fragment>
        ) : (
          <FormulaRow key={formula.key} data={data} formula={formula}
            fmtNum={fmtNum} focused={isFocused(formula)}
            lastSeen={lastSeenOutputs[formula.key]}
            markSeen={(basis, value) => setLastSeenOutputs(prev => ({ ...prev, [formula.key]: { ...prev[formula.key], [basis]: value } }))} />
        )
      ))}
      {/* Sustainable Growth Rate — feeds every Justified Multiple form
          (P/E, P/B, EV/EBITDA, EV/Sales all read this SAME g). Rendered here
          rather than through the formulas.map() loop above since it isn't a
          `computed: true` custom row or a DERIVED_FORMULAS growth entry —
          it combines ROE and payout, two different fields, rather than
          computing one field's own CAGR/median-YoY. See formulas.js's
          materializeSustainableGrowth. */}
      <SustainableGrowthRow data={data}
        setGrowthMethodWindow={setGrowthMethodWindow}
        lastSeen={lastSeenOutputs[SUSTAINABLE_GROWTH_KEY]}
        markSeen={(basis, value) => setLastSeenOutputs(prev => ({ ...prev, [SUSTAINABLE_GROWTH_KEY]: { ...prev[SUSTAINABLE_GROWTH_KEY], [basis]: value } }))} />
    </div>
  )
}

/**
 * Sustainable Growth Rate row — median ROE (over an adjustable window,
 * same start/end year controls Revenue/Net Profit Growth already have)
 * times retention (1 − the window's end-year payout). This is the `g` every
 * Justified Multiple form (P/E, P/B, EV/EBITDA, EV/Sales) is built on —
 * adjusting the window here changes all four together, same as editing a
 * data-table cell changes every consumer that reads it.
 */
function SustainableGrowthRow({ data, setGrowthMethodWindow, lastSeen, markSeen }) {
  const incRows = fieldHistory(data, 'income')
  const realRows = incRows.filter(r => !r?.synthetic && /^\d{4}$/.test(String(r?.year ?? '').trim()))
  const latestRow = realRows[realRows.length - 1]
  const hasOwnNormalization = latestRow?.sustainableGrowthNormalized?.value != null
  const [basis, setBasis] = useState(hasOwnNormalization ? 'normalized' : 'reported')
  const resolved = latestRow ? activeValue(latestRow, SUSTAINABLE_GROWTH_KEY, basis) : null
  const methods = resolved?.methods

  const currentValue = resolved?.value ?? null
  const changed = lastSeen?.[basis] === undefined || lastSeen[basis] !== currentValue
  const latestRef = useRef({ basis, value: currentValue })
  latestRef.current = { basis, value: currentValue }
  useEffect(() => () => markSeen(latestRef.current.basis, latestRef.current.value), [markSeen])

  // This row must never silently disappear — every branch below renders
  // SOMETHING, even a plain "not available yet" placeholder, rather than
  // returning null. A row that vanishes with no trace is indistinguishable
  // from the feature never having been built at all, which is exactly what
  // happened before this fix: computeSustainableGrowthBundle failing (e.g.
  // income and balance-sheet years not lining up) meant nothing got
  // written, and this returned null, so there was nothing on screen to
  // even suggest something had gone wrong.
  if (!incRows.length) {
    return (
      <fieldset className="flex items-center gap-2 rounded-lg border border-navy-800 px-3 py-2 text-xs min-w-0">
        <legend className="px-1 text-[11px] text-slate-400">Sustainable Growth Rate</legend>
        <span className="text-slate-600">Unavailable — no income statement history for this ticker</span>
      </fieldset>
    )
  }
  if (!latestRow || !methods) {
    return (
      <fieldset className="flex items-center gap-2 rounded-lg border border-navy-800 px-3 py-2 text-xs min-w-0">
        <legend className="px-1 text-[11px] text-slate-400">Sustainable Growth Rate</legend>
        <span className="text-slate-600">Unavailable — this ticker's data hasn't been recomputed since this row was added (try reopening the ticker)</span>
      </fieldset>
    )
  }
  if (!methods.available) {
    return (
      <fieldset className="flex items-center gap-2 rounded-lg border border-navy-800 px-3 py-2 text-xs min-w-0">
        <legend className="px-1 text-[11px] text-slate-400">Sustainable Growth Rate</legend>
        <span className="text-slate-600">Unavailable — {methods.reason}</span>
      </fieldset>
    )
  }

  const startYear = methods.startYear ?? ''
  const endYear = methods.endYear ?? ''
  const availableStartYears = methods.availableStartYears || []
  const availableEndYears = methods.availableEndYears || []

  return (
    <fieldset className={'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs min-w-0 ' + (changed ? 'border-navy-700 bg-navy-800/30' : 'border-accent/50 bg-accent/10')}>
      <legend className="px-1 text-[11px] text-slate-400">Sustainable Growth Rate</legend>
      <select value={basis} onChange={e => setBasis(e.target.value)}
        className="flex-shrink-0 bg-navy-800 border border-navy-700 rounded px-1 py-0.5 text-[11px] text-slate-300">
        <option value="reported">Reported</option>
        <option value="normalized">Normalized</option>
      </select>
      <select value={startYear}
        title="ROE window start year — which years' Return on Equity feed the median"
        onChange={e => setGrowthMethodWindow(SUSTAINABLE_GROWTH_KEY, 'window', 'start', e.target.value === '' ? null : Number(e.target.value))}
        className="flex-shrink-0 bg-navy-800 border border-navy-700 rounded px-1 py-0.5 text-[11px] text-slate-300">
        {availableStartYears.map(y => <option key={y} value={y}>from FY{y}</option>)}
      </select>
      <select value={endYear}
        title="ROE window end year — also which year's Dividend Payout % is used"
        onChange={e => setGrowthMethodWindow(SUSTAINABLE_GROWTH_KEY, 'window', 'end', e.target.value === '' ? null : Number(e.target.value))}
        className="flex-shrink-0 bg-navy-800 border border-navy-700 rounded px-1 py-0.5 text-[11px] text-slate-300">
        {availableEndYears.map(y => <option key={y} value={y}>to FY{y}</option>)}
      </select>
      <span className="flex-1 text-slate-400 font-mono truncate min-w-0" title={methods.desc || ''}>{methods.equation}</span>
      <span className={'flex-shrink-0 font-mono whitespace-nowrap ' + (changed ? 'text-bear' : 'text-slate-300')}
        title={changed ? 'Different from what you last saw here' : undefined}>
        {resolved.value.toFixed(1)}%
      </span>
    </fieldset>
  )
}

// Read-only display for a computed custom row (NWC, PBT, EBITDA, every
// margin, ROE, FCFF, ...) — the ROW itself is the definition now (see
// formulas.js's STANDARD_FORMULA_ROWS/materializeCustomRows), edited
// through the data table (add/remove a term the same way any custom row's
// contributors are edited) or the "attach to an existing formula" option
// when creating a new row, never through a picker here — there is nothing
// left for this row to toggle.
//
// The output itself is read the same way any other field is — a computed
// row's result is materialized directly onto its row as
// {formula.key}/{formula.key}Normalized (formulas.js's materializeCustomRows,
// run from computeAll) — so this is activeValue(row, key, basis), the exact
// call every other consumer in the app already makes.
function FormulaRow({ data, formula, fmtNum, focused, lastSeen, markSeen }) {
  const hist = fieldHistory(data, formula.table)
  const realRows = hist.filter(r => !r?.synthetic && /^\d{4}$/.test(String(r?.year ?? '').trim()))
  const latestRow = realRows[realRows.length - 1]
  // Default to Normalized only if THIS row's own output actually differs
  // under it — materializeCustomRows only ever writes {formula.key}Normalized
  // when at least one of its own terms has a real override, so its
  // presence/absence here is exactly the right signal. NOT data?.basis (the
  // app-wide toggle): that flips to 'normalized' the moment ANYTHING on the
  // ticker is restated, which has nothing to do with whether THIS row's
  // own inputs are.
  const hasOwnNormalization = latestRow?.[`${formula.key}Normalized`]?.value != null
  const [basis, setBasis] = useState(hasOwnNormalization ? 'normalized' : 'reported')
  const resolved = latestRow ? activeValue(latestRow, formula.key, basis) : null
  const output = resolved?.value != null ? { year: latestRow.year, value: resolved.value } : null

  // Red means "this differs from the value you last actually looked at" —
  // ANY change (new data arriving, an edit, a term added/removed, a real
  // restatement), not specifically normalization; the point is catching
  // that something moved, then letting you judge whether it's expected.
  const currentValue = output?.value ?? null
  const changed = lastSeen?.[basis] === undefined || lastSeen[basis] !== currentValue

  // Marked seen on UNMOUNT, not mount — see GrowthMethodRow's own comment
  // for why (marking on mount would flip it back before the render settles).
  const latestRef = useRef({ basis, value: currentValue })
  latestRef.current = { basis, value: currentValue }
  useEffect(() => () => markSeen(latestRef.current.basis, latestRef.current.value), [markSeen])

  const equation = computedRowEquation(data, formula)
  // 'ratio' mode (every margin, ROA/ROCE/ROE, D/E, ICR, Net Debt/EBITDA,
  // Effective Tax Rate), 'priceRatio' (P/E), and 'closePrice' (Price) are a
  // percentage, a multiple, or a per-share currency figure, not a
  // Crore/Million amount — `fmtNum` (Math.round(v / div)) is only correct
  // for 'sum'/'weighted' formulas (NWC, PBT, EBITDA, FCFF, ...); applying
  // it here would round any of these straight down to 0.
  const formatOutput = v => ['ratio', 'priceRatio', 'closePrice'].includes(formula.mode)
    ? v.toFixed(2) + (formula.scale === 100 ? '%' : '')
    : fmtNum(v)

  return (
    <fieldset className={'flex items-center gap-3 rounded-lg border px-3 py-2 text-xs min-w-0 ' + (focused ? 'border-accent/60 bg-navy-800/60' : 'border-navy-700 bg-navy-800/30')}>
      <legend className="px-1 text-[11px] text-slate-400">{formula.label}</legend>
      <span className="flex-1 flex items-center gap-2 min-w-0">
        <select value={basis} onChange={e => setBasis(e.target.value)}
          className="flex-shrink-0 bg-navy-800 border border-navy-700 rounded px-1 py-0.5 text-[11px] text-slate-300">
          <option value="reported">Reported</option>
          <option value="normalized">Normalized</option>
        </select>
        <span className="text-slate-400 font-mono truncate min-w-0" title={equation}>{equation}</span>
      </span>
      {output
        ? <span className={'flex-shrink-0 font-mono whitespace-nowrap ' + (changed ? 'text-bear' : 'text-accent')} title={changed ? 'Different from what you last saw here' : undefined}>{formatOutput(output.value)} <span className="text-slate-500">(FY{output.year})</span></span>
        : <span className="flex-shrink-0 text-slate-600">—</span>}
    </fieldset>
  )
}

// Risk-free rate / ERP aren't per-ticker (see INPUT_FORMULAS, formulas.js)
// — fetched live from the existing monthly-cached clients (the same ones
// requiredReturn.js/AppContext already use for CAPM) rather than
// materialized from data, with the same explicit refresh trigger those
// clients already expose.
const INPUT_FETCHERS = {
  riskFreeRate: { get: getRiskFreeRate, refresh: refreshRiskFreeRate,
    shape: r => ({ value: r?.ratePct, asOf: r?.asOf, stale: r?.stale, note: r?.note }) },
  equityRiskPremium: { get: getEquityRiskPremium, refresh: refreshEquityRiskPremium,
    shape: r => ({ value: r?.erpPct, asOf: r?.asOf, stale: r?.stale, note: r?.note }) },
}

function InputFormulaRow({ data, formula }) {
  const market = marketOf(data?.currency)
  const fetcher = INPUT_FETCHERS[formula.key]
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    let live = true
    Promise.resolve(fetcher.get({ market })).then(r => { if (live) setResult(fetcher.shape(r)) })   // stored value only, no API call
    return () => { live = false }
  }, [market])

  const doRefresh = async () => {
    setLoading(true)
    try {
      const r = await fetcher.refresh({ market, userKey: getAiKey() })
      setResult(fetcher.shape(r))
    } finally { setLoading(false) }
  }

  return (
    <fieldset className="flex items-center gap-3 rounded-lg border border-navy-700 bg-navy-800/30 px-3 py-2 text-xs min-w-0">
      <legend className="px-1 text-[11px] text-slate-400">{formula.label}</legend>
      <span className="flex-1 min-w-0 text-slate-400 truncate" title={formula.formula}>{formula.formula}</span>
      {result?.value != null
        ? <span className="flex-shrink-0 font-mono text-accent" title={result.note || (result.asOf ? `As of ${result.asOf}` : undefined)}>
            {result.value.toFixed(2)}%{result.stale ? <span className="text-slate-500"> (stale)</span> : null}
          </span>
        : <span className="flex-shrink-0 text-slate-600">{result ? '—' : 'loading…'}</span>}
      <button type="button" onClick={doRefresh} disabled={loading}
        className="flex-shrink-0 rounded bg-navy-700 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-navy-600 disabled:opacity-50">
        {loading ? '…' : 'Refresh'}
      </button>
    </fieldset>
  )
}

// A growth formula (revenueGrowth, netProfitGrowth — see formulas.js's
// 'growth' kind) isn't a bucket combination, so it doesn't render as one
// row: GrowthMethodRow renders EACH method as its own separate, ordinary-
// looking formula row — "Revenue Growth (Full-period CAGR)", "Revenue
// Growth (Median YoY)", etc. — same shape as every other formula in this
// tab, each with its own start-year AND end-year dropdown (populated from
// the years this field actually has data for — the real data breadth, not
// an arbitrary range), so excluding any year — including the latest, in-
// progress one — is just picking a start/end pair around it; no separate
// "perimeter break" concept. The one thing that changes which method feeds
// valuation is the header's GrowthMethodBadge; nothing here sets that.
function growthMethodsFor(data, formula) {
  const hist = fieldHistory(data, formula.table)
  const realRows = hist.filter(r => !r?.synthetic && /^\d{4}$/.test(String(r?.year ?? '').trim()))
  const latestRow = realRows[realRows.length - 1]
  // computeGrowthBundle already reads Normalized-over-Reported per field
  // internally (activeValue's own rule) — no separate basis picker needed.
  const resolved = latestRow ? activeValue(latestRow, formula.key, 'normalized') : null
  return { realRows, methods: resolved?.methods || null }
}

function GrowthMethodRow({ data, formula, methodKey, label, setGrowthMethodWindow, lastSeen, markSeen }) {
  const { methods } = growthMethodsFor(data, formula)
  const value = methods?.[methodKey]
  const equation = methods?.[`${methodKey}Equation`]
  const startYear = methods?.[`${methodKey}StartYear`] ?? ''
  const endYear = methods?.[`${methodKey}EndYear`] ?? ''
  const availableStartYears = methods?.availableStartYears || []
  const availableEndYears = methods?.availableEndYears || []
  const isActive = methods?.methodOverride
    ? methods.methodOverride === methodKey
    : methods?.selected === value

  // Only the SELECTED method's card tracks red-if-changed — that's the one
  // figure actually consumed elsewhere; the other cards are inspection only.
  const trackChange = methods?.methodOverride ? isActive : methodKey === 'medianYoY'
  const currentValue = trackChange ? value : null
  const changed = trackChange && (lastSeen?.normalized === undefined || lastSeen.normalized !== currentValue)
  const latestRef = useRef(currentValue)
  latestRef.current = currentValue
  useEffect(() => {
    if (!trackChange) return
    return () => markSeen('normalized', latestRef.current)
  }, [markSeen, trackChange])

  if (value == null) return null

  return (
    <fieldset className={'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs min-w-0 ' + (isActive ? 'border-accent/50 bg-accent/10' : 'border-navy-700 bg-navy-800/30')}>
      <legend className="px-1 text-[11px] text-slate-400">{formula.label} ({label})</legend>
      <select value={startYear}
        title="Window start year — populated from the years this field actually has data for"
        onChange={e => setGrowthMethodWindow(formula.key, methodKey, 'start', e.target.value === '' ? null : Number(e.target.value))}
        className="flex-shrink-0 bg-navy-800 border border-navy-700 rounded px-1 py-0.5 text-[11px] text-slate-300">
        {availableStartYears.map(y => <option key={y} value={y}>from FY{y}</option>)}
      </select>
      <select value={endYear}
        title="Window end year — defaults to the latest year, but not pinned to it (an in-progress/bad latest year can be excluded)"
        onChange={e => setGrowthMethodWindow(formula.key, methodKey, 'end', e.target.value === '' ? null : Number(e.target.value))}
        className="flex-shrink-0 bg-navy-800 border border-navy-700 rounded px-1 py-0.5 text-[11px] text-slate-300">
        {availableEndYears.map(y => <option key={y} value={y}>to FY{y}</option>)}
      </select>
      <span className="flex-1 text-slate-400 font-mono truncate min-w-0" title={equation || ''}>{equation || '—'}</span>
      <span className={'flex-shrink-0 font-mono whitespace-nowrap ' + (trackChange && changed ? 'text-bear' : 'text-slate-300')}
        title={trackChange && changed ? 'Different from what you last saw here' : undefined}>
        {value.toFixed(1)}%
      </span>
    </fieldset>
  )
}

// Touch dragging for filing lines — phones don't fire the desktop drag events.
// Press and hold (so a plain swipe still scrolls), then drag onto any row or
// group marked data-line-drop; the list scrolls when the finger nears an edge.
function useTouchLineDrag(lineKey, onDrop) {
  const ref = useRef(null)
  const dropRef = useRef(onDrop)
  dropRef.current = onDrop
  useEffect(() => {
    const el = ref.current
    if (!el || !lineKey) return
    let timer = null, active = false, ghost = null, target = null, scroller = null, pt = null, raf = null
    const findScroller = node => {
      for (let n = node.parentElement; n; n = n.parentElement) {
        const oy = getComputedStyle(n).overflowY
        if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n
      }
      return null
    }
    const mark = t => {
      if (t === target) return
      target?.classList.remove('bg-accent/20')
      target = t
      target?.classList.add('bg-accent/20')
    }
    const autoScroll = () => {
      if (!active || !scroller || !pt) return
      const r = scroller.getBoundingClientRect()
      if (pt.y < r.top + 60) scroller.scrollTop -= 12
      else if (pt.y > r.bottom - 60) scroller.scrollTop += 12
      raf = requestAnimationFrame(autoScroll)
    }
    const end = () => {
      clearTimeout(timer); cancelAnimationFrame(raf)
      ghost?.remove(); ghost = null
      el.style.opacity = ''
      mark(null)
      active = false
    }
    const onStart = e => {
      if (e.touches.length !== 1) return
      const t = e.touches[0]
      pt = { x: t.clientX, y: t.clientY }
      timer = setTimeout(() => {
        active = true
        scroller = findScroller(el)
        navigator.vibrate?.(15)
        el.style.opacity = '0.4'
        ghost = document.createElement('div')
        ghost.textContent = el.textContent.trim().slice(0, 40)
        ghost.style.cssText = 'position:fixed;z-index:9999;pointer-events:none;padding:4px 8px;border-radius:6px;background:#1e293b;color:#e2e8f0;font-size:12px;border:1px solid #38bdf8;box-shadow:0 4px 12px rgba(0,0,0,.5)'
        document.body.appendChild(ghost)
        ghost.style.left = `${pt.x + 12}px`; ghost.style.top = `${pt.y - 28}px`
        raf = requestAnimationFrame(autoScroll)
      }, 350)
    }
    const onMove = e => {
      const t = e.touches[0]
      if (!active) {
        if (pt && Math.hypot(t.clientX - pt.x, t.clientY - pt.y) > 10) clearTimeout(timer)
        return
      }
      e.preventDefault()
      pt = { x: t.clientX, y: t.clientY }
      ghost.style.left = `${pt.x + 12}px`; ghost.style.top = `${pt.y - 28}px`
      const hit = document.elementFromPoint(pt.x, pt.y)?.closest('[data-line-drop]')
      mark(hit && !hit.contains(el) ? hit : null)
    }
    const onEnd = () => {
      if (active && target) {
        const s = target.getAttribute('data-line-drop')
        dropRef.current?.(lineKey, s === '' ? null : s)
      }
      end()
    }
    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: false })
    el.addEventListener('touchend', onEnd)
    el.addEventListener('touchcancel', end)
    const noMenu = e => e.preventDefault()
    el.addEventListener('contextmenu', noMenu)
    return () => {
      end()
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
      el.removeEventListener('touchcancel', end)
      el.removeEventListener('contextmenu', noMenu)
    }
  }, [lineKey])
  return ref
}

// A group heading (Unplaced, Not used in calculations) that lines can be dropped on.
function GroupRow({ colSpan, onDropLine, section, children }) {
  const [over, setOver] = useState(false)
  return (
    <tr className={'border-b border-navy-700 ' + (over ? 'bg-accent/20' : 'bg-navy-800/40')}
      data-line-drop={section ?? ''}
      onDragOver={e => { e.preventDefault(); setOver(true) }}
      onDragLeave={() => setOver(false)}
      onDrop={e => {
        e.preventDefault(); setOver(false)
        const key = e.dataTransfer.getData('application/x-line')
        if (key) onDropLine(key)
      }}>
      <td colSpan={colSpan} className="py-1.5 px-1 text-xs">{children}</td>
    </tr>
  )
}

/**
 * The section repository: which section each filing line goes to, for every
 * company. AI placements arrive here as "not yet accepted" with the reason it
 * gave — each one already applies to every company with that line (the
 * figures-changed notice says so on each), and is kept, moved or removed here.
 * Built-in entries are fixed; a single company can still be overridden by
 * moving its line in the data table.
 */
// NSE's filing pages for this company, where each filing's XBRL (.xml) is
// downloaded; the file then goes into Add more history.
const NSE_FILINGS = [
  ['Results', 'corporate-integrated-filing?integratedType=integratedfilingfinancials'],
  ['Annual reports', 'corporate-filings-annual-reports'],
  ['Shareholding', 'corporate-filings-shareholding-pattern'],
]
function NseFilingLinks({ ticker }) {
  const sym = String(ticker || '').replace(/\.(NS|BO)$/i, '').toUpperCase()
  const symParam = sym && !/^\d+$/.test(sym) ? `symbol=${encodeURIComponent(sym)}` : ''
  const href = path => `https://www.nseindia.in/companies-listing/${path}${symParam ? (path.includes('?') ? '&' : '?') + symParam : ''}`
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <span className="text-slate-500">NSE filings (XBRL):</span>
      {NSE_FILINGS.map(([label, path]) => (
        <a key={path} href={href(path)} target="_blank" rel="noopener noreferrer"
          className="text-accent hover:text-accent-light">{label} ↗</a>
      ))}
      <span className="text-[11px] text-slate-600">download the XBRL file, then upload it in Add more history</span>
    </div>
  )
}

function RepoTab({ ticker, data, moveLine }) {
  const [showBuiltin, setShowBuiltin] = useState(false)
  const learned = learnedEntries().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  const review = learned.filter(e => e.status === 'auto')
  const accepted = learned.filter(e => e.status !== 'auto')
  const builtin = builtinEntries()
  const tableName = { income: 'P&L', balance: 'Balance Sheet', cashflow: 'Cash Flow' }

  const accept = e => saveRepoEntries([{ ...e, status: 'accepted' }])
  const move = (e, section) => saveRepoEntries([{ ...e, section, origin: 'user', status: 'accepted' }])
  const remove = e => {
    if (window.confirm(`Remove "${e.rawLabel}" from the repository? Every company with this line will show it as Unplaced again.`)) deleteRepoEntry(e.id)
  }
  // Keep this placement for the company it came from only.
  const onlyHere = e => {
    const line = (data?.customFields || []).find(f => f.line && metricsTable(f.table) === e.table && f.normalizedLabel === e.normalizedLabel)
    if (line) moveLine(line.key, e.section)
    deleteRepoEntry(e.id)
  }
  const sectionPick = (e, onPick) => (
    <select value="" onChange={ev => ev.target.value && onPick(ev.target.value)}
      className="bg-navy-800 border border-navy-700 rounded px-1 py-0.5 text-[11px] text-slate-300 max-w-[10rem]">
      <option value="">Move to…</option>
      {sectionsFor(e.table).map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
      <option value={OTHER}>Not used in calculations</option>
    </select>
  )

  return (
    <div className="space-y-3 text-xs">
      <p className="text-slate-500">
        Where each filing line goes, for every company. A change here reaches each company the next time it's opened, and is flagged there.
      </p>

      {review.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-slate-300 font-medium">For review ({review.length})</div>
          {review.map(e => (
            <div key={e.id} className="rounded-lg border border-accent/40 bg-accent/5 px-3 py-2 space-y-1">
              <p className="text-slate-200">
                New item added to <strong>{sectionLabel(e.section)}</strong> by AI{e.fromTicker ? <> — {e.fromTicker}</> : null}:
                {' '}"{e.rawLabel}"{e.role === 'total' ? ' (the whole item, under another name)' : (e.sign ?? 1) < 0 ? ' (reduces it)' : ''}
                <span className="text-slate-500"> · {tableName[e.table]}</span>
              </p>
              {e.reason && <p className="text-slate-500">{e.reason}</p>}
              <p className="text-slate-500">It now applies to every company with this line.</p>
              <div className="flex flex-wrap gap-2 items-center">
                <button onClick={() => accept(e)} className="rounded bg-navy-700 px-2 py-0.5 text-slate-200 hover:bg-navy-600">Accept for all companies</button>
                {e.fromTicker && e.fromTicker === ticker && (
                  <button onClick={() => onlyHere(e)} className="rounded bg-navy-700 px-2 py-0.5 text-slate-200 hover:bg-navy-600">Keep for {ticker} only</button>
                )}
                {sectionPick(e, sec => move(e, sec))}
                <button onClick={() => remove(e)} className="text-slate-500 hover:text-bear">Remove</button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="space-y-1">
        <div className="text-slate-300 font-medium">Added since the built-in list ({accepted.length})</div>
        {accepted.length === 0 && <p className="text-slate-600">None yet.</p>}
        {accepted.map(e => (
          <div key={e.id} className="flex flex-wrap items-center gap-2 border-b border-navy-800/60 py-1">
            <span className="flex-1 min-w-[8rem] truncate text-slate-300" title={e.rawLabel}>{e.rawLabel}</span>
            <span className="text-slate-500">{tableName[e.table]} · {e.role === 'total' ? '= ' : ''}{sectionLabel(e.section)}{e.origin === 'ai' ? ' · AI' : ''}</span>
            {sectionPick(e, sec => move(e, sec))}
            <button onClick={() => remove(e)} className="text-slate-500 hover:text-bear">Remove</button>
          </div>
        ))}
      </div>

      <div className="space-y-1">
        <button onClick={() => setShowBuiltin(v => !v)} className="text-slate-300 font-medium">
          {showBuiltin ? '▾' : '▸'} Built-in ({builtin.length}) — fixed
        </button>
        {showBuiltin && ['income', 'balance', 'cashflow'].map(t => (
          <div key={t} className="space-y-0.5">
            <div className="text-slate-400 mt-1">{tableName[t]}</div>
            {Object.entries(builtin.filter(e => e.table === t).reduce((acc, e) => ({ ...acc, [e.section]: [...(acc[e.section] || []), e] }), {})).map(([sec, list]) => (
              <p key={sec} className="text-slate-500">
                <span className="text-slate-400">{sectionLabel(sec)}:</span> {list.map(e => `${e.rawLabel}${e.sign < 0 ? ' (−)' : ''}`).join(', ')}
              </p>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

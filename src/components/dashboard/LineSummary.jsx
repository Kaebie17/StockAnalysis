import React, { useState } from 'react'
import { OTHER, sectionLabel } from '../../engine/sections.js'

/**
 * What an import does with the filing's own lines (the rows that aren't one
 * of the app's items): which section each goes under, which are known but
 * unused, and which are left Unplaced for the data table. Replaces the old
 * "this means…" dropdowns — nothing is decided here.
 */
export default function LineSummary({ lineItems }) {
  const [open, setOpen] = useState(false)
  if (!lineItems?.length) return null
  const placed = lineItems.filter(l => l.section && l.section !== OTHER)
  const other = lineItems.filter(l => l.section === OTHER)
  const unplaced = lineItems.filter(l => l.section == null)
  return (
    <div className="rounded-lg border border-navy-700 bg-navy-800/30 p-2 space-y-1 text-xs">
      <button type="button" onClick={() => setOpen(o => !o)} className="w-full text-left text-slate-300">
        {lineItems.length} more line{lineItems.length > 1 ? 's' : ''} from the filing —{' '}
        {placed.length} under their items, {other.length} not used in calculations
        {unplaced.length > 0 && <span className="text-accent">, {unplaced.length} unplaced</span>}
        <span className="text-slate-500"> {open ? '▴' : '▾'}</span>
      </button>
      {unplaced.length > 0 && !open && (
        <p className="text-[11px] text-slate-500">Unplaced lines are kept as their own rows — sort them in the data table (drag, or ask AI).</p>
      )}
      {open && (
        <ul className="space-y-0.5 max-h-48 overflow-y-auto">
          {[...placed, ...unplaced, ...other].map(l => (
            <li key={l.key} className="flex gap-2">
              <span className="flex-1 truncate text-slate-400" title={l.label}>{l.label}</span>
              <span className={l.section == null ? 'text-accent' : 'text-slate-500'}>
                {l.role === 'total' ? '= ' : ''}{sectionLabel(l.section)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

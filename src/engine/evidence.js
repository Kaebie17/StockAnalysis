/**
 * src/engine/evidence.js — which statement about growth to use when several say
 * something about it.
 *
 * Strongest first:
 *   1. Management's revenue guidance for a year. They set it knowing the order
 *      book, pipeline and capacity. The newest guidance wins; older is superseded.
 *   2. The order book — a floor (booked revenue; new wins come on top). Priced
 *      only when there's no guidance; with guidance it is the cross-check.
 *   3. A single contract — already inside the order book or the guidance, so
 *      priced only when neither exists.
 * Withdrawn guidance is never live (guidanceTracking.activeGuidance).
 * Third-party forecasts keep their own conflict handling (factImpact).
 */
import { computeFact, orderBookFloor } from './factImpact.js'

const fyNum = fy => { const m = String(fy || '').match(/(\d{2,4})\s*$/); return m ? Number(m[1].slice(-2)) : null }
const isMgmtGuide = f => f.typeId === 'growth_guidance' && f.fields?.scope !== 'segment'
  && f.fields?.scope !== 'macro' && f.fields?.speaker !== 'third-party'
const pct = v => (v * 100).toFixed(1)

/** Annual growth a live guidance record implies, from the last reported year. */
function guidanceGrowth(g, ctx) {
  if (!g || g.value == null) return null
  if (g.unit === 'growthPct') return g.value / 100
  const yrs = (fyNum(g.fiscalYear) ?? 0) - (fyNum(ctx.baseFiscalYear) ?? 0)
  return yrs > 0 && ctx.revenue > 0 ? Math.pow(g.value / ctx.revenue, 1 / yrs) - 1 : null
}

/**
 * @param docs  document reads, newest first: [{ id, title, facts: [{ typeId, fields }] }]
 * @param liveGuidance  the ticker's live revenue guidance record, or null
 * @param ctx   { revenue, growth, baseFiscalYear, ... } as factImpact uses
 * @returns { roleOf(key) → { role: 'use'|'check'|'superseded', why?, extra? }, newsRole(item) }
 */
export function rankEvidence(docs = [], liveGuidance = null, ctx = {}) {
  const all = []
  docs.forEach((doc, d) => doc.facts.forEach((f, i) => all.push({ key: `doc:${doc.id}:f${i}`, doc, d, f })))
  const guide = all.find(x => isMgmtGuide(x.f))
  const book = all.find(x => x.f.typeId === 'order_book' && x.f.fields?.value > 0 && x.f.fields?.years > 0)

  let gGrowth = null, gLabel = null
  if (guide) {
    const r = computeFact(guide.f.typeId, guide.f.fields, ctx)
    if (r?.lever === 'growth') { gGrowth = r.to; gLabel = `${guide.f.fields.fiscalYear || ''} guidance`.trim() }
  } else if (liveGuidance) {
    gGrowth = guidanceGrowth(liveGuidance, ctx)
    gLabel = `${liveGuidance.fiscalYear || ''} guidance`.trim()
  }
  const hasGuidance = !!guide || !!liveGuidance
  const floor = book ? orderBookFloor(book.f.fields.value, book.f.fields.years, ctx.revenue) : null
  const vsBook = (g) => (floor == null || g == null ? null
    : g >= floor
      ? `Order book alone needs ${pct(floor)}% a year; ${gLabel} at ${pct(g)}% counts on some new orders.`
      : `${gLabel} at ${pct(g)}% is below the ${pct(floor)}% a year the order book already needs — conservative, or slow execution.`)

  const roles = new Map()
  for (const x of all) {
    const t = x.f.typeId
    if (isMgmtGuide(x.f)) {
      roles.set(x.key, x === guide
        ? { role: 'use', extra: vsBook(gGrowth) }
        : { role: 'superseded', why: `Newer guidance in "${guide.doc.title}".` })
    } else if (t === 'order_book') {
      if (x !== book) roles.set(x.key, { role: 'superseded', why: `Newer order book in "${book.doc.title}".` })
      else if (hasGuidance) roles.set(x.key, { role: 'check', why: vsBook(gGrowth) || `Guidance already covers what's booked.` })
      else roles.set(x.key, { role: 'use' })
    } else if (t === 'contract') {
      if (hasGuidance) roles.set(x.key, { role: 'check', why: `Already inside ${gLabel || 'the guidance'} — management's number assumes order inflows.` })
      else if (book && book.d <= x.d) roles.set(x.key, { role: 'check', why: `Part of the order book in "${book.doc.title}".` })
      else roles.set(x.key, { role: 'use' })
    } else roles.set(x.key, { role: 'use' })
  }

  return {
    roleOf: key => roles.get(key) || { role: 'use' },
    // A contract headline, once there is guidance or an order book, is part of it.
    newsRole: (typeId) => (typeId === 'contract' && (hasGuidance || book)
      ? { role: 'check', why: hasGuidance
          ? `Already inside ${gLabel || 'the guidance'} — management's number assumes order inflows.`
          : `Part of the order book in "${book.doc.title}".` }
      : { role: 'use' }),
  }
}

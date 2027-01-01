/**
 * src/utils/shpImport.js — an NSE/BSE shareholding-pattern filing (XBRL .xml,
 * or the exchange's inline-XBRL .html) → promoter holding and pledge for one
 * quarter.
 *
 * Pledge is taken as a share of the promoters' own holding, as it is usually
 * quoted ("promoters have pledged 12% of their shares"). A filing whose
 * declaration says no promoter shares are pledged gives 0%.
 */

const PROMOTER_CTX = /^ShareholdingOfPromoterAndPromoterGroup_?ContextI$/i
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const unescape = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()

export function isShp(text) {
  return /in-bse-shp[:"']|ShareholdingOfPromoterAndPromoterGroup/.test(String(text).slice(0, 400000))
}

// [{ tag, ctx, unit, scale, raw }] from either the XML instance or inline XBRL.
function facts(text) {
  const out = []
  const attr = (a, n) => a.match(new RegExp(`\\b${n}=['"]([^'"]*)['"]`))?.[1] ?? null
  for (const m of text.matchAll(/<ix:non(?:Fraction|Numeric)\b([^>]*)>([\s\S]*?)<\/ix:non(?:Fraction|Numeric)>/g)) {
    const tag = attr(m[1], 'name')?.split(':').pop()
    if (tag) out.push({ tag, ctx: attr(m[1], 'contextRef'), unit: attr(m[1], 'unitRef'), scale: Number(attr(m[1], 'scale') || 0), raw: unescape(m[2].replace(/<[^>]+>/g, '')) })
  }
  if (out.length) return out
  for (const m of text.matchAll(/<in-bse-shp:(\w+)\b([^>]*)>([^<]*)<\/in-bse-shp:\1>/g)) {
    out.push({ tag: m[1], ctx: attr(m[2], 'contextRef'), unit: attr(m[2], 'unitRef'), scale: 0, raw: unescape(m[3]) })
  }
  return out
}

const num = f => {
  const n = Number(String(f.raw).replace(/,/g, ''))
  return isFinite(n) && f.raw !== '' ? n * 10 ** f.scale : null
}

/** @returns { asOf, company, symbol, promoterPct, pledgePct, encumberedPct, pledgeDeclared } or null */
export function readShp(text) {
  const all = facts(text)
  if (!all.length) return null
  const one = tag => all.find(f => f.tag === tag)?.raw || null
  // Filed as 30-09-2026 or 2026-09-30; else the filing's own instant.
  const raw = one('DateOfReport') || text.match(/<(?:xbrli:)?instant>(\d{4}-\d{2}-\d{2})</)?.[1] || ''
  const iso = raw.match(/(\d{4})-(\d{1,2})-(\d{1,2})/), dmy = raw.match(/(\d{1,2})-(\d{1,2})-(\d{4})/)
  const asOf = iso ? `${MON[Number(iso[2]) - 1]} ${iso[1]}` : dmy ? `${MON[Number(dmy[2]) - 1]} ${dmy[3]}` : null

  const prom = all.filter(f => PROMOTER_CTX.test(f.ctx || ''))
  const val = test => { const f = prom.find(x => test(x.tag) && num(x) != null); return f ? num(f) : null }
  const shares = val(t => t === 'NumberOfShares') ?? val(t => t === 'NumberOfFullyPaidUpEquityShares')
  let promoterPct = val(t => t === 'ShareholdingAsAPercentageOfTotalNumberOfShares')
  if (promoterPct != null && promoterPct <= 1) promoterPct *= 100        // filed as a fraction

  // Pledged shares and all encumbrances (pledge + non-disposal + other).
  const isCount = t => !/^Whether|Percentage/i.test(t)
  const pledged = val(t => /Pledg/i.test(t) && !/Encumber/i.test(t) && isCount(t))
    ?? val(t => /Pledg/i.test(t) && isCount(t))
  const encumbered = val(t => /Encumber/i.test(t) && !/Pledg/i.test(t) && isCount(t))
  const declared = one('WhetherAnySharesHeldByPromotersAreEncumberedUnderPledged')
  const saysNone = declared != null && /^(no|false)$/i.test(declared.trim())

  // Foreign and domestic institutions' share of the company, % (filed as a fraction).
  const catPct = ctxRe => {
    const f = all.find(x => x.tag === 'ShareholdingAsAPercentageOfTotalNumberOfShares' && ctxRe.test(x.ctx || ''))
    const v = f ? num(f) : null
    return v == null ? null : Math.round((v <= 1 ? v * 100 : v) * 100) / 100
  }
  const fiiPct = catPct(/^InstitutionsForeign_?ContextI$/i)
  const diiPct = catPct(/^InstitutionsDomestic_?ContextI$/i)

  const pctOf = n => (n != null && shares > 0 ? Math.round((n / shares) * 10000) / 100 : null)
  const pledgePct = pctOf(pledged) ?? (saysNone ? 0 : null)
  return {
    asOf, company: one('NameOfTheCompany'), symbol: one('Symbol'),
    promoterPct: promoterPct != null ? Math.round(promoterPct * 100) / 100 : null,
    pledgePct, encumberedPct: pctOf(encumbered), fiiPct, diiPct,
    pledgeDeclared: declared,
  }
}

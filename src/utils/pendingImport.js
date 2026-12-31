/**
 * src/utils/pendingImport.js — a Screener page handed over by the bookmark
 * (#import=… in the address), held until that ticker is open and its import
 * preview is shown. Nothing is applied from here.
 */
const KEY = 'sa_pending_import'
let pending = null
const subs = new Set()
const notify = () => { for (const fn of subs) fn(pending) }

try { pending = JSON.parse(sessionStorage.getItem(KEY) || 'null') } catch { pending = null }

const tickerOf = sym => (!sym ? null : /^\d+$/.test(sym) ? `${sym}.BO` : `${sym}.NS`)

async function decode(tag, b64) {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0))
  const raw = tag === 'z'
    ? new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer())
    : bytes
  return JSON.parse(new TextDecoder().decode(raw))
}

/** Read and clear #import=… once, at start-up. Returns the pending import or null. */
export async function captureImportFromHash() {
  const m = location.hash.match(/^#import=([zp])\.(.+)$/)
  if (!m) return null
  history.replaceState(null, '', location.pathname + location.search)
  try {
    const p = await decode(m[1], m[2])
    if (!p?.tables || !p.symbol) return null
    pending = { ...p, ticker: tickerOf(p.symbol) }
    try { sessionStorage.setItem(KEY, JSON.stringify(pending)) } catch { /* too big or blocked — kept in memory */ }
    notify()
    return pending
  } catch (e) {
    console.warn('[import] could not read the handed-over page', e)
    return null
  }
}

export const peekPendingImport = () => pending
export function clearPendingImport() {
  pending = null
  try { sessionStorage.removeItem(KEY) } catch { /* ignore */ }
  notify()
}
export function onPendingImport(fn) { subs.add(fn); return () => subs.delete(fn) }

/** Does this pending import belong to the ticker now open? */
export const pendingFor = (p, ticker) => !!p && !!ticker
  && String(ticker).toUpperCase().replace(/\.(NS|BO)$/, '') === String(p.symbol).toUpperCase()

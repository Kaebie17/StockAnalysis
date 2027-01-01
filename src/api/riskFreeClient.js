/**
 * src/api/riskFreeClient.js — the risk-free rate, cached across sessions and
 * synced across devices (db.js "liveInputs").
 *
 * Every fetch costs an AI call the user is paying for, so the API is only ever
 * hit from an explicit click (refreshRiskFreeRate) — never automatically. A
 * stored or synced rate is reused however old; its age is shown.
 *
 * Never substitutes a default. Where no rate is available the fundamentals-based
 * estimate simply doesn't render and says why — a made-up risk-free rate would
 * silently move every justified multiple in the app.
 */
import { loadLiveInput, saveLiveInput, emitLiveInputChange } from '../utils/db.js'
import { getAiModel } from '../utils/aiKey.js'

const keyFor = (market) => `sa_riskfree_${market}`
const STALE_AFTER_MS = 180 * 24 * 60 * 60 * 1000      // six months — say so loudly

let inflight = null
let lastError = null


/**
 * The stored rate — never calls the API.
 * @returns { rate, ratePct, asOf, ageDays, stale, note } — `rate` as a decimal
 * for the engines, `ratePct` for display. `rate` is null when nothing usable
 * exists, which is a valid state the caller must handle.
 */
export function getRiskFreeRate({ market = 'IN' } = {}) {
  return shape(loadLiveInput(keyFor(market)))
}

// The published yield from FRED (no AI, no key), fetched on its own when the
// stored one is missing or over a week old.
const FRED_EVERY_MS = 7 * 24 * 60 * 60 * 1000
const fredTried = new Set()
export async function autoRefreshRiskFree({ market = 'IN' } = {}) {
  const v = loadLiveInput(keyFor(market))
  if (v?.rate > 0 && v.source === 'fred' && Date.now() - (v.fetchedAt || 0) < FRED_EVERY_MS) return getRiskFreeRate({ market })
  if (fredTried.has(market)) return getRiskFreeRate({ market })      // once per session
  fredTried.add(market)
  try {
    const r = await fetch(`/api/riskfree?src=fred&market=${market}`)
    const j = await r.json().catch(() => null)
    if (r.ok && j?.rate > 0) { lastError = null; saveLiveInput(keyFor(market), j); emitLiveInputChange() }
  } catch {}
  return getRiskFreeRate({ market })
}

/** Explicit user-triggered refresh: FRED first, the AI lookup only if that fails. */
export async function refreshRiskFreeRate({ market = 'IN', userKey = null } = {}) {
  fredTried.delete(market)
  const v0 = loadLiveInput(keyFor(market))
  const fetched0 = v0?.fetchedAt
  await autoRefreshRiskFree({ market })
  const v = loadLiveInput(keyFor(market))
  if (v?.source === 'fred' && v.fetchedAt !== fetched0) return getRiskFreeRate({ market })
  if (v?.source === 'fred' && Date.now() - (v.fetchedAt || 0) < FRED_EVERY_MS) return getRiskFreeRate({ market })
  if (!userKey) { lastError = 'FRED unavailable and no Gemini key set'; emitLiveInputChange(); return getRiskFreeRate({ market }) }
  return fetchRate(market, userKey, true)
}

async function fetchRate(market, userKey, force) {
  // One fetch at a time — several components can ask on the same render.
  if (!inflight) {
    inflight = (async () => {
      try {
        // POST, not GET: the key must not travel in a cacheable URL.
        const r = await fetch('/api/riskfree', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ market, force, userKey, model: getAiModel() }),
        })
        const j = await r.json().catch(() => null)
        if (r.ok && j?.rate > 0) {
          lastError = null
          saveLiveInput(keyFor(market), { ...j, hadKey: true })
          return
        }
        // Carry the reason forward so the UI can say WHY.
        lastError = j?.detail || j?.error || `request failed (${r.status})`
      } catch (e) { lastError = e?.message || 'request failed' }
      emitLiveInputChange()
    })().finally(() => { inflight = null })
  }
  await inflight
  // A failed refresh falls back to whatever is stored, however old.
  return getRiskFreeRate({ market })
}

function shape(v) {
  if (!(v?.rate > 0)) {
    return { rate: null, ratePct: null, asOf: null, ageDays: null, stale: true,
             error: lastError,
             note: lastError
               ? `Risk-free rate unavailable: ${lastError}`
               : 'No risk-free rate available — fundamentals-based estimates need one.' }
  }
  const ageDays = v.fetchedAt ? Math.round((Date.now() - v.fetchedAt) / 86400000) : null
  const stale = ageDays != null && (Date.now() - v.fetchedAt) > STALE_AFTER_MS
  return {
    rate: v.rate / 100,
    ratePct: v.rate,
    asOf: v.asOf ?? null,
    name: v.name ?? null,
    ageDays, stale,
    note: stale
      ? `Risk-free rate is ${Math.round(ageDays / 30)} months old — refresh it for a current reading.`
      : null,
  }
}

export function clearRiskFreeCache() {
  try {
    for (const m of ['US', 'IN']) localStorage.removeItem(keyFor(m))
    localStorage.removeItem('sa_riskfree')   // legacy market-blind key
  } catch {}
  lastError = null
}

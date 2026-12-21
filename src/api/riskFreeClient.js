/**
 * src/api/riskFreeClient.js — the risk-free rate, cached across sessions and
 * synced across devices (db.js "liveInputs").
 *
 * Every fetch costs an AI call the user is paying for, so the API is hit in
 * only two ways:
 *   - autoFetchRiskFreeOnce(): ONE automatic try per device per market, ever —
 *     only when nothing is stored locally or arrived via sync. A failure is
 *     remembered across reloads, so it is never retried on its own.
 *   - refreshRiskFreeRate(): an explicit click.
 * A stored rate is reused however old; its age is shown and the user decides.
 *
 * Never substitutes a default. Where no rate is available the fundamentals-based
 * estimate simply doesn't render and says why — a made-up risk-free rate would
 * silently move every justified multiple in the app.
 */
import { loadLiveInput, saveLiveInput, emitLiveInputChange } from '../utils/db.js'
import { initialPullSettled } from '../sync/sync.js'
import { getAiModel } from '../utils/aiKey.js'

const keyFor = (market) => `sa_riskfree_${market}`
const triedKeyFor = (market) => `sa_riskfree_tried_${market}`
const STALE_AFTER_MS = 180 * 24 * 60 * 60 * 1000      // six months — say so loudly

let inflight = null
let lastError = null

const hasRate = (market) => loadLiveInput(keyFor(market))?.rate > 0
function wasTried(market) { try { return !!localStorage.getItem(triedKeyFor(market)) } catch { return false } }
function markTried(market) { try { localStorage.setItem(triedKeyFor(market), String(Date.now())) } catch {} }

/**
 * The stored rate — never calls the API.
 * @returns { rate, ratePct, asOf, ageDays, stale, note } — `rate` as a decimal
 * for the engines, `ratePct` for display. `rate` is null when nothing usable
 * exists, which is a valid state the caller must handle.
 */
export function getRiskFreeRate({ market = 'IN' } = {}) {
  return shape(loadLiveInput(keyFor(market)))
}

/** The single automatic try — waits for the first sync pull before deciding. */
export async function autoFetchRiskFreeOnce({ market = 'IN', userKey = null } = {}) {
  if (hasRate(market) || !userKey || wasTried(market)) return getRiskFreeRate({ market })
  await initialPullSettled()
  if (hasRate(market) || wasTried(market)) return getRiskFreeRate({ market })
  markTried(market)
  return fetchRate(market, userKey, false)
}

/** Explicit user-triggered refresh. */
export function refreshRiskFreeRate({ market = 'IN', userKey = null } = {}) {
  if (!userKey) { lastError = 'no Gemini key set'; emitLiveInputChange(); return getRiskFreeRate({ market }) }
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
    for (const m of ['US', 'IN']) { localStorage.removeItem(keyFor(m)); localStorage.removeItem(triedKeyFor(m)) }
    localStorage.removeItem('sa_riskfree')   // legacy market-blind key
  } catch {}
  lastError = null
}

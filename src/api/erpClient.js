/**
 * src/api/erpClient.js — the equity risk premium, cached across sessions and
 * synced across devices.
 *
 * Mirrors src/api/riskFreeClient.js exactly: one automatic try per device per
 * market (only when nothing is stored or synced, never retried on its own),
 * otherwise only an explicit refresh calls the API.
 *
 * Never substitutes a default. Where no live ERP is available, callers fall
 * back to the static ERP_BY_MARKET constant (requiredReturn.js) — that
 * remains a legitimate, disclosed fallback, this is just the live path
 * layered on top of it.
 */
import { loadLiveInput, saveLiveInput, emitLiveInputChange } from '../utils/db.js'
import { initialPullSettled } from '../sync/sync.js'
import { getAiModel } from '../utils/aiKey.js'

const keyFor = (market) => `sa_erp_${market}`
const triedKeyFor = (market) => `sa_erp_tried_${market}`
const STALE_AFTER_MS = 180 * 24 * 60 * 60 * 1000      // six months — say so loudly

let inflight = null
let lastError = null

const hasErp = (market) => loadLiveInput(keyFor(market))?.erp > 0
function wasTried(market) { try { return !!localStorage.getItem(triedKeyFor(market)) } catch { return false } }
function markTried(market) { try { localStorage.setItem(triedKeyFor(market), String(Date.now())) } catch {} }

/**
 * The stored ERP — never calls the API.
 * @returns { erp, erpPct, asOf, ageDays, stale, note } — `erp` as a decimal
 * for the engines, `erpPct` for display. `erp` is null when nothing usable
 * exists, which is a valid state the caller must handle (falling back to
 * ERP_BY_MARKET).
 */
export function getEquityRiskPremium({ market = 'IN' } = {}) {
  return shape(loadLiveInput(keyFor(market)))
}

/** The single automatic try — waits for the first sync pull before deciding. */
export async function autoFetchErpOnce({ market = 'IN', userKey = null } = {}) {
  if (hasErp(market) || !userKey || wasTried(market)) return getEquityRiskPremium({ market })
  await initialPullSettled()
  if (hasErp(market) || wasTried(market)) return getEquityRiskPremium({ market })
  markTried(market)
  return fetchErp(market, userKey, false)
}

/** Explicit user-triggered refresh. */
export function refreshEquityRiskPremium({ market = 'IN', userKey = null } = {}) {
  if (!userKey) { lastError = 'no Gemini key set'; emitLiveInputChange(); return getEquityRiskPremium({ market }) }
  return fetchErp(market, userKey, true)
}

async function fetchErp(market, userKey, force) {
  if (!inflight) {
    inflight = (async () => {
      try {
        const r = await fetch('/api/erp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ market, force, userKey, model: getAiModel() }),
        })
        const j = await r.json().catch(() => null)
        if (r.ok && j?.erp > 0) {
          lastError = null
          saveLiveInput(keyFor(market), { ...j, hadKey: true })
          return
        }
        lastError = j?.detail || j?.error || `request failed (${r.status})`
      } catch (e) { lastError = e?.message || 'request failed' }
      emitLiveInputChange()
    })().finally(() => { inflight = null })
  }
  await inflight
  return getEquityRiskPremium({ market })
}

function shape(v) {
  if (!(v?.erp > 0)) {
    return { erp: null, erpPct: null, asOf: null, ageDays: null, stale: true,
             error: lastError,
             note: lastError
               ? `Equity risk premium unavailable: ${lastError}`
               : 'No live equity risk premium available — using the default assumption.' }
  }
  const ageDays = v.fetchedAt ? Math.round((Date.now() - v.fetchedAt) / 86400000) : null
  const stale = ageDays != null && (Date.now() - v.fetchedAt) > STALE_AFTER_MS
  return {
    erp: v.erp / 100,
    erpPct: v.erp,
    asOf: v.asOf ?? null,
    name: v.name ?? null,
    ageDays, stale,
    note: stale
      ? `Equity risk premium is ${Math.round(ageDays / 30)} months old — refresh it for a current reading.`
      : null,
  }
}

export function clearErpCache() {
  try {
    for (const m of ['US', 'IN']) { localStorage.removeItem(keyFor(m)); localStorage.removeItem(triedKeyFor(m)) }
  } catch {}
  lastError = null
}

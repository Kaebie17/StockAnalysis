import { setLearnedRepo } from '../engine/sections.js'


/**
 * src/utils/db.js — IndexedDB with eviction policy
 *
 * Stores: financials (ephemeral, evictable), profiles, swapStates
 * Does NOT store: CSV data (lives in file system)
 *
 * Eviction: if total financial cache > 40MB, evict oldest-accessed entries
 * Never evict: profiles, swapStates (user-generated)
 */

const DB_NAME    = 'stockanalyzr'
const DB_VERSION = 13
const MAX_CACHE_BYTES = 40 * 1024 * 1024  // 40MB for financial cache

let db = null
let openPromise = null

function openDB() {
  if (db) return Promise.resolve(db)
  if (openPromise) return openPromise            // dedupe concurrent opens
  openPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = e => {
      const d = e.target.result
      if (!d.objectStoreNames.contains('financials')) {
        const s = d.createObjectStore('financials', { keyPath: 'key' })
        s.createIndex('lastAccessed', 'lastAccessed')
      }
      if (!d.objectStoreNames.contains('profiles')) {
        d.createObjectStore('profiles', { keyPath: 'name' })
      }
      if (!d.objectStoreNames.contains('swapStates')) {
        d.createObjectStore('swapStates', { keyPath: 'ticker' })
      }
      // folderHandle store for File System Access API
      if (!d.objectStoreNames.contains('fsHandles')) {
        d.createObjectStore('fsHandles', { keyPath: 'id' })
      }
      // AI verdict cache — one (latest) verdict per ticker, keyed by ticker
      if (!d.objectStoreNames.contains('aiVerdicts')) {
        d.createObjectStore('aiVerdicts', { keyPath: 'ticker' })
      }
      // Guidance + governance inputs (holdings paste, AR data) — one per ticker
      if (!d.objectStoreNames.contains('guidance')) {
        d.createObjectStore('guidance', { keyPath: 'ticker' })
      }
      // Positions — keyed by generated id, NOT by ticker: the same stock can be
      // bought more than once, and each lot carries its own price, date and
      // frozen snapshot. Collapsing to one row per ticker would average away
      // exactly the per-lot detail the whole "since you bought" comparison runs
      // on. Indexed by ticker (list a stock's lots) and by status (open vs sold).
      if (!d.objectStoreNames.contains('positions')) {
        const s = d.createObjectStore('positions', { keyPath: 'id' })
        s.createIndex('ticker', 'ticker')
        s.createIndex('status', 'status')
      }
      // Revisions — append-only log of every estimate change and every decision
      // NOT to change one. Dismissals and defers are rows too: that's what lets
      // a bar answer "is anything still open on this lever?" by querying the log
      // rather than by keeping a second copy of that state somewhere else.
      if (!d.objectStoreNames.contains('revisions')) {
        const s = d.createObjectStore('revisions', { keyPath: 'id' })
        s.createIndex('ticker', 'ticker')
        s.createIndex('positionId', 'positionId')
      }
      // Estimates — frozen, dated claims about where the price can go. Stored
      // rather than recomputed on demand precisely so they can turn out wrong:
      // a number that silently re-derives itself from today's inputs has no
      // track record and can never be corrected against what actually happened.
      if (!d.objectStoreNames.contains('estimates')) {
        const s = d.createObjectStore('estimates', { keyPath: 'id' })
        s.createIndex('ticker', 'ticker')
      }
      // Exit plans — keyed by TICKER, not by lot id. A stop/target alert is a
      // decision about the holding, not about whichever lot happened to be
      // lots[0] when it was set: binding it to a specific lot id meant a
      // routine partial sale (closing that exact lot) or backdating an
      // earlier purchase (which becomes the new lots[0]) silently orphaned
      // the alert — it just stopped being evaluated, with nothing to say so.
      if (!d.objectStoreNames.contains('exitPlans')) {
        d.createObjectStore('exitPlans', { keyPath: 'ticker' })
      }
      // Ticker → resolved-symbol cache (e.g. RELIANCE → RELIANCE.NS). No TTL:
      // a company's exchange suffix doesn't change, so this is resolved once
      // (one Yahoo search call) and reused forever, instead of every fresh
      // fetch re-asking Yahoo the same question.
      if (!d.objectStoreNames.contains('tickerResolutions')) {
        d.createObjectStore('tickerResolutions', { keyPath: 'raw' })
      }
      // Screener row-label -> field mappings the user has confirmed by hand,
      // for labels that matched no built-in alias ("Total Income" meaning
      // Revenue, say). Global, not per-ticker: a label's meaning is a
      // property of how a table is worded, not of which company it's from —
      // the same basis the built-in alias list itself already works on.
      // Keyed by `${tableType}:${normalizedLabel}` so a re-paste of the same
      // wording never asks again.
      if (!d.objectStoreNames.contains('aliasOverrides')) {
        d.createObjectStore('aliasOverrides', { keyPath: 'id' })
      }
      // Business-model peer classifications — keyed by SYMBOL, not by ticker
      // this browser happens to have fully analyzed. Supporting/enrichment
      // data for a discovered peer (explains and validates it), not how
      // peers get discovered — that's peerRelationships below, seeded by
      // src/api/peersClient.js's suggestPeers (AI-suggested peers directly).
      // See src/engine/peerCompatibility.js.
      if (!d.objectStoreNames.contains('classifications')) {
        d.createObjectStore('classifications', { keyPath: 'symbol' })
      }
      // Peer relationships — AI-discovered (or user-confirmed) links between
      // two companies, stored ONCE per pair, not duplicated per direction.
      // Confirming A as a peer of B writes ONE record; opening B later reads
      // the same record and already sees A — no re-discovery, no separate
      // classification of B required. See src/api/peersClient.js.
      if (!d.objectStoreNames.contains('peerRelationships')) {
        d.createObjectStore('peerRelationships', { keyPath: 'id' })
      }
      // Raw AI peer-suggestion output, per TARGET symbol — cached so
      // "Discover peers with AI" isn't a fresh paid call every time the
      // modal reopens with nothing confirmed. Fingerprinted the same way
      // classifications are: a fresh call is only needed once the
      // underlying business description actually changes.
      if (!d.objectStoreNames.contains('peerSuggestions')) {
        d.createObjectStore('peerSuggestions', { keyPath: 'symbol' })
      }
      // Section repository — where a filing line belongs (src/engine/sections.js),
      // learned since the built-in list: AI results and the user's own entries.
      // Shared by every company and synced.
      if (!d.objectStoreNames.contains('lineRepo')) {
        d.createObjectStore('lineRepo', { keyPath: 'id' })
      }
      // Last figures/targets the user acknowledged per ticker, for the
      // "figures changed since you last looked" notice. Local to the device.
      if (!d.objectStoreNames.contains('tickerSnapshots')) {
        d.createObjectStore('tickerSnapshots', { keyPath: 'ticker' })
      }
    }
    req.onsuccess = e => {
      db = e.target.result
      // Without this, a DB_VERSION bump (like 6→7 here) never lands for a user
      // who has the site open elsewhere — a background tab, or an installed
      // PWA window they didn't fully close. That other connection just sits on
      // the old version, and onblocked below fires and waits forever, since
      // nothing ever tells it to get out of the way. Every read/write in THIS
      // tab hangs right along with it (openDB()'s promise never resolves),
      // which is what made positions/cache/sync all look silently broken at
      // once. Closing here lets the other tab's upgrade proceed; it can reopen
      // (openDB() dedupes via `db`/`openPromise`) the next time it touches data.
      db.onversionchange = () => { db.close(); db = null }
      openPromise = null
      resolve(db)
    }
    req.onerror   = () => { openPromise = null; reject(req.error) }
    // Fires when THIS open request is the one being blocked by another tab's
    // older connection that hasn't closed. Left unhandled, req.onsuccess never
    // fires and openPromise (and every caller awaiting it) hangs indefinitely.
    req.onblocked = () => {
      console.warn('[db] open blocked by another tab on an older DB version — waiting for it to close')
    }
  })
  return openPromise
}

async function txGet(store, key) {
  const d = await openDB()
  return new Promise((resolve, reject) => {
    const req = d.transaction(store, 'readonly').objectStore(store).get(key)
    req.onsuccess = () => resolve(req.result ?? null)
    req.onerror   = () => reject(req.error)
  })
}

async function txPut(store, value) {
  const d = await openDB()
  return new Promise((resolve, reject) => {
    const req = d.transaction(store, 'readwrite').objectStore(store).put(value)
    req.onsuccess = () => resolve()
    req.onerror   = () => reject(req.error)
  })
}

async function txDelete(store, key) {
  const d = await openDB()
  return new Promise((resolve, reject) => {
    const req = d.transaction(store, 'readwrite').objectStore(store).delete(key)
    req.onsuccess = () => resolve()
    req.onerror   = () => reject(req.error)
  })
}

async function txGetAll(store) {
  const d = await openDB()
  return new Promise((resolve, reject) => {
    const req = d.transaction(store, 'readonly').objectStore(store).getAll()
    req.onsuccess = () => resolve(req.result ?? [])
    req.onerror   = () => reject(req.error)
  })
}

// ─── Financial cache (ephemeral) ──────────────────────────────────────────────

export const FINANCIALS_TTL = 3600 * 1000  // 1 hour

// Read-only: how old the cached record for a ticker is, in ms — or null if
// there isn't one. Lets a caller (the Positions panel, so held stocks refresh
// themselves instead of sitting on whatever snapshot was cached the day they
// were added) decide a cache hit is too old to trust, without the get()
// touching lastAccessed the way getCached() does.
export async function getCachedAge(ticker) {
  try {
    const rec = await txGet('financials', ticker.toUpperCase())
    return rec ? Date.now() - (rec.timestamp ?? 0) : null
  } catch { return null }
}

// lastAccessed is bumped on EVERY read (peer reads included) — it drives
// evictIfNeeded() only. It says nothing about what the user searched for; the
// landing page's "Try:" row is a separate list (recordSearch below).
export async function getCached(ticker) {
  // IMPORTANT: return null ONLY when the record genuinely doesn't exist. A read
  // FAILURE must throw — otherwise the caller can't tell "no cache" from "read
  // broke" and would re-fetch + overwrite good (e.g. Screener-merged) data.
  //
  // The get and the touch-write run in ONE readwrite transaction. Doing them
  // as two separate transactions (get, then a later put) let a concurrent
  // setCached() land in between: this function would re-save the record it
  // read BEFORE that write, clobbering the fresh data with a stale copy
  // stamped with a new lastAccessed. That surfaced as a manually-refreshed
  // price reverting on reload whenever something else (e.g. the Positions
  // panel) read the same ticker's cache while the price save was still in
  // flight. Always a readwrite transaction now (lastAccessed always needs
  // writing), but still one single transaction for the same reason.
  const d = await openDB()
  return new Promise((resolve, reject) => {
    const store = d.transaction('financials', 'readwrite').objectStore('financials')
    const req = store.get(ticker.toUpperCase())
    req.onsuccess = () => {
      const rec = req.result
      if (!rec) { resolve(null); return }
      try {
        store.put({ ...rec, lastAccessed: Date.now() })
      } catch {}
      resolve(rec.data)
    }
    req.onerror = () => reject(req.error)
  })
}

/**
 * A company is saved under its exchange symbol (SBICARD.NS) — what the Screener
 * bookmark opens — not under whatever was typed (SBICARD). Carries a bare-name
 * company's saved data over once: the financials record (the newer of the two
 * when both exist), and guidance, revisions, estimates, positions, the AI
 * verdict, exit plan, snapshot and swap state where the symbol has none. The
 * bare-name records are left in place, unused.
 */
export async function adoptTickerKey(bare, resolved) {
  bare = bare.toUpperCase(); resolved = resolved.toUpperCase()
  if (!bare || bare === resolved) return
  const flag = `sa_adopted_${bare}`
  try { if (localStorage.getItem(flag) === resolved) return } catch {}
  try {
    const b = await txGet('financials', bare), r = await txGet('financials', resolved)
    if (b && (!r || (b.timestamp ?? 0) > (r.timestamp ?? 0))) await txPut('financials', { ...b, key: resolved })
    for (const store of ['guidance', 'aiVerdicts', 'exitPlans', 'tickerSnapshots', 'swapStates']) {
      const rb = await txGet(store, bare).catch(() => null)
      if (rb && !(await txGet(store, resolved).catch(() => null))) await txPut(store, { ...rb, ticker: resolved })
    }
    for (const store of ['revisions', 'estimates', 'positions']) {
      const all = await txGetAll(store).catch(() => [])
      const hasOwn = all.some(x => String(x.ticker || '').toUpperCase() === resolved)
      if (hasOwn) continue
      for (const x of all) if (String(x.ticker || '').toUpperCase() === bare) await txPut(store, { ...x, ticker: resolved })
    }
    try { localStorage.setItem(flag, resolved) } catch {}
  } catch (e) { console.warn('[db] could not carry saved data over to', resolved, e) }
}

export async function setCached(ticker, data) {
  try {
    const serialized = JSON.stringify(data)
    const bytes      = new TextEncoder().encode(serialized).length

    await txPut('financials', {
      key:          ticker.toUpperCase(),
      data,
      timestamp:    Date.now(),
      lastAccessed: Date.now(),
      bytes
    })

    // Run eviction check asynchronously — don't block the caller
    evictIfNeeded().catch(() => {})
    sweepStalePriceHistory().catch(() => {})
  } catch { /* non-critical */ }
}

// Unlike a hand-pasted Screener statement (real, hard-to-reproduce work),
// daily OHLCV price history is a lossless, trivial re-fetch — so a ticker
// nobody has actually opened in a while doesn't need to keep paying rent on
// it in the cache. Strips ONLY priceHistory (the financials — income/
// balance/cashflow, customFields — are never touched) for any record whose
// lastAccessed is older than the threshold; AppContext.jsx's load() detects
// the resulting empty array on the next real visit and silently backfills
// it via refreshPriceHistory(), the same mechanism the header's own manual
// "refresh price history" button already uses.
const PRICE_HISTORY_STALE_MS = 45 * 24 * 60 * 60 * 1000   // 45 days unvisited
async function sweepStalePriceHistory() {
  try {
    const all = await txGetAll('financials')
    const now = Date.now()
    for (const rec of all) {
      const ph = rec?.data?.data?.priceHistory
      if (!ph?.length) continue
      if (now - (rec.lastAccessed || 0) < PRICE_HISTORY_STALE_MS) continue
      const trimmedInner = { ...rec.data.data, priceHistory: [] }
      const trimmedData = { ...rec.data, data: trimmedInner }
      const bytes = new TextEncoder().encode(JSON.stringify(trimmedData)).length
      // lastAccessed is deliberately NOT bumped — this is passive
      // maintenance, not a real visit; bumping it would make an untouched
      // ticker look recently used to the next sweep and this eviction
      // policy alike.
      await txPut('financials', { ...rec, data: trimmedData, bytes })
    }
  } catch { /* non-critical */ }
}

// Remove one ticker's cached data (used by "reset ticker").
export async function deleteCached(ticker) {
  try { await txDelete('financials', ticker.toUpperCase()) } catch { /* non-critical */ }
}

// The "Try:" row on the landing page: ONLY tickers typed into (or picked
// from) the search box. Kept in its own small list rather than derived from the
// financials cache, because that cache also fills with peers, holdings and
// warmed tickers the user never searched for.
const SEARCH_KEY = 'stockanalyzr.searches'
export function recordSearch(ticker) {
  const t = String(ticker || '').trim().toUpperCase()
  if (!t) return
  try {
    const list = JSON.parse(localStorage.getItem(SEARCH_KEY) || '[]').filter(x => x !== t)
    localStorage.setItem(SEARCH_KEY, JSON.stringify([t, ...list].slice(0, 20)))
  } catch { /* non-critical */ }
}

export async function listRecentTickers(limit = 8) {
  try {
    const list = JSON.parse(localStorage.getItem(SEARCH_KEY) || '[]')
    return Array.isArray(list) ? list.slice(0, limit) : []
  } catch { return [] }
}

// Every ticker this browser has ever analyzed, reduced to just what
// peersClient.js's own-cache sector scan needs (symbol/name/sector/
// industry) — not the full cached payload (price history, statements,
// etc.), which a symbol-matching pass has no use for. A real fallback for
// peer discovery's real coverage gaps: a stock the user has personally
// analyzed gets a chance to surface as a peer even when it's on an
// exchange (BSE-only) or in a sector NSE's own index CSVs and Yahoo's
// recommendation engine wouldn't produce it from.
export async function listCachedTickers() {
  try {
    const all = await txGetAll('financials')
    return all.map(rec => ({
      symbol: rec.key,
      name: rec.data?.data?.name || rec.key,
      meta: rec.data?.data?.meta || null,
      sectorType: rec.data?.sectorType || null,
    }))
  } catch { return [] }
}

// ── Ticker resolution cache (bare symbol → real Yahoo symbol) ─────────────────
// No TTL: an exchange listing's suffix is effectively permanent, so this is
// resolved once and trusted from then on.
export async function getResolvedTicker(raw) {
  try {
    const rec = await txGet('tickerResolutions', String(raw || '').trim().toUpperCase())
    return rec?.resolved ?? null
  } catch { return null }
}
export async function saveResolvedTicker(raw, resolved) {
  const r = String(raw || '').trim().toUpperCase()
  if (!r || !resolved) return
  try { await txPut('tickerResolutions', { raw: r, resolved, updatedAt: Date.now() }) } catch { /* non-critical */ }
}

// ── Old label mappings (aliasOverrides) — read once by migrateAliasOverrides
// below and folded into the section repository; nothing writes them any more.

// ── AI verdict cache ─────────────────────────────────────────────────────────
// Keyed by ticker (latest only). Returns the whole record { ticker, fp, text,
// savedAt } whatever its fp — the caller compares fp itself and shows an older
// verdict as outdated rather than hiding it (the summary includes the live
// price, so an exact-fp match rarely survives a reload).
export async function getAiVerdict(ticker) {
  try { return (await txGet('aiVerdicts', ticker.toUpperCase())) || null } catch { return null }
}
export async function setAiVerdict(ticker, fp, text) {
  const rec = { ticker: ticker.toUpperCase(), fp, text, savedAt: Date.now() }
  try { await txPut('aiVerdicts', rec) } catch {}
  // Sync the verdict so the same tokens aren't re-spent on another device.
  import('../sync/sync.js').then(m => m.queuePush(`aiVerdicts:${rec.ticker}`, rec)).catch(() => {})
}
export async function deleteAiVerdict(ticker) {
  try { await txDelete('aiVerdicts', ticker.toUpperCase()) } catch {}
}

// Wipe ALL cached financials (used by "reset whole app").
export async function clearAllCached() {
  try {
    const d = await openDB()
    await new Promise((resolve, reject) => {
      const req = d.transaction('financials', 'readwrite').objectStore('financials').clear()
      req.onsuccess = () => resolve()
      req.onerror   = () => reject(req.error)
    })
  } catch { /* non-critical */ }
}

async function evictIfNeeded() {
  try {
    const all   = await txGetAll('financials')
    const total = all.reduce((s, r) => s + (r.bytes || 0), 0)
    if (total <= MAX_CACHE_BYTES) return

    // Evict oldest-accessed entries until under limit
    const sorted = [...all].sort((a, b) => (a.lastAccessed || 0) - (b.lastAccessed || 0))
    let remaining = total
    for (const rec of sorted) {
      if (remaining <= MAX_CACHE_BYTES * 0.8) break  // evict to 80% capacity
      await txDelete('financials', rec.key)
      remaining -= (rec.bytes || 0)
    }
  } catch { /* non-critical */ }
}

// ─── Scoring profiles ─────────────────────────────────────────────────────────

export async function saveProfile(name, config) {
  await txPut('profiles', { name, config, updatedAt: Date.now() })
}

export async function loadProfile(name) {
  const rec = await txGet('profiles', name)
  return rec?.config ?? null
}

export async function listProfiles() {
  const all = await txGetAll('profiles')
  return all.map(r => ({ name: r.name, updatedAt: r.updatedAt }))
}

export async function deleteProfile(name) {
  await txDelete('profiles', name)
}

export async function saveGuidance(ticker, payload) {
  await txPut('guidance', { ticker: ticker.toUpperCase(), ...payload, updatedAt: Date.now() })
}

export async function loadGuidance(ticker) {
  const rec = await txGet('guidance', ticker.toUpperCase())
  return rec || null
}

export async function clearGuidance(ticker) {
  await txDelete('guidance', ticker.toUpperCase())
}

// ─── Positions (stocks the user actually owns) ───────────────────────────────
// A sale CLOSES a position, it never deletes one: a sold holding is precisely
// the record that says whether the call was right, so it's the last thing to
// throw away. `snapshot` freezes what the app believed at purchase — estimate,
// quality, market-implied growth — because none of it is reconstructible later
// (the financials move on, and re-deriving the past with today's data would be
// a fiction). `snapshot.isLate` marks a position added well after the buy date,
// so any "since you bought" comparison built on it can say so plainly instead
// of implying it captured conditions that were never actually observed.

const newId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`

export async function savePosition(position) {
  const now = Date.now()
  const rec = {
    status: 'open',
    ...position,
    id:     position.id || newId(),
    ticker: String(position.ticker || '').toUpperCase(),
    createdAt: position.createdAt || now,
    updatedAt: now,
  }
  await txPut('positions', rec)
  return rec
}

export async function listPositions({ ticker, status } = {}) {
  let recs = await txGetAll('positions')
  if (ticker) {
    const t = String(ticker).toUpperCase()
    recs = recs.filter(r => r.ticker === t)
  }
  if (status) recs = recs.filter(r => r.status === status)
  return recs.sort((a, b) => (b.buyDate || 0) - (a.buyDate || 0))
}

export async function getPosition(id) {
  return (await txGet('positions', id)) || null
}

// Selling is an update, not a delete — see the note above.
export async function closePosition(id, { sellPrice, sellDate, sharesSold } = {}) {
  const rec = await txGet('positions', id)
  if (!rec) return null
  const updated = {
    ...rec,
    status: 'closed',
    sellPrice: sellPrice ?? null,
    sellDate:  sellDate  ?? Date.now(),
    sharesSold: sharesSold ?? rec.shares,
    updatedAt: Date.now(),
  }
  await txPut('positions', updated)
  return updated
}

// Only for a mis-entry the user wants gone. Closing is the normal path.
export async function deletePosition(id) {
  await txDelete('positions', id)
}

// ─── Exit plans (stop/target alerts, per TICKER) ─────────────────────────────

export async function saveExitPlanForTicker(ticker, plan) {
  const t = String(ticker || '').toUpperCase()
  if (!t) return null
  const existing = await txGet('exitPlans', t)
  const rec = { ...(existing || {}), ...plan, ticker: t, updatedAt: Date.now() }
  await txPut('exitPlans', rec)
  return rec
}

export async function loadExitPlanForTicker(ticker) {
  return (await txGet('exitPlans', String(ticker || '').toUpperCase())) || null
}

// ─── Business-model peer classifications (central, per-SYMBOL) ───────────────
// One record per company, reused as a peer-discovery/eligibility signal by
// every ticker's peer review — see src/engine/peerCompatibility.js and
// src/api/peersClient.js. `source: 'user'` records are never silently
// overwritten by a routine AI refresh (src/api/businessProfileClient.js
// enforces this); the caller is responsible for building the record with the
// right `source`/`userEdited`/`fingerprint` before calling saveClassification.

export async function getClassification(symbol) {
  try { return (await txGet('classifications', String(symbol || '').toUpperCase())) || null }
  catch { return null }
}

export async function listClassifications() {
  try { return await txGetAll('classifications') } catch { return [] }
}

export async function saveClassification(rec) {
  if (!rec?.symbol) return null
  const withTs = { ...rec, symbol: String(rec.symbol).toUpperCase(), updatedAt: Date.now() }
  await txPut('classifications', withTs)
  // Sync so a classification done on one device is reused on another,
  // rather than re-spending an AI call (or re-typing a manual correction)
  // per device — same reasoning/pattern as setAiVerdict's sync above.
  import('../sync/sync.js').then(m => m.queuePush(`classifications:${withTs.symbol}`, withTs)).catch(() => {})
  return withTs
}

// ─── Peer relationships (bidirectional, one record per pair) ─────────────────
// `id` is the two symbols sorted and joined, so A-peer-of-B and B-peer-of-A
// are the SAME record, not two copies that can drift out of sync. Confirming
// a peer on either side is a single write; reading either side's peers is a
// filter over the same table, not a separate lookup.

function pairId(a, b) {
  return [String(a || '').toUpperCase(), String(b || '').toUpperCase()].sort().join('|')
}

export async function listPeerRelationships() {
  try { return await txGetAll('peerRelationships') } catch { return [] }
}

// Every relationship touching this symbol, with `peerSymbol`/`peerName`
// naming the OTHER side — callers don't need to know which of
// symbolA/symbolB they are.
export async function listPeerRelationshipsFor(symbol) {
  const sym = String(symbol || '').toUpperCase()
  const all = await listPeerRelationships()
  return all
    .filter(r => r.symbolA === sym || r.symbolB === sym)
    .map(r => ({
      ...r,
      peerSymbol: r.symbolA === sym ? r.symbolB : r.symbolA,
      peerName: r.symbolA === sym ? r.nameB : r.nameA,
    }))
}

export async function savePeerRelationship(symbolA, nameA, symbolB, nameB, fields) {
  const a = String(symbolA || '').toUpperCase()
  const b = String(symbolB || '').toUpperCase()
  if (!a || !b || a === b) return null
  // Sort symbol+name together so symbolA/nameA and symbolB/nameB always
  // refer to the same company, regardless of which side called this.
  const [[x, xName], [y, yName]] = [[a, nameA || a], [b, nameB || b]].sort((p, q) => p[0].localeCompare(q[0]))
  const id = pairId(a, b)
  const rec = { id, symbolA: x, nameA: xName, symbolB: y, nameB: yName, ...fields, updatedAt: Date.now() }
  await txPut('peerRelationships', rec)
  import('../sync/sync.js').then(m => m.queuePush(`peerRelationships:${id}`, rec)).catch(() => {})
  return rec
}

// ─── Peer suggestions (raw AI output cache, per target symbol) ───────────────

export async function getPeerSuggestions(symbol) {
  try { return (await txGet('peerSuggestions', String(symbol || '').toUpperCase())) || null }
  catch { return null }
}

export async function savePeerSuggestions(rec) {
  if (!rec?.symbol) return null
  const withTs = { ...rec, symbol: String(rec.symbol).toUpperCase(), updatedAt: Date.now() }
  await txPut('peerSuggestions', withTs)
  import('../sync/sync.js').then(m => m.queuePush(`peerSuggestions:${withTs.symbol}`, withTs)).catch(() => {})
  return withTs
}

// ─── Revision log (append-only) ──────────────────────────────────────────────
// Every estimate change AND every deliberate decision not to change one. A
// dismissal is as much a fact worth keeping as a revision: it's the difference
// between "nobody looked at this" and "someone looked and judged it immaterial",
// and only the log can tell those apart. Never updated in place, never deleted.

export async function appendRevision(entry) {
  const rec = {
    ...entry,
    id:     entry.id || newId(),
    ticker: String(entry.ticker || '').toUpperCase(),
    createdAt: entry.createdAt || Date.now(),
  }
  await txPut('revisions', rec)
  return rec
}

/**
 * Data-quality resolutions — what the user decided about a flagged year.
 *
 * Keyed by (ticker, year, kind), because a year flagged for a margin spike and
 * the same year previously resolved for a revenue step are different problems;
 * matching on year alone would offer one as a fix for the other.
 *
 * These persist across data refreshes. A fact about a past year — "FY24 included
 * an 800 Cr land sale" — stays true when FY27 arrives, and the app cannot
 * re-derive it. The flag itself is re-detected from scratch on every paste; the
 * resolution returns as a suggestion rather than reapplying itself, so a
 * restated year doesn't silently keep an adjustment that no longer fits.
 */
export async function saveDataResolution(entry) {
  const rec = {
    ...entry,
    id: `${String(entry.ticker || '').toUpperCase()}:${entry.year}:${entry.kind}`,
    ticker: String(entry.ticker || '').toUpperCase(),
    updatedAt: Date.now(),
  }
  await txPut('revisions', { ...rec, lever: 'data-quality', disposition: entry.disposition })
  return rec
}

export async function listDataResolutions(ticker) {
  const rows = await listRevisions({ ticker })
  return rows.filter(r => r.lever === 'data-quality')
}

export async function listRevisions({ ticker, positionId } = {}) {
  let recs = await txGetAll('revisions')
  if (ticker) {
    const t = String(ticker).toUpperCase()
    recs = recs.filter(r => r.ticker === t)
  }
  if (positionId) recs = recs.filter(r => r.positionId === positionId)
  return recs.sort((a, b) => b.createdAt - a.createdAt)   // newest first
}

/**
 * Which levers still have an unresolved item hanging over them. A bar shows
 * "under review" while its lever appears here, and clears only once EVERY open
 * item on it has a disposition — dismissing one of two doesn't clear the bar.
 * Derived from the log rather than stored separately, so the two can't drift.
 */
export async function openLevers(ticker) {
  const recs = await listRevisions({ ticker })
  const open = new Set()
  for (const r of recs) {
    if (r.disposition === 'deferred' || r.disposition == null) {
      if (r.lever) open.add(r.lever)
    }
  }
  return [...open]
}

// ─── Estimates (frozen, dated claims) ────────────────────────────────────────
// A new estimate SUPERSEDES the previous one rather than replacing it: the old
// row stays, marked superseded, so the history of what was believed and when
// survives. Overwriting would leave only the current opinion, which is exactly
// the state that made fair value uncheckable in the first place.

export async function saveEstimate(ticker, estimate, meta = {}) {
  const t = String(ticker || '').toUpperCase()
  if (!t || !estimate) return null

  // Retire whatever was current for this ticker.
  const existing = (await txGetAll('estimates')).filter(e => e.ticker === t && e.current)
  for (const old of existing) {
    await txPut('estimates', { ...old, current: false, supersededAt: Date.now() })
  }

  const rec = {
    id: newId(),
    ticker: t,
    current: true,
    ...meta,                 // e.g. { trigger: 'quarterly' | 'revision' | 'initial' }
    estimate,
    createdAt: estimate.createdAt || Date.now(),
  }
  await txPut('estimates', rec)
  return rec
}

export async function currentEstimate(ticker) {
  const t = String(ticker || '').toUpperCase()
  const all = await txGetAll('estimates')
  return all.find(e => e.ticker === t && e.current) || null
}

export async function listEstimates(ticker) {
  const t = String(ticker || '').toUpperCase()
  return (await txGetAll('estimates'))
    .filter(e => e.ticker === t)
    .sort((a, b) => b.createdAt - a.createdAt)
}

// ─── Backup: export / import all user data ────────────────────────────────────
// A backup/restore pair (not a sync mechanism). Exports every user-data store to
// a JSON object; imports merge records back (put overwrites by key, so a restore
// never wipes stores it doesn't mention). fsHandles is skipped (not serializable).

const BACKUP_STORES = ['financials', 'guidance', 'swapStates', 'aiVerdicts', 'profiles',
                       'positions', 'revisions', 'estimates', 'exitPlans', 'classifications', 'peerRelationships', 'peerSuggestions', 'lineRepo']

export async function exportAllData() {
  const stores = {}
  for (const name of BACKUP_STORES) {
    try { stores[name] = await txGetAll(name) } catch { stores[name] = [] }
  }
  return { app: 'stockanalyzr', version: DB_VERSION, exportedAt: new Date().toISOString(), stores }
}

export async function importAllData(backup) {
  if (!backup || backup.app !== 'stockanalyzr' || !backup.stores) {
    throw new Error('Not a valid StockAnalyzr backup file.')
  }
  let restored = 0
  for (const name of BACKUP_STORES) {
    const records = backup.stores[name]
    if (!Array.isArray(records)) continue
    for (const rec of records) {
      try { await txPut(name, rec); restored++ } catch { /* skip bad record */ }
    }
  }
  return { restored }
}

// ─── Sync helpers ─────────────────────────────────────────────────────────────
// Sync EVERYTHING that cost the user effort or tokens: merged financials (holds
// pasted Screener history), guidance/AR docs, swaps, profiles, AI verdicts. Only
// a pure re-fetchable Yahoo pull would be safe to skip — but since `financials`
// merges Yahoo + Screener into one record, we sync it whole (re-fetching would
// drop the pasted data). Each record maps to a sync key "<store>:<naturalKey>".
export const SYNC_STORES = {
  financials: 'key',        // merged Yahoo+Screener snapshot (keyPath is 'key')
  guidance:   'ticker',
  swapStates: 'ticker',
  aiVerdicts: 'ticker',
  profiles:   'name',
  positions:  'id',         // one row per LOT, not per ticker
  revisions:  'id',         // append-only; last-write-wins is safe (rows are immutable)
  estimates:  'id',         // superseded rows are kept, so these are immutable too
  exitPlans:  'ticker',
  classifications: 'symbol',   // every classification always syncs, AI or user — no filter,
                                // that's the whole point of the shared, growing store
  peerRelationships: 'id',
  peerSuggestions: 'symbol',
  lineRepo: 'id',
}

export async function exportSyncableRecords() {
  const out = []
  for (const [store, keyPath] of Object.entries(SYNC_STORES)) {
    let recs = []
    try { recs = await txGetAll(store) } catch { recs = [] }
    for (const rec of recs) {
      const nk = rec?.[keyPath]
      if (nk == null) continue
      // financials: only sync records holding pasted effort (merged). Pure Yahoo
      // is re-fetchable. Record shape is { key, data: { data: <normalized>, ... } },
      // so the source flag is at rec.data.data.source.
      //
      // Checks `source === 'merged'` (not just `deepSource === 'screener'`):
      // normalize.js sets both together for an automatic Screener/SEC merge at
      // initial fetch, but MERGE_PASTED — the manual "Add History" paste path —
      // only ever set `source`, never `deepSource`. Checking `deepSource` alone
      // meant every ticker built up by pasting history was silently excluded
      // from sync, no matter how much real work went into it. `source` is the
      // one field both paths have always set correctly.
      if (store === 'financials' && rec?.data?.data?.source !== 'merged') continue
      out.push({ key: `${store}:${nk}`, value: rec })
    }
  }
  for (const lsKey of LIVE_INPUT_KEYS) {
    const rec = loadLiveInput(lsKey)
    if (rec?.fetchedAt) out.push({ key: `liveInputs:${lsKey}`, value: { ...rec, lsKey } })
  }
  return out
}

// ─── Live market inputs (risk-free rate, ERP) ─────────────────────────────────
// Kept in localStorage by riskFreeClient/erpClient, synced as pseudo-store
// "liveInputs" so a value fetched on one device saves the others an AI call.
const LIVE_INPUT_KEYS = ['sa_riskfree_IN', 'sa_riskfree_US', 'sa_erp_IN', 'sa_erp_US']
const liveInputListeners = new Set()

export function onLiveInputChange(fn) { liveInputListeners.add(fn); return () => liveInputListeners.delete(fn) }
export function emitLiveInputChange() { for (const fn of liveInputListeners) fn() }

export function loadLiveInput(lsKey) {
  try { return JSON.parse(localStorage.getItem(lsKey) || 'null') } catch { return null }
}
export function saveLiveInput(lsKey, rec, { push = true } = {}) {
  try { localStorage.setItem(lsKey, JSON.stringify(rec)) } catch {}
  emitLiveInputChange()
  if (push) import('../sync/sync.js').then(m => m.queuePush(`liveInputs:${lsKey}`, { ...rec, lsKey })).catch(() => {})
}

// Pulled value wins only if it was fetched more recently than the local one.
function putLiveInputRecord(record) {
  const { lsKey, ...rec } = record
  if (!LIVE_INPUT_KEYS.includes(lsKey) || !rec.fetchedAt) return
  if ((loadLiveInput(lsKey)?.fetchedAt ?? 0) >= rec.fetchedAt) return
  saveLiveInput(lsKey, rec, { push: false })
}

// Which field on each store's own records carries its local last-modified
// time — compared against the pulled row's `updated_at` so a pull can never
// clobber a local edit that's newer than what's on the server. revisions/
// estimates are append-only (rows are never updated in place, only superseded
// by a new row), so last-write-wins is safe there without a comparison.
const LOCAL_TS_FIELD = {
  financials: 'timestamp',
  guidance:   'updatedAt',
  swapStates: 'updatedAt',
  aiVerdicts: 'savedAt',
  profiles:   'updatedAt',
  positions:  'updatedAt',
  revisions:  null,
  estimates:  null,
  exitPlans:  'updatedAt',
  classifications: 'updatedAt',
  peerRelationships: 'updatedAt',
  peerSuggestions: 'updatedAt',
  lineRepo: 'updatedAt',
}

export async function putSyncableRecord(store, record, remoteUpdatedAt) {
  if (store === 'liveInputs' && record) return putLiveInputRecord(record)
  if (!SYNC_STORES[store] || !record) return
  const tsField = LOCAL_TS_FIELD[store]
  if (tsField && remoteUpdatedAt != null) {
    const key = record[SYNC_STORES[store]]
    const existing = key != null ? await txGet(store, key) : null
    const localTs = existing?.[tsField] ?? 0
    const remoteTs = new Date(remoteUpdatedAt).getTime()
    // Local is the same age or newer — a debounced push for this exact edit
    // may still be in flight. Keep the local copy; the push, once it lands,
    // becomes the new server value and this comparison is moot next pull.
    if (existing && remoteTs <= localTs) return
  }
  await txPut(store, record)
  if (store === 'lineRepo') await loadLineRepo()
}

// A tombstone pull: delete the local record a remote device removed, rather
// than silently discarding the delete signal (which is what happened when a
// delete pushed `null` and putSyncableRecord's `!record` guard ate it).
export async function deleteSyncableRecord(store, key) {
  if (!SYNC_STORES[store] || key == null) return
  await txDelete(store, key)
  if (store === 'lineRepo') await loadLineRepo()
}

// ─── Section repository (src/engine/sections.js) ─────────────────────────────
// Kept in IndexedDB, mirrored into sections.js so computeAll can read it
// synchronously. Every change reaches the open ticker via onRepoChange.
export async function loadLineRepo() {
  try { setLearnedRepo(await txGetAll('lineRepo')) } catch { /* keep what's loaded */ }
}

export async function saveRepoEntries(entries) {
  const now = Date.now()
  const { queuePush } = await import('../sync/sync.js')
  for (const e of entries) {
    const rec = { ...e, id: e.id || `${e.table}:${e.normalizedLabel}`, updatedAt: now }
    try { await txPut('lineRepo', rec) } catch { continue }
    queuePush(`lineRepo:${rec.id}`, rec)
  }
  await loadLineRepo()
}

export async function deleteRepoEntry(id) {
  try { await txDelete('lineRepo', id) } catch { return }
  const { queuePush } = await import('../sync/sync.js')
  queuePush(`lineRepo:${id}`, { __deleted: true, id })
  await loadLineRepo()
}

// The old per-label mappings (aliasOverrides) become accepted repository
// entries, once — each is a line that IS the item it was mapped to.
export async function migrateAliasOverrides() {
  try {
    if (localStorage.getItem('sa_alias_migrated')) return
    const old = await txGetAll('aliasOverrides')
    const t = tt => (tt === 'quarterly' ? 'income' : tt)
    const entries = old.filter(o => o.field).map(o => ({
      id: `${t(o.tableType)}:${o.normalizedLabel}`, table: t(o.tableType), normalizedLabel: o.normalizedLabel,
      rawLabel: o.rawLabel, section: o.field, role: 'total', sign: 1, origin: 'user', status: 'accepted',
      reason: 'Your earlier mapping', fromTicker: null,
    }))
    if (entries.length) await saveRepoEntries(entries)
    localStorage.setItem('sa_alias_migrated', '1')
  } catch { /* retried next start */ }
}

export async function getTickerSnapshot(ticker) {
  try { return (await txGet('tickerSnapshots', String(ticker).toUpperCase())) || null } catch { return null }
}
export async function saveTickerSnapshot(ticker, snap) {
  try { await txPut('tickerSnapshots', { ...snap, ticker: String(ticker).toUpperCase(), savedAt: Date.now() }) } catch { /* non-critical */ }
}


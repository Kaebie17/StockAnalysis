// BYOK Gemini key. Two storage modes:
//   remember = true  → localStorage  (persists after the browser closes)
//   remember = false → sessionStorage (wiped when the tab/browser closes)
// Any key typed into a browser is readable by page JS, so users should cap their
// key's usage in Google AI Studio regardless of where it's stored.
const K = 'sa_gemini_key'

export function getAiKey() {
  try { return localStorage.getItem(K) || sessionStorage.getItem(K) || '' } catch { return '' }
}

export function setAiKey(v, remember = true) {
  try {
    if (!v || !v.trim()) { localStorage.removeItem(K); sessionStorage.removeItem(K); return }
    const val = v.trim()
    if (remember) { localStorage.setItem(K, val); sessionStorage.removeItem(K) }
    else { sessionStorage.setItem(K, val); localStorage.removeItem(K) }
  } catch {}
}

export function clearAiKey() {
  try { localStorage.removeItem(K); sessionStorage.removeItem(K) } catch {}
}

export function isKeyRemembered() {
  try { return !!localStorage.getItem(K) } catch { return false }
}

// Gemini model used by every AI call (verdict, rate, ERP, peers, classification).
const M = 'sa_gemini_model'
export const DEFAULT_AI_MODEL = 'gemini-3.8-flash'
// Shut down by Google (2.5 Flash/Pro on 1 Dec 2026, 2.0 on 1 Jun 2026): a
// saved one of these is ignored for the current default.
const RETIRED = /^gemini-(2\.0-|2\.5-flash$|2\.5-pro$|1\.)/

export function getAiModel() {
  try {
    const m = localStorage.getItem(M)
    return m && !RETIRED.test(m) ? m : DEFAULT_AI_MODEL
  } catch { return DEFAULT_AI_MODEL }
}
export function setAiModel(v) {
  try { v && v.trim() ? localStorage.setItem(M, v.trim()) : localStorage.removeItem(M) } catch {}
}

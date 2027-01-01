import React, { useEffect, useState } from 'react'
import { useApp } from '../../store/AppContext.jsx'
import { buildBlockSummary } from '../../engine/buildBlockSummary.js'
import { useEstimate } from '../../store/useEstimate.js'
import { expectationInsight } from '../../engine/valuation.js'
import { getAiKey, setAiKey, clearAiKey, isKeyRemembered, getAiModel, setAiModel } from '../../utils/aiKey.js'
import { getAiVerdict, setAiVerdict } from '../../utils/db.js'

// Map raw API/Gemini errors to something a user can act on (never fail silently).
function friendlyAiError(err, raw) {
  const e = String(err || '').toLowerCase()
  const detail = String(raw?.error?.message || '').toLowerCase()
  const both = e + ' ' + detail
  if (both.includes('400') || both.includes('api key not valid') || both.includes('invalid'))
    return 'Your Gemini API key looks invalid — check that you pasted it correctly.'
  if (both.includes('401') || both.includes('403') || both.includes('permission') || both.includes('unauthor'))
    return 'Your API key was rejected (unauthorised). It may be revoked or restricted.'
  if (both.includes('429') || both.includes('quota') || both.includes('rate'))
    return 'Rate limit or quota exceeded on your Gemini key — wait a bit, or check your usage limit.'
  if (both.includes('500') || both.includes('503') || both.includes('unavailable'))
    return "Google's AI service is temporarily unavailable. Try again shortly."
  if (both.includes('failed to fetch') || both.includes('network'))
    return 'Network error — check your connection.'
  return err ? `Error: ${err}` : 'Unknown error from the AI service.'
}

function hashStr(str) { let h = 0; for (let i = 0; i < str.length; i++) { h = (h * 31 + str.charCodeAt(i)) | 0 } return h.toString(36) }

// Suggestions only — any model ID from Google AI Studio can be typed in.
const MODEL_SUGGESTIONS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']

export default function AIVerdict() {
  const { state } = useApp()
  const { valuation, marketExpectation, ratioResult } = state || {}
  const [saved, setSaved] = useState(null)        // last verdict for this ticker: { ticker, fp, text, savedAt }
  const [loading, setLoad] = useState(false)
  const [failed, setFailed] = useState(false)
  const [errMsg, setErrMsg] = useState('')
  const [keyVal, setKeyVal] = useState(() => getAiKey())
  const hasKey = !!keyVal
  const [editKey, setEditKey] = useState(false)
  const [keyInput, setKeyInput] = useState('')
  const [remember, setRemember] = useState(() => !getAiKey() || isKeyRemembered())
  const [showKey, setShowKey] = useState(false)
  const [modelVal, setModelVal] = useState(() => getAiModel())
  const [modelInput, setModelInput] = useState(modelVal)

  // The estimates and consensus are part of the payload, so the fingerprint
  // covers them too: any change to the summary marks a saved verdict outdated.
  const { estimate, justified, sanity } = useEstimate(state)
  const summary = valuation
    ? buildBlockSummary(state, {
        estimate, justified, sanity,
        analystTarget: state.analystTarget || null,
      })
    : null
  const fp = summary ? hashStr(JSON.stringify(summary)) : ''
  const ticker = state?.ticker ? state.ticker.toUpperCase() : null

  // Read-only — never calls the API. Re-reads on fp change too, which also
  // picks up a verdict that just arrived via sync.
  useEffect(() => {
    if (!ticker) return
    let cancelled = false
    getAiVerdict(ticker).then(rec => { if (!cancelled) setSaved(rec) })
    return () => { cancelled = true }
  }, [ticker, fp])

  if (!valuation) return null

  // Always the last saved verdict; flagged when the figures have moved since.
  const current = saved && saved.ticker === ticker ? saved : null
  const outdated = !!current && current.fp !== fp

  const openSettings = () => { setModelInput(modelVal); setKeyInput(''); setEditKey(true) }
  // Saving settings never calls the API. A blank key field keeps the current key.
  const saveSettings = () => {
    const cleaned = keyInput.trim()
    if (cleaned) {
      setKeyVal(cleaned)              // in-memory: used for requests this session
      setAiKey(cleaned, remember)     // best-effort persistence (may fail in private/in-app browsers)
    }
    setAiModel(modelInput)
    setModelVal(getAiModel())
    setEditKey(false); setKeyInput('')
  }
  const removeKey = () => { clearAiKey(); setKeyVal(''); setEditKey(false) }

  // The one place that actually spends tokens — always a direct response to
  // a click, never called from an effect.
  const generate = async () => {
    if (!ticker || !summary || !hasKey) return
    setLoad(true); setFailed(false); setErrMsg('')
    try {
      const r = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary, userKey: keyVal, model: modelVal }),
      })
      const d = await r.json()
      if (d?.text) {
        setSaved({ ticker, fp, text: d.text, savedAt: Date.now() })
        setAiVerdict(ticker, fp, d.text)   // persist latest-per-ticker
      } else {
        setFailed(true)
        // Google's own reason when the server passes it on — guessing from the
        // status alone called every 400 an invalid key.
        setErrMsg(d?.detail ? `Gemini error (${d.error}): ${d.detail}` : friendlyAiError(d?.error, d?.raw))
      }
    } catch (e) {
      setFailed(true); setErrMsg(friendlyAiError(String(e?.message || e)))
    } finally {
      setLoad(false)
    }
  }

  const SettingsLink = (
    <button onClick={openSettings} className="text-[10px] text-slate-500 hover:text-slate-300">⚙ AI settings</button>
  )

  // Key + model settings (shown when no key, or when opened via ⚙ AI settings).
  const KeyBox = (
    <div className="mt-2 text-xs bg-navy-800/50 rounded-lg p-3 space-y-2">
      <div className="text-slate-300">{hasKey ? 'AI settings' : 'Enable AI analysis with your own Gemini API key'}</div>
      <form onSubmit={e => { e.preventDefault(); saveSettings() }} className="flex flex-col sm:flex-row gap-2">
        <input value={modelInput} onChange={e => setModelInput(e.target.value)} list="ai-model-suggestions"
          autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off"
          title="Gemini model used by every AI call" placeholder="Model, e.g. gemini-3.8-flash"
          className="input-field text-xs bg-navy-900 sm:w-48" />
        <datalist id="ai-model-suggestions">
          {MODEL_SUGGESTIONS.map(m => <option key={m} value={m} />)}
        </datalist>
        <div className="flex flex-1 gap-2">
          <div className="relative flex-1 flex">
            <input type={showKey ? "text" : "password"} value={keyInput} onChange={e => setKeyInput(e.target.value)}
              autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off"
              inputMode="text" placeholder={hasKey ? 'Key saved — leave blank to keep it' : 'Paste Gemini API key…'}
              className="input-field text-xs flex-1 pr-8" />
            <button type="button" onClick={() => setShowKey(!showKey)} className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200">
              {showKey ? '🙈' : '👁️'}
            </button>
          </div>
          <button type="submit" className="btn-primary text-xs shrink-0">Save</button>
          {hasKey && <button type="button" onClick={() => setEditKey(false)} className="text-slate-500 text-xs shrink-0">Cancel</button>}
        </div>
      </form>
      <label className="flex items-center gap-2 text-[11px] text-slate-400">
        <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
        Remember on this device (stay signed in after closing the browser)
      </label>
      <p className="text-[10px] text-slate-600">
        The model applies to every AI call (verdict, risk-free rate, ERP, peers, classification) — type any model ID from Google AI Studio to use a newer version.
        {' '}{remember
          ? 'Key saved on this device until you clear it.'
          : 'Key kept only for this session (cleared when you close the browser).'}
        {' '}Get a free key at Google AI Studio and set a usage limit on it. Sent only to Google via our server; never stored on our side.
      </p>
      {hasKey && <button type="button" onClick={removeKey} className="text-[10px] text-slate-500 hover:text-bear">remove key</button>}
    </div>
  )

  // Fallback boilerplate (used when no key, or the AI call failed).
  const guided = valuation?.assumptions?.nearTermGrowth != null
    ? valuation.assumptions.nearTermGrowth * 100 : null
  const ins = expectationInsight(valuation, marketExpectation, ratioResult, state.stage, guided)
  const Boilerplate = ins?.text ? (
    <div className="mt-2 space-y-1.5">
      <p className="text-sm text-slate-200 leading-relaxed">📊 {ins.text}</p>
      {ins.bases && <p className="text-xs text-slate-400 leading-relaxed">{ins.bases}</p>}
    </div>
  ) : null

  if (editKey) return KeyBox
  if (loading) return <p className="text-sm text-slate-500 leading-relaxed mt-2 animate-pulse">Generating AI analysis…</p>
  // The last saved verdict shows regardless of whether a key is present now.
  if (current) return (
    <div className="mt-2">
      <p className="text-sm text-slate-200 leading-relaxed whitespace-pre-line">🤖 {current.text}</p>
      {outdated && (
        <p className="text-[10px] text-neutral mt-1">
          Generated{current.savedAt ? ` ${new Date(current.savedAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}` : ''} on earlier figures — refresh to update it.
        </p>
      )}
      {failed && <p className="text-[10px] text-bear mt-1">Refresh failed: {errMsg}</p>}
      <div className="flex items-center gap-3 mt-1 flex-wrap">
        {hasKey && (
          <button onClick={generate} title="Re-run the AI analysis on the current dashboard figures (uses tokens)"
            className="text-[10px] text-accent hover:text-accent-light inline-flex items-center gap-1">
            ↻ Refresh analysis
          </button>
        )}
        <span className="text-[10px] text-slate-600">AI-generated from the dashboard figures. Analytical opinion, not investment advice.</span>
        {SettingsLink}
      </div>
    </div>
  )
  // No saved verdict and no key → show boilerplate + key prompt.
  if (!hasKey) return <>{Boilerplate}{KeyBox}</>
  // Key present, nothing saved, nothing attempted yet → boilerplate + an
  // explicit trigger.
  if (!failed) return (
    <div>
      {Boilerplate}
      <div className="mt-1.5 flex items-center gap-3">
        <button onClick={generate} title="Uses your Gemini key"
          className="text-[11px] text-accent hover:text-accent-light inline-flex items-center gap-1">
          ✨ Generate AI analysis
        </button>
        {SettingsLink}
      </div>
    </div>
  )
  // Key present but the last call failed → boilerplate + retry affordance.
  return (
    <div>
      {Boilerplate}
      <div className="mt-1.5 text-[11px] rounded-lg border border-bear/40 bg-bear/10 px-2.5 py-1.5 text-bear">
        <div className="font-semibold">AI analysis failed</div>
        <div className="text-slate-300">{errMsg || 'Could not reach the AI service.'} Showing the built-in summary instead.</div>
        <div className="flex gap-3 mt-1">
          <button onClick={generate} className="underline text-accent">Try again</button>
          <button onClick={openSettings} className="underline text-slate-400">AI settings</button>
        </div>
      </div>
    </div>
  )
}

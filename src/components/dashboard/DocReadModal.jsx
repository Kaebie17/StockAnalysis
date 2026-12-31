import React, { useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import Modal from '../Modal.jsx'
import { readDocument } from '../../api/docReadClient.js'
import { getAiKey } from '../../utils/aiKey.js'

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

async function pdfText(file) {
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise
  const pages = []
  for (let i = 1; i <= pdf.numPages; i++) {
    const c = await (await pdf.getPage(i)).getTextContent()
    pages.push(c.items.map(it => it.str).join(' '))
  }
  return pages.join('\n\n')
}

/**
 * Hand the app a concall transcript, results note or article. One AI read, on
 * the click, pulls out guidance, withdrawn guidance, priced facts and notes;
 * they land in Events & revisions to apply or dismiss like any other item.
 */
export default function DocReadModal({ open, onClose, data, sectorType, onRead }) {
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const onFile = async e => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setError('')
    try {
      const t = /\.pdf$/i.test(file.name) ? await pdfText(file) : await file.text()
      setText(t)
      if (!title) setTitle(file.name.replace(/\.[^.]+$/, ''))
    } catch (err) { setError(`Couldn't read that file: ${err?.message || err}`) }
  }

  const read = async () => {
    setBusy(true); setError('')
    const r = await readDocument({ text, title, data, sectorType, userKey: getAiKey() })
    setBusy(false)
    if (r.error) { setError(r.error); return }
    onRead(r.doc)
    setTitle(''); setText('')
    onClose()
  }

  if (!open) return null
  const words = text.trim() ? text.trim().split(/\s+/).length : 0
  return (
    <Modal open={open} onClose={onClose} title="Read a document"
      subtitle="A concall transcript, results note or article. What it says about the future lands in Events & revisions for you to apply."
      widthClass="sm:max-w-2xl"
      footer={
        <div className="flex items-center justify-between w-full gap-3">
          <span className="text-xs text-slate-500">{words ? `${words.toLocaleString()} words · one AI call` : 'Paste text or upload a file'}</span>
          <button onClick={read} disabled={!words || busy}
            className="btn-primary text-sm disabled:opacity-40 disabled:cursor-not-allowed">
            {busy ? 'Reading…' : '🤖 Read with AI'}
          </button>
        </div>
      }>
      <div className="space-y-2 text-xs">
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="What is it? e.g. Q2 FY27 concall"
          className="w-full bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-slate-200" />
        <textarea value={text} onChange={e => setText(e.target.value)} rows={12}
          placeholder="Paste the transcript, Q&A or article here…"
          className="w-full bg-navy-800 border border-navy-700 rounded px-2 py-1.5 text-slate-200 font-mono text-[11px]" />
        <label className="inline-flex items-center gap-2 text-accent hover:text-accent-light cursor-pointer">
          📎 Upload PDF or text file
          <input type="file" accept=".pdf,.txt,.md,text/plain,application/pdf" onChange={onFile} className="hidden" />
        </label>
        {error && <p className="text-bear">{error}</p>}
      </div>
    </Modal>
  )
}

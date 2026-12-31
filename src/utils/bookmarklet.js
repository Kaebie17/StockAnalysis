/**
 * src/utils/bookmarklet.js — the "Send to app" bookmark for screener.in.
 *
 * Runs on the company page the user has open, as them: clicks every "+" row
 * open (Expenses, Borrowings, Other Assets…, and rows that appear inside
 * those), reads the five tables as they are shown, and opens this app with
 * them in the address (#import=…). The app shows the usual import preview.
 */

// Self-contained: serialised into the bookmark, so it may not use anything outside itself.
function sendScreenerPage(APP) {
  const run = async () => {
    if (!/screener\.in\/company\//.test(location.href)) { alert('Open a company page on screener.in first.'); return }
    const w = window.open('', '_blank')   // opened now, while the tap still counts, filled in below
    if (w) w.document.write('<p style="font:15px system-ui;padding:24px">Reading Screener… expanding rows</p>')
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const SECTION = { quarterly: 'quarters', income: 'profit-loss', balance: 'balance-sheet', cashflow: 'cash-flow', holdings: 'shareholding' }
    const closed = b => /\+\s*$/.test(b.textContent.replace(/ /g, ' ').trim())

    // Open every collapsed row; rows opened can contain more, so go round again.
    for (let pass = 0; pass < 5; pass++) {
      const btns = [...document.querySelectorAll('button[onclick*="showSchedule"]')].filter(closed)
      if (!btns.length) break
      for (const b of btns) {
        const table = b.closest('table')
        const before = table ? table.rows.length : 0
        b.click()
        for (let t = 0; t < 40 && table && table.rows.length === before; t++) await sleep(100)
        await sleep(60)
      }
    }

    const cell = c => c.innerText.replace(/ /g, ' ').replace(/\s+/g, ' ').trim()
    const tsv = table => [...table.rows].map(r => [...r.cells].map(cell).join('\t')).join('\n')
    const tables = {}
    for (const [type, id] of Object.entries(SECTION)) {
      const sec = document.getElementById(id)
      if (!sec) continue
      // Shareholding has quarterly and yearly tabs; the quarterly one is first.
      const table = [...sec.querySelectorAll('table')].find(t => t.offsetParent !== null) || sec.querySelector('table')
      if (table) tables[type] = tsv(table)
    }
    const m = location.pathname.match(/\/company\/([^/]+)\//)
    const payload = { v: 1, symbol: m ? decodeURIComponent(m[1]).toUpperCase() : null,
      consolidated: /\/consolidated\/?/.test(location.pathname),
      name: (document.querySelector('h1') || {}).innerText || null, url: location.href, at: Date.now(), tables }

    const bytes = new TextEncoder().encode(JSON.stringify(payload))
    let tag = 'p', data = bytes
    if (typeof CompressionStream !== 'undefined') {
      data = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer())
      tag = 'z'
    }
    let bin = ''
    for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode.apply(null, data.subarray(i, i + 0x8000))
    const url = `${APP}/#import=${tag}.${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`
    if (w) w.location.href = url
    else location.href = url
  }
  run().catch(e => alert(`Send to app failed: ${e && e.message ? e.message : e}`))
}

/** The bookmark's address, for this app's own origin. */
export function bookmarkletFor(origin) {
  return `javascript:${encodeURIComponent(`(${sendScreenerPage.toString()})(${JSON.stringify(origin)})`)}`
}

/**
 * src/utils/screenerXlsx.js — read Screener's "Export to Excel" workbook.
 *
 * Only the "Data Sheet" tab is used: it holds the raw figures in a fixed
 * layout (PROFIT & LOSS / Quarters / BALANCE SHEET / CASH FLOW blocks, each
 * starting with a "Report Date" row of Excel date serials). Each block is
 * turned into the same tab-separated text a copied Screener table produces,
 * so it goes through parsePastedTable and the normal preview/merge — no second
 * import path. Data Sheet labels that differ from Screener's web tables are
 * renamed, the rows the web table has but the Data Sheet doesn't (Operating
 * Profit, EPS, Dividend Payout %) are derived from its own figures, and rows
 * with no app field (CWIP, Investments, Other Assets, Net Cash Flow) are left out.
 *
 * No dependency: an .xlsx is a zip of XML, unpacked with DecompressionStream.
 */

// ── Zip ──────────────────────────────────────────────────────────────────────
async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function unzip(buf) {
  const b = new Uint8Array(buf), dv = new DataView(buf)
  let eocd = -1
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('Not an .xlsx file (no zip directory found).')
  const count = dv.getUint16(eocd + 10, true)
  let p = dv.getUint32(eocd + 16, true)
  const files = {}, dec = new TextDecoder()
  for (let n = 0; n < count; n++) {
    const method = dv.getUint16(p + 10, true)
    const size = dv.getUint32(p + 20, true)
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true)
    const local = dv.getUint32(p + 42, true)
    const name = dec.decode(b.subarray(p + 46, p + 46 + nameLen))
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true)
    files[name] = { method, data: b.subarray(start, start + size) }
    p += 46 + nameLen + extraLen + commentLen
  }
  return async (name) => {
    const f = files[name]
    if (!f) return null
    const raw = f.method === 8 ? await inflateRaw(f.data) : f.data
    return dec.decode(raw)
  }
}

// ── Sheet XML ────────────────────────────────────────────────────────────────
const unescapeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
const colIndex = ref => [...ref.match(/^[A-Z]+/)[0]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1

function sharedStrings(xml) {
  if (!xml) return []
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map(m => unescapeXml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join('')))
}

/** Rows as arrays of cell values (strings), index 0 = column A. */
function sheetRows(xml, ss) {
  const rows = []
  for (const r of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = []
    for (const c of r[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1], body = c[2] || ''
      const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1]
      if (!ref) continue
      const type = /t="([^"]+)"/.exec(attrs)?.[1]
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1]
      let val = null
      if (type === 'inlineStr') val = unescapeXml([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join(''))
      else if (v != null) val = type === 's' ? ss[Number(v)] : unescapeXml(v)
      if (val != null) row[colIndex(ref)] = val
    }
    rows.push(row)
  }
  return rows
}

/** Every sheet in the workbook: [{ name, rows }], rows as arrays of cell strings. */
export async function readWorkbook(buf) {
  const get = await unzip(buf)
  const wb = await get('xl/workbook.xml')
  const rels = await get('xl/_rels/workbook.xml.rels')
  if (!wb || !rels) throw new Error('Not an .xlsx file.')
  const ss = sharedStrings(await get('xl/sharedStrings.xml'))
  const out = []
  for (const m of wb.matchAll(/<sheet [^>]*?name="([^"]+)"[^>]*?r:id="([^"]+)"/g)) {
    const target = new RegExp(`Id="${m[2]}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${m[2]}"`).exec(rels)
    if (!target) continue
    const path = (target[1] || target[2]).replace(/^\//, '')
    const xml = await get(path.startsWith('xl/') ? path : `xl/${path}`)
    if (xml) out.push({ name: unescapeXml(m[1]), rows: sheetRows(xml, ss) })
  }
  return out
}

/** A Screener export has a "Data Sheet" tab with its META / PROFIT & LOSS blocks. */
export function isScreenerExport(sheets) {
  const ds = sheets.find(s => s.name === 'Data Sheet')
  return !!ds && ds.rows.some(r => label(r[0]) === 'profit & loss')
}

// ── Data Sheet → paste text ──────────────────────────────────────────────────
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function serialToHeader(serial) {
  const d = new Date(Math.round((Number(serial) - 25569) * 86400000))
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}
const num = v => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v))
const label = v => String(v || '').trim().toLowerCase()

/** Block starting at the row whose column A is `title`: { headers, rows: Map(label → values[]) }. */
function block(rows, title) {
  const start = rows.findIndex(r => label(r[0]) === title)
  if (start < 0) return null
  const dateRow = rows.slice(start + 1, start + 4).find(r => label(r[0]) === 'report date')
  if (!dateRow) return null
  const cols = []
  for (let i = 1; i < dateRow.length; i++) if (num(dateRow[i]) != null) cols.push(i)
  const out = new Map()
  const seen = {}
  for (let i = rows.indexOf(dateRow) + 1; i < rows.length; i++) {
    const r = rows[i]
    const l = label(r[0])
    if (!l) { if (out.size) break; else continue }
    // The balance sheet prints "Total" twice (liabilities side, then assets).
    const key = seen[l] ? `${l} #${++seen[l]}` : (seen[l] = 1, l)
    out.set(key, cols.map(c => num(r[c])))
  }
  return { headers: cols.map(c => serialToHeader(dateRow[c])), rows: out }
}

function toText(headers, lines) {
  const fmt = v => (v == null || !isFinite(v) ? '' : String(Math.round(v * 100) / 100))
  return ['\t' + headers.join('\t'), ...lines.filter(([, vals]) => vals && vals.some(v => v != null))
    .map(([name, vals]) => [name, ...vals.map(fmt)].join('\t'))].join('\n')
}

const zipWith = (f, ...arrs) => arrs[0].map((_, i) => f(...arrs.map(a => a?.[i] ?? null)))

/**
 * @returns {{ company, text: { income, quarterly, balance, cashflow }, years }}
 * Each `text` entry is '' when that block is missing.
 */
export async function screenerXlsxToPaste(arrayBuffer, sheets = null) {
  sheets = sheets || await readWorkbook(arrayBuffer)
  const rows = sheets.find(s => s.name === 'Data Sheet')?.rows
  if (!rows) throw new Error('No "Data Sheet" tab — is this a Screener export?')
  const company = rows.find(r => label(r[0]) === 'company name')?.[1] || null
  const text = { income: '', quarterly: '', balance: '', cashflow: '' }

  const pl = block(rows, 'profit & loss')
  if (pl) {
    const g = k => pl.rows.get(k)
    const sales = g('sales')
    const costs = ['raw material cost', 'power and fuel', 'other mfr. exp', 'employee cost', 'selling and admin', 'other expenses']
    // Screener's own Operating Profit: Sales − (costs − change in inventory).
    const opProfit = sales && zipWith((s, chg, ...c) => (s == null || c.every(x => x == null) ? null
      : s - (c.reduce((a, x) => a + (x || 0), 0) - (chg || 0))), sales, g('change in inventory'), ...costs.map(g))
    // Per-share figures use the split/bonus-adjusted count Screener derives itself.
    const adjShares = rows.find(r => label(r[0]) === 'adjusted equity shares in cr')
    const shares = adjShares && pl.headers.map((_, i) => num(adjShares[i + 1]))
    const np = g('net profit')
    const expenses = sales && opProfit && zipWith((sl, op) => (sl != null && op != null ? sl - op : null), sales, opProfit)
    text.income = toText(pl.headers, [
      ['Sales', sales], ['Expenses', expenses],
      ['Raw Material Cost', g('raw material cost')], ['Change in Inventory', g('change in inventory')],
      ['Power and Fuel', g('power and fuel')], ['Other Mfr. Exp', g('other mfr. exp')], ['Employee Cost', g('employee cost')],
      ['Selling and admin', g('selling and admin')], ['Other Expenses', g('other expenses')],
      ['Operating Profit', opProfit],
      ['Other Income', g('other income')], ['Interest', g('interest')], ['Depreciation', g('depreciation')],
      ['Profit before tax', g('profit before tax')], ['Tax', g('tax')], ['Net Profit', np],
      ['EPS in Rs', np && shares && zipWith((p, s) => (p != null && s > 0 ? p / s : null), np, shares)],
      ['Dividend Payout %', np && g('dividend amount') && zipWith((d, p) => (d != null && p > 0 ? (d / p) * 100 : null), g('dividend amount'), np)],
    ])
  }

  const q = block(rows, 'quarters')
  if (q) {
    const g = k => q.rows.get(k)
    text.quarterly = toText(q.headers, [
      ['Sales', g('sales')], ['Operating Profit', g('operating profit')], ['Other Income', g('other income')],
      ['Interest', g('interest')], ['Depreciation', g('depreciation')], ['Profit before tax', g('profit before tax')],
      ['Tax', g('tax')], ['Net Profit', g('net profit')],
    ])
  }

  const bs = block(rows, 'balance sheet')
  if (bs) {
    const g = k => bs.rows.get(k)
    text.balance = toText(bs.headers, [
      ['Equity Capital', g('equity share capital')], ['Reserves', g('reserves')], ['Borrowings', g('borrowings')],
      ['Total Liabilities', g('total')], ['Fixed Assets', g('net block')],
      ['Total Assets', g('total #2') || g('total')],
      ['Receivables', g('receivables')], ['Inventory', g('inventory')], ['Cash Equivalents', g('cash & bank')],
    ])
  }

  const cf = block(rows, 'cash flow:') || block(rows, 'cash flow')
  if (cf) {
    const g = k => cf.rows.get(k)
    text.cashflow = toText(cf.headers, [
      ['Cash from Operating Activity', g('cash from operating activity')],
      ['Cash from Investing Activity', g('cash from investing activity')],
      ['Cash from Financing Activity', g('cash from financing activity')],
    ])
  }

  if (!Object.values(text).some(Boolean)) throw new Error('The Data Sheet had no recognisable tables.')
  return { company, text, years: pl?.headers || bs?.headers || [] }
}

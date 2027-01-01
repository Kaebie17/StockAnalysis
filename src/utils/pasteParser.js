

/**
 * src/utils/pasteParser.js
 *
 * Parses a copy-pasted financial table (from Screener, a company's IR
 * page, or anywhere else) into the same tagged data shape the rest of
 * the app already understands.
 *
 * Browsers serialize a copied HTML <table> as tab-separated cells with
 * newline-separated rows — this is consistent across Chrome/Safari/
 * Firefox. We also handle space-separated as a fallback for cases
 * where tab-separation didn't survive (some mobile copy paths).
 *
 * Reuses the exact same alias maps and number-parsing logic already
 * proven in api/screener.js, just applied to plain text instead of HTML.
 */

import { screenerAliases, METRICS, TABLE_SHAPE } from '../engine/metrics.js'

// Row labels come from the ONE dictionary (src/engine/metrics.js), not a private
// copy. api/screener.js had its own duplicate of this list; normalize.js had
// Yahoo's names inline; sec.js had the tags; arExtract had the AR phrasings. None
// could see each other, so nothing could answer "cash is missing — what does each
// source call it?". Now they all read the same entries.
const ALIASES = {
  income:   screenerAliases('income'),
  balance:  screenerAliases('balance'),
  cashflow: screenerAliases('cashflow'),
  // Quarterly Results carries the same P&L rows, just one column per quarter.
  quarterly: screenerAliases('income'),
}

// Filings number their lines — "(i) Borrowings", "a) Trade payables", "1. Revenue",
// "Less: Depreciation" — so the enumerator is dropped before matching.
export function normalizeLabel(l) {
  const s = String(l || '').toLowerCase().trim()
    .replace(/\(?\s*(?:refer\s+)?notes?\s*(?:no\.?)?\s*\d[\d.,&\sand]*\)?\s*$/, '')
    .replace(/^(?:\(?(?:[ivx]{1,4}|[a-h]|\d{1,2})\)|(?:[ivx]{1,4}|[a-h]|\d{1,2})\.\s|[-–•*]\s*)\s*/, '')
    .replace(/^(?:less|add)\s*:\s*/, '')
  return s.replace(/[^a-z0-9]/g, '')
}

function parseNum(s) {
  if (s == null) return null
  const str = String(s).trim()
  if (!str || str === '-' || str === '--') return null
  const clean = str.replace(/,/g, '').replace(/%$/, '').replace(/^\((.*)\)$/, '-$1').trim()
  const n = parseFloat(clean)
  return isNaN(n) ? null : n
}

/** Detect if a row looks like year headers (e.g. "Mar 2021", "2021", "FY21") */
function looksLikeYearHeader(cells) {
  const yearish = cells.filter(c => /\b(19|20)\d{2}\b|FY\d{2}/.test(c))
  return yearish.length >= Math.max(1, cells.length - 1)
}

function extractYear(cell) {
  const m = cell.match(/\b(19|20)\d{2}\b/)
  return m ? m[0] : cell.trim()
}

function splitRow(line) {
  // Try tab-separated first (standard browser table-copy behavior)
  let cells = line.split('\t')
  if (cells.length > 1) return cells.map(c => c.trim())
  // Fallback: 2+ consecutive spaces as a separator
  cells = line.split(/\s{2,}/)
  return cells.map(c => c.trim())
}

/**
 * Parse pasted text for a specific table type ('income' | 'balance' | 'cashflow').
 * @param opts.overrides  { normalizedLabel: field } — user-confirmed mappings
 *   for labels that match no built-in alias (src/utils/db.js's
 *   aliasOverrides, loaded by the caller). Checked before a row is given up
 *   on as unmatched, so a previously-confirmed label is never re-flagged.
 * Returns { years, rows, warnings, matchedCount, shape,
 *   unmatched: [{ rawLabel, normalizedLabel }] } — every row whose label
 *   matched neither the built-in aliases nor an override, deduplicated by
 *   normalized label, for the caller to offer a reconciliation step on.
 */
/**
 * Shared year-header detection — parsePastedTable and parseRestatementRows
 * both need it. Scans the first few lines for a row that looks like real
 * period headers, classifies every column (a real year, TTM/YTD, or a stray
 * blank), and returns the header index plus the SEQUENCE of data-column
 * periods to align every data row against.
 *
 * minKeepers: how many real period columns a row needs before it's accepted
 * as the header. Screener's own tables (parsePastedTable) are always
 * multi-year, so 2+ is the right bar there — a single recognized "year" is
 * more likely a stray number than a real header. An AR note (a restatement
 * paste) is frequently single-year by nature (a current-only ageing
 * schedule, a one-off breakdown for just the latest period) — requiring 2+
 * there would misread a genuine one-column header as no header at all,
 * falling through to the numbered "Year 1" placeholder path instead of the
 * real year. Callers that know their input can legitimately be single-period
 * pass 1.
 *
 * Classify each header column (after the label cell) as a real year, YTD,
 * TTM, or a stray column. A 4-digit year is taken even if a mark is glued to
 * it ("Mar 2015", "2015*", "FY2015"). Keepers = real years + YTD (current
 * FY-to-date, a genuine latest period). Dropped = TTM (a trailing-12-month
 * window that overlaps the last FY) and any stray/blank column, wherever it
 * sits. Stray columns never carry real data, so row values (numbers only)
 * skip them automatically.
 * Quarterly columns repeat the calendar year (Mar 2024, Jun 2024, Sep 2024…),
 * so a year-only label would collide: two columns would resolve to the same
 * slot and the later one would overwrite the earlier. Period labels therefore
 * carry the month for quarterly tables ("Jun 2024") and stay year-only for
 * annual ones, where the month is noise.
 */
function detectYearHeader(lines, isQuarterly = false, minKeepers = 2) {
  let headerIdx = -1
  let colKinds = []   // per cell: '2015' | 'Jun 2024' … | 'TTM' | null
  let colMonths = []  // month of each real year column, for the annual check
  for (let i = 0; i < Math.min(3, lines.length); i++) {
    const cells = splitRow(lines[i])
    // Classify EVERY cell (do not assume a leading empty "corner" cell). An empty
    // corner, a title, or a row-label header all classify as null and drop out,
    // so a real first year (e.g. "Mar 2015") is never sliced off by mistake.
    colMonths = []
    const cand = cells.map(c => {
      // Match a 4-digit year even when letters or a symbol are glued to it
      // ("FY2026", "2026+", "Mar 2024*"), but not when it's part of a longer
      // number ("20250"). Non-digit neighbours are fine; digit neighbours aren't.
      const m = c.match(/(?:^|[^0-9])((?:19|20)\d{2})(?![0-9])/)
      if (m) {
        // Remember the month too. Annual Screener columns all share one month
        // ("Mar 2023, Mar 2024"); a quarterly table walks Mar/Jun/Sep/Dec. That
        // difference is the only reliable way to tell the two tables apart.
        const mon = c.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i)
        const mn = mon ? mon[1].toLowerCase() : null
        colMonths.push(mn)
        if (isQuarterly) {
          // Without a month there's nothing to disambiguate one quarter of a
          // year from another, so fall back to the bare year and let the
          // duplicate check below surface it rather than silently colliding.
          return mn ? `${mn[0].toUpperCase()}${mn.slice(1)} ${m[1]}` : m[1]
        }
        return m[1]
      }
      // TTM and YTD are both partial/overlapping periods — drop for now.
      if (/\bttm\b/i.test(c)) return 'TTM'
      if (/\bytd\b/i.test(c)) return 'TTM'
      return null
    })
    const keepers = cand.filter(k => k && k !== 'TTM')   // real periods
    if (keepers.length >= minKeepers) {                   // a real period header row
      headerIdx = i
      colKinds = cand
      // Screener's annual balance sheet ends with the latest half-year
      // ("Mar 2015 … Mar 2026, Sep 2026"). That one interim column is dropped
      // like TTM, instead of the whole table being read as quarterly.
      const head = new Set(colMonths.slice(0, -1).filter(Boolean))
      const last = colMonths[colMonths.length - 1]
      if (!isQuarterly && colMonths.length >= 3 && head.size === 1 && last && !head.has(last)) {
        let idx = -1
        cand.forEach((k, j) => { if (k && k !== 'TTM') idx = j })
        colKinds = cand.map((k, j) => (j === idx ? 'TTM' : k))
        colMonths = colMonths.slice(0, -1)
      }
      break
    }
  }

  let years
  if (headerIdx === -1) {
    const firstRowCells = splitRow(lines[0])
    // Keep the same "label cell, then data columns" shape as the detected-header
    // path below, instead of numbering the label cell itself as "Year 1".
    colKinds = firstRowCells.map((_, i) => (i === 0 ? null : `Year ${i}`))
    years = colKinds.filter(k => k != null)
  } else {
    years = colKinds.filter(k => k && k !== 'TTM')   // real years, in order
  }

  // The header's data columns, in order — i.e. colKinds with any leading
  // non-data cells (normally just the one blank "corner" cell above the label
  // column) stripped off the front. This is read as a SEQUENCE, not by raw
  // column index, because that leading corner cell doesn't always survive the
  // trip: some mobile clipboards drop a lone leading tab on paste, which would
  // otherwise shift every header column one index to the left relative to data
  // rows (which always keep their own leading label cell — there's real text
  // there, nothing for a clipboard to strip). Every data row is read the same
  // way below — label cell, then its own sequence of value cells — so the two
  // sequences line up correctly whether or not the header's corner cell made it.
  const headerFirstDataIdx = colKinds.findIndex(k => k != null)
  const dataColYears = headerFirstDataIdx === -1 ? [] : colKinds.slice(headerFirstDataIdx)

  return { headerIdx, colKinds, colMonths, years, dataColYears }
}

export function parsePastedTable(text, tableType, opts = {}) {
  const overrides = opts.overrides || {}
  // IMPORTANT: don't .trim() each line — that strips a leading tab
  // (the empty first header cell above the label column), which
  // shifts every year by one column. Only strip trailing \r and
  // filter on whether the line has any real content.
  const lines = text.split('\n')
    .map(l => l.replace(/\r$/, ''))
    .filter(l => l.trim().length > 0)
  if (lines.length < 2) {
    return { years: [], rows: [], warnings: ['Pasted content has too few rows. Make sure you copied the full table including headers.'], unmatched: [] }
  }

  const aliasMap = ALIASES[tableType]
  const warnings = []
  let shape = { ok: true }

  const isQuarterly = tableType === 'quarterly'
  // opts.minPeriods: a filing may carry one period only (a results filing's quarter).
  const { headerIdx, colKinds, colMonths, years, dataColYears } = detectYearHeader(lines, isQuarterly, opts.minPeriods || 2)
  if (headerIdx === -1) {
    warnings.push('Could not detect year headers in the pasted text. Years may be misaligned — please verify in the preview below.')
  }

  // GATE — before a single number is read. A wrong table or a quarterly table is
  // a mistake to correct, not data to salvage: parsing it would only produce a
  // plausible-looking wrong answer. This is the ONLY check on a paste now. The
  // old one compared every value against Yahoo, which made the weaker source the
  // judge of the stronger one, and failed on Yahoo's own holes.
  if (headerIdx !== -1) {
    shape = checkShape(tableType, years, colMonths, lines.slice(headerIdx + 1), opts.parts)
    if (!shape.ok) {
      return { years: [], rows: [], warnings: shape.warnings, matchedCount: 0, shape, rejected: true, unmatched: [] }
    }
  }

  // Parse data rows
  const fieldsByYear = years.map(() => ({}))
  // Per (year, field) — NOT per field — whether the value currently sitting in
  // that slot came from a %-labeled row. A field can be matched by more than one
  // Screener alias (cogs = "Material Cost %" OR "Raw material cost"); tracking
  // the flag per field only, in a Set that's never cleared, let a % row's flag
  // survive a later row overwriting the VALUE with an absolute figure — so the
  // absolute figure then got divided by 100 as if it were still a percentage.
  const pctFlagsByYear = years.map(() => ({}))
  let matchedCount = 0
  // Deduplicated by normalized label — a row repeated across a multi-year
  // paste (rare, but Screener's "+"-expanded sub-rows can recur) should only
  // prompt once.
  const unmatchedByLabel = new Map()

  // A field named EXACTLY by some row anywhere in this paste is that row's,
  // full stop — no OTHER row in the same paste may take it over merely by
  // starting with one of its aliases, regardless of processing order. Without
  // this, a schedule sub-row Screener prints alongside the one actually named
  // — e.g. "Other income normal", printed right under an expanded
  // "Other Income +" — starts with the "otherincome" alias too, and being the
  // LATER row, silently overwrote the real Other Income total with its own,
  // different, narrower figure. The earlier per-row "exact match wins" fix
  // (see below) only ever compared candidates for the SAME row; it had no
  // defence against a second, weaker row for the same field arriving later.
  const exactMatchFields = new Set()
  // A label printed more than once with different figures — Ind AS prints
  // "Borrowings" under both non-current and current liabilities — is two parts
  // of that item, not the item itself; the second would overwrite the first.
  // Identical repeats (Screener's two "Total" rows) still count as the item.
  const valuesByLabel = {}
  for (let i = 0; i < lines.length; i++) {
    if (i === headerIdx) continue
    const cells = splitRow(lines[i])
    if (cells.length < 2) continue
    const norm = normalizeLabel(cells[0])
    for (const [field, aliases] of Object.entries(aliasMap)) {
      if (aliases.includes(norm)) exactMatchFields.add(field)
    }
    if (cells.slice(1).some(v => parseNum(v) != null)) (valuesByLabel[norm] ||= new Set()).add(cells.slice(1).join('|'))
  }
  const repeated = new Set(Object.entries(valuesByLabel).filter(([, s]) => s.size > 1).map(([n]) => n))
  // Labels the section repository knows as a PART of an item ("Depreciation on
  // property, plant and equipment") — never taken as the item by a prefix match.
  const parts = opts.parts || new Set()
  // Every row in order, for the section placement (src/engine/sections.js).
  const lineList = []

  for (let i = 0; i < lines.length; i++) {
    if (i === headerIdx) continue
    const cells = splitRow(lines[i])
    if (cells.length < 2 && !String(cells[0] || '').trim()) continue

    const rawLabel = cells[0]
    const norm = normalizeLabel(rawLabel)
    const byYear = {}
    for (let j = 0; j < dataColYears.length; j++) {
      const year = dataColYears[j]
      if (!year || year === 'TTM') continue
      const v = j + 1 < cells.length ? parseNum(cells[j + 1]) : null
      if (v != null && years.includes(year)) byYear[year] = v
    }
    // Screener marks sub-rows "↳ Bad Debts %"; a growth row carries its % only in the cells ("+27%").
    const line = { rawLabel: rawLabel.replace(/^[^\p{L}\p{N}(]+/u, '').trim(), normalizedLabel: norm, values: byYear,
      isPct: /%/.test(rawLabel) || cells.slice(1).some(c => /%/.test(c)), matchedField: null, aliasField: null }
    if (norm) lineList.push(line)
    if (cells.length < 2) continue

    let matchedField = overrides[norm] || null
    // opts.centralLabels: only these labels may set a central item; any other
    // row is a filing line, however closely its label resembles an item's.
    if (!matchedField && opts.centralLabels && !opts.centralLabels.has(norm)) {
      if (Object.keys(byYear).length && !unmatchedByLabel.has(norm)) unmatchedByLabel.set(norm, { rawLabel, normalizedLabel: norm })
      continue
    }
    if (!matchedField && parts.has(norm)) {
      if (Object.keys(byYear).length && !unmatchedByLabel.has(norm)) unmatchedByLabel.set(norm, { rawLabel, normalizedLabel: norm })
      continue
    }
    if (!matchedField) {
      // Exact match always wins outright, checked across every field first —
      // otherwise field iteration order decided ties that had nothing to do
      // with which alias actually fit the label. Failing that, the LONGEST
      // startsWith match wins, but never against a field some OTHER row in
      // this same paste already claimed exactly (exactMatchFields above):
      // "exceptionalitemsat" starts with the plain "exceptionalitems" alias
      // too, so whichever field happened to be checked first (an object's
      // insertion order, not something the alias choice was ever meant to
      // encode) used to silently win regardless of which one actually named
      // the row — exceptionalItemsAT rows were landing in exceptionalItems
      // this way.
      let bestField = null, bestAlias = ''
      for (const [field, aliases] of Object.entries(aliasMap)) {
        for (const a of aliases) {
          if (norm === a) { bestField = field; bestAlias = a; break }
          // A filing's own tagged labels (XBRL) are matched exactly only: "Expenses
          // on CSR" is not the Expenses item.
          if (!opts.exactOnly && a.length >= 6 && norm.startsWith(a) && a.length > bestAlias.length && !exactMatchFields.has(field)) {
            bestField = field; bestAlias = a
          }
        }
        if (bestAlias === norm) break
      }
      matchedField = bestField
    }
    if (matchedField && repeated.has(norm) && !overrides[norm]) {
      line.aliasField = matchedField
      matchedField = null
    }
    if (!matchedField) {
      // Only worth flagging if the row actually carries a number — a stray
      // subtotal/note line with no data isn't a missed metric, just noise.
      if (!unmatchedByLabel.has(norm) && cells.slice(1).some(v => parseNum(v) != null)) {
        unmatchedByLabel.set(norm, { rawLabel, normalizedLabel: norm })
      }
      continue
    }

    line.matchedField = matchedField
    if (!Object.keys(byYear).length) continue   // a heading that names an item, no figures of its own
    matchedCount++
    // The RAW label is the only place the percent lives — normalizeLabel strips
    // the '%' away, so "Material Cost %" and "Material Cost" look identical
    // after it. Capture it here, before that happens.
    const isPct = /%/.test(rawLabel)

    // Every data row's own first cell is its label ("Sales +", "Raw material
    // cost"…) — real text, so a clipboard has nothing whitespace-like to trim
    // there. Its value cells start right after, in the same order as
    // dataColYears. Matching by that shared sequence (rather than raw column
    // index) is what keeps this correct even if the header's corner cell above
    // the label column got stripped on the way in — see dataColYears above.
    const values = cells.slice(1)
    for (let j = 0; j < dataColYears.length; j++) {
      const year = dataColYears[j]
      if (!year || year === 'TTM') continue
      const v = j < values.length ? parseNum(values[j]) : null
      if (v == null) continue   // blank cell for this column — leave any existing value alone
      const yi = years.indexOf(year)
      if (yi === -1) continue
      fieldsByYear[yi][matchedField]   = v
      pctFlagsByYear[yi][matchedField] = isPct
    }
  }

  if (matchedCount === 0) {
    warnings.push(`No recognizable ${tableType === 'income' ? 'Profit & Loss' : tableType === 'balance' ? 'Balance Sheet' : 'Cash Flow'} line items found. Make sure you copied the right table.`)
  }

  // Screener's balance sheet has no "Total Equity" row — it splits it into
  // "Equity Capital" + "Reserves". Derive it so equity-based metrics (ROE, D/E,
  // ROA context) and the gap alert resolve after a balance-sheet import.
  if (tableType === 'balance') {
    for (const f of fieldsByYear) {
      if (f.totalEquity == null && f.equityCapital != null && f.reserves != null) {
        f.totalEquity = f.equityCapital + f.reserves
      }
    }
  }

  // PERCENT vs ABSOLUTE, decided by the LABEL.
  //
  // Screener prints some rows as a percent of something ("Material Cost %",
  // "OPM %", "Tax %") and others as absolute crore. Both are possible for the
  // same metric. The label is the only reliable signal: guessing from magnitude
  // ("under 100 must be a percent") reads Rs45cr of material cost on Rs1000cr of
  // revenue as 45% -> Rs450cr. Silently, and ten times wrong.
  //
  // Converting % -> absolute is unit handling, which IS the source's job. Working
  // out gross profit from it is not — that lives in ratios.js, once, for every
  // source. It used to live here AND in api/sec.js.
  //
  // A field with no `pctOf` has no base to convert against — if it still got a
  // %-flagged row, the raw percentage number gets DISCARDED, not stored as-is.
  // Leaving it would silently drop a bare percentage (e.g. 24.5) into a field
  // every other consumer reads as an absolute Crore figure — the exact "number
  // where a percent belongs" bug this whole pass exists to prevent, just from
  // the other direction.
  //
  // The one declared exception: METRICS.<key>.keepAsPercent — a field that's
  // legitimately percent-valued in its own right (dividendPayout: Screener
  // always labels it "Dividend Payout %", which trips isPct, but there's
  // nothing to convert it TO). Without this, every such field's real,
  // correctly-parsed value was silently nulled on every paste, indistinguishable
  // from the field never having been pasted at all.
  for (const [key, m] of Object.entries(METRICS)) {
    for (let i = 0; i < fieldsByYear.length; i++) {
      const f = fieldsByYear[i]
      if (f[key] == null || !pctFlagsByYear[i][key]) continue     // absolute (or blank) — leave it
      if (m.keepAsPercent) continue                               // percent IS the value — keep as-is
      if (!m.pctOf) { f[key] = null; continue }
      const base = f[m.pctOf]
      f[key] = base != null ? base * (f[key] / 100) : null
    }
  }
  // 0% material cost = a services company with no materials. Null, not a claim
  // of a 100% gross margin.
  for (const f of fieldsByYear) {
    if (f.cogs != null && f.cogs <= 0) f.cogs = null
  }

  // Quarterly rows carry their fiscal-year placement, so downstream consumers
  // (guidance tracking, seasonality) don't each have to re-derive it from the
  // label and risk disagreeing about which FY a March quarter belongs to.
  const rows = years.map((year, i) => {
    const base = { year, ...fieldsByYear[i] }
    if (!isQuarterly) return base
    const meta = quarterMeta(year)
    return meta ? { ...base, period: year, ...meta } : base
  })
  return { years, rows, warnings, matchedCount, shape, unmatched: [...unmatchedByLabel.values()], lines: lineList }
}

/**
 * The whole check, now. Two questions, asked BEFORE anything is parsed:
 *
 *   1. Is this the table you think it is? (right rows in the right box)
 *   2. Is it annual, not quarterly? (shareholding exempt — it IS quarterly)
 *
 * That's it. The old check compared every pasted number against Yahoo at 3
 * significant figures and threw out the entire paste on one mismatch — which
 * made Yahoo, the weaker source, the judge of Screener, the stronger one. It also
 * failed on Yahoo's own holes and on our own parser misses, neither of which is
 * anything to do with the paste.
 *
 * Arithmetic self-checks (Sales − Expenses = Operating Profit, etc.) were
 * considered and dropped: Screener rounds to crore, so they'd need a tolerance
 * band, and arguing about the band is what made the old check bad.
 *
 * Nothing numeric is gated any more, because nothing needs to be: an unread row
 * is now a reported gap, not an invented number.
 */
export function checkShape(tableType, years, colMonths, bodyLines, parts = null) {
  const warnings = []
  const spec = TABLE_SHAPE[tableType]
  if (!spec) return { ok: true, quarterly: false, wrongTable: false, warnings }

  // 1. RIGHT TABLE — score the pasted row LABELS against every statement, not
  // just the box they landed in. Scoring only the target can tell you "these
  // aren't P&L rows"; scoring all of them can tell you "that's the balance sheet,
  // put it in the other box" — which is the message worth showing.
  const labels = bodyLines.map(l => normalizeLabel(splitRow(l)[0] || ''))
  const scoreOf = (t) => {
    const aliases = screenerAliases(t)
    let n = 0
    for (const key of (TABLE_SHAPE[t]?.signature || [])) {
      const alts = aliases[key] || []
      if (labels.some(lab => lab && alts.some(a => lab === a || lab.startsWith(a)))) n++
    }
    return n
  }

  const mine = scoreOf(tableType)
  let best = tableType, bestScore = mine
  for (const t of Object.keys(TABLE_SHAPE)) {
    const sc = scoreOf(t)
    if (sc > bestScore) { best = t; bestScore = sc }
  }

  // `quarterly` and `income` are the SAME rows — only the column periods differ —
  // so a row-label score can never tell them apart and will happily "correct" one
  // into the other. Which of the two it is, is decided by the period check below,
  // not here. Treating them as interchangeable at this step stops a valid
  // quarterly paste being bounced with "paste it into the P&L box instead".
  const sameRows = (a, b) =>
    (a === 'income' && b === 'quarterly') || (a === 'quarterly' && b === 'income')

  const wrongTable = best !== tableType && !sameRows(best, tableType) && bestScore >= 2

  // REJECTION gate — deliberately broader than `mine` above. `mine` uses the
  // small 6-row SIGNATURE set, which exists to tell tables apart quickly
  // (scoreOf), not to gatekeep how much of a table has to be pasted. Gap-
  // filling is meant to work from a deliberate partial paste of just the one
  // row a gap actually asks for — e.g. pasting only "Exceptional Items"
  // (expanded from Other Income) with no reason to also carry Revenue/Net
  // Profit/EPS. Requiring a signature match rejected that outright, with
  // nothing parsed at all, not even the one row the user pasted for.
  // Checked against EVERY known alias for this table (metrics.js), not just
  // the signature subset.
  const anyKnownField = Object.values(screenerAliases(tableType)).some(alts =>
    labels.some(lab => lab && alts.some(a => lab === a || lab.startsWith(a))))
    || labels.some(lab => parts?.has(lab))   // a note of an item's parts alone (Dues to MSME / others)

  if (wrongTable) {
    warnings.push(`This looks like the ${TABLE_SHAPE[best].label} table, not ${spec.label}. Paste it into the ${TABLE_SHAPE[best].label} box instead.`)
  } else if (!anyKnownField) {
    warnings.push(`No ${spec.label} rows recognised. Check you copied the table including its row labels.`)
  }

  // 2. ANNUAL, NOT QUARTERLY — a quarterly table repeats a year across columns
  // (Mar 2024, Jun 2024, Sep 2024, Dec 2024) and walks the month. Annual does
  // neither. Shareholding is quarterly by nature and skips this.
  let quarterly = false
  let notQuarterly = false
  if (spec.annual) {
    const dupYear = new Set(years).size < years.length
    const varies  = new Set(colMonths.filter(Boolean)).size > 1
    quarterly = dupYear || varies
    if (quarterly) {
      warnings.push('This looks like the quarterly table. Switch Screener to the annual view and copy that instead.')
    }
  } else if (tableType === 'quarterly') {
    // The mirror of the above: an annual table in the quarterly box. Annual
    // columns all share one month and never repeat a year, so a single distinct
    // month across several columns is the tell. Without this the annual figures
    // would parse cleanly and be stored as if they were quarters — every one
    // roughly 4x too large, and silently wrong rather than visibly rejected.
    const months = new Set(colMonths.filter(Boolean))
    notQuarterly = months.size === 1 && years.length >= 2
    if (notQuarterly) {
      warnings.push('This looks like the annual table. Switch Screener to the quarterly view and copy that instead.')
    }
  }

  return { ok: !wrongTable && !quarterly && !notQuarterly && anyKnownField,
           quarterly, notQuarterly, wrongTable, matched: mine, looksLike: best, warnings }
}

/**
 * Which fiscal year and quarter a Screener quarterly column belongs to.
 *
 * Indian FY runs April–March, and Screener labels a column by the month the
 * quarter ENDS in. So Jun/Sep/Dec/Mar are Q1/Q2/Q3/Q4, and the March quarter
 * closes the fiscal year that began the previous April: "Mar 2026" is Q4 FY26,
 * while "Jun 2025" is Q1 of that same FY26.
 *
 * Companies on other calendars (some US listings) don't follow this, hence
 * `assumedIndianFY` — the caller can see which convention produced the answer
 * rather than having to trust it blindly.
 */
export function quarterMeta(label) {
  const m = String(label || '').match(/^([A-Za-z]{3})\s+((?:19|20)\d{2})$/)
  if (!m) return null
  const mon  = m[1].toLowerCase()
  const year = Number(m[2])
  const IDX = { jun: 1, sep: 2, dec: 3, mar: 4 }
  const quarterIndex = IDX[mon] ?? null
  if (quarterIndex == null) return null
  // Mar closes the FY it's named in; Jun/Sep/Dec belong to the NEXT one.
  const fyEndYear = mon === 'mar' ? year : year + 1
  return {
    quarterIndex,
    fiscalYear: `FY${String(fyEndYear).slice(-2)}`,
    fiscalYearFull: fyEndYear,
    assumedIndianFY: true,
  }
}

/**
 * Convert parsed rows into the tagged shape used elsewhere (status: 'pasted').
 *
 * opts.scale multiplies every monetary field (Screener reports in ₹ Crore, but
 * the rest of the app stores absolute currency, so callers pass scale=1e7 for
 * .NS/.BO tickers). Per-share fields in SKIP_SCALE are never scaled.
 */
export const SKIP_SCALE = new Set(['eps','dividendPayout'])

// Fields that describe the ROW ITSELF (which period/fiscal-year/quarter it
// is) rather than a financial figure — carried through as plain values,
// same treatment `year` always got, so a quarterly row's fiscal-year
// placement and quarter index survive intact instead of being wrapped in
// the {value,status,formula} shape meant for actual line items. Only ever
// present on quarterly rows (quarterMeta, pasteParser.js's
// parsePastedTable) — harmless no-ops for income/balance/cashflow rows,
// which never carry these keys.
const STRUCTURAL_FIELDS = new Set(['year', 'period', 'fiscalYear', 'quarterIndex', 'fiscalYearFull', 'assumedIndianFY'])

export function tagPastedRows(rows, tableType, opts = {}) {
  const scale = opts.scale ?? 1
  // Where the figure came from (see figureWins): 'filing' (an exchange XBRL
  // filing, with `vintage` = the latest period it reports), 'screener', or
  // 'manual'. Untagged pasted figures count as Screener.
  const origin = opts.src ? { src: opts.src, ...(opts.vintage ? { vintage: opts.vintage } : {}) } : {}
  return rows.map(row => {
    const tagged = {}
    const o = opts.vintageByYear?.[row.year] ? { ...origin, vintage: opts.vintageByYear[row.year] } : origin
    for (const [key, value] of Object.entries(row)) {
      if (STRUCTURAL_FIELDS.has(key)) { tagged[key] = value; continue }
      let scaled = value != null && !SKIP_SCALE.has(key) ? value * scale : value
      // metrics.js's alwaysPositive (capex) — a spend magnitude, not a signed
      // quantity. Screener's own cash-flow-statement row is negative (an
      // outflow, same convention as the rest of that statement); a manual
      // paste that keeps that sign would silently corrupt every downstream
      // FCF calculation, since freeCashFlow = operatingCF - capex assumes a
      // positive magnitude. The Yahoo ingestion path already forces this
      // inline (normalize.js); this is the same rule applied to a paste.
      if (scaled != null && METRICS[key]?.alwaysPositive) scaled = Math.abs(scaled)
      tagged[key] = scaled != null
        ? { value: scaled, status: 'pasted', formula: null, ...o }
        : { value: null, status: 'unavailable', formula: null }
    }
    return tagged
  })
}

/**
 * Parse a pasted restatement/notes-style table for the historical-
 * normalization tool (NormalizeModal's generic paste mode) — deliberately
 * statement-agnostic (no tableType argument: P&L, Balance Sheet, and Cash
 * Flow notes all get pasted through the same box) and deliberately NOT
 * matched against metrics.js's base-metric aliases. A row here is an
 * ADJUSTMENT ("Restructuring charge", "Indemnification asset"), not a base
 * line item — there is nothing in the metrics dictionary for it to match
 * against, by design. Reuses the same year-header detection and number
 * parsing as parsePastedTable (detectYearHeader, splitRow, parseNum), but
 * skips the alias-matching entirely: every row with at least one numeric
 * value is returned, label and per-year values, for the caller (the
 * restatement UI) to map to a normalization target and a +/− sign — a user
 * decision, keyword-suggested but never silently applied, not something
 * this function should be deciding on its own.
 */
export function parseRestatementRows(text) {
  const lines = text.split('\n')
    .map(l => l.replace(/\r$/, ''))
    .filter(l => l.trim().length > 0)
  if (lines.length < 2) {
    return { years: [], rows: [], warnings: ['Pasted content has too few rows. Make sure you copied the full table including headers.'] }
  }

  const warnings = []
  const { headerIdx, years, dataColYears } = detectYearHeader(lines, false, 1)
  if (headerIdx === -1) {
    warnings.push('Could not detect year headers in the pasted text. Years may be misaligned — please verify in the preview below.')
  }

  const rows = []
  for (let i = 0; i < lines.length; i++) {
    if (i === headerIdx) continue
    const cells = splitRow(lines[i])
    if (cells.length < 2) continue
    const rawLabel = cells[0]
    const normalizedLabel = normalizeLabel(rawLabel)
    const values = cells.slice(1)
    const byYear = {}
    let any = false
    for (let j = 0; j < dataColYears.length; j++) {
      const year = dataColYears[j]
      if (!year || year === 'TTM') continue
      const v = j < values.length ? parseNum(values[j]) : null
      if (v == null) continue
      byYear[year] = v
      any = true
    }
    // A stray subtotal/note line with no numbers at all isn't an adjustment
    // — nothing to map to a target, so it's silently skipped rather than
    // padding the row list with rows the UI would just show as empty.
    if (!any) continue
    rows.push({ rawLabel, normalizedLabel, byYear })
  }

  if (rows.length === 0 && !warnings.length) {
    warnings.push('No rows with numeric values found. Make sure the pasted text includes the amounts, not just labels.')
  }

  return { years, rows, warnings }
}

/**
 * Figures Gap fill never overwrites: ones you brought in — pasted or imported
 * (hand edits are stored the same way), read from a document, or built from
 * the year's own imported lines. What it does replace: everything the app
 * fetched or worked out itself — Yahoo's (and SEC's) 'source' figures,
 * 'calculated', 'derived', 'cross-source', 'auto'.
 */
export const REPORTED_STATUSES = new Set(['pasted', 'document', 'fromLines'])
export const isReportedCell = cell => cell?.value != null && REPORTED_STATUSES.has(cell.status)

/**
 * Which figure a merge keeps. Your own hand edits always. Otherwise the LATER
 * version of the figure: a filing is dated by the latest period it reports
 * (its comparatives carry restatements); a Screener figure by the filing
 * Screener would have taken it from — a year's figure comes from the next
 * year's annual report when the paste has that year (Screener shows the
 * regrouped comparative), a quarter from its own results. On the same date
 * the filing wins over Screener. The app's own fetched or calculated figures
 * (Yahoo, derived) give way to anything reported.
 */
export function sourceRank(cell) {
  if (!isReportedCell(cell)) return 0
  if (cell.src === 'manual') return 3
  if (cell.src === 'filing') return 2
  return 1
}
export function figureWins(incoming, existing) {
  if (existing?.value == null) return true
  const inc = { ...incoming, status: incoming?.status || 'pasted' }
  const ri = sourceRank(inc), re = sourceRank(existing)
  if (re === 3 || ri === 3) return ri === 3               // hand edits: always theirs
  if (re === 0 || ri === 0) return ri > re                // reported beats fetched/calculated
  const vi = inc.vintage || '', ve = existing.vintage || ''
  if (vi !== ve) return vi > ve
  return ri > re                                          // same date: filing over Screener
}

// Period end of a row label: '2024' (a March year) → '2024-03-31', 'Sep 2026' → '2026-09-30'.
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
export function periodEnd(label) {
  const s = String(label || '').trim()
  let m = s.match(/^(\d{4})$/)
  if (m) return `${m[1]}-03-31`
  m = s.match(/^([a-z]{3})[a-z]*\s+(\d{4})$/i)
  if (m && MON[m[1].toLowerCase()]) {
    const mo = MON[m[1].toLowerCase()], y = Number(m[2])
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate()
    return `${y}-${String(mo).padStart(2, '0')}-${last}`
  }
  return null
}
/** Screener's date for each row of a paste: yearly rows the next year's end when present, quarters their own. */
export function screenerVintages(years, tableType) {
  const ends = years.map(y => ({ y, end: periodEnd(y) })).filter(x => x.end).sort((a, b) => a.end.localeCompare(b.end))
  const out = {}
  ends.forEach((x, i) => { out[x.y] = tableType !== 'quarterly' && ends[i + 1] ? ends[i + 1].end : x.end })
  return out
}

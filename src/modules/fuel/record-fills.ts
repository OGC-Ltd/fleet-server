/**
 * An organisation's OWN fuel records, as a reconciliation sheet gives them —
 * the arithmetic, with no database in it (record-fills.service does that).
 *
 * These are a CLAIM, not a reading. `fuel_fillings` is what the probes saw;
 * this is what the fleet's own paperwork says was put in. The point of keeping
 * both is to draw them against each other day by day, so a drift shows before
 * anybody runs a sheet.
 */

/** A row of a sheet, as the browser read it. */
export interface RecordRow {
  /** The row's index in its sheet, so a figure can be traced back to its cell. */
  row: number
  plate: string
  /** Nairobi day, YYYY-MM-DD. */
  day: string
  litres: number
}
export interface RecordSheet {
  name: string
  rows: RecordRow[]
}

/** A row ready to store: its plate folded, its litres to the hundredth. */
export interface PreparedFill {
  plate: string
  plateKey: string
  day: string
  litres: number
  sheetName: string
  sheetRow: number
}

/** Rows in one upload, at most. Aquamist's fullest sheet is 4,588. */
export const MAX_ROWS = 10_000
/** The span one upload may cover, as probe-fills has it. */
export const MAX_DAYS = 400

const r2 = (n: number) => Math.round(n * 100) / 100

/**
 * The same folding as the probe side (probe-fills `plateKey`), re-stated here
 * so a record row and a probe row can never be keyed two different ways.
 */
export const plateKeyOf = (plate: string): string => plate.replace(/[^a-z0-9]/gi, '').toUpperCase()

/**
 * The sheets' rows, flattened and cleaned: blank plates and rows with no
 * positive quantity dropped (a sheet carries headings, totals and blanks),
 * each litres figure to the hundredth — the operator asked for no rounding on
 * this report (2026-11-20), and the hundredth is what a probe reads to.
 *
 * Later rows of the SAME sheet row number win, which only happens when a
 * caller sends one twice.
 */
export function prepare(sheets: readonly RecordSheet[]): PreparedFill[] {
  const byKey = new Map<string, PreparedFill>()
  for (const sheet of sheets) {
    const sheetName = sheet.name.trim()
    for (const r of sheet.rows) {
      const plate = String(r.plate ?? '').trim()
      const litres = Number(r.litres)
      if (!plate || !Number.isFinite(litres) || litres <= 0) continue
      if (!/^\d{4}-\d{2}-\d{2}$/.test(r.day)) continue
      byKey.set(`${sheetName}\u0000${r.row}`, {
        plate,
        plateKey: plateKeyOf(plate),
        day: r.day,
        litres: r2(litres),
        sheetName,
        sheetRow: r.row,
      })
    }
  }
  return [...byKey.values()]
}

/** The span a set of prepared rows covers, Nairobi days; nulls when empty. */
export function spanOf(fills: readonly PreparedFill[]): { from: string | null; to: string | null } {
  if (!fills.length) return { from: null, to: null }
  let from = fills[0].day, to = fills[0].day
  for (const f of fills) { if (f.day < from) from = f.day; if (f.day > to) to = f.day }
  return { from, to }
}

/**
 * The (unit, day) pairs an upload covers — what it OWNS, and therefore what it
 * replaces. Keyed on the folded plate rather than the vehicle id so an
 * unmatched row still clears its own earlier self.
 *
 * Replace rather than add (the decision of 2026-12-01): uploading the same
 * workbook twice must not double a day's litres, and the only rule that holds
 * whatever changed between the two files is "this upload owns every unit-day
 * it names".
 */
export function coveredPairs(fills: readonly PreparedFill[]): { plateKey: string; day: string }[] {
  const seen = new Set<string>()
  const out: { plateKey: string; day: string }[] = []
  for (const f of fills) {
    const k = `${f.plateKey}\u0000${f.day}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ plateKey: f.plateKey, day: f.day })
  }
  return out
}

/** Days from `from` to `to`, both included — for an empty day in a read. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = []
  const end = Date.parse(`${to}T00:00:00Z`)
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
}

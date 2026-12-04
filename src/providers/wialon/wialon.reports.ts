/**
 * Wialon fuel REPORTS → fuel fillings and drains.
 *
 * The live poller reads a fuel LEVEL: a number that goes up and down. Turning
 * that into "someone put in 40 L" or "80 L left this tank while it was parked"
 * is a different job, and Wialon already does it — its report engine applies
 * the probe's own filtering, ignores sloshing and settling, and emits discrete
 * filling and drain events with volumes, times and places. Re-deriving those
 * from our 2-minute samples would be inventing thresholds against known-noisy
 * probes; this reads the provider's answer instead.
 *
 * ## Shape, measured against the live account (2026-08-02)
 *
 * `report/exec_report` returns `reportResult.tables[]`, and each table's rows
 * are fetched separately with `report/select_result_rows`. Two facts drove the
 * design here, both learned by probing rather than from the docs:
 *
 *   1. **Table order is not stable.** For "Advanced Fuel Analysis" one unit
 *      returned trips/fillings/thefts at indexes 0/1/2 and another returned
 *      fillings alone at index 0, because a table with no rows is omitted
 *      entirely. So tables are located by `name` (`unit_fillings`,
 *      `unit_thefts`), never by position.
 *   2. **Column order differs per template.** The Kasulu and Sukari templates
 *      are separate objects maintained by the operator, and the thefts table
 *      in one carries "Initial speed" while the standalone theft template does
 *      not. So cells are located by HEADER LABEL, never by index.
 *
 * Cells are either a plain string ("80.83 l", "0.01 km", "") or an object
 * `{ t, v, x, y }` where `t` is the display text, `v` a unix timestamp and
 * `x`/`y` the coordinates.
 */

import type { WialonClient } from './wialon.client.js'
import { fuelSensorsBuiltOn, type WialonSensor } from './wialon.sensors.js'

// ─── raw response shapes ───────────────────────────────────────────────────

export interface ReportCellObject { t?: string; v?: number; x?: number; y?: number }
export type ReportCell = string | number | ReportCellObject | null

export interface ReportRow { c?: ReportCell[] }

export interface ReportTable {
  name?:   string
  label?:  string
  rows?:   number
  header?: string[]
}

/** Tables we know how to read. Anything else in a template is ignored. */
export const FILLINGS_TABLE = 'unit_fillings'
export const THEFTS_TABLE   = 'unit_thefts'

// ─── cell readers ──────────────────────────────────────────────────────────

const isCellObject = (c: ReportCell): c is ReportCellObject =>
  typeof c === 'object' && c !== null

/** Display text of a cell, whichever form it arrived in. */
export function cellText(c: ReportCell): string | null {
  if (c == null) return null
  if (typeof c === 'string') return c.trim() || null
  if (typeof c === 'number') return String(c)
  return c.t?.trim() || null
}

/**
 * Leading number out of a measurement cell: "80.83 l" → 80.83, "0.01 km" → 0.01.
 *
 * Returns null for the blanks Wialon uses for "not applicable" — "", " " and
 * "-----" all appear in live rows. A blank is not a zero: a filling row with no
 * mileage means the odometer was not reported, and recording 0 km would be a
 * measurement we never took.
 */
export function cellNumber(c: ReportCell): number | null {
  const text = cellText(c)
  if (text == null) return null
  const m = /^-?\d+(?:[.,]\d+)?/.exec(text.replace(/\s+/g, ''))
  if (!m) return null
  const n = Number(m[0].replace(',', '.'))
  return Number.isFinite(n) ? n : null
}

/** Unix-seconds timestamp of a time cell, as a Date. */
export function cellDate(c: ReportCell): Date | null {
  if (!isCellObject(c) || typeof c.v !== 'number' || !Number.isFinite(c.v)) return null
  const d = new Date(c.v * 1000)
  return Number.isNaN(d.getTime()) ? null : d
}

const toMl = (litres: number | null): number | null =>
  litres == null ? null : Math.round(litres * 1000)

// ─── header-driven column lookup ───────────────────────────────────────────

/**
 * Find a column by matching its header against patterns, in order.
 *
 * Header labels are operator-authored ("Drained" in one template, "Stolen" in
 * another; "Beginning" vs "Start Time"), so each field lists every spelling
 * seen on the account and takes the first that matches.
 */
export function columnIndex(header: string[] | undefined, patterns: RegExp[]): number {
  if (!header) return -1
  for (const p of patterns) {
    const i = header.findIndex(h => p.test((h ?? '').trim()))
    if (i >= 0) return i
  }
  return -1
}

const at = (row: ReportRow, i: number): ReportCell => (i >= 0 ? row.c?.[i] ?? null : null)

// ─── mapped events ─────────────────────────────────────────────────────────

export interface FuelFillingEvent {
  filledAt:           Date
  filledMl:           number
  initialFuelLevelMl: number | null
  finalFuelLevelMl:   number | null
  location:           string | null
  mileageAtFillKm:    number | null
  /** The row's "Sensor name", where the template has that column. */
  sensor?:            string | null
}

export interface FuelTheftEvent {
  beganAt:            Date
  detectedAt:         Date
  stolenMl:           number
  initialFuelLevelMl: number | null
  finalFuelLevelMl:   number | null
  initialLocation:    string | null
  initialSpeedKmh:    number | null
}

/**
 * `unit_fillings` rows → filling events.
 *
 * A row without a time or without a volume is dropped rather than defaulted:
 * both are the substance of the record, and a filling of "0 L at some point"
 * is not a fact worth storing.
 */
export function mapFillings(table: ReportTable, rows: ReportRow[]): FuelFillingEvent[] {
  const h = table.header
  const iTime    = columnIndex(h, [/^time$/i, /time/i])
  const iInitial = columnIndex(h, [/^initial fuel level$/i, /initial.*level/i])
  const iFilled  = columnIndex(h, [/^filled$/i, /filled/i, /^filling/i])
  const iFinal   = columnIndex(h, [/^final fuel level$/i, /final.*level/i])
  const iPlace   = columnIndex(h, [/^location$/i, /location/i])
  const iMileage = columnIndex(h, [/^mileage$/i])
  const iSensor  = columnIndex(h, [/^sensor name$/i])

  const out: FuelFillingEvent[] = []
  for (const row of rows) {
    const filledAt = cellDate(at(row, iTime))
    const filledMl = toMl(cellNumber(at(row, iFilled)))
    if (!filledAt || filledMl == null || filledMl <= 0) continue

    out.push({
      filledAt,
      filledMl,
      initialFuelLevelMl: toMl(cellNumber(at(row, iInitial))),
      finalFuelLevelMl:   toMl(cellNumber(at(row, iFinal))),
      location:           cellText(at(row, iPlace)),
      mileageAtFillKm:    cellNumber(at(row, iMileage)),
      sensor:             cellText(at(row, iSensor)),
    })
  }
  return out
}

/**
 * `unit_thefts` rows → drain events.
 *
 * Both templates on the account name the columns differently — "Beginning" /
 * "Drained" on the standalone theft report, "Start Time" / "Stolen" inside
 * Advanced Fuel Analysis — hence the alternatives. `detectedAt` falls back to
 * the start time: some drains are instantaneous and both stamps are equal.
 */
export function mapThefts(table: ReportTable, rows: ReportRow[]): FuelTheftEvent[] {
  const h = table.header
  const iBegan   = columnIndex(h, [/^beginning$/i, /^start time$/i, /^begin/i, /start.*time/i])
  const iEnd     = columnIndex(h, [/^time$/i, /^end time$/i])
  const iPlace   = columnIndex(h, [/^initial location$/i, /^start location$/i, /initial.*location/i, /start.*location/i])
  const iStolen  = columnIndex(h, [/^drained$/i, /^stolen$/i, /drained/i, /stolen/i])
  const iInitial = columnIndex(h, [/^initial fuel level$/i, /initial.*level/i])
  const iFinal   = columnIndex(h, [/^final fuel level$/i, /final.*level/i])
  const iSpeed   = columnIndex(h, [/^initial speed$/i, /initial.*speed/i])

  const out: FuelTheftEvent[] = []
  for (const row of rows) {
    const beganAt  = cellDate(at(row, iBegan))
    const stolenMl = toMl(cellNumber(at(row, iStolen)))
    if (!beganAt || stolenMl == null || stolenMl <= 0) continue

    const finalMl   = toMl(cellNumber(at(row, iFinal)))
    // The standalone theft template reports the level AFTER the drain but not
    // before, so the initial level is reconstructed from the two figures it
    // does give. Arithmetic on the provider's own numbers, not an estimate.
    const initialMl = toMl(cellNumber(at(row, iInitial)))
      ?? (finalMl != null ? finalMl + stolenMl : null)

    out.push({
      beganAt,
      detectedAt:         cellDate(at(row, iEnd)) ?? beganAt,
      stolenMl,
      initialFuelLevelMl: initialMl,
      finalFuelLevelMl:   finalMl,
      initialLocation:    cellText(at(row, iPlace)),
      initialSpeedKmh:    cellNumber(at(row, iSpeed)),
    })
  }
  return out
}

// ─── copies of one event ───────────────────────────────────────────────────

/**
 * One event per fill, however many rows the report gave it.
 *
 * Advanced Fuel Analysis lists a filling once PER fuel level sensor (its
 * "Sensor name" column), and some units carry the same sensor more than once.
 * On 2026-12-04 Timsales LOGGER 13 had "Main Tank (Qty 100 L)" three times on
 * io_270 and KAU 669V had its tank sensor twice, so every fill came back as two
 * or three identical rows. The ledger match compares an event with rows stored before
 * the pass, never with a row the same pass just created, so each copy became
 * its own fuel_fillings row: 30 extra on Timsales, 133 on Aquamist.
 *
 * A copy has the same time, volume and levels, to the second and the
 * millilitre. Two real fills on one unit never share all four. The first row
 * is kept.
 */
export function distinctFillings(events: FuelFillingEvent[]): FuelFillingEvent[] {
  return firstOfEach(events, f =>
    [f.filledAt.getTime(), f.filledMl, f.initialFuelLevelMl, f.finalFuelLevelMl].join('|'))
}

/** The same rule for drains: start, end, volume and levels. */
export function distinctThefts(events: FuelTheftEvent[]): FuelTheftEvent[] {
  return firstOfEach(events, t =>
    [t.beganAt.getTime(), t.detectedAt.getTime(), t.stolenMl, t.initialFuelLevelMl, t.finalFuelLevelMl].join('|'))
}

function firstOfEach<T>(events: T[], key: (e: T) => string): T[] {
  const seen = new Set<string>()
  return events.filter(e => {
    const k = key(e)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

// ─── execution ─────────────────────────────────────────────────────────────

export interface ReportTemplate { id: number; n?: string; ct?: string }
export interface WialonResource { id: number; nm?: string; rep?: Record<string, ReportTemplate> }

/**
 * Report templates on a resource.
 *
 * All 32 data flags are requested: resources number eight on this account, so
 * the payload is trivial, and the published flag tables have already proved
 * unreliable here (0x200000/`netconn` had to be found by probing).
 */
export async function listReportTemplates(client: WialonClient, resourceId: number): Promise<ReportTemplate[]> {
  const res = await client.call<{ items?: WialonResource[] }>('core/search_items', {
    spec: { itemsType: 'avl_resource', propName: 'sys_name', propValueMask: '*', sortType: 'sys_name' },
    force: 1,
    flags: 0xFFFFFFFF,
    from: 0,
    to: 0xFFFFFFFF,
  })
  const resource = (res.items ?? []).find(r => r.id === resourceId)
  return Object.values(resource?.rep ?? {})
}

export interface UnitFuelEvents {
  fillings: FuelFillingEvent[]
  thefts:   FuelTheftEvent[]
}

/** Unit data flags for the sensor lookup: base + sensors. */
const UNIT_SENSOR_FLAGS = 0x1 | 0x1000

/**
 * Run one per-unit fuel report and return its filling and drain events.
 *
 * Advanced Fuel Analysis gives a filling once per fuel level sensor, so two
 * rules apply before anything is returned:
 *
 *   1. **A refuel a combined sensor reported is not counted again on its
 *      parts** (dropFillsOnParts). A unit with main + reserve tanks and a
 *      virtual tank over them gave each refuel two or three times, and the
 *      ledger stored them all. A part's fill that the combined sensor did not
 *      report is kept. Drain tables carry no sensor column, so drains are kept
 *      as reported.
 *   2. **Exact copies are dropped** (distinctFillings, distinctThefts).
 *
 * The unit's sensors are read first. If that read fails, the call fails, the
 * same as a failed report, so a refuel is never stored once per sensor again.
 *
 * `cleanup_result` runs even on failure — an abandoned result stays allocated
 * on Wialon's side, and this is called once per vehicle per night.
 */
export async function fetchUnitFuelEvents(
  client: WialonClient,
  opts: { resourceId: number; templateId: number; unitId: number; from: Date; to: Date; maxRows?: number },
): Promise<UnitFuelEvents> {
  const out: UnitFuelEvents = { fillings: [], thefts: [] }
  const maxRows = opts.maxRows ?? 5000

  const unit = await client.call<{ item?: { sens?: Record<string, WialonSensor> } }>('core/search_item', {
    id: opts.unitId, flags: UNIT_SENSOR_FLAGS,
  })
  const builtOn = fuelSensorsBuiltOn(unit?.item?.sens)

  try {
    const res = await client.call<{ reportResult?: { tables?: ReportTable[] } }>('report/exec_report', {
      reportResourceId:  opts.resourceId,
      reportTemplateId:  opts.templateId,
      reportObjectId:    opts.unitId,
      reportObjectSecId: 0,
      interval: {
        from:  Math.floor(opts.from.getTime() / 1000),
        to:    Math.floor(opts.to.getTime() / 1000),
        flags: 0,     // absolute range
      },
    })

    const tables = res.reportResult?.tables ?? []
    for (let i = 0; i < tables.length; i++) {
      const table = tables[i]!
      const name  = table.name ?? ''
      if (name !== FILLINGS_TABLE && name !== THEFTS_TABLE) continue
      const count = Math.min(table.rows ?? 0, maxRows)
      if (count <= 0) continue

      const rows = await client.call<ReportRow[]>('report/select_result_rows', {
        tableIndex: i,
        config: { type: 'range', data: { from: 0, to: count - 1, level: 0 } },
      })
      const list = Array.isArray(rows) ? rows : []

      if (name === FILLINGS_TABLE) out.fillings.push(...mapFillings(table, list))
      else                         out.thefts.push(...mapThefts(table, list))
    }
  } finally {
    await client.call('report/cleanup_result', {}).catch(() => { /* best effort */ })
  }

  const fillings = dropFillsOnParts(out.fillings, builtOn)
  return { fillings: distinctFillings(fillings), thefts: distinctThefts(out.thefts) }
}

/** A part's fill and a combined sensor's fill this close together are one refuel. */
export const SAME_REFUEL_MS = 15 * 60_000

/**
 * The fills left once a refuel that a combined sensor reported is no longer
 * counted again on the sensors it is built from (see fuelSensorsBuiltOn).
 *
 * A part's fill is dropped only when a sensor built on that part has a fill
 * within SAME_REFUEL_MS of it. Across sensors, one refuel's rows are at most a
 * minute apart: KBY 767G's 22 Jan 2026 refuel came at 06:28:24 on the reserve
 * and virtual tanks and 06:28:54 on the main one.
 *
 * A part's fill that no combined sensor reported is kept, because a combined
 * sensor misses real refuels when one of its parts is dead or absent:
 * - Timsales BULLDOZER 08 averages ProbeA and ProbeB. ProbeB (io_273) read
 *   7000 in over 99% of messages on 8 Oct and 2–3 Nov 2026, so the average
 *   halves every change. From 7 Oct to 3 Dec its combined sensor reported no
 *   fill, and ProbeA reported 44.
 * - Aquamist KBY 767G's virtual tank has no fill for four refuels of 190 to
 *   250 L on its main tank: 5, 16 and 20 Dec 2025 and 9 Jan 2026.
 */
export function dropFillsOnParts(fills: FuelFillingEvent[], builtOn: Map<string, Set<string>>): FuelFillingEvent[] {
  if (builtOn.size === 0) return fills
  return fills.filter(f => f.sensor == null || !fills.some(c =>
    c.sensor != null && builtOn.get(c.sensor)?.has(f.sensor!) === true
    && Math.abs(c.filledAt.getTime() - f.filledAt.getTime()) <= SAME_REFUEL_MS))
}

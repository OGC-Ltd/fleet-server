/**
 * The Driver conduct report's incidents, counted as that report counts them,
 * so the Conduct dashboard and its PDF say what the report says (operator,
 * 15 Dec 2026: "make sure that the conduct report reflect what is on the
 * driver conduct").
 *
 * The report works its rows out in the browser (new-ui lib/fleetReports
 * behaviourRows, units from lib/fleetGroups scopeUnits). This is the same
 * arithmetic on the same records. Change one and change the other: when they
 * differ, the dashboard and the report disagree, which is the bug this file
 * was written to end.
 *
 * Six kinds, from the sources the report reads:
 *
 *   Harsh acceleration, braking   notifications HARSH_ACCELERATION / HARSH_BRAKING
 *   Harsh cornering               the Movements events (trackers and the cameras'
 *                                 Harsh turn), only for a period of a day or less
 *                                 (new-ui CORNER_MAX_MS)
 *   No seatbelt, on phone,        the dashcam alarms by their VSS code, from
 *   camera covered                DASHCAM_REACH_DAYS back only, plus what operators
 *                                 logged by hand
 *
 * A row is a TRUCK. The platform units that share a plate are one, and each
 * kind is taken from whichever of its units counted most of it, never added:
 * one event reported by two units is one event. An operator's entry within
 * SAME_INCIDENT_MS of a camera alarm of its kind on the same truck is that
 * alarm, not a second incident.
 */

const DAY_MS = 86_400_000
const EAT_MS = 3 * 3_600_000

export const KINDS = ['accel', 'brake', 'corner', 'seatbelt', 'phone', 'covered'] as const
export type Kind = (typeof KINDS)[number]
/** The report's own names for them, in its order. */
export const KIND_NAMES: Record<Kind, string> = {
  accel: 'Harsh acceleration',
  brake: 'Harsh braking',
  corner: 'Harsh cornering',
  seatbelt: 'No seatbelt',
  phone: 'On phone',
  covered: 'Camera covered',
}
/** The kinds a dashcam reports, and an operator can log by hand. */
export const SEEN_KINDS: Kind[] = ['seatbelt', 'phone', 'covered']

/** VSS alarm codes, as the report reads them (new-ui PHONE_CODES, SEATBELT_CODES, COVER_CODES). */
const CODE_KIND = new Map<number, Kind>([
  [116, 'phone'], [264, 'phone'],
  [125, 'seatbelt'], [51, 'seatbelt'],
  [123, 'covered'], [3, 'covered'],
])
export const ALARM_CODES = [...CODE_KIND.keys()]
export const HARSH_TYPES = ['HARSH_ACCELERATION', 'HARSH_BRAKING']

/** An operator's entry and a camera alarm of one kind this close on one truck are one incident. */
export const SAME_INCIDENT_MS = 5 * 60_000
/**
 * How far back from now the report reads the dashcam alarms (new-ui
 * DASHCAM_DAYS). Before it, no seatbelt, on phone and camera covered count
 * only what operators logged, there as here.
 */
export const DASHCAM_REACH_DAYS = 14
/** Harsh cornering is counted for a period of this long or less (new-ui CORNER_MAX_MS). */
export const CORNER_MAX_MS = DAY_MS

export const fleetDayKey = (ms: number) => new Date(ms + EAT_MS).toISOString().slice(0, 10)

// ── units ───────────────────────────────────────────────────────────────────

/** K, two or three letters, three digits, a letter (new-ui lib/plate). */
const PLATE = /(?<![A-Za-z0-9])(K[A-Z]{2,3}) ?(\d{3}) ?([A-Z])(?![A-Z0-9])/

/** The first Kenyan plate in any of `texts`, written "KCS 969P", or null. */
export function plateIn (...texts: Array<string | null | undefined>): string | null {
  for (const t of texts) {
    const m = typeof t === 'string' ? PLATE.exec(t) : null
    if (m) return `${m[1]} ${m[2]}${m[3]}`
  }
  return null
}

/** "kcs 082m" → "KCS082M". */
export const keyOf = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')

export interface UnitVehicle { id: string; name: string; registrationPlate: string | null; vehicleType?: string | null }
export interface Unit { key: string; plate: string; vehicles: UnitVehicle[] }

/**
 * The report's units for an organisation with no list of its own (new-ui
 * scopeUnits): the vehicles under one plate are one unit, keyed by the plate.
 * The key is also the one a follow-up case carries ("<unit key>|<day>").
 */
export function unitsOf (vehicles: UnitVehicle[]): Unit[] {
  const byKey = new Map<string, Unit>()
  for (const v of vehicles) {
    // The page's vehicle: id = the plate (else the vehicle id), regPlate = the plate in it or the name
    const plate = plateIn(v.registrationPlate, v.name) ?? v.registrationPlate ?? v.id
    const key = keyOf(plate) || keyOf(v.id)
    let u = byKey.get(key)
    if (!u) byKey.set(key, (u = { key, plate, vehicles: [] }))
    u.vehicles.push(v)
  }
  return [...byKey.values()]
}

/** The unit (and which of its vehicles) an event names: by vehicle id, else the plate as written, else its key. */
export function unitFinder (units: Unit[]) {
  const byId = new Map<string, { u: Unit; v: UnitVehicle }>()
  const byPlate = new Map<string, { u: Unit; v: UnitVehicle }>()
  const byKey = new Map<string, { u: Unit; v: UnitVehicle }>()
  for (const u of units) {
    for (const v of u.vehicles) {
      byId.set(v.id, { u, v })
      const id = v.registrationPlate ?? v.id
      if (id) byPlate.set(id, { u, v })
    }
    if (u.vehicles[0]) byKey.set(u.key, { u, v: u.vehicles[0] })
  }
  return (it: { vehicleId?: string | null; plate?: string | null }) =>
    (it.vehicleId ? byId.get(it.vehicleId) : undefined) ??
    (it.plate ? byPlate.get(it.plate) : undefined) ??
    byKey.get(keyOf(it.plate)) ?? null
}

// ── the records, in the shapes they are read in ─────────────────────────────

export interface HarshEvent { id: string; vehicleId: string | null; plate: string | null; at: number; alertType: string }
export interface CameraAlarm { id: string; vehicleId: string | null; plate: string | null; at: number; code: number }
export interface LoggedEntry { id: string; vehicleId: string | null; plate: string | null; at: number; kind: string }
export interface CornerEvent { vehicleId: string | null; plate: string | null; at: number }

/** Inside any of the windows [from, to). */
export type Windows = Array<{ from: number; to: number }>
const inside = (ws: Windows, t: number) => ws.some((w) => t >= w.from && t < w.to)

export interface UnitRow {
  unit: Unit
  accel: number; brake: number; corner: number; seatbelt: number; phone: number; covered: number
  total: number
  /** What operators logged and the cameras did not already count. */
  logged: number
  /** The same counts by fleet day: they add up to the row's own. */
  days: Map<string, number>
}

/**
 * Per unit, its incidents in the windows, as the report's rows. Only units
 * with an incident, or an operator's entry, have a row.
 *
 * `reach`: the dashcam alarms count from this time on (the report reads them
 * DASHCAM_REACH_DAYS back from when it is run); `corners`: the cornering
 * events, or null where the period is too long for them to be read.
 */
export function countIncidents (
  units: Unit[],
  input: { harsh: HarshEvent[]; alarms: CameraAlarm[]; logged: LoggedEntry[]; corners: CornerEvent[] | null },
  windows: Windows,
  reach: number,
): UnitRow[] {
  const find = unitFinder(units)
  // vehicle id → kind → [times]
  const perVehicle = new Map<string, Map<Kind, number[]>>()
  // unit key → kind → [times] of its camera alarms, for the operators' entries
  const alarmTimes = new Map<string, Map<Kind, number[]>>()
  const bump = (it: { vehicleId?: string | null; plate?: string | null }, kind: Kind, t: number, alarm = false) => {
    const hit = find(it)
    if (!hit) return
    let byKind = perVehicle.get(hit.v.id)
    if (!byKind) perVehicle.set(hit.v.id, (byKind = new Map()))
    const list = byKind.get(kind)
    if (list) list.push(t); else byKind.set(kind, [t])
    if (alarm) {
      let seen = alarmTimes.get(hit.u.key)
      if (!seen) alarmTimes.set(hit.u.key, (seen = new Map()))
      const l = seen.get(kind)
      if (l) l.push(t); else seen.set(kind, [t])
    }
  }

  // One notification counted once, however it was read
  const once = new Set<string>()
  for (const e of input.harsh) {
    if (once.has(e.id) || !inside(windows, e.at)) continue
    once.add(e.id)
    if (e.alertType === 'HARSH_ACCELERATION') bump(e, 'accel', e.at)
    else if (e.alertType === 'HARSH_BRAKING') bump(e, 'brake', e.at)
  }
  for (const e of input.corners ?? []) {
    if (inside(windows, e.at)) bump(e, 'corner', e.at)
  }
  const seenAlarm = new Set<string>()
  for (const a of input.alarms) {
    const kind = CODE_KIND.get(a.code)
    if (!kind || a.at < reach || seenAlarm.has(a.id) || !inside(windows, a.at)) continue
    seenAlarm.add(a.id)
    bump(a, kind, a.at, true)
  }

  // Operators' entries: in the period, on a unit in scope, not one a camera already counted
  const manual = new Map<string, Map<Kind, number[]>>()
  const loggedOn = new Set<string>()
  for (const e of input.logged) {
    if (!inside(windows, e.at)) continue
    const hit = find(e)
    if (!hit) continue
    loggedOn.add(hit.u.key)
    const kind = e.kind as Kind
    if (!SEEN_KINDS.includes(kind)) continue
    const near = (alarmTimes.get(hit.u.key)?.get(kind) ?? []).some((t) => Math.abs(t - e.at) <= SAME_INCIDENT_MS)
    if (near) continue
    let m = manual.get(hit.u.key)
    if (!m) manual.set(hit.u.key, (m = new Map()))
    const l = m.get(kind)
    if (l) l.push(e.at); else m.set(kind, [e.at])
  }

  const rows: UnitRow[] = []
  for (const u of units) {
    const counts = { accel: 0, brake: 0, corner: 0, seatbelt: 0, phone: 0, covered: 0 } as Record<Kind, number>
    const days = new Map<string, number>()
    const addDays = (times: number[] | undefined) => {
      for (const t of times ?? []) { const d = fleetDayKey(t); days.set(d, (days.get(d) ?? 0) + 1) }
    }
    for (const k of KINDS) {
      // The unit's count of a kind is its busiest vehicle's
      let best: number[] | undefined
      for (const v of u.vehicles) {
        const l = perVehicle.get(v.id)?.get(k)
        if (l && l.length > (best?.length ?? 0)) best = l
      }
      const hand = manual.get(u.key)?.get(k)
      counts[k] = (best?.length ?? 0) + (hand?.length ?? 0)
      addDays(best)
      addDays(hand)
    }
    const total = KINDS.reduce((n, k) => n + counts[k], 0)
    const logged = SEEN_KINDS.reduce((n, k) => n + (manual.get(u.key)?.get(k)?.length ?? 0), 0)
    if (total > 0 || loggedOn.has(u.key)) rows.push({ unit: u, ...counts, total, logged, days })
  }
  return rows
}

/**
 * The rows' totals as the report's strip gives them: each kind and the
 * vehicles behind it, all of them, and the vehicles in the period (every row,
 * as "1,270 in the period, 109 vehicles" counts them: one with only an
 * operator's entry is one).
 */
export function tallyRows (rows: UnitRow[]) {
  const byKind = KINDS.map((k) => ({
    kind: k,
    type: KIND_NAMES[k],
    count: rows.reduce((n, r) => n + r[k], 0),
    vehicles: rows.filter((r) => r[k] > 0).length,
  }))
  return {
    total: byKind.reduce((n, k) => n + k.count, 0),
    vehicles: rows.length,
    logged: rows.reduce((n, r) => n + r.logged, 0),
    byKind,
  }
}

export const DAY = DAY_MS

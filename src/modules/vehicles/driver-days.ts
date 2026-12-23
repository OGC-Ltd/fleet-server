/**
 * A unit's driver on each day of a period (operator, 2026-12-22: "filter a
 * unit by a period of time to see the driver it was assigned to on each and
 * every single day within the selected period").
 *
 * Two sources:
 *   · vehicle_assignments: the standing posting from a driver list and the
 *     Control Tech run links (`controltech:dispatch|sale:<id>`). A run holds
 *     its truck until the next dispatch (driver-assignment.ts), so a day the
 *     truck stood in the yard still names who holds it; `returnedAt` says when
 *     the yard signed them back in.
 *   · FactorySuite work plans, for an organisation that runs on them (Mufindi):
 *     the operators planned on the machine that day (factory-operators.ts).
 *
 * Every day in the period gets a row, an empty one included, so a day with no
 * driver shows as a gap rather than disappearing. Days are fleet days (EAT).
 */
import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { fleetDayBounds, fleetDayKey } from '../../lib/provider-time.js'
import { UnprocessableError } from '../../core/errors/errors.js'
import { factoryOperatorsFor } from '../planner/work-plans.service.js'
import { coversUntil, isRun } from './driver-assignment.js'
import { getVehicle } from './vehicle.service.js'

/** Longest period one request may ask for. */
export const MAX_DAYS = 92
const DAY_MS = 86_400_000
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export interface HeldSpan {
  userId:       string
  name:         string | null
  phone:        string | null
  employeeId:   string | null
  assignedAt:   Date
  unassignedAt: Date | null
  returnedAt:   Date | null
  notes:        string | null
}

export interface PlannedOperator {
  day:          string
  name:         string
  role:         string | null
  shiftStart:   string | null
  plannedHours: number | null
  activity:     string
  seat:         number
}

export interface DayDriver {
  name:       string
  /** run: a Control Tech dispatch or sale; posting: a standing assignment; work-plan: FactorySuite. */
  source:     'run' | 'posting' | 'work-plan'
  userId?:    string | null
  phone?:     string | null
  employeeId?: string | null
  /** The part of this day the unit was under their name (ISO). */
  from?:      string
  to?:        string
  /** Still holding the unit when the period was read. */
  open?:      boolean
  /** The yard's sign-in for a run, when it fell on this day. */
  returnedAt?: string | null
  role?:      string | null
  shiftStart?: string | null
  plannedHours?: number | null
  activity?:  string
}

export interface DriverDay {
  day:     string
  drivers: DayDriver[]
  /** Gate sign-outs that day; null when the gate log could not be read. */
  signOuts?:   number | null
  /** Gate sign-ins (returns to the yard) that day; null when it could not be read. */
  signIns?:    number | null
  /** Control Tech dispatch and sales runs that started that day. */
  dispatches?: number
  /** Km of the dispatch runs opened that day (opening to closing, as Analytics counts it); null when they could not be read. */
  km?: number | null
}

/** One trip through the gate: a sign-out and the sign-in that closed it. */
export interface GateTrip {
  out: Date
  /** null: no sign-in before the next sign-out, or still out. */
  in:  Date | null
  /** Still out when the log was read (the unit's last trip, no sign-in yet). */
  open: boolean
}

/** One dispatch run: opened (`out`) and closed (`in`, null while open). */
export interface TripKm {
  out:    string
  in:     string | null
  open:   boolean
  /** Km from the dispatch opening to its closing (Trip.mileageKm); null while open or not yet measured. */
  km:     number | null
  source: 'odometer' | 'gps' | null
  /** The run's driver. */
  driver: string | null
}

/** A gate event of this unit, from the Gate log's own types (gate-log.controller). */
export interface GateEvent {
  alertType:  string | null
  occurredAt: Date
}

/** Gate types that mean the unit left, and that it came back. */
export const GATE_OUT_TYPES = ['DISPATCH', 'SALE_DISPATCH', 'GATE_EXIT'] as const
export const GATE_IN_TYPES = ['MOVEMENT_ENTRY', 'SALE_RETURN'] as const

/**
 * One crossing can be written twice (FactorySuite's sign-out and the GPS gate
 * exit, a minute apart), so sign-outs within this window count once,
 * the same five minutes the feed groups by (notifications/movement-window).
 */
const GATE_SAME_MS = 5 * 60_000

/**
 * Arrivals this soon after a sign-out may be the unit reaching the gate on its
 * way OUT: before fleet-server#302 the GPS gate called that an arrival, 39 min
 * after the office sign-out on KDL 249X (21 Dec), and those lines stay in the log.
 */
export const TRIP_SETTLE_MS = 60 * 60_000

/**
 * Pure: the unit's trips, each sign-out paired with the sign-in that closed it
 * (operator, 2026-12-23: a sign-in counts only when a sign-out is waiting).
 *   · Sign-outs within GATE_SAME_MS of each other are one crossing.
 *   · A sign-in with no open sign-out is not a return: KDM 337M crossed the
 *     gate a dozen times from 16 to 21 Dec with no sign-out, and each crossing
 *     read as a sign-in.
 *   · The first sign-in TRIP_SETTLE_MS or more after the sign-out closes the
 *     trip; failing one, the last earlier sign-in does (a short trip).
 * `events` may start before the period (a lookback), so a trip out on 30 Nov
 * and back on 1 Dec is paired; the caller tallies only the days it shows.
 */
export function gateTrips(events: readonly GateEvent[]): GateTrip[] {
  const outs = new Set<string>(GATE_OUT_TYPES)
  const ins = new Set<string>(GATE_IN_TYPES)
  const trips: GateTrip[] = []
  let cur: GateTrip | null = null
  let early: Date | null = null
  let lastOut = -Infinity
  const close = (at: Date | null) => { if (cur) { cur.in = at; cur.open = false; trips.push(cur) } cur = null; early = null }
  for (const e of [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
    const type = e.alertType ?? ''
    const t = e.occurredAt.getTime()
    if (outs.has(type)) {
      if (t - lastOut < GATE_SAME_MS) continue
      lastOut = t
      if (cur) close(early)
      cur = { out: e.occurredAt, in: null, open: true }
      continue
    }
    if (!ins.has(type) || !cur) continue
    if (t - cur.out.getTime() < TRIP_SETTLE_MS) { early = e.occurredAt; continue }
    close(e.occurredAt)
  }
  if (cur) {
    const last: GateTrip = cur
    if (early) close(early)
    else trips.push(last)
  }
  return trips
}

/**
 * Pure: per day, the gate's sign-outs and sign-ins and the runs dispatched
 * (operator, 2026-12-22: "add columns for the number of signouts or signin
 * number of dispatches done on that day"). `events` null = the gate log could
 * not be read, so its two counts are null rather than a false 0.
 */
export function dayCounts(spans: readonly HeldSpan[], events: readonly GateEvent[] | null, days: readonly string[]):
  Map<string, { signOuts: number | null; signIns: number | null; dispatches: number }> {
  const dayOf = (t: Date) => fleetDayKey(t).toISOString().slice(0, 10)
  const out = new Map(days.map((d) => [d, { signOuts: events ? 0 : null, signIns: events ? 0 : null, dispatches: 0 }]))

  const runs = new Set<string>()
  for (const s of spans) {
    if (!isRun(s.notes) || runs.has(s.notes!)) continue
    const row = out.get(dayOf(s.assignedAt))
    if (!row) continue
    runs.add(s.notes!)
    row.dispatches += 1
  }

  if (events) {
    for (const trip of gateTrips(events)) {
      const o = out.get(dayOf(trip.out))
      if (o) o.signOuts! += 1
      const i = trip.in && out.get(dayOf(trip.in))
      if (i) i.signIns! += 1
    }
  }
  return out
}

/** Every `YYYY-MM-DD` from `from` to `to`, both included. */
export function dayKeysBetween(from: string, to: string): string[] {
  const out: string[] = []
  const a = Date.parse(`${from}T00:00:00Z`)
  const b = Date.parse(`${to}T00:00:00Z`)
  for (let t = a; t <= b; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

/** Check a period and give back its days. Throws a 422 the page can show. */
export function periodDays(from: unknown, to: unknown, now = new Date()): string[] {
  if (typeof from !== 'string' || typeof to !== 'string' || !DAY_RE.test(from) || !DAY_RE.test(to)
    || !fleetDayBounds(from) || !fleetDayBounds(to)) {
    throw new UnprocessableError('Give the period as from and to, YYYY-MM-DD')
  }
  if (to < from) throw new UnprocessableError('The period ends before it starts')
  const today = fleetDayKey(now).toISOString().slice(0, 10)
  const end = to > today ? today : to
  if (end < from) throw new UnprocessableError('The period is in the future')
  const days = dayKeysBetween(from, end)
  if (days.length > MAX_DAYS) throw new UnprocessableError(`Pick ${MAX_DAYS} days or fewer`)
  return days
}

/** Pure: each day's holders, clipped to the day, earliest first. */
export function driverDays(spans: readonly HeldSpan[], operators: readonly PlannedOperator[], days: readonly string[], now = new Date()): DriverDay[] {
  return days.map((day) => {
    const b = fleetDayBounds(day)!
    const dayEnd = b.to < now ? b.to : now
    const drivers: DayDriver[] = []
    for (const s of spans) {
      const start = s.assignedAt > b.from ? s.assignedAt : b.from
      // Ends at the sign-in when it came first (operator, 2026-12-23).
      const ends = coversUntil(s)
      const until = ends ?? now
      const end = until < dayEnd ? until : dayEnd
      if (end <= start) continue
      const source = isRun(s.notes) ? 'run' : 'posting'
      const prev = drivers.find((d) => d.userId === s.userId && d.source === source && d.to && Date.parse(d.to) >= start.getTime())
      const back = s.returnedAt && s.returnedAt >= b.from && s.returnedAt < b.to ? s.returnedAt.toISOString() : null
      if (prev) {
        if (end.getTime() > Date.parse(prev.to!)) prev.to = end.toISOString()
        prev.open = prev.open || (!ends && end.getTime() === dayEnd.getTime())
        if (back) prev.returnedAt = back
        continue
      }
      drivers.push({
        name: s.name?.trim() || 'Unnamed driver', source, userId: s.userId,
        phone: s.phone, employeeId: s.employeeId,
        from: start.toISOString(), to: end.toISOString(),
        open: !ends && end.getTime() === dayEnd.getTime(),
        returnedAt: back,
      })
    }
    drivers.sort((x, y) => (x.from ?? '').localeCompare(y.from ?? ''))
    for (const o of operators) {
      if (o.day !== day) continue
      if (drivers.some((d) => d.source === 'work-plan' && d.name === o.name && d.shiftStart === o.shiftStart)) continue
      drivers.push({
        name: o.name, source: 'work-plan', role: o.role, shiftStart: o.shiftStart,
        plannedHours: o.plannedHours, activity: o.activity,
      })
    }
    return { day, drivers }
  })
}

export interface UnitDriverDays {
  vehicleId: string
  plate:     string
  from:      string
  to:        string
  days:      DriverDay[]
  /** Days with at least one driver or operator. */
  coveredDays: number
  /** null: the organisation has no FactorySuite work plans; false: they could not be read. */
  workPlansOk: boolean | null
  /** Dispatch runs opened within the period, oldest first; null when they could not be read. */
  trips: TripKm[] | null
}

/** Most trips one request measures; a unit does a few a day. */
const MAX_TRIPS = 200

/** Pure: who held the unit at that moment (the latest span covering it). */
export function holderAt(spans: readonly HeldSpan[], at: Date): string | null {
  let who: HeldSpan | null = null
  for (const s of spans) {
    if (s.assignedAt <= at) { const ends = coversUntil(s); if (!ends || ends > at) who = s }
  }
  return who ? who.name?.trim() || 'Unnamed driver' : null
}

/**
 * The unit's dispatch runs that started in the period, with the km Analytics
 * counts for them (operator, 2026-12-23: "use the 390km across all"): the
 * trip builder's measure from the dispatch opening to its closing
 * (trip-builder.ts), so the unit's km and the driver's Mileage on Analytics
 * are one figure. A run still open, or closed and not yet measured, has no km.
 */
async function dispatchTripKms(orgId: string, vehicleId: string, start: Date, end: Date): Promise<TripKm[]> {
  const [built, runs] = await Promise.all([
    prisma.trip.findMany({
      where:   { vehicleId, beganAt: { gte: start, lt: end } },
      select:  { dispatchId: true, beganAt: true, endedAt: true, mileageKm: true, driver: { select: { fullName: true } } },
      orderBy: { beganAt: 'asc' },
      take:    MAX_TRIPS,
    }),
    prisma.dispatch.findMany({
      where:   { organisationId: orgId, vehicleId, dispatchedAt: { gte: start, lt: end } },
      select:  { id: true, dispatchedAt: true, actualReturnAt: true, driverName: true },
      orderBy: { dispatchedAt: 'asc' },
      take:    MAX_TRIPS,
    }),
  ])
  const byDispatch = new Map(built.filter((t) => t.dispatchId).map((t) => [t.dispatchId!, t]))
  const out: TripKm[] = built.map((t) => ({
    out: t.beganAt.toISOString(), in: t.endedAt.toISOString(), open: false,
    km: Math.round(t.mileageKm * 10) / 10, source: 'gps',
    driver: t.driver?.fullName?.trim() || null,
  }))
  for (const r of runs) {
    if (byDispatch.has(r.id)) continue
    out.push({
      out: r.dispatchedAt.toISOString(), in: r.actualReturnAt?.toISOString() ?? null, open: !r.actualReturnAt,
      km: null, source: null, driver: r.driverName?.trim() || null,
    })
  }
  return out.sort((x, y) => x.out.localeCompare(y.out)).slice(-MAX_TRIPS)
}

export async function unitDriverDays(orgId: string, vehicleId: string, from: unknown, to: unknown): Promise<UnitDriverDays> {
  const vehicle = await getVehicle(orgId, vehicleId)
  const days = periodDays(from, to)
  const start = fleetDayBounds(days[0]!)!.from
  const end = fleetDayBounds(days[days.length - 1]!)!.to

  const rows = await prisma.vehicleAssignment.findMany({
    where: {
      vehicleId, assignedAt: { lt: end },
      OR: [{ unassignedAt: null }, { unassignedAt: { gt: start } }],
    },
    select: {
      userId: true, assignedAt: true, unassignedAt: true, returnedAt: true, notes: true,
      user: { select: { fullName: true, phone: true, employeeId: true } },
    },
    orderBy: { assignedAt: 'asc' },
  })
  const spans: HeldSpan[] = rows.map((r) => ({
    userId: r.userId, name: r.user.fullName, phone: r.user.phone, employeeId: r.user.employeeId,
    assignedAt: r.assignedAt, unassignedAt: r.unassignedAt, returnedAt: r.returnedAt, notes: r.notes,
  }))

  let operators: PlannedOperator[] = []
  let workPlansOk: boolean | null = null
  try {
    const page = await factoryOperatorsFor(orgId, days[0]!, days[days.length - 1]!)
    if (page.factory !== null) {
      workPlansOk = true
      const plate = vehicle.registrationPlate.replace(/\s+/g, '').toUpperCase()
      for (const op of page.operators) {
        const mine = new Set(op.machines
          .filter((m) => m.vehicleId === vehicleId || (m.plate && m.plate.replace(/\s+/g, '').toUpperCase() === plate))
          .map((m) => m.reference.toLowerCase()))
        if (!mine.size) continue
        for (const l of op.lines) {
          if (!mine.has(l.machine.toLowerCase())) continue
          operators.push({ day: l.day, name: op.name, role: op.role, shiftStart: l.shiftStart, plannedHours: l.plannedHours, activity: l.activity, seat: l.seat })
        }
      }
      operators = operators.sort((a, b) => (a.shiftStart ?? '').localeCompare(b.shiftStart ?? '') || a.seat - b.seat)
    }
  } catch (err) {
    logger.warn({ err, orgId, vehicleId }, 'unit driver days: FactorySuite work plans could not be read')
    workPlansOk = false
  }

  // The unit's gate events, read as the Gate log reads them. FactorySuite's
  // gate lines carry the plate and no vehicle id (notifications/movement-window),
  // so the plate is matched too, with and without its space.
  // A week before the period, so a trip out before it is paired with its
  // sign-in inside it; two days after, so a trip out at its end finds its own.
  const LOOKBACK_MS = 7 * DAY_MS
  const readTo = new Date(Math.min(end.getTime() + 2 * DAY_MS, Date.now()))
  let events: GateEvent[] | null = null
  try {
    const bare = vehicle.registrationPlate.replace(/\s+/g, '')
    const spaced = bare.replace(/^([A-Za-z]+)(\d.*)$/, '$1 $2')
    events = await prisma.notification.findMany({
      where: {
        organisationId: orgId,
        occurredAt: { gte: new Date(start.getTime() - LOOKBACK_MS), lt: readTo },
        alertType: { in: [...GATE_OUT_TYPES, ...GATE_IN_TYPES] },
        OR: [
          { vehicleId },
          { plate: { in: [...new Set([vehicle.registrationPlate, bare, spaced])], mode: 'insensitive' } },
        ],
      },
      select: { alertType: true, occurredAt: true },
    })
  } catch (err) {
    logger.warn({ err, orgId, vehicleId }, 'unit driver days: the gate log could not be read')
  }

  const counts = dayCounts(spans, events, days)
  let trips: TripKm[] | null = null
  try {
    trips = await dispatchTripKms(orgId, vehicleId, start, end)
  } catch (err) {
    logger.warn({ err, orgId, vehicleId }, 'unit driver days: the dispatch runs could not be read')
  }
  const kmByDay = new Map<string, number>()
  for (const t of trips ?? []) {
    if (t.km == null) continue
    const day = fleetDayKey(new Date(t.out)).toISOString().slice(0, 10)
    kmByDay.set(day, (kmByDay.get(day) ?? 0) + t.km)
  }
  const out = driverDays(spans, operators, days).map((d) => ({
    ...d, ...counts.get(d.day),
    km: kmByDay.has(d.day) ? Math.round(kmByDay.get(d.day)! * 10) / 10 : (trips ? 0 : null),
  }))
  return {
    vehicleId, plate: vehicle.registrationPlate, from: days[0]!, to: days[days.length - 1]!,
    days: out, coveredDays: out.filter((d) => d.drivers.length > 0).length, workPlansOk,
    trips,
  }
}

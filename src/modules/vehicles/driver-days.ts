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
import { isRun } from './driver-assignment.js'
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
    const outs = new Set<string>(GATE_OUT_TYPES)
    const ins = new Set<string>(GATE_IN_TYPES)
    let lastOut = -Infinity
    // The sign-in waiting to be counted: only the LAST one before the next
    // sign-out counts (operator, 2026-12-22, "correct them"). Before
    // fleet-server#302 the GPS gate called a signed-out unit reaching the gate
    // on its way out an arrival (KDL 249X, 21 Dec: four sign-ins for two
    // trips), and those lines are still in the log; the real return is the
    // later one. One unit comes back once per time it went out.
    let pendingIn: Date | null = null
    const countIn = () => {
      if (!pendingIn) return
      const row = out.get(dayOf(pendingIn))
      if (row) row.signIns! += 1
      pendingIn = null
    }
    for (const e of [...events].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
      const type = e.alertType ?? ''
      if (ins.has(type)) { pendingIn = e.occurredAt; continue }
      if (!outs.has(type)) continue
      const t = e.occurredAt.getTime()
      if (t - lastOut < GATE_SAME_MS) continue
      lastOut = t
      countIn()
      const row = out.get(dayOf(e.occurredAt))
      if (row) row.signOuts! += 1
    }
    countIn()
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
      const until = s.unassignedAt ?? now
      const end = until < dayEnd ? until : dayEnd
      if (end <= start) continue
      const source = isRun(s.notes) ? 'run' : 'posting'
      const prev = drivers.find((d) => d.userId === s.userId && d.source === source && d.to && Date.parse(d.to) >= start.getTime())
      const back = s.returnedAt && s.returnedAt >= b.from && s.returnedAt < b.to ? s.returnedAt.toISOString() : null
      if (prev) {
        if (end.getTime() > Date.parse(prev.to!)) prev.to = end.toISOString()
        prev.open = prev.open || (!s.unassignedAt && end.getTime() === dayEnd.getTime())
        if (back) prev.returnedAt = back
        continue
      }
      drivers.push({
        name: s.name?.trim() || 'Unnamed driver', source, userId: s.userId,
        phone: s.phone, employeeId: s.employeeId,
        from: start.toISOString(), to: end.toISOString(),
        open: !s.unassignedAt && end.getTime() === dayEnd.getTime(),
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
  let events: GateEvent[] | null = null
  try {
    const bare = vehicle.registrationPlate.replace(/\s+/g, '')
    const spaced = bare.replace(/^([A-Za-z]+)(\d.*)$/, '$1 $2')
    events = await prisma.notification.findMany({
      where: {
        organisationId: orgId,
        occurredAt: { gte: start, lt: end },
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
  const out = driverDays(spans, operators, days).map((d) => ({ ...d, ...counts.get(d.day) }))
  return {
    vehicleId, plate: vehicle.registrationPlate, from: days[0]!, to: days[days.length - 1]!,
    days: out, coveredDays: out.filter((d) => d.drivers.length > 0).length, workPlansOk,
  }
}

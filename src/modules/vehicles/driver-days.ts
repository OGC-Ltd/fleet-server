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

  const out = driverDays(spans, operators, days)
  return {
    vehicleId, plate: vehicle.registrationPlate, from: days[0]!, to: days[days.length - 1]!,
    days: out, coveredDays: out.filter((d) => d.drivers.length > 0).length, workPlansOk,
  }
}

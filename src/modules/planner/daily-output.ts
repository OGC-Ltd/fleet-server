import { Prisma } from '../../../generated/prisma/client.js'
import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { NotFoundError } from '../../core/errors/errors.js'
import { lineWindow } from './factory-supervisors.js'
import { hasFactory } from './output-log.js'
import { foldName } from './work-plan-match.js'
import type { ShiftFuelling } from './shift-fuel.js'
import { eatToday, factoryFuelShiftsFor, machineRates, machineRatesNow, measureLines, readEngineSpans } from './work-plans.service.js'
import type { SaveDailyOutput } from './planner.schema.js'

/**
 * Reports › Daily Output (user, 1 Jan 2027): every unit on the approved work
 * plans of a day with what the system already knows (operator, planned output,
 * engine hours, distance, fuel), where the Offgrid group fills in the actual
 * output, one line at a time, saved as it is typed.
 *
 * The figures of a past day are the kept ones (fuel-befores), the same the
 * Fuel page and the reports show; a day not kept yet is measured as the Fuel
 * page does. Where staff changed a line's working time the figures are
 * measured over that time (measureLines) and stored with the row, so a month
 * is not measured again on every read. The plan itself is never changed, and
 * no other page uses the changed time.
 *
 * FactorySuite can take ten seconds or more to give today's fuel, so the page
 * first asks for what is already here (`ready`): the units, what was filled in
 * and the kept figures. `complete` says whether any figure is still to be read.
 *
 * Each line says whether its unit has a fuel probe and its burn rate, which the
 * page groups by and the report can be limited to (user, 1 Jan 2027).
 */

export interface LineFigures {
  hours: number | null
  km: number | null
  issuedL: number | null
  /** The part of issuedL that went in between the two tank readings. */
  addedL: number | null
  /** The tank as the work began, what was used, and the tank at the end. */
  tankL: number | null
  usedL: number | null
  leftL: number | null
  vehicleId: string | null
}

const NONE: LineFigures = { hours: null, km: null, issuedL: null, addedL: null, tankL: null, usedL: null, leftL: null, vehicleId: null }
/** A figure read this long after the time ended is final: late tracker messages are in by then. */
const SETTLED_MS = 3 * 3_600_000

type Line = { machine?: string; activity?: string; operator?: string | null; supervisor?: string | null; workLocation?: string | null
  shiftStart?: string | null; plannedHours?: number | null; expectedOutput?: number | null; outputUnit?: string | null; unit?: string | null
  litresRequested?: number | null; fullTank?: boolean; active?: boolean }

const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))
/** "18:00" to "06:00" is 12 hours: an end at or before the start is the next day's. */
export const hoursBetween = (start: string, end: string): number => ((minutes(end) - minutes(start) + 1440) % 1440 || 1440) / 60
const clockAt = (t: Date) => new Date(t.getTime() + 3 * 3_600_000).toISOString().slice(11, 16)
const added = (fs: Array<Pick<ShiftFuelling, 'litres' | 'counted'>>) =>
  Math.round(fs.reduce((s, f) => s + (f.counted === false ? 0 : f.litres ?? 0), 0) * 100) / 100
const fuellings = (v: unknown) => (Array.isArray(v) ? v as ShiftFuelling[] : [])
/** The machine as people write it: "FT-01" and "FT 1" are one. */
const machineKey = (s: string) => foldName(s).replace(/[^A-Z0-9]/gi, '').toUpperCase().replace(/^([A-Z]+)0+(?=\d)/, '$1')

interface Use { start: string; end: string; hours: number | null; km: number | null; issuedL: number; shiftStartL: number | null
  consumedL: number | null; endL: number | null; ahead: boolean; fuellings: ShiftFuelling[] }
const figuresOf = (u: Use, vehicleId: string | null): LineFigures => (u.ahead ? { ...NONE, vehicleId } : {
  hours: u.hours, km: u.km, issuedL: u.issuedL, addedL: added(u.fuellings), tankL: u.shiftStartL, usedL: u.consumedL, leftL: u.endL, vehicleId,
})

/** A day whose figures cannot be read shows its units without them: the output can still be filled in. */
const orBlank = async <T>(read: Promise<T>, day: string): Promise<T | null> => read.catch((err: unknown) => {
  logger.warn({ err, day }, 'Daily output: the tracker figures of this day could not be read')
  return null
})

type Item = Prisma.FactorySuiteWorkPlanItemGetPayload<{ select: { lineId: true; day: true; machine: true; department: true; shiftNo: true; line: true } }>
type Entry = Prisma.OutputLogEntryGetPayload<object>
const ITEM = { lineId: true, day: true, machine: true, department: true, shiftNo: true, line: true } as const

/** The figures of the lines whose working time was changed: the stored ones, or measured and stored while not final. */
async function changedFigures(organisationId: string, entries: Entry[], now: Date, ready: boolean): Promise<{ out: Map<string, LineFigures>; complete: boolean }> {
  const out = new Map<string, LineFigures>()
  const byDay = new Map<string, Entry[]>()
  for (const e of entries) {
    if (!e.lineId || !e.startTime || !e.endTime) continue
    const w = lineWindow(e.day, e.startTime, hoursBetween(e.startTime, e.endTime))!
    if (e.figures && e.measuredAt && e.measuredAt.getTime() >= w.end.getTime() + SETTLED_MS) {
      out.set(e.lineId, e.figures as unknown as LineFigures)
    } else byDay.set(e.day, [...(byDay.get(e.day) ?? []), e])
  }
  if (ready) {
    for (const e of [...byDay.values()].flat()) if (e.figures) out.set(e.lineId!, e.figures as unknown as LineFigures)
    return { out, complete: byDay.size === 0 }
  }
  // A day at a time: each is a read of the telemetry
  for (const [day, es] of byDay) {
    const got = await orBlank(measureLines(organisationId, day, new Map(es.map(e => [e.lineId!, { start: e.startTime!, hours: hoursBetween(e.startTime!, e.endTime!) }])), now), day)
    for (const e of es) {
      const g = got?.get(e.lineId!)
      if (!g) continue
      const figures = figuresOf(g.use as unknown as Use, g.vehicleId)
      out.set(e.lineId!, figures)
      // Only over the times it was measured for: someone may have changed them since
      await prisma.outputLogEntry.updateMany({
        where: { id: e.id, startTime: e.startTime, endTime: e.endTime },
        data: { figures: figures as unknown as Prisma.InputJsonValue, measuredAt: now },
      })
    }
  }
  return { out, complete: true }
}

/** The figures over the plan's own time: kept for a past day, else measured as the Fuel page measures them. */
async function planFigures(organisationId: string, items: Item[], today: string, ready: boolean): Promise<{ out: Map<string, LineFigures & { shared: string }>; complete: boolean }> {
  const out = new Map<string, LineFigures & { shared: string }>()
  if (!items.length) return { out, complete: true }
  const kept = await prisma.factorySuiteFuelBefore.findMany({
    where: { organisationId, lineId: { in: items.map(i => i.lineId) } },
    select: { lineId: true, day: true, machine: true, vehicleId: true, windowStart: true, hours: true, km: true, issuedL: true, shiftFuellings: true, shiftStartL: true, consumedL: true, endL: true },
  })
  for (const k of kept) {
    if (k.day >= today) continue
    out.set(k.lineId, {
      hours: k.hours, km: k.km, issuedL: k.issuedL, addedL: k.issuedL == null ? null : added(fuellings(k.shiftFuellings)),
      tankL: k.shiftStartL, usedL: k.consumedL, leftL: k.endL, vehicleId: k.vehicleId,
      shared: `${foldName(k.machine)}|${k.windowStart?.toISOString() ?? k.lineId}`,
    })
  }
  const left = [...new Set(items.filter(i => !out.has(i.lineId)).map(i => i.day))].sort()
  if (ready) return { out, complete: left.length === 0 }
  for (const day of left) {
    const [live, units] = await Promise.all([
      orBlank(factoryFuelShiftsFor(organisationId, day, day), day),
      prisma.vehicle.findMany({ where: { organisationId, equipmentReference: { not: null } }, select: { id: true, equipmentReference: true } }),
    ])
    if (!live || live.factory === null) continue
    const idOf = new Map(units.map(u => [foldName(u.equipmentReference!), u.id]))
    for (const m of live.machines) {
      for (const u of m.windows as unknown as Array<Use & { lineIds: string[] }>) {
        for (const id of u.lineIds) {
          if (!out.has(id)) out.set(id, { ...figuresOf(u, idOf.get(foldName(m.machine)) ?? null), shared: `${foldName(m.machine)}|${u.start}` })
        }
      }
    }
  }
  return { out, complete: true }
}

/** The approved lines given, each as the page shows it. */
async function linesOf(organisationId: string, items: Item[], entries: Entry[], scope: ReadonlySet<string> | null, now: Date, ready = false) {
  const mine = new Map(entries.filter(e => e.lineId).map(e => [e.lineId!, e]))
  const [{ out: plan, complete: planDone }, { out: changed, complete: changedDone }] = await Promise.all([
    planFigures(organisationId, items.filter(i => !mine.get(i.lineId)?.startTime), eatToday(now.getTime()), ready),
    changedFigures(organisationId, entries, now, ready),
  ])
  const lines = items.map(i => {
    const l = (i.line ?? {}) as Line
    const e = mine.get(i.lineId)
    const w = lineWindow(i.day, l.shiftStart ?? null, l.plannedHours ?? null)
    const planStart = w ? clockAt(w.start) : null, planEnd = w ? clockAt(w.end) : null
    const own = Boolean(e?.startTime && e.endTime)
    const f = (own ? changed.get(i.lineId) : plan.get(i.lineId)) ?? NONE
    const hidden = scope != null && f.vehicleId != null && !scope.has(f.vehicleId)
    const { vehicleId, ...shown } = hidden ? { ...NONE, issuedL: f.issuedL, addedL: f.addedL, vehicleId: null } : f
    return {
      lineId: i.lineId, day: i.day, machine: i.machine, department: i.department, activity: l.activity ?? null,
      operator: l.operator ?? null, supervisor: l.supervisor ?? null, location: l.workLocation ?? null, shiftNo: i.shiftNo,
      planned: l.expectedOutput ?? null, unit: l.outputUnit?.trim() || l.unit?.trim() || null,
      plannedFuelL: l.fullTank ? null : l.litresRequested ?? null, fullTank: Boolean(l.fullTank),
      planStart, planEnd, planHours: l.plannedHours ?? null,
      start: own ? e!.startTime : planStart, end: own ? e!.endTime : planEnd,
      shiftHours: own ? hoursBetween(e!.startTime!, e!.endTime!) : l.plannedHours ?? null, changed: own,
      hours: shown.hours, km: shown.km, issuedL: shown.issuedL, addedL: shown.addedL, tankL: shown.tankL, usedL: shown.usedL, leftL: shown.leftL,
      /** Lines with one value here carry one and the same stretch's figures: count it once. */
      shared: own ? i.lineId : plan.get(i.lineId)?.shared ?? i.lineId,
      vehicleId,
      typed: Boolean(e?.outputTyped), actual: e?.outputTyped ? e.actual : null,
      savedBy: e?.savedByName ?? null, savedAt: e?.savedAt.toISOString() ?? null,
    }
  })
  return { lines, complete: planDone && changedDone }
}

/** A unit has a fuel probe when the register says so, or its tank was read on the day or in the 14 days before it. */
const PROBE_DAYS = 14
const dayBefore = (day: string, n: number) => new Date(Date.parse(day) - n * 86_400_000).toISOString().slice(0, 10)
/** The register alone will not do: on 31 Dec 2026, 32 of Mufindi's planned units it has as without one sent tank readings. */
async function probesOver(organisationId: string, from: string, to: string): Promise<(machine: string, day: string) => boolean> {
  const [fitted, read] = await Promise.all([
    prisma.vehicle.findMany({ where: { organisationId, fuelSensorFitted: true, equipmentReference: { not: null } }, select: { equipmentReference: true } }),
    prisma.factorySuiteFuelBefore.findMany({
      where: { organisationId, day: { gte: dayBefore(from, PROBE_DAYS), lte: to }, OR: [{ shiftStartL: { not: null } }, { endL: { not: null } }] },
      select: { machine: true, day: true }, distinct: ['machine', 'day'],
    }),
  ])
  const has = new Set(fitted.map(v => foldName(v.equipmentReference!)))
  const days = new Map<string, string[]>()
  for (const r of read) days.set(foldName(r.machine), [...(days.get(foldName(r.machine)) ?? []), r.day])
  return (machine, day) => {
    const m = foldName(machine), since = dayBefore(day, PROBE_DAYS)
    return has.has(m) || Boolean(days.get(m)?.some(d => d >= since && d <= day))
  }
}

/** The approved plan lines of from..to with their figures and entries, and the uploaded entries of those days. */
export async function dailyOutputFor(
  organisationId: string, from: string, to: string, scope: ReadonlySet<string> | null = null, spans = false, now = new Date(), ready = false,
) {
  if (!(await hasFactory(organisationId))) return { from, to, lines: [], uploaded: [], complete: true, fetchedAt: now.toISOString() }
  const [all, entries] = await Promise.all([
    prisma.factorySuiteWorkPlanItem.findMany({
      where: { organisationId, day: { gte: from, lte: to }, status: 'APPROVED' }, select: ITEM,
      orderBy: [{ day: 'asc' }, { department: 'asc' }, { machine: 'asc' }, { shiftNo: 'asc' }, { lineId: 'asc' }],
    }),
    prisma.outputLogEntry.findMany({
      where: { organisationId, day: { gte: from, lte: to } }, orderBy: [{ day: 'asc' }, { sheet: 'asc' }, { rowNumber: 'asc' }, { id: 'asc' }],
    }),
  ])
  let items = all.filter(i => (i.line as Line | null)?.active !== false)
  const onPlan = items
  // The report prints only the units filled in: a month of every unit is a long read for nothing
  if (spans) {
    const given = new Set(entries.filter(e => e.actual != null).map(e => `${e.day}|${machineKey(e.machine)}`))
    items = items.filter(i => given.has(`${i.day}|${machineKey(i.machine)}`))
  }
  const ids = new Set(items.map(i => i.lineId))
  const [{ lines, complete }, rates, probed] = await Promise.all([
    linesOf(organisationId, items, entries.filter(e => e.lineId && ids.has(e.lineId)), scope, now, ready),
    // The report needs them; the page shows its units without them when the register does not answer
    spans ? machineRates() : ready ? machineRatesNow() : machineRates().catch((err: unknown) => {
      logger.warn({ err }, 'Daily output: the burn rates could not be read')
      return null
    }),
    probesOver(organisationId, from, to),
  ])
  const engine = spans ? await readEngineSpans(lines.flatMap(l => {
    const w = lineWindow(l.day, l.start, l.shiftHours)
    return l.vehicleId && w ? [{ key: l.lineId, vehicleId: l.vehicleId, ...w }] : []
  })) : null
  return {
    from, to,
    lines: lines.map(({ vehicleId: _hidden, ...l }) => {
      const r = rates?.get(foldName(l.machine)), s = engine?.get(l.lineId)
      const kit = {
        probe: l.tankL != null || l.leftL != null || probed(l.machine, l.day),
        // Left out when the register could not be read, which is not the same as no burn rate
        ...(rates ? { basis: r?.basis ?? null, rate: r?.rate ?? null } : {}),
      }
      return spans ? { ...l, ...kit, engineFrom: s?.from.toISOString() ?? null, engineTo: s?.to.toISOString() ?? null } : { ...l, ...kit }
    }),
    // Every shift on the plans by machine and start, so the report can say how many units it covers of how many
    ...(spans ? {
      planned: onPlan.map(i => ({
        machine: machineKey(i.machine), at: `${i.day}T${((i.line as Line | null)?.shiftStart ?? '06:00').slice(0, 5)}`, department: i.department,
        probe: probed(i.machine, i.day), rate: rates?.get(foldName(i.machine))?.rate ?? null,
      })),
    } : {}),
    uploaded: entries.filter(e => !e.lineId && e.actual != null).map(e => ({
      day: e.day, machine: e.machine, department: e.department, planned: e.planned, actual: e.actual, unit: e.unit, sheet: e.sheet, row: e.rowNumber,
    })),
    complete: complete && rates != null,
    fetchedAt: now.toISOString(),
  }
}

/** Saves one line's output, its working time, or both; only what was sent changes. */
export async function saveDailyOutputFor(
  organisationId: string, lineId: string, by: { id: string | null; name: string | null }, body: SaveDailyOutput,
  scope: ReadonlySet<string> | null = null, now = new Date(),
) {
  const item = (await hasFactory(organisationId))
    ? await prisma.factorySuiteWorkPlanItem.findFirst({ where: { organisationId, lineId, status: 'APPROVED' }, select: ITEM })
    : null
  if (!item) throw new NotFoundError('Approved work plan line')
  const l = (item.line ?? {}) as Line
  const w = lineWindow(item.day, l.shiftStart ?? null, l.plannedHours ?? null)
  // The plan's own time typed back in is no change
  const same = body.start != null && w != null && clockAt(w.start) === body.start && clockAt(w.end) === body.end
  const data = {
    ...(body.actual !== undefined ? { actual: body.actual, outputTyped: true } : {}),
    ...(body.start !== undefined ? {
      startTime: same ? null : body.start, endTime: same ? null : body.end ?? null, figures: Prisma.DbNull, measuredAt: null,
    } : {}),
    planned: l.expectedOutput ?? null, unit: l.outputUnit?.trim() || l.unit?.trim() || null, department: item.department,
    savedById: by.id, savedByName: by.name, savedAt: now,
  }
  const entry = await prisma.outputLogEntry.upsert({
    where: { organisationId_lineId: { organisationId, lineId } },
    create: { organisationId, lineId, day: item.day, machine: item.machine, ...data },
    update: data,
  })
  // An output changes no figure, so its answer does not wait for them: those not here yet are left out of it
  const { lines: [line], complete } = await linesOf(organisationId, [item], [entry], scope, now, body.start === undefined)
  const { vehicleId: _hidden, ...shown } = line!
  if (complete) return shown
  const { hours: _h, km: _k, issuedL: _i, addedL: _a, tankL: _t, usedL: _u, leftL: _l, shared: _s, ...saved } = shown
  return saved
}

/**
 * FactorySuite's records behind Reports › Operations performance (Mufindi,
 * operator 2026-12-02): what the platform did not read before, for one month
 * (pure; no I/O; work-plans.service factoryOpsFor reads them).
 *
 *  - Every pump fill's voucher (`GET /fuel/sivs`): the fuel point that
 *    dispensed it, the guard who witnessed it, who confirmed its round, how the
 *    operator was identified, the voucher's own flags, its photos' labels and
 *    the probe's room in the tank before the fill. With the request the fill
 *    answered (`GET /fuel/requests`): its litres, or none for a full tank.
 *  - The month's plan headers: their status and who reviewed them, and the
 *    departments' plans sent by 16:00 the day before (plan-submissions.ts),
 *    over every day from the month's first plan.
 *  - The approved lines' planned output, summed by department and unit as
 *    entered (`expectedOutput`, `outputUnit`), and line by line with the line's
 *    machine, activity and planned hours, so the report can judge each one.
 *  - Field audits, checks and sightings, counted, with those entered as
 *    "Test Data"; and each sighting: when, the department, supervisor and
 *    machine, and how far outside its planned area it was.
 *  - Each work location's geofence (work-plan-match.ts fenceForLocation, as the
 *    Live Map's Work plans places it) with its outline, and the organisation's
 *    road corridors, for the report's cover map.
 *  - The whole machine register's category and rate (`GET /machines`): the
 *    report's machine types come from the category, and the Fuel page's read
 *    carries only the machines on its plans and requests.
 */

import type {
  RaiFactorySuiteFieldRow,
  RaiFactorySuiteFuelRequestRow,
  RaiFactorySuiteMachineRow,
  RaiFactorySuiteSivRow,
  RaiFactorySuiteWorkPlanRow,
} from '../../providers/raifactorysuite/raifactorysuite.client.js'
import { addDays, buildPlanSubmissions } from './plan-submissions.js'
import { fenceForLocation, type FenceRef } from './work-plan-match.js'

/** The feeds' row limit: a read that came back this full may be cut short. */
export const OPS_ROW_LIMIT = 1000
/** Days in one read of the fills: about 100 fills a day at most, so under the limit. */
export const OPS_CHUNK_DAYS = 7
/**
 * Days in one read of the fills (the pump vouchers, /fuel/sivs) for the Operations report.
 * FactorySuite answers that feed at about 40 ms a voucher, so 1 to 7 Dec (516 vouchers) took
 * 19.7 s and passed the client's 20 s limit, and the whole report failed (9 Dec 2026). Two days
 * came back in 11 s at most, read alongside each other; one day was no faster, as the feed slows
 * when asked for many days at once.
 */
export const FILL_CHUNK_DAYS = 2
/**
 * Voucher reads in flight at once. FactorySuite answers one read after another, so asking for a
 * whole month at once left every read waiting behind the rest: 1 to 22 Dec (11 reads, 1,500
 * vouchers) took 20 to 37 s a read, all past the 20 s limit, and December's report could not be
 * made (23 Dec 2026). Three at a time came back in 12 s at most, and the month in the same 38 s.
 */
export const FILL_PARALLEL = 3
/** A read whose last day is this many days before today is over: its vouchers are kept (ops-fills-store.ts). */
export const FILL_KEEP_AFTER_DAYS = 3
/**
 * Days in one read of the fuel requests: Mufindi made up to 227 a day in late
 * November, so 7 days (1,289 from 23 to 29 Nov) passed the feed's limit and
 * the read stopped at 1000.
 */
export const REQUEST_CHUNK_DAYS = 3
/** Days of requests read before the month: a fill may answer a request made for the day before. */
export const REQUEST_LEAD_DAYS = 2
/** Who FactorySuite's test entries are by. */
const TEST_ENTRY = 'test data'

export interface OpsFill {
  /** The issue's id */
  id: string
  siv: string | null
  /** The fill's day (YYYY-MM-DD) */
  day: string
  machine: string
  department: string | null
  litres: number
  requestId: string | null
  /** The request it answered: its litres (null for a full tank); null when no request was found. */
  request: { litres: number | null; fullTank: boolean } | null
  /** When fuelling began, offsetless EAT wall clock */
  startedAt: string | null
  /** The machine's meter read at the pump */
  meter: number | null
  /** FactorySuite's probe check: MATCH, MISMATCH, NO_SENSOR, NO_READING or null */
  sensorCheck: string | null
  sensorRiseL: number | null
  /** The room the probe showed in the tank before the fill */
  sensorRoomL: number | null
  flags: string[]
  /** The fuel point that dispensed it, as FactorySuite spells it */
  dispenser: string | null
  guard: string | null
  confirmedBy: string | null
  operatorConfirmed: string | null
  photos: string[]
}

export interface OpsPlan {
  planCode: string
  department: string
  day: string
  status: string
  submittedAt: string | null
  reviewedBy: string | null
}

export interface OpsOnTime {
  from: string
  to: string
  days: number
  /**
   * `lateAdded`: late days whose first plan was on time, so only a plan added after the cut-off was late
   * (user, 3 Dec 2026: 24 of November's 48 late days)
   */
  departments: { department: string; onTime: number; late: number; lateAdded: number; none: number }[]
}

/** A supervisor's sighting of a machine at work (EAT wall clock), against the machine's planned area */
export interface OpsSighting {
  seenAt: string
  department: string | null
  supervisor: string | null
  machine: string | null
  /** null: the line named no planned area */
  inside: boolean | null
  metresOutside: number | null
}

export interface OpsField {
  audits: number | null
  auditsTest: number | null
  checks: number | null
  checksTest: number | null
  sightings: number | null
  /** The month's sightings one by one, oldest first (null: the feed failed) */
  sightingRows: OpsSighting[] | null
}

/** One approved line's planned output as entered, with what the line planned for it */
export interface OpsOutputLine {
  /** FactorySuite's plan line, which a figure typed on the Daily Output page names */
  lineId: string
  department: string
  day: string
  machine: string | null
  activity: string | null
  unit: string | null
  quantity: number
  plannedHours: number | null
  plannedKm: number | null
}

export interface OpsPlace {
  location: string
  fenceId: string
  fence: string
  ring: [number, number][]
}

export interface FactoryOps {
  factory: string
  from: string
  to: string
  fills: OpsFill[]
  plans: OpsPlan[]
  /** Planned output on approved lines: department, the unit as entered, the quantity summed */
  output: { department: string; unit: string | null; quantity: number }[]
  /**
   * The same lines one by one, so a quantity no machine could deliver in its shift can be named (user, 3 Dec
   * 2026: a water bowser's 80,000 km in 8 h, a pump's 24,000,000 L in 10 h)
   */
  outputLines: OpsOutputLine[]
  onTime: OpsOnTime | null
  field: OpsField
  places: OpsPlace[]
  roads: { name: string; line: [number, number][] }[]
  /**
   * Every machine on the register: its category, its rate (L/h for HOUR, km/L for KM_PER_LITRE), and its
   * status now ("AVAILABLE", "BROKEN_DOWN", "IN_WORKSHOP") with the day it went down and why. The status is
   * the register's at the read, so a machine repaired since shows no down day.
   */
  register: {
    reference: string; category: string | null; basis: string | null; rate: number | null
    status: string | null; downSince: string | null; downReason: string | null
  }[]
  /** A read came back at the row limit, so a figure may be short */
  capped: string[]
}

/** A fence as the service reads it, with its geometry. */
export interface OpsFence extends FenceRef {
  polygonCoords: unknown
  centerLat: number | null
  centerLng: number | null
  radiusM: number | null
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** `fn` over `items`, at most `n` at a time; the answers in the order of `items`. The first failure fails the lot. */
export async function inTurns<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let failed = false
  const lane = async () => {
    while (!failed && next < items.length) {
      const i = next++
      try { out[i] = await fn(items[i]!) } catch (err) { failed = true; throw err }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, lane))
  return out
}

/** Whether a read ending on `last` is over at `today`: FILL_KEEP_AFTER_DAYS or more before it. */
export const fillsOver = (last: string, today: string) => addDays(last, FILL_KEEP_AFTER_DAYS) <= today

/** `from`..`to` (inclusive) in reads of at most `n` days, oldest first. */
export function dayChunks(from: string, to: string, n = OPS_CHUNK_DAYS): [string, string][] {
  const out: [string, string][] = []
  for (let a = from; a <= to; a = addDays(a, n)) {
    const b = addDays(a, n - 1)
    out.push([a, b < to ? b : to])
  }
  return out
}

/** One fill from its voucher, or null when it has no issue, day or machine. */
export function opsFill(s: RaiFactorySuiteSivRow, requests: Map<string, RaiFactorySuiteFuelRequestRow>): OpsFill | null {
  const i = s.issue
  const day = String(i?.issueDate ?? '').slice(0, 10)
  if (!i || !DAY.test(day) || !text(i.machine)) return null
  const r = i.requestId ? requests.get(i.requestId) : undefined
  return {
    id: String(i.id ?? s.siv ?? ''),
    siv: text(s.siv) ?? text(i.siv),
    day,
    machine: i.machine.trim(),
    department: text(i.department),
    litres: num(i.quantityIssued) ?? 0,
    requestId: text(i.requestId),
    request: r ? { litres: num(r.litresRequested), fullTank: Boolean(r.fullTank) || num(r.litresRequested) == null } : null,
    startedAt: text(i.fuelingStart),
    meter: num(i.physicalReading),
    sensorCheck: text(i.sensorCheck),
    sensorRiseL: num(i.sensorRiseLitres),
    sensorRoomL: num(i.sensorRoomLitres),
    flags: (s.flags ?? []).filter((f): f is string => typeof f === 'string' && f.trim() !== ''),
    dispenser: text(s.people?.dispenser),
    guard: text(s.people?.guard),
    confirmedBy: text(s.people?.roundConfirmedBy),
    operatorConfirmed: text(s.people?.operatorConfirmed),
    photos: (s.photos ?? []).map(p => text(p?.label)).filter((l): l is string => l != null),
  }
}

/** A fence's outline as [lng, lat] points: its polygon, a LINE's centre line, or a circle drawn in 32 steps. */
export function fenceOutline(f: OpsFence): [number, number][] | null {
  if (Array.isArray(f.polygonCoords)) {
    const pts = (f.polygonCoords as unknown[])
      .map(p => (Array.isArray(p) && num(p[0]) != null && num(p[1]) != null ? [p[0] as number, p[1] as number] as [number, number] : null))
      .filter((p): p is [number, number] => p != null)
    if (pts.length >= 2) return pts
  }
  if (f.centerLat != null && f.centerLng != null && f.radiusM) {
    const dLat = f.radiusM / 111_320
    const dLng = dLat / Math.cos((f.centerLat * Math.PI) / 180)
    return Array.from({ length: 33 }, (_, k) => {
      const a = (2 * Math.PI * k) / 32
      return [f.centerLng! + dLng * Math.cos(a), f.centerLat! + dLat * Math.sin(a)] as [number, number]
    })
  }
  return null
}

/** Dated in `from`..`to` by the first of its date fields. */
const inRange = (r: RaiFactorySuiteFieldRow, from: string, to: string, keys: (keyof RaiFactorySuiteFieldRow)[]) => {
  const d = keys.map(k => String(r[k] ?? '').slice(0, 10)).find(x => DAY.test(x))
  return d != null && d >= from && d <= to
}

export function buildFactoryOps(o: {
  factory: string
  from: string
  to: string
  sivs: RaiFactorySuiteSivRow[]
  requests: RaiFactorySuiteFuelRequestRow[]
  plans: RaiFactorySuiteWorkPlanRow[]
  audits: RaiFactorySuiteFieldRow[] | null
  checks: RaiFactorySuiteFieldRow[] | null
  sightings: RaiFactorySuiteFieldRow[] | null
  fences: OpsFence[]
  machines?: RaiFactorySuiteMachineRow[]
  capped?: string[]
}): FactoryOps {
  const { factory, from, to } = o
  const mine = <T extends { factoryCode?: string | null }>(r: T) => !r.factoryCode || r.factoryCode === factory

  // Fills: each voucher once (the reads may overlap), dated in the month
  const requests = new Map(o.requests.filter(mine).map(r => [r.id, r]))
  const fills = new Map<string, OpsFill>()
  for (const s of o.sivs) {
    if (!mine(s)) continue
    const f = opsFill(s, requests)
    if (f && f.day >= from && f.day <= to) fills.set(f.id || `${f.siv}|${f.day}|${f.machine}`, f)
  }

  // Plans of the month (a plan is one day; startDate names it)
  const plans = o.plans.filter(p => mine(p) && p.startDate >= from && p.startDate <= to)
  const headers: OpsPlan[] = plans.map(p => ({
    planCode: p.planCode,
    department: (p.department ?? '').trim(),
    day: p.startDate,
    status: p.status,
    submittedAt: p.submittedAt ?? null,
    reviewedBy: p.reviewedBy ?? null,
  }))

  // Plans sent on time, every day from the month's first plan
  let onTime: OpsOnTime | null = null
  const first = plans.map(p => p.startDate).sort()[0]
  if (first) {
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000) + 1
    const board = buildPlanSubmissions(factory, to, plans, days)
    onTime = {
      from: first, to, days,
      departments: board.departments.map(department => {
        const cells = board.cells.filter(c => c.department === department)
        return {
          department,
          onTime: cells.filter(c => c.state === 'approved' || c.state === 'sent').length,
          late: cells.filter(c => c.state === 'approved_late' || c.state === 'sent_late').length,
          lateAdded: cells.filter(c => (c.state === 'approved_late' || c.state === 'sent_late') && c.firstOnTime).length,
          none: cells.filter(c => c.state === 'none' || c.state === 'draft' || c.state === 'sent_back').length,
        }
      }),
    }
  }

  // Planned output on the approved plans' active lines, summed and line by line
  const out = new Map<string, { department: string; unit: string | null; quantity: number }>()
  const outputLines: OpsOutputLine[] = []
  for (const p of plans) {
    if (p.status !== 'APPROVED') continue
    for (const l of p.lines ?? []) {
      const q = num(l.expectedOutput)
      if (l.active === false || !q) continue
      const department = (p.department ?? '').trim()
      const unit = text(l.outputUnit) ?? text(l.unit)
      const k = `${department}|${unit ?? ''}`
      const had = out.get(k)
      if (had) had.quantity += q
      else out.set(k, { department, unit, quantity: q })
      outputLines.push({
        lineId: l.id,
        department, day: p.startDate, machine: text(l.machine), activity: text(l.activity), unit, quantity: q,
        plannedHours: num(l.plannedHours), plannedKm: num(l.plannedKm),
      })
    }
  }

  // Field records, counted
  const count = (rows: RaiFactorySuiteFieldRow[] | null, keys: (keyof RaiFactorySuiteFieldRow)[]) =>
    rows == null ? null : rows.filter(r => mine(r) && inRange(r, from, to, keys))
  const audits = count(o.audits, ['auditDate', 'recordedAt'])
  const checks = count(o.checks, ['recordedAt'])
  const sightings = count(o.sightings, ['seenAt'])
  const isTest = (v: unknown) => String(v ?? '').trim().toLowerCase() === TEST_ENTRY
  const field: OpsField = {
    audits: audits?.length ?? null,
    auditsTest: audits ? audits.filter(r => isTest(r.auditor)).length : null,
    checks: checks?.length ?? null,
    checksTest: checks ? checks.filter(r => isTest(r.checkedBy)).length : null,
    sightings: sightings?.length ?? null,
    sightingRows: sightings
      ? sightings.map(r => ({
        seenAt: String(r.seenAt ?? ''),
        department: text(r.department),
        supervisor: text(r.supervisor),
        machine: text(r.machine),
        inside: typeof r.insidePlannedArea === 'boolean' ? r.insidePlannedArea : null,
        metresOutside: num(r.metresOutside),
      })).sort((a, b) => a.seenAt.localeCompare(b.seenAt))
      : null,
  }

  // Where the approved lines sent the machines: each location's fence, as the Live Map's Work plans places it
  const locations = new Set<string>()
  for (const p of plans) {
    if (p.status !== 'APPROVED') continue
    for (const l of p.lines ?? []) {
      const loc = text(l.workLocation)
      if (loc && l.active !== false) locations.add(loc)
    }
  }
  const places: OpsPlace[] = []
  for (const location of [...locations].sort()) {
    const f = fenceForLocation(location, o.fences) as OpsFence | null
    const ring = f && f.type !== 'LINE' ? fenceOutline(f) : null
    if (f && ring && ring.length >= 3) places.push({ location, fenceId: f.id, fence: f.name, ring })
  }
  const roads = o.fences
    .filter(f => f.type === 'LINE' && /\broad\b/i.test(f.name))
    .map(f => ({ name: f.name, line: fenceOutline(f) }))
    .filter((r): r is { name: string; line: [number, number][] } => r.line != null)

  return {
    factory, from, to,
    fills: [...fills.values()].sort((a, b) => a.day.localeCompare(b.day) || String(a.startedAt).localeCompare(String(b.startedAt))),
    plans: headers.sort((a, b) => a.day.localeCompare(b.day) || a.planCode.localeCompare(b.planCode)),
    output: [...out.values()],
    outputLines,
    onTime,
    field,
    places,
    roads,
    register: (o.machines ?? []).filter(mine).filter(m => text(m.reference)).map(m => ({
      reference: m.reference.trim(), category: text(m.category), basis: text(m.consumptionBasis), rate: num(m.expectedConsumption),
      status: text(m.status), downSince: text(m.downSince), downReason: text(m.downReason),
    })),
    capped: o.capped ?? [],
  }
}

/** The days to read requests over: the month and REQUEST_LEAD_DAYS before it. */
export const requestFrom = (from: string) => addDays(from, -REQUEST_LEAD_DAYS)

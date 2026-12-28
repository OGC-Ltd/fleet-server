/**
 * Fuel performance review — every unit's refills judged against its standard.
 *
 * The method is the operator's own (Kasulu "Fuel Issuance – Performance
 * Review", 2026-10-08). Since FactorySuite's pump issues are kept
 * (factorysuite_fuel_issues; operator 2026-11-28: "now that we are getting the
 * actual fuel getting into tanks and usage we should utilise those values",
 * and "for the days we don't have value the previous days we use the fuel
 * probes"):
 *
 *   - Fuel put in is the litres the PUMP issued (the SIV), with the tank's
 *     rise off the probe beside it. Telemetry refills count only where there
 *     is no pump record: the days before the pump records start, and units
 *     the pumps never fuel.
 *   - The work behind a pump refill is the issue's own meter step (this
 *     reading − the previous fuelling's), as the operator's sheet; telemetry
 *     hours or km only where the issue has no usable reading.
 *
 * A machine on the day's work plan is judged on its planned shifts instead
 * (operator 2026-11-28: "if the units were on the workplan and actually worked
 * - we know the fuel they had and consumed regardless of either the units
 * were issued fuel that day or not"; "this is only for machines"). Each kept
 * shift (factorysuite_fuel_befores, shift-fuel.ts) holds the litres the probe
 * saw it burn (start − end + issued in the shift) and the engine hours it ran,
 * so its standard is hours × L/h. Only hour-rated machines: road units off the
 * plan stay on their refills. A shift without a probe reading at either end,
 * or with readings that contradict each other, is not judged. One worked shift
 * is enough, so a single day can be judged; the unit's figure is the litres it
 * burned over the standard for its judged shifts.
 *
 * A machine off the plan is judged on the month as one block (user, 28 Dec
 * 2026, replacing the document's median refill, which dropped refills and
 * mixed the work of every refill with the litres of the kept ones):
 *
 *   - Work = the meter at the latest fill − the meter at the fuelling before
 *     the first (hours for L/h machines, km for km/L vehicles); without
 *     readings, the tracker's work from the first fill to the last.
 *   - Fuel = every pump fill over that span; standard = rate × hours or
 *     km ÷ rate. 100% = on standard; higher is worse.
 *   - A month above 5× or below one-tenth of standard is a reading error, not
 *     consumption, and is not judged.
 *   - Judged on at least 5 fills (3 for CASE tractors, which refill rarely).
 *
 * Excess litres are net, on shifts and blocks alike: fuel used over the
 * standard for the month, less nothing for a machine under it. A unit not
 * judged adds none, so the fleet's excess is a share of the litres judged.
 *
 * Pure: the service reads the rows, this file does the arithmetic, so the
 * whole method is testable without a database.
 */

import { wallClock } from '../planner/fuel-refills.js'
import type { RaiFactorySuiteFuelIssueRow } from '../../providers/raifactorysuite/raifactorysuite.client.js'

export type RateBasis = 'HOURS' | 'DISTANCE'

export interface ReviewVehicle {
  id: string
  name: string
  category: string | null
  /** L/h for HOURS, km/L for DISTANCE. */
  rate: number | null
  basis: RateBasis | null
}

export type FillSource = 'pump' | 'probe'

export interface ReviewFill {
  at: Date
  litres: number
  /** 'probe' (a telemetry REFILL) when left out. */
  source?: FillSource
  /** Pump issues: the meter step the issue records (hours or km since the previous fuelling). */
  meterWork?: number | null
  /** Pump issues: the meter read at the previous fuelling and at this one, as the issue records them. */
  meterFrom?: number | null
  meterTo?: number | null
  /** Pump issues: what the tank rose by on the probe (FactorySuite's sensor check), when it read. */
  tankL?: number | null
  /** Pump issues: FactorySuite's MATCH / MISMATCH / NO_SENSOR / NO_READING. */
  check?: string | null
  siv?: string | null
}

/** One fleet day of work. `day` is the fleet-day key, YYYY-MM-DD. */
export interface ReviewDay {
  day: string
  /** Engine-hours meter reading at the end of the day, when the tracker sends one. */
  meter: number | null
  /** Seconds the engine ran, integrated from fixes. */
  engineSeconds: number | null
  distanceKm: number | null
}

/**
 * One planned shift the machine worked, as kept (factorysuite_fuel_befores).
 * `consumedL` is null where the probe could not say (`why`).
 */
export interface ReviewShift {
  day: string
  /** The shift's window start (ISO); the shift number's order within the day. */
  at: string
  /** The shift's window end (ISO), when known: its hours are never more than the window (user, 28 Dec 2026). */
  end?: string | null
  /** Engine hours the tracker logged inside the shift window. */
  hours: number | null
  consumedL: number | null
  /** 'no-probe' or 'negative' (shift-fuel consumedWhy) when consumedL is null. */
  why: string | null
  /** Litres the pump issued in the shift. */
  issuedL: number | null
}

/** A shift as the review judged it. */
export interface ReviewShiftRow extends ReviewShift {
  standardL: number | null
  ratio: number | null
  /** Why a shift was not judged: no probe reading, readings that contradict, no engine hours, no standard, or a reading error. */
  skip: 'no-probe' | 'negative' | 'no-hours' | 'no-standard' | 'implausible' | null
}

/** How far a single refill's record can be trusted, as the document counts them. */
export type RecordClass = 'near' | 'over' | 'implausible' | 'missing'

export interface ReviewRefill {
  at: string
  litres: number
  source: FillSource
  /** Tank rise on the probe for a pump issue; null where it did not read. */
  tankL: number | null
  check: string | null
  siv: string | null
  /** Hours or km since the previous refill. */
  work: number
  /** Where `work` came from: the issue's meter, or telemetry. */
  workFrom: 'meter' | 'telemetry'
  standardL: number | null
  /** litres ÷ standard; null where there is no standard or no work. */
  ratio: number | null
  record: RecordClass
}

export type UnitStatus = 'over' | 'slightly-over' | 'within' | 'unassessed'

export interface ReviewUnit {
  id: string
  name: string
  /** Short reference, e.g. "EX 08", read off the name. */
  ref: string
  group: string
  rate: number | null
  basis: RateBasis | null
  /** Litres put in over the period (every refill, the first included). */
  litres: number
  /** Of `litres`, issued at the pump / seen as telemetry refills. */
  pumpL: number
  probeL: number
  /** Tank rise on the probe over the pump issues it read, and the litres those issues gave. */
  tankL: number
  issuedWithTankL: number
  refills: number
  usableRefills: number
  /** Median refill as a share of standard (1 = 100%); null when not judged. */
  ratio: number | null
  excessL: number
  /** Hours (HOURS) or km (DISTANCE) logged over the period; with pump meters, from refill to refill. */
  work: number
  status: UnitStatus
  /** Refills logged against next to no work — the "meter readings to correct" list. */
  nearZeroWork: number
  /** Where a unit judged on its refills took its work from: its own meter, end less start, or the tracker. */
  blockFrom?: 'meter' | 'tracker' | null
  /** What `ratio` was judged on: the machine's planned shifts, its refills, or nothing. */
  judgedOn: 'shifts' | 'refills' | null
  /** Planned shifts it worked in the period, and of them the ones judged. */
  shifts: number
  judgedShifts: number
  /** Shifts the probe could not measure (no reading, or readings that contradict). */
  noProbeShifts: number
  /** Over the judged shifts: litres burned, the standard for their hours, and the hours. */
  consumedL: number
  shiftStandardL: number
  shiftHours: number
  /** The litres behind `ratio` and `excessL`: burned over the judged shifts, or put in over the usable refills. */
  judgedL: number
  /** Present only when asked for (single-unit drill-down). */
  refillRows?: ReviewRefill[]
  shiftRows?: ReviewShiftRow[]
}

export interface ReviewGroup {
  group: string
  units: number
  assessed: number
  litres: number
  share: number
  excessL: number
  overCount: number
  /** Median of the assessed units' ratios. */
  ratio: number | null
  worst: string | null
  best: string | null
  /** The unit with the most litres in the group. */
  busiest: string | null
}

export interface ReviewMonth {
  month: string
  /** Days of the period that fall in this month. */
  days: number
  litres: number
  pumpL: number
  tankL: number
  perDay: number
}

export interface PerformanceReview {
  from: string
  to: string
  days: number
  /** Days from the first refill on record (or `from`) to `to`. */
  coveredDays: number
  /** 'pump' when every refill is a pump issue, 'telemetry' when none is. */
  source: 'pump' | 'telemetry' | 'mixed'
  /** The first day with a pump issue in the period; null without any. */
  pumpFrom: string | null
  totals: {
    litres: number
    pumpL: number
    probeL: number
    tankL: number
    issuedWithTankL: number
    /** Pump issues by FactorySuite's probe check. */
    checks: { match: number; mismatch: number; noSensor: number; noReading: number }
    refills: number
    /** Planned machine shifts: worked, judged, and the probe could not measure. */
    shifts: { worked: number; judged: number; noProbe: number; noHours: number }
    /** Over the judged shifts: litres burned against the standard for their hours. */
    consumedL: number
    shiftStandardL: number
    units: number
    unitsWithStandard: number
    assessedUnits: number
    excessL: number
    /** The litres compared with a standard (every unit's judgedL), so excessL is a share of them. */
    judgedL: number
    excessShare: number
    perDay: number
  }
  /**
   * Litres put in from the 1st of `to`'s month to `to`, counted off the
   * records (operator 2026-11-28: no "typical month" projection). Set by the
   * service; null when it was not read.
   */
  monthToDate: { from: string; to: string; litres: number } | null
  months: ReviewMonth[]
  groups: ReviewGroup[]
  records: Record<RecordClass, number>
  units: ReviewUnit[]
}

export const OVER = 1.10
export const ERROR_HIGH = 5
export const ERROR_LOW = 0.1
/** Above this a refill is "plausible, well over standard" (the source data's flag). */
export const WELL_OVER = 2
export const MIN_REFILLS = 5
export const MIN_REFILLS_TRACTOR = 3
/** Hours or km below which a refill was logged against next to no work. */
const NEAR_ZERO = { HOURS: 0.5, DISTANCE: 1 } as const
/** A meter step beyond this a day (since the previous refill) is a keying slip, not work. */
const MAX_METER_A_DAY = { HOURS: 24, DISTANCE: 1500 } as const
/** The days allowed a refill with no earlier one in the period to time it from. */
const MAX_METER_UNTIMED_DAYS = 14
/** A day's meter step outside this is a reset or a swap, not work. */
const MAX_METER_STEP_H = 24

const DAY_MS = 86_400_000
/** Fleet days are Kenyan (UTC+3), see lib/provider-time. */
const EAT_MS = 3 * 3_600_000

/**
 * The document's equipment groups, from the register's 49 messy categories
 * and, where it has none, the plate's family prefix (EX, DZ, FT…).
 *
 * FactorySuite's own categories decide the generators and the Challengers
 * (user, 2 Dec 2026: FactorySuite lists 21 generators; "Challenger" must be
 * what it files as one). Diesel generators are its DIESEL GENERATORS category,
 * or a DG unit it gives no category; its other generator categories (small,
 * FES's own, hired) are other equipment. FES is the department that files
 * its machines as "FES - <make>", so the make is read, and an FES number
 * alone says nothing about the machine.
 */
export function equipmentGroup(category: string | null, name: string): string {
  const c = (category ?? '').trim().toLowerCase().replace(/^fes\s*-\s*/, '')
  const ref = unitRef(name).toUpperCase()
  if (/generator/.test(c)) return c === 'diesel generators' ? 'Diesel generators' : 'Other equipment'
  if (/excavat/.test(c) || /^EX\b/.test(ref)) return 'Excavators'
  if (/dozer/.test(c) || /^DZ\b/.test(ref)) return 'Bulldozers'
  if (!c && /^DG\b/.test(ref)) return 'Diesel generators'
  if (/^case\b/.test(c)) return 'CASE tractors'
  if (/challenger/.test(c)) return 'Challenger tractors'
  if (/tractor|massey|mahindra|fendt/.test(c) || /^CTR\b/.test(ref)) return 'Other tractors'
  if (/truck/.test(c) || /^(FTT?|DB|HFT|HPT|HST)\b/.test(ref)) return 'Trucks'
  if (/loader/.test(c) || /^WL\b/.test(ref)) return 'Wheel loaders'
  if (/grader/.test(c) || /^GR\b/.test(ref)) return 'Graders'
  if (/lmv/.test(c) || /^LMV\b/.test(ref)) return 'Light vehicles'
  return 'Other equipment'
}

/**
 * The unit's own reference, after every prefix: "MUFINDI: EX 08" → "EX 08",
 * "CIVIL - Menengai - KBY 679F" → "KBY 679F" (Menengai names carry a
 * department AND the org). A separator is a colon, or a dash with a space on
 * at least one side, so a reference like "FT-07" is never split.
 */
export function unitRef(name: string): string {
  const parts = name.split(/\s*:\s*|\s+[-–]\s*|\s*[-–]\s+/).map(p => p.trim()).filter(Boolean)
  return parts.at(-1) ?? name.trim()
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

export function classify(ratio: number | null): RecordClass {
  if (ratio == null) return 'missing'
  if (ratio > ERROR_HIGH || ratio < ERROR_LOW) return 'implausible'
  if (ratio > WELL_OVER) return 'over'
  return 'near'
}

export function statusOf(ratio: number | null): UnitStatus {
  if (ratio == null) return 'unassessed'
  if (ratio >= OVER) return 'over'
  if (ratio > 1) return 'slightly-over'
  return 'within'
}

const dayStartMs = (key: string) => Date.parse(`${key}T00:00:00.000Z`) - EAT_MS
const dayKeyOf = (ms: number) => new Date(ms + EAT_MS).toISOString().slice(0, 10)

/**
 * Work done on each day — hours from the meter's step where it is sane, the
 * integrated engine time otherwise; km from distance.
 */
export function dailyWork(days: ReviewDay[], basis: RateBasis): Map<string, number> {
  const out = new Map<string, number>()
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day))
  let prevMeter: number | null = null
  let prevKey: string | null = null
  for (const d of sorted) {
    let w = 0
    if (basis === 'DISTANCE') {
      w = Math.max(0, d.distanceKm ?? 0)
    } else {
      const consecutive = prevKey != null && dayStartMs(d.day) - dayStartMs(prevKey) === DAY_MS
      const step = d.meter != null && prevMeter != null && consecutive ? d.meter - prevMeter : null
      w = step != null && step >= 0 && step <= MAX_METER_STEP_H
        ? step
        : Math.max(0, (d.engineSeconds ?? 0) / 3600)
    }
    out.set(d.day, w)
    if (d.meter != null) { prevMeter = d.meter; prevKey = d.day } else { prevMeter = null; prevKey = null }
  }
  return out
}

/**
 * Work logged between two instants, spreading each day's work evenly over
 * the day. Coarse inside a day, but refills are usually a day or more apart
 * and the median absorbs the rest.
 */
export function workBetween(work: Map<string, number>, fromMs: number, toMs: number): number {
  if (toMs <= fromMs) return 0
  let total = 0
  for (let t = dayStartMs(dayKeyOf(fromMs)); t < toMs; t += DAY_MS) {
    const w = work.get(dayKeyOf(t)) ?? 0
    if (!w) continue
    const overlap = Math.min(toMs, t + DAY_MS) - Math.max(fromMs, t)
    if (overlap > 0) total += w * (overlap / DAY_MS)
  }
  return total
}

/**
 * The work a pump issue records: its meter step, when the step is positive and
 * no more than a day's work for each day since the previous refill (two weeks
 * at most when there is none in the period). Null otherwise: telemetry then.
 */
export function meterStep(f: ReviewFill, prev: ReviewFill | null, basis: RateBasis): number | null {
  const w = f.meterWork
  if (f.source !== 'pump' || w == null || !Number.isFinite(w) || w <= 0) return null
  const days = prev ? Math.max(1, Math.ceil((f.at.getTime() - prev.at.getTime()) / DAY_MS)) : MAX_METER_UNTIMED_DAYS
  return w <= MAX_METER_A_DAY[basis] * days ? w : null
}

/**
 * The machine's planned shifts against its standard: each shift's burned
 * litres over hours × L/h. Hour-rated machines only.
 */
export function judgeShifts(v: ReviewVehicle, shifts: ReviewShift[]): ReviewShiftRow[] {
  const rate = v.rate != null && v.rate > 0 ? v.rate : null
  return [...shifts].sort((a, b) => a.at.localeCompare(b.at)).map(raw => {
    const sh = capToWindow(raw)
    const std = rate != null && v.basis === 'HOURS' && sh.hours != null && sh.hours > 0 ? rate * sh.hours : null
    const ratio = std != null && sh.consumedL != null ? sh.consumedL / std : null
    const skip: ReviewShiftRow['skip'] = sh.consumedL == null ? (sh.why === 'negative' ? 'negative' : 'no-probe')
      : sh.hours == null || sh.hours <= 0 ? 'no-hours'
      : std == null ? 'no-standard'
      : classify(ratio) === 'implausible' ? 'implausible'
      : null
    return { ...sh, standardL: std, ratio, skip }
  })
}

/** A shift's hours, never more than its window's length (29 Dec shifts read more engine hours than their window). */
export function capToWindow(sh: ReviewShift): ReviewShift {
  if (sh.hours == null || !sh.end) return sh
  const windowH = (Date.parse(sh.end) - Date.parse(sh.at)) / 3_600_000
  return Number.isFinite(windowH) && windowH > 0 && sh.hours > windowH ? { ...sh, hours: windowH } : sh
}

/**
 * The month as one block, on the machine's own meter (user, 28 Dec 2026: "take the odometer from the 1st and
 * subtract it from today's odometer to get the hours, then see how much fuel it has been issued, then divide"):
 * the work is the meter at the latest fill less the meter at the fuelling before the first, and the fuel is every
 * pump fill from the first to the latest, readings or not. A mistyped reading in between cancels out. Null when
 * the readings are missing, go backwards, or give more work than the days allow.
 */
export function meterBlock(fills: ReviewFill[], basis: RateBasis): { work: number; litres: number; fills: number } | null {
  const pump = fills.filter(f => f.source === 'pump')
  const first = pump.findIndex(f => f.meterFrom != null && Number.isFinite(f.meterFrom))
  let last = -1
  for (let i = pump.length - 1; i >= 0; i--) if (pump[i]!.meterTo != null && Number.isFinite(pump[i]!.meterTo)) { last = i; break }
  if (first < 0 || last < first) return null
  const work = pump[last]!.meterTo! - pump[first]!.meterFrom!
  const span = pump.slice(first, last + 1)
  const days = Math.max(1, Math.ceil((pump[last]!.at.getTime() - pump[first]!.at.getTime()) / DAY_MS)) + MAX_METER_UNTIMED_DAYS
  if (!(work > 0) || work > MAX_METER_A_DAY[basis] * days) return null
  return { work, litres: span.reduce((t, f) => t + f.litres, 0), fills: span.length }
}

export function reviewUnit(
  v: ReviewVehicle, fills: ReviewFill[], days: ReviewDay[], opts: { withRefills?: boolean } = {}, shifts: ReviewShift[] = [],
): ReviewUnit {
  const ref = unitRef(v.name)
  const group = equipmentGroup(v.category, v.name)
  const sorted = [...fills].sort((a, b) => a.at.getTime() - b.at.getTime())
  const litres = sorted.reduce((s, f) => s + f.litres, 0)
  const basis = v.basis
  const rate = v.rate != null && v.rate > 0 ? v.rate : null
  const work = basis ? dailyWork(days, basis) : new Map<string, number>()
  const totalWork = [...work.values()].reduce((s, w) => s + w, 0)

  const rows: ReviewRefill[] = []
  for (let i = 0; i < sorted.length; i++) {
    const f = sorted[i]!
    const prev = i > 0 ? sorted[i - 1]! : null
    const meter = basis ? meterStep(f, prev, basis) : null
    // The first refill has nothing to measure from, unless the pump recorded
    // the meter at the fuelling before it.
    if (!prev && meter == null) continue
    const w = meter ?? (basis && prev ? workBetween(work, prev.at.getTime(), f.at.getTime()) : 0)
    const std = rate && basis && w > 0 ? (basis === 'HOURS' ? rate * w : w / rate) : null
    const ratio = std ? f.litres / std : null
    rows.push({
      at: f.at.toISOString(), litres: f.litres, source: f.source ?? 'probe',
      tankL: f.tankL ?? null, check: f.check ?? null, siv: f.siv ?? null,
      work: w, workFrom: meter != null ? 'meter' : 'telemetry', standardL: std, ratio, record: classify(ratio),
    })
  }
  const pumpFills = sorted.filter(f => f.source === 'pump')
  const read = pumpFills.filter(f => f.tankL != null)

  const min = group === 'CASE tractors' ? MIN_REFILLS_TRACTOR : MIN_REFILLS
  // The month on the meter, end less start; without readings, the tracker's work from the first fill to the last
  // against the fills after the first (user, 28 Dec 2026)
  const onMeter = rate && basis ? meterBlock(sorted, basis) : null
  const block: { work: number; litres: number; fills: number } | null = !(rate && basis) ? null
    : onMeter
      ?? (sorted.length >= 2 ? { work: workBetween(work, sorted[0]!.at.getTime(), sorted[sorted.length - 1]!.at.getTime()), litres: litres - sorted[0]!.litres, fills: sorted.length - 1 } : null)
  const blockStd = block && block.work > 0 ? (basis === 'HOURS' ? rate! * block.work : block.work / rate!) : null
  const blockRatio = block && blockStd ? block.litres / blockStd : null
  const refillRatio = block && block.fills >= min && blockRatio != null && classify(blockRatio) !== 'implausible' ? blockRatio : null

  // A machine on the plan is judged on the shifts it worked, from one shift.
  const shiftRows = basis === 'HOURS' ? judgeShifts(v, shifts) : []
  const judged = shiftRows.filter(r => r.skip == null)
  const consumedL = judged.reduce((s, r) => s + r.consumedL!, 0)
  const shiftStandardL = judged.reduce((s, r) => s + r.standardL!, 0)
  const byShifts = judged.length > 0 && shiftStandardL > 0
  const ratio = byShifts ? consumedL / shiftStandardL : refillRatio
  // Above standard and the litres judged count only for a unit with a figure, so the fleet's excess is a share of
  // what was judged. Net over the month (user, 28 Dec 2026): shifts or fuel under standard offset those over it.
  const excessL = byShifts ? Math.max(0, consumedL - shiftStandardL)
    : refillRatio != null ? Math.max(0, block!.litres - blockStd!) : 0
  const nearZero = basis ? rows.filter(r => r.work < NEAR_ZERO[basis]).length : 0

  return {
    id: v.id, name: v.name, ref, group, rate, basis,
    litres,
    pumpL: pumpFills.reduce((s, f) => s + f.litres, 0),
    probeL: sorted.filter(f => f.source !== 'pump').reduce((s, f) => s + f.litres, 0),
    tankL: read.reduce((s, f) => s + f.tankL!, 0),
    issuedWithTankL: read.reduce((s, f) => s + f.litres, 0),
    refills: sorted.length, usableRefills: refillRatio != null ? block!.fills : 0,
    ratio, excessL,
    // Pump meters cover refill to refill; telemetry covers the whole period.
    work: byShifts ? judged.reduce((s, r) => s + r.hours!, 0)
      : refillRatio != null ? block!.work : totalWork,
    status: statusOf(ratio), nearZeroWork: nearZero,
    judgedOn: byShifts ? 'shifts' : refillRatio != null ? 'refills' : null,
    blockFrom: !byShifts && refillRatio != null ? (onMeter ? 'meter' : 'tracker') : null,
    shifts: shiftRows.length, judgedShifts: judged.length,
    noProbeShifts: shiftRows.filter(r => r.skip === 'no-probe' || r.skip === 'negative').length,
    consumedL, shiftStandardL, shiftHours: judged.reduce((s, r) => s + r.hours!, 0),
    judgedL: byShifts ? consumedL : refillRatio != null ? block!.litres : 0,
    ...(opts.withRefills ? { refillRows: rows, shiftRows } : {}),
  }
}

/** One pump issue as a refill: the litres issued, when it ended, its meter step and the tank's rise. */
export function pumpFill(i: RaiFactorySuiteFuelIssueRow, day: string): ReviewFill | null {
  const litres = Number(i.quantityIssued)
  if (!Number.isFinite(litres) || litres <= 0 || i.completed === false) return null
  const at = wallClock(i.fuelingEnd) ?? wallClock(i.fuelingStart) ?? new Date(`${day}T12:00:00+03:00`)
  const prev = i.previousReading, now = i.physicalReading
  const rise = i.sensorRiseLitres
  return {
    at, litres, source: 'pump',
    meterWork: prev != null && now != null ? now - prev : null,
    meterFrom: prev ?? null, meterTo: now ?? null,
    tankL: rise != null && Number.isFinite(rise) ? rise : null,
    check: i.sensorCheck ?? null,
    siv: i.siv ?? null,
  }
}

export interface ReviewInput {
  from: string
  to: string
  vehicles: ReviewVehicle[]
  fills: Map<string, ReviewFill[]>
  days: Map<string, ReviewDay[]>
  /** Planned shifts by unit id; absent: none kept. */
  shifts?: Map<string, ReviewShift[]>
}

/** `from`/`to` are fleet-day keys, both inclusive. */
export function buildPerformanceReview(input: ReviewInput): PerformanceReview {
  const units: ReviewUnit[] = []
  const records: Record<RecordClass, number> = { near: 0, over: 0, implausible: 0, missing: 0 }
  const shiftTotals = { worked: 0, judged: 0, noProbe: 0, noHours: 0 }
  for (const v of input.vehicles) {
    const fills = input.fills.get(v.id) ?? []
    const shifts = input.shifts?.get(v.id) ?? []
    // A planned machine shows though the pumps did not fuel it.
    if (!fills.length && !(shifts.length && v.basis === 'HOURS')) continue
    const u = reviewUnit(v, fills, input.days.get(v.id) ?? [], { withRefills: true }, shifts)
    for (const r of u.refillRows!) records[r.record]++
    for (const r of u.shiftRows!) {
      shiftTotals.worked++
      if (r.skip == null) shiftTotals.judged++
      else if (r.skip === 'no-probe' || r.skip === 'negative') shiftTotals.noProbe++
      else if (r.skip === 'no-hours') shiftTotals.noHours++
    }
    delete u.refillRows
    delete u.shiftRows
    units.push(u)
  }

  const nDays = Math.round((dayStartMs(input.to) - dayStartMs(input.from)) / DAY_MS) + 1
  const litres = units.reduce((s, u) => s + u.litres, 0)
  const excessL = units.reduce((s, u) => s + u.excessL, 0)
  const pumpL = units.reduce((s, u) => s + u.pumpL, 0)

  // Litres by calendar month, over the days of the period that fall in it.
  const monthDays = new Map<string, number>()
  for (let i = 0; i < nDays; i++) {
    const m = dayKeyOf(dayStartMs(input.from) + i * DAY_MS).slice(0, 7)
    monthDays.set(m, (monthDays.get(m) ?? 0) + 1)
  }
  const monthLitres = new Map<string, { litres: number; pumpL: number; tankL: number }>()
  const checks = { match: 0, mismatch: 0, noSensor: 0, noReading: 0 }
  let firstPump = Infinity
  for (const fills of input.fills.values()) {
    for (const f of fills) {
      if (f.source === 'pump') {
        firstPump = Math.min(firstPump, f.at.getTime())
        const c = String(f.check ?? '').toUpperCase()
        if (c === 'MATCH') checks.match++
        else if (c === 'MISMATCH') checks.mismatch++
        else if (c === 'NO_SENSOR') checks.noSensor++
        else checks.noReading++
      }
      const m = dayKeyOf(f.at.getTime()).slice(0, 7)
      if (!monthDays.has(m)) continue
      const t = monthLitres.get(m) ?? { litres: 0, pumpL: 0, tankL: 0 }
      t.litres += f.litres
      if (f.source === 'pump') { t.pumpL += f.litres; t.tankL += f.tankL ?? 0 }
      monthLitres.set(m, t)
    }
  }
  const months = [...monthDays].map(([month, days]) => {
    const t = monthLitres.get(month) ?? { litres: 0, pumpL: 0, tankL: 0 }
    return { month, days, ...t, perDay: t.litres / days }
  })

  const byGroup = new Map<string, ReviewUnit[]>()
  for (const u of units) byGroup.set(u.group, [...(byGroup.get(u.group) ?? []), u])
  const groups: ReviewGroup[] = [...byGroup].map(([group, us]) => {
    const assessed = us.filter(u => u.ratio != null).sort((a, b) => b.ratio! - a.ratio!)
    const gl = us.reduce((s, u) => s + u.litres, 0)
    return {
      group, units: us.length, assessed: assessed.length, litres: gl,
      share: litres ? gl / litres : 0,
      excessL: us.reduce((s, u) => s + u.excessL, 0),
      overCount: assessed.filter(u => u.status === 'over').length,
      ratio: median(assessed.map(u => u.ratio!)),
      worst: assessed[0]?.ref ?? null,
      best: assessed.at(-1)?.ref ?? null,
      busiest: [...us].sort((a, b) => b.litres - a.litres)[0]?.ref ?? null,
    }
  }).sort((a, b) => b.litres - a.litres)

  // Litres a day over the days the ledger COVERS: a period that starts before
  // the first refill on record (Kasulu's ledger opens on 1 July) would
  // otherwise average empty days in and understate the typical month.
  let firstFill = Infinity
  for (const fills of input.fills.values()) for (const f of fills) firstFill = Math.min(firstFill, f.at.getTime())
  const coveredDays = Number.isFinite(firstFill)
    ? Math.min(nDays, Math.round((dayStartMs(input.to) - dayStartMs(dayKeyOf(firstFill))) / DAY_MS) + 1)
    : nDays
  const perDay = coveredDays > 0 ? litres / coveredDays : 0
  const judgedL = units.reduce((s, u) => s + u.judgedL, 0)
  return {
    from: input.from, to: input.to, days: nDays, coveredDays,
    source: pumpL === 0 ? 'telemetry' : pumpL === litres ? 'pump' : 'mixed',
    pumpFrom: Number.isFinite(firstPump) ? dayKeyOf(firstPump) : null,
    totals: {
      litres,
      pumpL,
      probeL: litres - pumpL,
      tankL: units.reduce((s, u) => s + u.tankL, 0),
      issuedWithTankL: units.reduce((s, u) => s + u.issuedWithTankL, 0),
      checks,
      refills: units.reduce((s, u) => s + u.refills, 0),
      shifts: shiftTotals,
      consumedL: units.reduce((s, u) => s + u.consumedL, 0),
      shiftStandardL: units.reduce((s, u) => s + u.shiftStandardL, 0),
      units: units.length,
      unitsWithStandard: units.filter(u => u.rate != null && u.basis != null).length,
      assessedUnits: units.filter(u => u.ratio != null).length,
      excessL,
      judgedL,
      excessShare: judgedL ? excessL / judgedL : 0,
      perDay,
    },
    monthToDate: null,
    months, groups, records,
    units: units.sort((a, b) => (b.ratio ?? -1) - (a.ratio ?? -1)),
  }
}

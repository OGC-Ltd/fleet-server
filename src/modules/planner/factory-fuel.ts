/**
 * The Fuel page's rows (operator 2026-11-14): FactorySuite's fuel module for
 * a range of days — every machine-shift its work plans asked fuel for, the
 * request each became, and every fuelling at the pump — joined to the machine
 * register and to our units. Pure, so it is tested without FactorySuite; the
 * page adds the rows up per machine and per day itself.
 *
 * FactorySuite makes a fuel request for each released plan line and ties the
 * two by the line's id, which its external feed leaves out, so the lines and
 * requests of each machine, day and shift (requestKey) are paired one to one
 * here (pairRequests); a request no line takes is listed with the vehicle
 * requests. An issue goes to its request by `requestId`. An issue whose
 * request is not on any plan line in the range is kept: the pump fuelled the
 * machine, and the page lists it with the machine all the same.
 */

import type {
  RaiFactorySuiteFuelIssueRow,
  RaiFactorySuiteFuelRequestRow,
  RaiFactorySuiteMachineRow,
  RaiFactorySuiteWorkPlanLine,
  RaiFactorySuiteWorkPlanRow,
} from '../../providers/raifactorysuite/raifactorysuite.client.js'
import { foldName, needLitres, pairLine, pairRequests, pumpIssue, requestKey, type PumpIssue } from './work-plan-match.js'

export interface FuelUnitRef {
  id: string
  registrationPlate: string | null
  equipmentReference: string | null
  tankCapacityLitres?: number | null
}

/** One machine-shift on a plan, with what it asked for and what it got. */
export interface FuelPlanLine {
  lineId: string
  taskId: string
  planId: string
  planCode: string
  planStatus: string
  department: string
  day: string
  machine: string
  activity: string
  workLocation: string | null
  fuelingLocation: string | null
  operator: string | null
  /** Every operator on the line, first seat first (operator, second, third). */
  operators: string[]
  supervisor: string | null
  shiftNo: number | null
  shiftStart: string | null
  plannedHours: number | null
  plannedKm: number | null
  fullTank: boolean
  litresRequested: number | null
  needLitres: number | null
  /** The fuel request's status, or null while the line has none. */
  requestStatus: string | null
  requestId: string | null
  /**
   * Litres on the fuel request. A full-tank line carries none, but its request
   * does (EX-17, 19 Nov: 650 L; 63 of 66 full-tank requests that day), so
   * this is the planned figure for a full tank.
   */
  requestLitres: number | null
  /** Litres the pump issued against this line's request. */
  issuedLitres: number
}

export interface FuelIssue extends PumpIssue {
  id: string
  machine: string
  day: string
  department: string | null
  operator: string | null
  activity: string | null
  minutes: number | null
  /** The meter at the pump: before, as estimated, as read. */
  readings: { previous: number | null; estimated: number | null; physical: number | null }
  requestId: string | null
  /** When the nozzle went in (local wall clock); `at` is when it came out once done. */
  startedAt: string | null
  /** The fuel voucher, "SIV-000027". */
  siv: string | null
  /** FactorySuite's own probe check of the fuelling; null when it made none. */
  sensor: FuelIssueSensor | null
}

/** FactorySuite's probe check of one fuelling (RaiFactorySuiteFuelIssueRow sensor*). */
export interface FuelIssueSensor {
  /** MATCH, MISMATCH or NO_SENSOR. */
  check: string | null
  beforeL: number | null
  beforeAt: string | null
  afterL: number | null
  afterAt: string | null
  riseL: number | null
  gapPercent: number | null
}

export interface FuelMachine {
  reference: string
  name: string | null
  category: string | null
  /** The register's rate: km per litre, or litres per hour. */
  basis: string | null
  rate: number | null
  /** The register's status when it is not plain AVAILABLE ("BROKEN_DOWN"). */
  status: string | null
  downReason: string | null
  tankLitres: number | null
  vehicleId: string | null
  plate: string | null
}

/**
 * A fuel request no plan line asked for: FactorySuite's vehicle requests
 * (Transport's buses and hired vehicles, Security, 25 Nov 2026: 24 of 190),
 * and a request beside the one a planned machine-shift's line took (2 Dec:
 * MTR-13's 50 L from Fuel operations, beside its Control Room line's).
 * Kept apart from `lines`, so the Fuel page counts plan lines as FactorySuite
 * does; the Fuelling Plan report counts them as planned (operator 2026-11-27,
 * after FactorySuite's own "plan vs actual": "approved work plan or vehicle
 * request").
 */
export interface FuelVehicleRequest {
  requestId: string
  day: string
  machine: string
  department: string | null
  shiftNo: number | null
  status: string | null
  fullTank: boolean
  litresRequested: number | null
  /** Litres the pump issued against this request. */
  issuedLitres: number
}

export interface FactoryFuel {
  factory: string
  from: string
  to: string
  lines: FuelPlanLine[]
  issues: FuelIssue[]
  machines: FuelMachine[]
  vehicleRequests: FuelVehicleRequest[]
}

const QUIET_STATUS = new Set(['', 'AVAILABLE', 'ACTIVE', 'OPERATIONAL'])

export function buildFactoryFuel(
  factory: string,
  from: string,
  to: string,
  plans: RaiFactorySuiteWorkPlanRow[],
  requests: RaiFactorySuiteFuelRequestRow[],
  issueRows: RaiFactorySuiteFuelIssueRow[],
  register: RaiFactorySuiteMachineRow[],
  units: FuelUnitRef[],
): FactoryFuel {
  const machineByRef = new Map<string, RaiFactorySuiteMachineRow>()
  for (const m of register) if (m.reference) machineByRef.set(foldName(m.reference), m)
  const unitByRef = new Map<string, FuelUnitRef>()
  for (const u of units) if (u.equipmentReference) unitByRef.set(foldName(u.equipmentReference), u)
  const issuedFor = new Map<string, number>()
  for (const i of issueRows) {
    if (i.requestId && i.quantityIssued != null) issuedFor.set(i.requestId, (issuedFor.get(i.requestId) ?? 0) + i.quantityIssued)
  }

  // Every line-day of the plans, each standing alone: a plan is for one day
  // today, and a range is walked day by day in case one ever covers more.
  type Slot = { p: RaiFactorySuiteWorkPlanRow; l: RaiFactorySuiteWorkPlanLine; day: string }
  const slots: Slot[] = []
  const slotsAt = new Map<string, number[]>()
  for (const p of plans) {
    for (let day = p.startDate; day <= p.endDate; day = nextDay(day)) {
      if (day < from || day > to) continue
      for (const l of p.lines ?? []) {
        if (l.active === false) continue
        const k = requestKey(l.machine, day, l.shiftNo)
        slotsAt.set(k, [...(slotsAt.get(k) ?? []), slots.length])
        slots.push({ p, l, day })
      }
    }
  }
  // Each line's own fuel request (pairRequests); a request read twice counts once
  const requestsAt = new Map<string, RaiFactorySuiteFuelRequestRow[]>()
  const read = new Set<string>()
  for (const r of requests) {
    if (read.has(r.id)) continue
    read.add(r.id)
    const k = requestKey(r.machine, r.planDate, r.shift)
    requestsAt.set(k, [...(requestsAt.get(k) ?? []), r])
  }
  const requestOf = new Map<number, RaiFactorySuiteFuelRequestRow>()
  const paired = new Set<string>()
  for (const [k, at] of slotsAt) {
    const rs = requestsAt.get(k) ?? []
    for (const [li, ri] of pairRequests(at.map(i => pairLine(slots[i].p, slots[i].l)), rs)) {
      requestOf.set(at[li], rs[ri])
      paired.add(rs[ri].id)
    }
  }

  const lines: FuelPlanLine[] = slots.map(({ p, l, day }, i) => {
    const req = requestOf.get(i) ?? null
    return {
      lineId: l.id,
      taskId: l.taskId,
      planId: p.id,
      planCode: p.planCode,
      planStatus: p.status,
      department: p.department,
      day,
      machine: l.machine,
      activity: l.activity,
      workLocation: l.workLocation ?? null,
      fuelingLocation: l.fuelingLocation ?? null,
      operator: l.operator ?? null,
      operators: [l.operator, l.secondOperator, l.thirdOperator]
        .map(o => String(o ?? '').trim()).filter(Boolean),
      supervisor: l.supervisor?.trim() || null,
      shiftNo: l.shiftNo ?? null,
      shiftStart: l.shiftStart ?? null,
      plannedHours: l.plannedHours ?? null,
      plannedKm: l.plannedKm ?? null,
      fullTank: l.fullTank === true,
      litresRequested: l.fullTank ? null : l.litresRequested ?? null,
      needLitres: needLitres(l, machineByRef.get(foldName(l.machine))),
      requestStatus: req?.status ?? null,
      requestId: req?.id ?? null,
      requestLitres: req?.litresRequested ?? null,
      issuedLitres: req ? issuedFor.get(req.id) ?? 0 : 0,
    }
  })
  lines.sort((a, b) => b.day.localeCompare(a.day) || a.machine.localeCompare(b.machine, undefined, { numeric: true }) || (a.shiftNo ?? 1) - (b.shiftNo ?? 1))

  // A request no line took: a vehicle request, or one more request on a planned machine-shift
  const vehicleRequests: FuelVehicleRequest[] = [...requestsAt.values()].flat()
    .filter(r => r.planDate >= from && r.planDate <= to && !paired.has(r.id))
    .map(r => ({
      requestId: r.id,
      day: r.planDate,
      machine: r.machine,
      department: r.department ?? null,
      shiftNo: r.shift ?? null,
      status: r.status ?? null,
      fullTank: r.fullTank === true,
      litresRequested: r.litresRequested ?? null,
      issuedLitres: issuedFor.get(r.id) ?? 0,
    }))
    .sort((a, b) => b.day.localeCompare(a.day) || a.machine.localeCompare(b.machine, undefined, { numeric: true }) || (a.shiftNo ?? 1) - (b.shiftNo ?? 1))

  const issues: FuelIssue[] = issueRows
    .filter(i => i.issueDate >= from && i.issueDate <= to)
    .map(i => ({
      ...pumpIssue(i),
      id: i.id,
      machine: i.machine,
      day: i.issueDate,
      department: i.department ?? null,
      operator: i.operator ?? null,
      activity: i.activity ?? null,
      minutes: i.fuelingMinutes ?? null,
      readings: { previous: i.previousReading ?? null, estimated: i.estimatedReading ?? null, physical: i.physicalReading ?? null },
      requestId: i.requestId ?? null,
      startedAt: i.fuelingStart ?? null,
      siv: i.siv?.trim() || null,
      sensor: issueSensor(i),
    }))
    .sort((a, b) => String(b.at ?? b.day).localeCompare(String(a.at ?? a.day)))

  const refs = new Map<string, string>()
  for (const r of [...lines.map(l => l.machine), ...issues.map(i => i.machine), ...vehicleRequests.map(v => v.machine)]) {
    const k = foldName(r)
    if (!refs.has(k)) refs.set(k, r)
  }
  const machines: FuelMachine[] = [...refs.entries()].map(([k, reference]) => {
    const m = machineByRef.get(k)
    const u = unitByRef.get(k)
    const status = String(m?.status ?? '').toUpperCase()
    return {
      reference,
      name: m?.name ?? null,
      category: m?.category ?? null,
      basis: m?.consumptionBasis ?? null,
      rate: m?.expectedConsumption ?? null,
      status: QUIET_STATUS.has(status) ? null : status,
      downReason: QUIET_STATUS.has(status) ? null : m?.downReason ?? null,
      tankLitres: u?.tankCapacityLitres ?? null,
      vehicleId: u?.id ?? null,
      plate: u?.registrationPlate ?? null,
    }
  }).sort((a, b) => a.reference.localeCompare(b.reference, undefined, { numeric: true }))

  return { factory, from, to, lines, issues, machines, vehicleRequests }
}

function issueSensor(i: RaiFactorySuiteFuelIssueRow): FuelIssueSensor | null {
  const check = i.sensorCheck?.trim().toUpperCase() || null
  if (!check && i.sensorBeforeLitres == null && i.sensorAfterLitres == null) return null
  return {
    check,
    beforeL: i.sensorBeforeLitres ?? null,
    beforeAt: i.sensorBeforeAt ?? null,
    afterL: i.sensorAfterLitres ?? null,
    afterAt: i.sensorAfterAt ?? null,
    riseL: i.sensorRiseLitres ?? null,
    gapPercent: i.sensorGapPercent ?? null,
  }
}

function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

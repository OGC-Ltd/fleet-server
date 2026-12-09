import { describe, it, expect } from 'vitest'
import { fenceForLocation, buildMapWorkPlans, foldName, needLitres, pairRequests, type FenceRef, type PairLine, type PairRequest } from '../../src/modules/planner/work-plan-match.js'
import type { RaiFactorySuiteWorkPlanRow } from '../../src/providers/raifactorysuite/raifactorysuite.client.js'

const fence = (id: string, name: string, isActive = true, type = 'POLYGON'): FenceRef => ({ id, name, isActive, type })

// Kasulu's fences as named in Wialon (FleetMap ZONE_PLAN_ALIAS and the 3 Nov export)
const FENCES = [
  fence('z4', 'ZONE 4'),
  fence('z4g', 'ZONE 4 GRP'),
  fence('na', 'Nursery A'),
  fence('ca', 'Commercial Area'),
  fence('fs', 'Factory site Location'),
  fence('rs', 'Reservoir site'),
  fence('lc2', 'Logistic centre2'),
  fence('l1', 'logistic 1'),
  fence('road', 'Nursery A haulage road', true, 'LINE'),
]

describe('foldName', () => {
  it('folds spelling and spacing the sheet and Wialon disagree on', () => {
    expect(foldName('Logistics Centre 2')).toBe(foldName('Logistic center2'))
    expect(foldName('​RESEVOIR')).toBe('reservoir')
  })
})

describe('fenceForLocation', () => {
  it('places the plan sheet names on the Wialon fences', () => {
    expect(fenceForLocation('Zone 4', FENCES)?.id).toBe('z4')
    expect(fenceForLocation('Nursery A', FENCES)?.id).toBe('na')
    expect(fenceForLocation('Commercial Area (1600)', FENCES)?.id).toBe('ca')
    expect(fenceForLocation('Factory Site', FENCES)?.id).toBe('fs')
    expect(fenceForLocation('Reservoir', FENCES)?.id).toBe('rs')
    expect(fenceForLocation('Logistics Centre 2', FENCES)?.id).toBe('lc2')
  })

  it('reads Zone 4 as the operators\' 2500 Ha Area where ZONE 4 itself is missing', () => {
    expect(fenceForLocation('Zone 4', [fence('big', '2500 Ha Area')])?.id).toBe('big')
  })

  it('leaves a name it cannot place unplaced rather than guessing', () => {
    expect(fenceForLocation('Zone (424 ha)', FENCES)).toBeNull()
    expect(fenceForLocation('Intake 3', FENCES)).toBeNull()
    expect(fenceForLocation('', FENCES)).toBeNull()
  })

  it('prefers an active area over an inactive one or a road', () => {
    const fences = [fence('old', 'Nursery A', false), fence('rd', 'Nursery A', true, 'LINE'), fence('new', 'Nursery A')]
    expect(fenceForLocation('Nursery A', fences)?.id).toBe('new')
  })
})

describe('buildMapWorkPlans', () => {
  const plan = (over: Partial<RaiFactorySuiteWorkPlanRow> = {}): RaiFactorySuiteWorkPlanRow => ({
    id: 'p1', factoryCode: 'MUFINDI PAPER MILLS', planCode: 'WP-261114-AGR', department: 'AGRICULTURE',
    startDate: '2026-11-14', endDate: '2026-11-14', status: 'SUBMITTED',
    lines: [
      { id: 'l1', taskId: 'T-1', machine: 'EX-01', machineName: 'Excavator', activity: 'GRP Backfilling', workLocation: 'Zone 4', shiftNo: 1, shiftStart: '06:00:00', plannedHours: 10, active: true },
      { id: 'l2', taskId: 'T-2', machine: 'T896DSZ', machineName: 'Hired Truck', activity: 'Haulage', workLocation: 'Intake 3', shiftNo: 1, shiftStart: '18:00:00', plannedHours: 8, active: true },
      { id: 'l3', taskId: 'T-3', machine: 'EX-02', activity: 'Gone', workLocation: 'Zone 4', active: false },
    ],
    ...over,
  })
  const vehicles = [{ id: 'v1', registrationPlate: 'EX 01', name: 'Excavator EX-01', equipmentReference: 'EX-01' }]

  it('joins machines to vehicles and locations to fences, and lists what it could not place', () => {
    const out = buildMapWorkPlans('2026-11-14', 'MUFINDI PAPER MILLS', [plan()], vehicles, FENCES)
    expect(out.plans).toHaveLength(1)
    const [a, b] = out.plans[0]!.lines
    expect(out.plans[0]!.lines).toHaveLength(2)          // the inactive line is dropped
    expect(a).toMatchObject({ vehicleId: 'v1', plate: 'EX 01', fenceId: 'z4' })
    expect(b).toMatchObject({ vehicleId: null, fenceId: null })
    expect(out.unplacedMachines).toEqual(['T896DSZ'])
    expect(out.locations).toEqual([
      { name: 'Intake 3', fenceId: null, fenceName: null },
      { name: 'Zone 4', fenceId: 'z4', fenceName: 'ZONE 4' },
    ])
  })

  it('times each shift in East Africa time, start plus the planned hours', () => {
    const [a, b] = buildMapWorkPlans('2026-11-14', 'M', [plan()], vehicles, FENCES).plans[0]!.lines
    expect(a!.shiftFrom).toBe('2026-11-14T03:00:00.000Z')
    expect(a!.shiftTo).toBe('2026-11-14T13:00:00.000Z')
    expect(b!.shiftTo).toBe('2026-11-14T23:00:00.000Z')   // 18:00 + 8 h = 02:00 EAT the next morning
  })

  it('keeps only the plans that cover the day asked for', () => {
    const out = buildMapWorkPlans('2026-11-14', 'M', [plan(), plan({ id: 'p2', startDate: '2026-11-13', endDate: '2026-11-13' })], vehicles, FENCES)
    expect(out.plans.map(p => p.id)).toEqual(['p1'])
  })
})

describe('buildMapWorkPlans: the plan card', () => {
  const line = { id: 'l1', taskId: 'T-261114-AGR-02', machine: 'FT-06', machineName: 'Truck', activity: 'Agriculture - Haulage (Tons)',
    workLocation: 'Nursery A', fuelingLocation: 'Logistics Centre 1', operator: 'Zuberi Justine Onesmo', supervisor: 'Joseph Amri',
    shiftNo: 1, shiftStart: '06:00:00', plannedHours: 8, plannedKm: 150, fullTank: true, expectedOutput: 30, outputUnit: 'Tons', active: true }
  const row: RaiFactorySuiteWorkPlanRow = {
    id: 'p', factoryCode: 'MUFINDI PAPER MILLS', planCode: 'WP-261114-AGR', department: 'AGRICULTURE',
    startDate: '2026-11-14', endDate: '2026-11-14', status: 'APPROVED',
    submittedBy: 'Hashim', submittedAt: '2026-11-13T13:35:12.1', reviewedBy: 'Test', reviewedAt: '2026-11-14T06:44:42.6',
    lines: [line],
  }
  const vehicles = [{ id: 'v', registrationPlate: 'T968DZY', name: 'FT-06', equipmentReference: 'FT-06', tankCapacityLitres: 380 }]
  const machines = [{ id: 'm', factoryCode: 'MUFINDI PAPER MILLS', reference: 'FT-06', consumptionBasis: 'KM_PER_LITRE', expectedConsumption: 3,
    status: 'BROKEN_DOWN', downReason: 'ELECTRICAL FAULT' }]

  it('carries what FactorySuite\'s own row shows: fuel, tank, need, flags and the plan\'s people', () => {
    const out = buildMapWorkPlans('2026-11-14', 'M', [row], vehicles, FENCES, { machines })
    expect(out.plans[0]).toMatchObject({ submittedBy: 'Hashim', submittedAt: '2026-11-13T13:35:12.1', reviewedBy: 'Test', reviewedAt: '2026-11-14T06:44:42.6' })
    expect(out.plans[0]!.lines[0]).toMatchObject({
      fuelingLocation: 'Logistics Centre 1', fullTank: true, tankLitres: 380, needLitres: 50,
      flags: ['Broken down'], downReason: 'ELECTRICAL FAULT', pump: null,
    })
  })

  it('works the need out by the hour for an hour-rated machine, and says nothing without a rate', () => {
    expect(needLitres({ plannedHours: 12, plannedKm: null }, { consumptionBasis: 'HOUR', expectedConsumption: 6.5 })).toBe(78)
    expect(needLitres({ plannedHours: 12, plannedKm: null }, { consumptionBasis: 'HOUR', expectedConsumption: null })).toBeNull()
    expect(needLitres({ plannedHours: 12, plannedKm: null }, null)).toBeNull()
  })

  it('finds the line\'s fuel request by machine, day and shift, and the pump\'s issues by request', () => {
    const requests = [
      { id: 'r1', machine: 'ft-06', planDate: '2026-11-14', shift: 1, status: 'APPROVED' },
      { id: 'r2', machine: 'FT-06', planDate: '2026-11-14', shift: 2, status: 'APPROVED' },
    ]
    const issues = [
      { id: 'i1', machine: 'FT-06', issueDate: '2026-11-14', requestId: 'r1', completed: true, quantityIssued: 120,
        fuelingStart: '2026-11-14T05:02:00', fuelingEnd: '2026-11-14T05:10:00', tank: 'Tank 1', location: 'Logistics Centre 1',
        jobMismatch: true, flagNotes: 'no GPS position was recorded' },
      { id: 'i2', machine: 'FT-06', issueDate: '2026-11-14', requestId: 'r1', completed: false, fuelingStart: '2026-11-14T05:20:00' },
      { id: 'i3', machine: 'FT-06', issueDate: '2026-11-14', requestId: 'r2', completed: true, quantityIssued: 9 },
    ]
    const out = buildMapWorkPlans('2026-11-14', 'M', [row], vehicles, FENCES, { requests, issues })
    expect(out.plans[0]!.lines[0]!.pump).toEqual({ status: 'APPROVED', issues: [
      { litres: 120, done: true, at: '2026-11-14T05:10:00', tank: 'Tank 1', pump: 'Logistics Centre 1', flags: ['Job mismatch'], note: 'no GPS position was recorded' },
      { litres: null, done: false, at: '2026-11-14T05:20:00', tank: null, pump: null, flags: [], note: null },
    ] })
  })

  it('has no pump without a request for that shift', () => {
    const requests = [{ id: 'r9', machine: 'FT-06', planDate: '2026-11-14', shift: 2, status: 'APPROVED' }]
    const out = buildMapWorkPlans('2026-11-14', 'M', [row], vehicles, FENCES, { requests })
    expect(out.plans[0]!.lines[0]!.pump).toBeNull()
  })

  it("gives each of a machine-shift's lines its own request (KSPSDG-04, 2 Dec: Irrigation's pending, Civil's approved)", () => {
    const day = '2026-12-02'
    const irr: RaiFactorySuiteWorkPlanRow = { ...row, id: 'pi', planCode: 'WP-261202-IRR', department: 'IRRIGATION', startDate: day, endDate: day,
      lines: [{ ...line, id: 'li', machine: 'KSPSDG-04', fullTank: true }] }
    const civ: RaiFactorySuiteWorkPlanRow = { ...row, id: 'pc', planCode: 'WP-261202-CIV', department: 'CIVIL', startDate: day, endDate: day,
      lines: [{ ...line, id: 'lc', machine: 'KSPSDG-04', fullTank: false, litresRequested: 20 }] }
    // Read in this order, the last request used to stand for both lines
    const requests = [
      { id: 'rc', machine: 'KSPSDG-04', department: 'CIVIL', planDate: day, shift: 1, status: 'APPROVED', fullTank: false, litresRequested: 20 },
      { id: 'ri', machine: 'KSPSDG-04', department: 'IRRIGATION', planDate: day, shift: 1, status: 'PENDING', fullTank: true, litresRequested: null },
    ]
    const out = buildMapWorkPlans(day, 'M', [irr, civ], vehicles, FENCES, { requests })
    const statusOf = (planCode: string) => out.plans.find(p => p.planCode === planCode)!.lines[0]!.pump?.status
    expect([statusOf('WP-261202-IRR'), statusOf('WP-261202-CIV')]).toEqual(['PENDING', 'APPROVED'])
  })

  it('flags nothing for an available machine', () => {
    const out = buildMapWorkPlans('2026-11-14', 'M', [row], vehicles, FENCES, { machines: [{ ...machines[0]!, status: 'AVAILABLE' }] })
    expect(out.plans[0]!.lines[0]).toMatchObject({ flags: [], downReason: null })
  })
})

describe('buildMapWorkPlans: FactorySuite\'s own figures (operator 2026-12-04: "factorysuite has 145", "148 machines")', () => {
  const line = (id: string, machine: string, shiftNo = 1) => ({
    id, taskId: `T-${id}`, machine, activity: 'Haulage', workLocation: 'Zone 4', shiftNo,
    shiftStart: shiftNo === 1 ? '06:00:00' : '18:00:00', plannedHours: 10, active: true,
  })
  const plan = (id: string, status: string, lines: Array<ReturnType<typeof line>>): RaiFactorySuiteWorkPlanRow => ({
    id, factoryCode: 'M', planCode: `WP-${id}`, department: 'IRRIGATION', startDate: '2026-12-04', endDate: '2026-12-04', status, lines,
  })
  const req = (machine: string, status: string, shift = 1, planDate = '2026-12-04') => ({ id: `${machine}-${shift}-${status}`, machine, planDate, shift, status })

  it('counts lines on approved plans, approved requests, and waiting requests on a plan line or on none (4 Dec: 148, 145, 3, 8)', () => {
    const rows = [
      plan('a', 'APPROVED', [line('1', 'EX-01', 1), line('2', 'EX-01', 2), line('3', 'EX-04'), line('4', 'FT-03')]),
      plan('s', 'SUBMITTED', [line('5', 'GR-01')]),
    ]
    const requests = [
      req('EX-01', 'APPROVED', 1), req('EX-01', 'APPROVED', 2),   // one machine on both shifts: two, as FactorySuite counts
      req('EX-04', 'PENDING'),                                     // in the approval queue
      req('FT-03', 'REJECTED'),                                    // sent back: in neither
      req('T971AMZ', 'PENDING'), req('KSPBUS-01', 'APPROVED'),     // vehicle requests: no plan line names them
      req('EX-09', 'APPROVED', 1, '2026-12-05'),                   // another day
    ]
    const out = buildMapWorkPlans('2026-12-04', 'M', rows, [], FENCES, { requests })
    expect(out.factorySuite).toEqual({ linesOnApproved: 4, approvedForDay: 3, approvedVehicleRequests: 1, awaitingDecision: 1, vehicleRequests: 1 })
  })

  it('says nothing of fuel requests it could not read, rather than none', () => {
    const out = buildMapWorkPlans('2026-12-04', 'M', [plan('a', 'APPROVED', [line('1', 'EX-01')])], [], FENCES)
    expect(out.factorySuite).toEqual({ linesOnApproved: 1, approvedForDay: null, approvedVehicleRequests: null, awaitingDecision: null, vehicleRequests: null })
  })
})

// User 2026-12-04: the Fuelling plan read 31,637 L for 2 Dec, FactorySuite 32,176 L: one request was kept a machine-shift.
describe('pairRequests: each line its own fuel request', () => {
  const ln = (id: string, department: string, over: Partial<PairLine> = {}): PairLine =>
    ({ id, department, planStatus: 'APPROVED', fullTank: true, litres: null, start: '06:00:00', ...over })
  const rq = (department: string, status: string, litresRequested: number | null, fullTank = true): PairRequest =>
    ({ department, status, litresRequested, fullTank })
  /** Line id → the index of its request, or null. */
  const paired = (lines: PairLine[], requests: PairRequest[]) => {
    const out = new Map<string, number | null>(lines.map(l => [l.id, null]))
    for (const [li, ri] of pairRequests(lines, requests)) out.set(lines[li]!.id, ri)
    return Object.fromEntries(out)
  }

  it('gives a full tank line the full tank request, and leaves the other over (T483 DLC: 75 L beside a full tank)', () => {
    expect(paired([ln('l', 'AGRICULTURE')], [rq('AGRICULTURE', 'APPROVED', 75, false), rq('AGRICULTURE', 'APPROVED', null)])).toEqual({ l: 1 })
  })

  it('matches the litres when the department and the full tank choice agree (MTR-12: 84 L and 80 L on an 80 L line)', () => {
    const lines = [ln('s1', 'LAND DEV', { fullTank: false, litres: 80 })]
    expect(paired(lines, [rq('LAND DEV', 'APPROVED', 84, false), rq('LAND DEV', 'APPROVED', 80, false)])).toEqual({ s1: 1 })
  })

  it('puts the approved request on the line that holds first when nothing else tells them apart (GL-01, 3 Dec)', () => {
    const lines = [ln('b', 'AGRICULTURE'), ln('a', 'AGRICULTURE'), ln('c', 'AGRICULTURE')]
    const requests = [rq('AGRICULTURE', 'PENDING', 103), rq('AGRICULTURE', 'PENDING', 103), rq('AGRICULTURE', 'APPROVED', 103)]
    expect(paired(lines, requests)).toEqual({ a: 2, b: 0, c: 1 })
  })

  it('gives no request to a line on a plan still waiting when its department did not ask (DWP NO4, 4 Dec)', () => {
    const lines = [ln('fac', 'FACTORY', { planStatus: 'SUBMITTED', fullTank: false, litres: 20, start: '08:00:00' }), ln('irr', 'IRRIGATION')]
    expect(paired(lines, [rq('IRRIGATION', 'APPROVED', null)])).toEqual({ fac: null, irr: 0 })
  })

  it('takes the approved request over a refused one for the same line (DG-03, 25 Nov)', () => {
    expect(paired([ln('l', 'FACTORY')], [rq('FACTORY', 'REJECTED', 150), rq('FACTORY', 'APPROVED', 150)])).toEqual({ l: 1 })
  })
})

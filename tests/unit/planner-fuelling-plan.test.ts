import { describe, it, expect } from 'vitest'
import { foldName } from '../../src/modules/planner/work-plan-match.js'
import { buildFactoryFuel, type FactoryFuel, type FuelIssue, type FuelPlanLine, type FuelVehicleRequest } from '../../src/modules/planner/factory-fuel.js'
import { buildFuellingPlan, deliveredSub, fuellingLead, plannedSub, fuellingStatus, typeWords } from '../../src/modules/planner/fuelling-plan.js'
import { renderFuellingPlanPdf } from '../../src/modules/planner/fuelling-plan.pdf.js'

const DAY = '2026-11-25'
const line = (machine: string, over: Partial<FuelPlanLine> = {}): FuelPlanLine => ({
  lineId: `l-${machine}-${over.shiftNo ?? 1}`, taskId: 't', planId: 'p', planCode: 'WP-261125-CIV', planStatus: 'APPROVED', department: 'CIVIL',
  day: DAY, machine, activity: 'Haulage', workLocation: 'Zone 4', fuelingLocation: 'Zone 4', operator: null, operators: [], supervisor: null,
  shiftNo: 1, shiftStart: '06:00:00', plannedHours: 8, plannedKm: null, fullTank: false, litresRequested: 100, needLitres: null,
  requestStatus: 'APPROVED', requestId: null, requestLitres: null, issuedLitres: 0, ...over,
})
const issue = (machine: string, litres: number, over: Partial<FuelIssue> = {}): FuelIssue => ({
  id: `i-${machine}-${litres}`, machine, day: DAY, department: 'CIVIL', operator: null, activity: null, minutes: 5,
  readings: { previous: null, estimated: null, physical: null }, requestId: null, startedAt: null, siv: null, sensor: null,
  litres, done: true, at: `${DAY}T08:00:00`, tank: null, pump: 'Logistics Centre 1', flags: [], note: null, ...over,
})
const request = (machine: string, over: Partial<FuelVehicleRequest> = {}): FuelVehicleRequest => ({
  requestId: `r-${machine}`, day: DAY, machine, department: 'TRANSPORT', shiftNo: 1, status: 'APPROVED', fullTank: false, litresRequested: 90, issuedLitres: 0, ...over,
})
const fuel = (over: Partial<FactoryFuel>): FactoryFuel => ({
  factory: 'MUFINDI PAPER MILLS', from: DAY, to: DAY, lines: [], issues: [], vehicleRequests: [],
  machines: [
    { reference: 'EX-28', name: 'Excavator', category: 'Excavator', basis: 'HOUR', rate: 30, status: null, downReason: null, tankLitres: 800, vehicleId: null, plate: null },
    { reference: 'DG-12', name: 'Generator', category: 'DIESEL GENERATORS', basis: 'HOUR', rate: 10, status: null, downReason: null, tankLitres: 800, vehicleId: null, plate: null },
  ],
  ...over,
})
const AFTER = Date.parse('2026-11-26T08:00:00Z')

describe('fuellingStatus', () => {
  it('reads within 10% as planned, beyond it short or over, and an open fuelling first', () => {
    expect(fuellingStatus(90, 86, false)).toBe('As planned')
    expect(fuellingStatus(24, 25, false)).toBe('As planned')
    expect(fuellingStatus(800, 85, false)).toBe('Short')
    expect(fuellingStatus(100, 120, false)).toBe('Over')
    expect(fuellingStatus(100, 0, false)).toBe('Not fuelled')
    expect(fuellingStatus(null, 183, false)).toBe('As planned')
    expect(fuellingStatus(100, 40, true)).toBe('Fuelling now')
  })
})

describe('typeWords', () => {
  it('gives each word a capital first letter and keeps acronyms whole', () => {
    expect(typeWords('SMALL DIESEL GENERATORS')).toBe('Small Diesel Generators')
    expect(typeWords('Fes - Generator')).toBe('FES - Generator')
    expect(typeWords('Hired LMV')).toBe('Hired LMV')
    expect(typeWords('CASE 110')).toBe('Case 110')
  })
})

describe('buildFuellingPlan', () => {
  it("counts a day's approved plan lines and vehicle requests against the pumps, a machine on two shifts once", () => {
    const plan = buildFuellingPlan(fuel({
      lines: [
        line('EX-28', { litresRequested: 400 }),
        line('EX-28', { shiftNo: 2, litresRequested: 400 }),
        line('DG-12', { fuelingLocation: 'Nursery B', litresRequested: 800 }),
        line('FES130', { fullTank: true, litresRequested: null, fuelingLocation: 'Logistics Centre 2' }),
        line('CTR-08', { planStatus: 'DRAFT', requestStatus: null }),
        line('CTR-03', { requestStatus: 'PENDING' }),
        line('DG-03', { requestStatus: 'REJECTED' }),
        line('EX-17', { day: '2026-11-24' }),
      ],
      vehicleRequests: [request('T779EQV'), request('KSPBUS-02'), request('T999XX', { status: 'CANCELLED' })],
      issues: [
        issue('EX-28', 85), issue('DG-12', 800, { pump: 'Nursery B' }), issue('T779EQV', 86),
        issue('GR-04', 50, { pump: 'Factory Site' }), issue('EX-17', 70, { day: '2026-11-24' }),
      ],
    }), DAY, AFTER, new Map([[foldName('KSPBUS-02'), 'Logistics Centre 1']]))

    expect(plan.closed).toBe(true)
    expect(plan.pendingLines).toBe(2)
    expect(plan.rejectedLines).toBe(1)
    expect(plan.machines.map(m => [m.machine, m.status, m.plannedL, m.fuelledL, m.diffL])).toEqual([
      ['EX-28', 'Short', 800, 85, -715],
      ['KSPBUS-02', 'Not fuelled', 90, 0, -90],
      ['FES130', 'Not fuelled', null, 0, null],
      ['T779EQV', 'As planned', 90, 86, -4],
      ['DG-12', 'As planned', 800, 800, 0],
    ])
    expect(plan.machines.find(m => m.machine === 'T779EQV')).toMatchObject({ request: true, site: 'Logistics Centre 1', department: 'TRANSPORT', type: null })
    expect(plan.machines.find(m => m.machine === 'FES130')).toMatchObject({ fullTank: true })
    expect(plan.offPlan).toEqual([{ day: DAY, machine: 'GR-04', type: null, site: 'Factory Site', department: 'CIVIL', fuelledL: 50, fuellings: 1 }])
    expect(plan.totals).toMatchObject({
      planned: 5, fuelled: 3, notFuelled: 2, short: 1, asPlanned: 2, over: 0, fullTankWaiting: 1, fullTanks: 1,
      plannedL: 1780, fuelledL: 971, fuelledOnFiguresL: 971, shortfallL: 715, offPlanL: 50, deliveredL: 1021,
    })
    expect(plan.bySite.map(g => [g.name, g.fuelled, g.planned])).toEqual([
      ['Logistics Centre 1', 2, 3], ['Nursery B', 1, 1], ['Logistics Centre 2', 0, 1],
    ])
    // Fuelled: the pump's site, not the plan's (EX-28 planned at Zone 4, fuelled at Logistics Centre 1)
    expect(plan.machines.find(m => m.machine === 'EX-28')).toMatchObject({ site: 'Logistics Centre 1' })
    expect(plan.byType.map(g => [g.name, g.fuelledL, g.plannedL])).toEqual([
      ['Diesel Generators', 800, 800], ['Excavator', 85, 800], ['Unspecified', 86, 180],
    ])
    expect(fuellingLead(plan)).toBe('3 of the 5 planned machines were fuelled, and the pumps issued 1,021 litres: 971 against 1,780 litres planned and 50 off plan. Logistics Centre 1 has the most machines still not fuelled (1).')
  })

  it('a full tank takes its request litres as its plan, and an open fuelling reads Fuelling now', () => {
    const plan = buildFuellingPlan(fuel({
      lines: [line('EX-17', { fullTank: true, litresRequested: null, requestLitres: 650 })],
      issues: [issue('EX-17', 0, { done: false })],
    }), DAY, Date.parse(`${DAY}T08:00:00Z`))
    expect(plan.closed).toBe(false)
    expect(plan.machines[0]).toMatchObject({ plannedL: 650, fullTank: false, status: 'Fuelling now', fuelledL: 0 })
    expect(fuellingLead(plan)).toBe('None of the 1 planned machine has been fuelled so far; 650 litres were planned. Logistics Centre 1 has the most machines still waiting (1).')
  })

  it('adds the days of a range, each judged against its own plan', () => {
    const NEXT = '2026-11-26'
    const plan = buildFuellingPlan(fuel({
      to: NEXT,
      lines: [line('EX-28', { litresRequested: 400 }), line('EX-28', { day: NEXT, litresRequested: 400 }), line('DG-12', { day: NEXT, litresRequested: 100 })],
      issues: [issue('EX-28', 400), issue('DG-12', 100, { day: NEXT })],
    }), { from: DAY, to: NEXT }, Date.parse('2026-11-28T08:00:00Z'))
    expect([plan.from, plan.to, plan.days, plan.closed]).toEqual([DAY, NEXT, 2, true])
    expect(plan.machines.map(m => [m.day, m.machine, m.status])).toEqual([
      ['2026-11-26', 'EX-28', 'Not fuelled'], ['2026-11-26', 'DG-12', 'As planned'], ['2026-11-25', 'EX-28', 'As planned'],
    ])
    expect(plan.totals).toMatchObject({ planned: 3, fuelled: 2, plannedL: 900, fuelledL: 500 })
    expect(fuellingLead(plan)).toBe('Across the 2 days, 2 of the 3 planned machines were fuelled, and the pumps issued 500 litres against 900 litres planned. Zone 4 has the most machines still not fuelled (1).')
  })

  it('delivers every litre the pumps issued, full tanks included (25 Nov: 6,651 L, not 5,960)', () => {
    const plan = buildFuellingPlan(fuel({
      lines: [line('EX-28', { litresRequested: 400 }), line('T895DSZ', { fullTank: true, litresRequested: null })],
      issues: [issue('EX-28', 380), issue('T895DSZ', 213)],
    }), DAY, Date.parse('2026-11-28T08:00:00Z'))
    expect(plan.totals).toMatchObject({ plannedL: 400, fuelledL: 593, fuelledOnFiguresL: 380, deliveredL: 593 })
    expect(deliveredSub(plan.totals)).toBe('incl. 213 L into full tanks')
    expect(fuellingLead(plan)).toContain('the pumps issued 593 litres: 380 against 400 litres planned and 213 into full tanks.')
  })

  it('says what the planned litres cover: full tanks left out, else the machines', () => {
    const withFull = buildFuellingPlan(fuel({
      lines: [line('EX-28', { litresRequested: 400 }), line('T895DSZ', { fullTank: true, litresRequested: null })],
      issues: [],
    }), DAY, Date.parse('2026-11-28T08:00:00Z'))
    expect(withFull.totals).toMatchObject({ plannedL: 400, withFigure: 1, fullTanks: 1 })
    expect(plannedSub(withFull.totals)).toBe('excl. 1 "full tank" plan')
    const figures = buildFuellingPlan(fuel({
      lines: [line('EX-28', { litresRequested: 400 }), line('EX-29', { litresRequested: 250 })],
      issues: [],
    }), DAY, Date.parse('2026-11-28T08:00:00Z'))
    expect(figures.totals).toMatchObject({ plannedL: 650, withFigure: 2 })
    expect(plannedSub(figures.totals)).toBe('for 2 machines')
  })

  it('keeps the requests no plan line took apart from the Fuel page lines', () => {
    const plans = [{
      id: 'p', factoryCode: 'MUFINDI PAPER MILLS', planCode: 'WP', department: 'CIVIL', startDate: DAY, endDate: DAY, status: 'APPROVED',
      lines: [{ id: 'l1', taskId: 't1', machine: 'EX-28', activity: 'Dig', active: true, shiftNo: 1, litresRequested: 400 }],
    }]
    const requests = [
      { id: 'r1', machine: 'EX-28', planDate: DAY, shift: 1, status: 'APPROVED', litresRequested: 400 },
      { id: 'r2', machine: 'KSPBUS-02', department: 'TRANSPORT', planDate: DAY, shift: 1, status: 'APPROVED', litresRequested: 90 },
    ]
    const issues = [{ id: 'i1', machine: 'KSPBUS-02', issueDate: DAY, requestId: 'r2', completed: true, quantityIssued: 88 }]
    // A rejected request and an approved one for the same machine-shift: the line takes the approved one (DG-03, 25 Nov)
    requests.push({ id: 'r0', machine: 'EX-28', planDate: DAY, shift: 1, status: 'REJECTED', litresRequested: 300 })
    const out = buildFactoryFuel('MUFINDI PAPER MILLS', DAY, DAY, plans, requests, issues, [], [])
    expect(out.lines.map(l => [l.machine, l.requestId, l.requestStatus])).toEqual([['EX-28', 'r1', 'APPROVED']])
    // The refused one is listed with the requests no line took, and counts nowhere
    expect(out.vehicleRequests).toEqual([
      { requestId: 'r0', day: DAY, machine: 'EX-28', department: null, shiftNo: 1, status: 'REJECTED', fullTank: false, litresRequested: 300, issuedLitres: 0 },
      { requestId: 'r2', day: DAY, machine: 'KSPBUS-02', department: 'TRANSPORT', shiftNo: 1, status: 'APPROVED', fullTank: false, litresRequested: 90, issuedLitres: 88 },
    ])
    expect(out.machines.map(m => m.reference)).toEqual(['EX-28', 'KSPBUS-02'])
    expect(buildFuellingPlan(out, DAY, AFTER).machines.map(m => [m.machine, m.plannedL]).sort()).toEqual([['EX-28', 400], ['KSPBUS-02', 90]])
  })

  // User 2026-12-04: "liters on the plan is 32,176l for 2nd December but on my fuelling plan report is 31637".
  // FactorySuite's Litres on the plan adds every approved request's litres; a machine-shift can hold several.
  it("plans FactorySuite's Litres on the plan: every approved request once, on its own line or none (2 Dec)", () => {
    const D2 = '2026-12-02'
    const ln = (id: string, machine: string, over: Record<string, unknown> = {}) =>
      ({ id, taskId: `t-${id}`, machine, activity: 'Work', active: true, shiftNo: 1, shiftStart: '06:00:00', fullTank: true, litresRequested: null, ...over })
    const plan = (id: string, department: string, status: string, lines: ReturnType<typeof ln>[]) =>
      ({ id, factoryCode: 'MUFINDI PAPER MILLS', planCode: `WP-261202-${id}`, department, startDate: D2, endDate: D2, status, lines })
    const rq = (id: string, machine: string, department: string, status: string, litresRequested: number | null, over: Record<string, unknown> = {}) =>
      ({ id, machine, department, planDate: D2, shift: 1, status, litresRequested, fullTank: true, ...over })
    const plans = [
      // EX-31: two Irrigation lines in shift 1, each with its own 400 L request
      plan('IRR', 'IRRIGATION', 'APPROVED', [ln('e1', 'EX-31'), ln('e2', 'EX-31', { shiftStart: '18:00:00' }), ln('k1', 'KSPSDG-04')]),
      // KSPSDG-04: Irrigation's request pending, Civil's approved
      plan('CIV', 'CIVIL', 'APPROVED', [ln('k2', 'KSPSDG-04', { fullTank: false, litresRequested: 20 })]),
      // MTR-13: its Control Room line, and a Fuel operations request no line asked for
      plan('CR', 'CONTROL ROOM', 'APPROVED', [ln('m1', 'MTR-13')]),
      // LMV-17 (27 Nov): an approved request on a line of a cancelled plan
      plan('FAC-3', 'FACTORY', 'CANCELLED', [ln('v1', 'LMV-17', { fullTank: false, litresRequested: 15 })]),
    ]
    const requests = [
      rq('r1', 'EX-31', 'IRRIGATION', 'APPROVED', 400), rq('r2', 'EX-31', 'IRRIGATION', 'APPROVED', 400),
      rq('r3', 'KSPSDG-04', 'IRRIGATION', 'PENDING', null), rq('r4', 'KSPSDG-04', 'CIVIL', 'APPROVED', 20, { fullTank: false }),
      rq('r5', 'MTR-13', 'Fuel operations', 'APPROVED', 50, { fullTank: false }), rq('r6', 'MTR-13', 'CONTROL ROOM', 'APPROVED', 90),
      rq('r7', 'LMV-17', 'FACTORY', 'APPROVED', 60, { fullTank: false }),
      // A full tank vehicle request carries a figure, and FactorySuite counts it
      rq('r8', 'KSPBUS-02', 'TRANSPORT', 'APPROVED', 120),
    ]
    const fuel = buildFactoryFuel('MUFINDI PAPER MILLS', D2, D2, plans, requests, [], [], [])
    const of = (id: string) => fuel.lines.find(l => l.lineId === id)
    expect([of('e1')?.requestId, of('e2')?.requestId].sort()).toEqual(['r1', 'r2'])
    expect([of('k1')?.requestStatus, of('k2')?.requestStatus]).toEqual(['PENDING', 'APPROVED'])
    expect(of('m1')?.requestId).toBe('r6')
    expect(fuel.vehicleRequests.map(v => v.requestId).sort()).toEqual(['r5', 'r8'])

    const out = buildFuellingPlan(fuel, D2, Date.parse('2026-12-03T08:00:00Z'))
    const approvedL = requests.filter(r => r.status === 'APPROVED').reduce((t, r) => t + (r.litresRequested ?? 0), 0)
    expect(approvedL).toBe(1140)
    expect(out.totals.plannedL).toBe(approvedL)
    expect(out.machines.map(m => [m.machine, m.plannedL]).sort()).toEqual([['EX-31', 800], ['KSPBUS-02', 120], ['KSPSDG-04', 20], ['LMV-17', 60], ['MTR-13', 140]])
    expect(out.pendingLines).toBe(1)
  })
})

describe('renderFuellingPlanPdf', () => {
  it('draws a long day over several pages', async () => {
    const lines = Array.from({ length: 140 }, (_, n) => line(`EX-${n}`, { fuelingLocation: `Site ${n % 12}`, litresRequested: 100 + n }))
    const issues = lines.filter((_, n) => n % 3 === 0).map((l, n) => issue(l.machine, 50 + n))
    const plan = buildFuellingPlan(fuel({ lines, issues }), DAY, AFTER)
    const pdf = await renderFuellingPlanPdf(plan, { factoryName: 'Mufindi Paper Mills', orgName: 'Kasulu', now: AFTER })
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-')
    const pages = (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length
    expect(pages).toBeGreaterThan(3)
  })
})

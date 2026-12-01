import { describe, it, expect } from 'vitest'
import { buildFactoryFuel } from '../../src/modules/planner/factory-fuel.js'
import type { RaiFactorySuiteWorkPlanRow } from '../../src/providers/raifactorysuite/raifactorysuite.client.js'

const plan = (day: string, lines: Array<Partial<NonNullable<RaiFactorySuiteWorkPlanRow['lines']>[number]>>): RaiFactorySuiteWorkPlanRow => ({
  id: `p-${day}`, factoryCode: 'MUFINDI PAPER MILLS', planCode: `WP-${day}-AGR`, department: 'AGRICULTURE',
  startDate: day, endDate: day, status: 'APPROVED',
  lines: lines.map((l, n) => ({ id: `l-${day}-${n}`, taskId: `T-${day}-${n}`, machine: 'FT-06', activity: 'Haulage', active: true, ...l })),
})

const register = [
  { id: 'm1', factoryCode: 'MUFINDI PAPER MILLS', reference: 'FT-06', name: 'Truck', consumptionBasis: 'KM_PER_LITRE', expectedConsumption: 3, status: 'BROKEN_DOWN', downReason: 'ELECTRICAL FAULT' },
  { id: 'm2', factoryCode: 'MUFINDI PAPER MILLS', reference: 'EX-01', name: 'Excavator', consumptionBasis: 'HOUR', expectedConsumption: 6.5, status: 'AVAILABLE' },
]
const units = [{ id: 'v1', registrationPlate: 'T968DZY', equipmentReference: 'ft-06', tankCapacityLitres: 380 }]

describe('buildFactoryFuel', () => {
  it('lists each plan line in the range with its request and what the pump issued', () => {
    const plans = [
      plan('2026-11-13', [{ shiftNo: 1, plannedKm: 150, fullTank: true }, { machine: 'EX-01', shiftNo: 1, plannedHours: 12, litresRequested: 80, fullTank: false }]),
      plan('2026-11-14', [{ shiftNo: 1, plannedKm: 90, fullTank: false, litresRequested: 30 }, { shiftNo: 2, active: false }]),
      plan('2026-11-20', [{ shiftNo: 1 }]),
    ]
    const requests = [{ id: 'r1', machine: 'FT-06', planDate: '2026-11-13', shift: 1, status: 'APPROVED', fullTank: true, litresRequested: 380 }]
    const issues = [
      { id: 'i1', machine: 'FT-06', issueDate: '2026-11-13', requestId: 'r1', completed: true, quantityIssued: 100, fuelingEnd: '2026-11-13T05:34:00', operatorMismatch: true },
      { id: 'i2', machine: 'FT-06', issueDate: '2026-11-13', requestId: 'r1', completed: true, quantityIssued: 20, fuelingEnd: '2026-11-13T06:00:00' },
      { id: 'i3', machine: 'GR-04', issueDate: '2026-11-14', completed: true, quantityIssued: 50 },
    ]
    const out = buildFactoryFuel('MUFINDI PAPER MILLS', '2026-11-13', '2026-11-14', plans, requests, issues, register, units)

    expect(out.lines.map(l => [l.day, l.machine, l.shiftNo])).toEqual([
      ['2026-11-14', 'FT-06', 1], ['2026-11-13', 'EX-01', 1], ['2026-11-13', 'FT-06', 1],
    ])
    expect(out.lines[2]).toMatchObject({ fullTank: true, litresRequested: null, needLitres: 50, requestStatus: 'APPROVED', requestId: 'r1', requestLitres: 380, issuedLitres: 120 })
    expect(out.lines[1]).toMatchObject({ litresRequested: 80, needLitres: 78, requestStatus: null, requestLitres: null, issuedLitres: 0 })

    expect(out.issues.map(i => i.id)).toEqual(['i3', 'i2', 'i1'])
    expect(out.issues[2]).toMatchObject({ litres: 100, done: true, flags: ['Operator mismatch'], day: '2026-11-13' })

    expect(out.machines).toEqual([
      { reference: 'EX-01', name: 'Excavator', category: null, basis: 'HOUR', rate: 6.5, status: null, downReason: null, tankLitres: null, vehicleId: null, plate: null },
      { reference: 'FT-06', name: 'Truck', category: null, basis: 'KM_PER_LITRE', rate: 3, status: 'BROKEN_DOWN', downReason: 'ELECTRICAL FAULT', tankLitres: 380, vehicleId: 'v1', plate: 'T968DZY' },
      { reference: 'GR-04', name: null, category: null, basis: null, rate: null, status: null, downReason: null, tankLitres: null, vehicleId: null, plate: null },
    ])
  })

  it('two operations in one shift: both listed, the shift’s request and what it issued on the first only (DG-15, 28 Nov)', () => {
    const plans = [
      { ...plan('2026-11-28', [{ id: 'late', machine: 'DG-15', shiftNo: 1, shiftStart: '16:00:00', plannedHours: 14, litresRequested: 60 }]), id: 'p-FAC', planCode: 'WP-261128-FAC' },
      { ...plan('2026-11-28', [{ id: 'early', machine: 'DG-15', shiftNo: 1, shiftStart: '08:01:00', plannedHours: 7, fullTank: true }]), id: 'p-FAC-5', planCode: 'WP-261128-FAC-5' },
    ]
    const requests = [{ id: 'r9', machine: 'DG-15', planDate: '2026-11-28', shift: 1, status: 'APPROVED', fullTank: true, litresRequested: 200 }]
    const issues = [{ id: 'i9', machine: 'DG-15', issueDate: '2026-11-28', requestId: 'r9', completed: true, quantityIssued: 150 }]
    const out = buildFactoryFuel('MUFINDI PAPER MILLS', '2026-11-28', '2026-11-28', plans, requests, issues, register, units)
    const byId = new Map(out.lines.map(l => [l.lineId, l]))
    expect(out.lines.map(l => l.plannedHours).sort()).toEqual([14, 7])
    expect(byId.get('early')).toMatchObject({ requestId: 'r9', requestLitres: 200, issuedLitres: 150 })
    expect(byId.get('late')).toMatchObject({ requestId: null, requestLitres: null, issuedLitres: 0, litresRequested: 60 })
    expect(out.vehicleRequests).toEqual([])
  })

  it("carries the voucher, the fuelling's start and FactorySuite's own probe check (EX-17, 19 Nov)", () => {
    const issues = [
      {
        id: 'i17', machine: 'EX-17', issueDate: '2026-11-19', completed: true, quantityIssued: 543, siv: ' SIV-000027 ',
        fuelingStart: '2026-11-19T08:31:45.901', fuelingEnd: '2026-11-19T09:07:33.754', physicalReading: 4215.2,
        sensorBeforeLitres: 77, sensorBeforeAt: '2026-11-19T05:32:09Z', sensorAfterLitres: 641.9, sensorAfterAt: '2026-11-19T06:17:46Z',
        sensorRiseLitres: 564.9, sensorGapPercent: 4, sensorCheck: 'MATCH', sensorSummary: '+564.9 L (4%)',
      },
      { id: 'i19', machine: 'DG-19', issueDate: '2026-11-19', completed: true, quantityIssued: 800, sensorCheck: null },
    ]
    const out = buildFactoryFuel('MUFINDI PAPER MILLS', '2026-11-19', '2026-11-19', [], [], issues, register, units)
    const ex17 = out.issues.find(i => i.id === 'i17')!
    expect(ex17).toMatchObject({ siv: 'SIV-000027', startedAt: '2026-11-19T08:31:45.901', at: '2026-11-19T09:07:33.754' })
    expect(ex17.sensor).toEqual({
      check: 'MATCH', beforeL: 77, beforeAt: '2026-11-19T05:32:09Z', afterL: 641.9, afterAt: '2026-11-19T06:17:46Z', riseL: 564.9, gapPercent: 4,
    })
    expect(out.issues.find(i => i.id === 'i19')).toMatchObject({ siv: null, sensor: null, startedAt: null })
  })
})

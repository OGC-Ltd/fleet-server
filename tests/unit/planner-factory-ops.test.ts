import { describe, it, expect } from 'vitest'
import { buildFactoryOps, dayChunks, fenceOutline, opsFill, requestFrom, type OpsFence } from '../../src/modules/planner/factory-ops.js'
import { buildPlanSubmissions } from '../../src/modules/planner/plan-submissions.js'
import type {
  RaiFactorySuiteFieldRow,
  RaiFactorySuiteFuelRequestRow,
  RaiFactorySuiteSivRow,
  RaiFactorySuiteWorkPlanRow,
} from '../../src/providers/raifactorysuite/raifactorysuite.client.js'

const F = 'MUFINDI PAPER MILLS'

// Shapes as FactorySuite sent them for November 2026 (names made up)
const siv = (n: number, day: string, o: Partial<RaiFactorySuiteSivRow['issue']> = {}, extra: Partial<RaiFactorySuiteSivRow> = {}): RaiFactorySuiteSivRow => ({
  siv: `SIV-${String(n).padStart(6, '0')}`,
  factoryCode: F,
  issue: {
    id: `i${n}`, factoryCode: F, machine: 'WL-04', issueDate: day, department: 'FACTORY', location: 'Factory Site',
    fuelingStart: `${day}T10:22:55.509`, physicalReading: 2810.2, quantityIssued: 60, requestId: `r${n}`,
    sensorCheck: 'MATCH', sensorRiseLitres: 61.3, sensorRoomLitres: 72, ...o,
  },
  flags: ['Outside location'],
  people: { operator: 'A B', operatorConfirmed: 'face', dispenser: 'DB-02', guard: 'Guard One', planApprovedBy: 'Approver', roundConfirmedBy: 'Control One' },
  photos: [{ label: 'Meter', url: 'https://x/1.jpg', at: `${day}T10:22:55` }, { label: 'Fuel gauge before', url: 'https://x/2.jpg' }],
  ...extra,
})
const request = (id: string, litres: number | null, fullTank = litres == null): RaiFactorySuiteFuelRequestRow => ({
  id, factoryCode: F, machine: 'WL-04', planDate: '2026-11-15', litresRequested: litres, fullTank, status: 'APPROVED',
})
let n = 0
const plan = (department: string, day: string, status: string, submittedAt: string | null, lines: RaiFactorySuiteWorkPlanRow['lines'] = [], reviewedBy: string | null = null): RaiFactorySuiteWorkPlanRow => ({
  id: `p${++n}`, factoryCode: F, planCode: `WP-${day}-${department.slice(0, 3)}-${n}`, department,
  startDate: day, endDate: day, status, submittedAt, reviewedBy, lines,
})
const line = (o: Partial<NonNullable<RaiFactorySuiteWorkPlanRow['lines']>[number]> = {}) => ({
  id: `l${++n}`, taskId: 't', machine: 'EX-01', activity: 'Digging', workLocation: 'Zone 4', plannedHours: 8, active: true, ...o,
})
const fence = (o: Partial<OpsFence>): OpsFence => ({
  id: 'f', name: 'x', isActive: false, type: 'POLYGON', polygonCoords: null, centerLat: null, centerLng: null, radiusM: null, ...o,
})
const ring: [number, number][] = [[30.41, -4.02], [30.42, -4.02], [30.42, -4.03], [30.41, -4.02]]

const base = {
  factory: F, from: '2026-11-01', to: '2026-11-30',
  sivs: [] as RaiFactorySuiteSivRow[], requests: [] as RaiFactorySuiteFuelRequestRow[], plans: [] as RaiFactorySuiteWorkPlanRow[],
  audits: [] as RaiFactorySuiteFieldRow[], checks: [] as RaiFactorySuiteFieldRow[], sightings: [] as RaiFactorySuiteFieldRow[], fences: [] as OpsFence[],
}

describe('dayChunks', () => {
  it('splits a month into weeks, the last one short', () => {
    expect(dayChunks('2026-11-01', '2026-11-30')).toEqual([
      ['2026-11-01', '2026-11-07'], ['2026-11-08', '2026-11-14'], ['2026-11-15', '2026-11-21'], ['2026-11-22', '2026-11-28'], ['2026-11-29', '2026-11-30'],
    ])
    expect(dayChunks('2026-11-05', '2026-11-05')).toEqual([['2026-11-05', '2026-11-05']])
  })
  it('requests are read from two days before the month', () => {
    expect(requestFrom('2026-11-01')).toBe('2026-10-30')
  })
})

describe('opsFill', () => {
  it('takes the voucher’s fuel point, guard, confirmer, flags and photo labels, and the request’s litres', () => {
    const f = opsFill(siv(1, '2026-11-15'), new Map([['r1', request('r1', 70)]]))
    expect(f).toEqual({
      id: 'i1', siv: 'SIV-000001', day: '2026-11-15', machine: 'WL-04', department: 'FACTORY', litres: 60,
      requestId: 'r1', request: { litres: 70, fullTank: false }, startedAt: '2026-11-15T10:22:55.509', meter: 2810.2,
      sensorCheck: 'MATCH', sensorRiseL: 61.3, sensorRoomL: 72, flags: ['Outside location'],
      dispenser: 'DB-02', guard: 'Guard One', confirmedBy: 'Control One', operatorConfirmed: 'face', photos: ['Meter', 'Fuel gauge before'],
    })
  })
  it('a full-tank request has no litres; a fill with no request found has none', () => {
    expect(opsFill(siv(2, '2026-11-15'), new Map([['r2', request('r2', null)]]))?.request).toEqual({ litres: null, fullTank: true })
    expect(opsFill(siv(3, '2026-11-15'), new Map())?.request).toBeNull()
  })
  it('skips a voucher with no day or machine', () => {
    expect(opsFill(siv(4, ''), new Map())).toBeNull()
    expect(opsFill(siv(5, '2026-11-15', { machine: ' ' }), new Map())).toBeNull()
  })
})

describe('buildFactoryOps', () => {
  it('keeps each fill once, in the month and the factory', () => {
    const out = buildFactoryOps({
      ...base,
      sivs: [siv(1, '2026-11-15'), siv(1, '2026-11-15'), siv(2, '2026-10-31'), siv(3, '2026-12-01'), { ...siv(4, '2026-11-16'), factoryCode: 'SANDBOX' }],
      requests: [request('r1', 70)],
    })
    expect(out.fills.map(f => f.siv)).toEqual(['SIV-000001'])
    expect(out.fills[0]!.request).toEqual({ litres: 70, fullTank: false })
  })

  it('counts plans sent on time over every day from the month’s first plan', () => {
    const plans = [
      plan('CIVIL', '2026-11-29', 'APPROVED', '2026-11-28T15:00:00', [], 'Dev Admin'),
      plan('CIVIL', '2026-11-30', 'APPROVED', '2026-11-29T18:00:00', [], 'Approver'),
      plan('CIVIL', '2026-11-30', 'APPROVED', '2026-11-29T10:00:00', [], 'Approver'), // the day's first plan, on time
      plan('FACTORY', '2026-11-30', 'SUBMITTED', '2026-11-29T09:00:00'),
      plan('FACTORY', '2026-11-29', 'MISSED', '2026-11-28T11:00:00'), // sent, never decided
      plan('FACTORY', '2026-11-28', 'CANCELLED', '2026-11-27T09:00:00'),
      plan('ROADS', '2026-10-31', 'APPROVED', '2026-10-30T09:00:00'),
    ]
    const out = buildFactoryOps({ ...base, plans })
    expect(out.onTime).toEqual({
      from: '2026-11-28', to: '2026-11-30', days: 3,
      departments: [
        { department: 'CIVIL', onTime: 1, late: 1, lateAdded: 1, none: 1 },
        { department: 'FACTORY', onTime: 2, late: 0, lateAdded: 0, none: 1 },
      ],
    })
    expect(out.plans.map(p => [p.day, p.status, p.reviewedBy])).toEqual([
      ['2026-11-28', 'CANCELLED', null], ['2026-11-29', 'APPROVED', 'Dev Admin'], ['2026-11-29', 'MISSED', null],
      ['2026-11-30', 'APPROVED', 'Approver'], ['2026-11-30', 'APPROVED', 'Approver'], ['2026-11-30', 'SUBMITTED', null],
    ])
  })

  it('no plan in the month: no on-time board', () => {
    expect(buildFactoryOps(base).onTime).toBeNull()
  })

  it('sums planned output on the approved plans’ active lines by department and unit as entered', () => {
    const plans = [
      plan('ROADS', '2026-11-20', 'APPROVED', null, [
        line({ expectedOutput: 200, outputUnit: 'Mtrs' }), line({ expectedOutput: 50, outputUnit: 'Mtrs' }),
        line({ expectedOutput: 3, outputUnit: null, unit: 'Trips' }), line({ expectedOutput: 9, outputUnit: 'Mtrs', active: false }),
        line({ expectedOutput: 0, outputUnit: 'Mtrs' }),
      ]),
      plan('ROADS', '2026-11-21', 'DRAFT', null, [line({ expectedOutput: 1000, outputUnit: 'Mtrs' })]),
    ]
    expect(buildFactoryOps({ ...base, plans }).output).toEqual([
      { department: 'ROADS', unit: 'Mtrs', quantity: 250 },
      { department: 'ROADS', unit: 'Trips', quantity: 3 },
    ])
  })

  it('gives the same planned output line by line, with the machine, activity and planned hours and km', () => {
    const plans = [
      plan('ROADS', '2026-11-20', 'APPROVED', null, [
        line({ machine: 'WB-03 ', activity: 'Spraying Water', expectedOutput: 80000, outputUnit: 'Km', plannedHours: 8, plannedKm: 200 }),
        line({ expectedOutput: 3, outputUnit: null, unit: 'Trips', plannedHours: null }),
        line({ expectedOutput: 9, outputUnit: 'Mtrs', active: false }), line({ expectedOutput: 0, outputUnit: 'Mtrs' }),
      ]),
      plan('ROADS', '2026-11-21', 'DRAFT', null, [line({ expectedOutput: 1000, outputUnit: 'Mtrs' })]),
    ]
    expect(buildFactoryOps({ ...base, plans }).outputLines).toEqual([
      { lineId: expect.any(String), department: 'ROADS', day: '2026-11-20', machine: 'WB-03', activity: 'Spraying Water', unit: 'Km', quantity: 80000, plannedHours: 8, plannedKm: 200 },
      { lineId: expect.any(String), department: 'ROADS', day: '2026-11-20', machine: 'EX-01', activity: 'Digging', unit: 'Trips', quantity: 3, plannedHours: null, plannedKm: null },
    ])
  })

  it('counts field records in the month and those entered as Test Data; a feed that failed is unknown', () => {
    const out = buildFactoryOps({
      ...base,
      audits: [{ id: 'a1', auditDate: '2026-11-03', auditor: 'Test Data' }, { id: 'a2', recordedAt: '2026-11-04T10:00:00', auditor: 'Someone' }, { id: 'a3', auditDate: '2026-10-30', auditor: 'Test Data' }],
      checks: [{ id: 'c1', recordedAt: '2026-11-05T08:00:00', checkedBy: 'Test Data' }],
      sightings: null,
    })
    expect(out.field).toEqual({ audits: 2, auditsTest: 1, checks: 1, checksTest: 1, sightings: null, sightingRows: null })
  })

  it('gives each sighting in the month, oldest first, with how far outside its planned area it was', () => {
    const out = buildFactoryOps({
      ...base,
      sightings: [
        { id: 's1', seenAt: '2026-11-17T11:29:08.926', department: 'IRRIGATION', supervisor: 'Sarah Mbago', machine: 'EX-21', insidePlannedArea: false, metresOutside: 5881 },
        { id: 's2', seenAt: '2026-11-17T11:01:16.035', department: 'IRRIGATION', supervisor: ' Almachius Delisdedith ', machine: 'EX-03', insidePlannedArea: null, metresOutside: null },
        { id: 's3', seenAt: '2026-10-31T09:00:00', department: 'ROADS', supervisor: 'Someone', machine: 'GR-01' },
      ],
    })
    expect(out.field.sightings).toBe(2)
    expect(out.field.sightingRows).toEqual([
      { seenAt: '2026-11-17T11:01:16.035', department: 'IRRIGATION', supervisor: 'Almachius Delisdedith', machine: 'EX-03', inside: null, metresOutside: null },
      { seenAt: '2026-11-17T11:29:08.926', department: 'IRRIGATION', supervisor: 'Sarah Mbago', machine: 'EX-21', inside: false, metresOutside: 5881 },
    ])
  })

  it('places each approved work location at its fence, as the Live Map does, with road corridors beside', () => {
    const plans = [
      plan('AGRICULTURE', '2026-11-20', 'APPROVED', null, [line({ workLocation: 'Zone 4' }), line({ workLocation: 'Factory Site' }), line({ workLocation: 'Camp' })]),
      plan('ROADS', '2026-11-20', 'DRAFT', null, [line({ workLocation: 'Reservoir' })]),
    ]
    const fences = [
      fence({ id: 'z4', name: 'ZONE 4', polygonCoords: ring }),
      fence({ id: 'fs', name: 'Factory site Location', polygonCoords: ring }),
      fence({ id: 'rs', name: 'Reservoir site', polygonCoords: ring }),
      fence({ id: 'rd', name: 'Main Haulage road from Factory to Zone3', type: 'LINE', polygonCoords: [[30.4, -4.0], [30.41, -4.01]] }),
      fence({ id: 'dr', name: 'Drain 7', type: 'LINE', polygonCoords: [[30.4, -4.0], [30.41, -4.01]] }),
    ]
    const out = buildFactoryOps({ ...base, plans, fences })
    expect(out.places.map(p => [p.location, p.fence])).toEqual([['Factory Site', 'Factory site Location'], ['Zone 4', 'ZONE 4']])
    expect(out.places[0]!.ring).toEqual(ring)
    expect(out.roads).toEqual([{ name: 'Main Haulage road from Factory to Zone3', line: [[30.4, -4.0], [30.41, -4.01]] }])
  })

  it('carries the register’s category, rate and down status for every machine of the factory', () => {
    const machines = [
      { id: 'm1', factoryCode: F, reference: 'EX-05 ', category: 'Excavator', consumptionBasis: 'HOUR', expectedConsumption: 15,
        status: 'BROKEN_DOWN', downSince: '2026-11-16', downReason: 'Final drive problem' },
      { id: 'm2', factoryCode: F, reference: 'T895DSZ', category: null, consumptionBasis: 'KM_PER_LITRE', expectedConsumption: null, status: 'AVAILABLE' },
      { id: 'm3', factoryCode: 'SANDBOX', reference: 'X-1', category: 'Truck', consumptionBasis: 'HOUR', expectedConsumption: 9 },
    ]
    expect(buildFactoryOps({ ...base, machines }).register).toEqual([
      { reference: 'EX-05', category: 'Excavator', basis: 'HOUR', rate: 15, status: 'BROKEN_DOWN', downSince: '2026-11-16', downReason: 'Final drive problem' },
      { reference: 'T895DSZ', category: null, basis: 'KM_PER_LITRE', rate: null, status: 'AVAILABLE', downSince: null, downReason: null },
    ])
  })

  it('names the reads that came back full', () => {
    expect(buildFactoryOps({ ...base, capped: ['fills 2026-11-22 to 2026-11-28'] }).capped).toEqual(['fills 2026-11-22 to 2026-11-28'])
  })
})

describe('fenceOutline', () => {
  it('draws a circle fence as a closed ring of 33 points around its centre', () => {
    const r = fenceOutline(fence({ type: 'CIRCLE', centerLat: -4, centerLng: 30.4, radiusM: 500 }))!
    expect(r).toHaveLength(33)
    expect(r[0]![0]).toBeCloseTo(r[32]![0], 9)
    expect(r[8]![1]).toBeCloseTo(-4 + 500 / 111_320, 9)
  })
  it('a fence with no shape has none', () => {
    expect(fenceOutline(fence({}))).toBeNull()
  })
})

describe('buildPlanSubmissions over a longer window', () => {
  it('takes the days asked for, ending on the day', () => {
    const b = buildPlanSubmissions(F, '2026-11-30', [plan('CIVIL', '2026-11-11', 'APPROVED', '2026-11-10T12:00:00')], 20)
    expect(b.days[0]).toBe('2026-11-11')
    expect(b.days).toHaveLength(20)
    expect(b.onTime).toEqual({ CIVIL: 1 })
  })
})

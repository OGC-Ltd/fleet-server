/**
 * Driver Conduct dashboard — the figures behind the page.
 *
 * Every case here is a mistake the prototype actually made against live
 * Sukari data on 14 Dec 2026, and that the operator caught. They are not
 * hypothetical:
 *
 *   · 3,708 "breaches" at 111 per 1,000 km, because dashcam wake-ups were
 *     counted as conduct and overspeeds were counted twice
 *   · an action rate of 27% that was really 20%, because "No action needed"
 *     was counted as follow-up
 *   · a Sukari page showing Menengai drivers, because cases are stored with
 *     the wrong organisation
 *   · every group card reading zero, because cases were grouped by a column
 *     that is null on most rows
 *   · a re-offence rate measured over windows of different lengths
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { vi } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/modules/dashcam/dashcam.service.js', () => ({ getAlarms: vi.fn(), pairedCameraCount: vi.fn() }))
vi.mock('../../src/modules/reports/movement-events.service.js', () => ({ getMovementEvents: vi.fn() }))

import { prismaMock } from '../helpers/prisma.mock.js'
const dashcam = await import('../../src/modules/dashcam/dashcam.service.js')
const movements = await import('../../src/modules/reports/movement-events.service.js')
const { getConductDashboard, OVERDUE_HOURS, OBSERVE_DAYS, TREND_DAYS } =
  await import('../../src/modules/reports/conduct-dashboard.service.js')

const ORG = 'org_sukari'
const DAY = 86_400_000
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000)
const daysAgo = (n: number) => new Date(Date.now() - n * DAY)
/** The Nairobi day an instant falls on, as a case records it. */
const fleetDayOf = (d: Date) => new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(0, 10)
/** Midnight in Nairobi at the start of today, and `h` hours into the day `n` days before it. */
const todayStart = () => Date.parse(`${fleetDayOf(new Date())}T00:00:00+03:00`)
const dayAt = (n: number, h = 12) => new Date(todayStart() - n * DAY + h * 3_600_000)

/* eslint-disable @typescript-eslint/no-explicit-any */

const vehicle = (plate: string, vehicleType = 'TRUCK') =>
  ({ id: `v_${plate.replace(/\s/g, '')}`, name: `SUKARI - ${plate}`, registrationPlate: plate, vehicleType })

interface World {
  vehicles?: Array<{ id: string; name: string; registrationPlate: string; vehicleType: string }>
  reporting?: string[]
  /** Harsh driving notifications. */
  harsh?: Array<{ vehicleId: string; occurredAt: Date; alertType?: string; feedId?: string }>
  /** Dashcams paired in the organisation; by default one when there are alarms. */
  cameras?: number
  alarms?: Array<{ vehicleId: string; occurredAt: Date; code: number }>
  /** Incidents operators logged by hand. */
  logged?: Array<{ vehicleId: string; at: Date; kind: string }>
  corners?: Array<{ vehicleId: string; at: Date }>
  cases?: Array<Record<string, unknown>>
  trips?: Array<{ vehicleId: string; _sum: { mileageKm: number | null } }>
}

/** Stand the whole world up: one organisation, its fleet, its events. */
function world (w: World) {
  ;(prismaMock.organisation.findUnique as any).mockResolvedValue({ id: ORG, code: 'SUKARI', name: 'Sukari Industries Limited' })
  ;(prismaMock.vehicle.findMany as any).mockResolvedValue(w.vehicles ?? [])
  ;(prismaMock.notification.findMany as any).mockResolvedValue((w.harsh ?? []).map((h, i) => ({
    feedId: h.feedId ?? `feed_${i}`, vehicleId: h.vehicleId, plate: null, occurredAt: h.occurredAt,
    alertType: h.alertType ?? 'HARSH_ACCELERATION',
  })))
  ;(dashcam.pairedCameraCount as any).mockResolvedValue(w.cameras ?? (w.alarms?.length ? 1 : 0))
  ;(dashcam.getAlarms as any).mockResolvedValue({
    incidents: (w.alarms ?? []).map((a, i) => ({
      id: `alarm_${i}`, code: a.code, vehicleId: a.vehicleId, plate: null, occurredAt: a.occurredAt.toISOString(),
    })),
    cameras: 1, partial: false, stale: false, untyped: 0,
  })
  ;(prismaMock.operatorIncident.findMany as any).mockResolvedValue((w.logged ?? []).map((e, i) => ({
    id: `entry_${i}`, vehicleId: e.vehicleId, plate: null, at: e.at, kind: e.kind,
  })))
  ;(movements.getMovementEvents as any).mockResolvedValue({
    events: (w.corners ?? []).map((c) => ({ kind: 'cornering', vehicleId: c.vehicleId, plate: null, at: c.at.getTime() })),
    notes: [],
  })
  ;(prismaMock.driverConductCase.findMany as any).mockResolvedValue(w.cases ?? [])
  ;(prismaMock.trip.groupBy as any).mockResolvedValue(w.trips ?? [])

  // Two raw queries in order: units reporting now, then units reporting before.
  ;(prismaMock.$queryRaw as any)
    .mockResolvedValueOnce((w.reporting ?? []).map((id) => ({ vehicle_id: id })))
    .mockResolvedValueOnce([{ units: BigInt(0) }])
}

/** A follow-up case as the report stores it: about one truck ("<unit key>|<day>") on one day. */
const openCase = (over: Record<string, unknown> = {}) => {
  const c = { plate: 'KDX 131Y', driver: 'JOHN DOE', openedAt: hoursAgo(1), status: 'pending', action: null, actedAt: null, ...over }
  return { day: fleetDayOf(c.openedAt as Date), unitKey: String(c.plate).toUpperCase().replace(/[^A-Z0-9]/g, ''), ...c }
}

beforeEach(() => { vi.clearAllMocks() })

describe('incidents, counted as the Driver conduct report counts them', () => {
  it('counts the six kinds from the report\'s own sources, and nothing else', async () => {
    world({
      vehicles: [vehicle('KDX 131Y'), vehicle('KDX 132Y')],
      harsh: [
        { vehicleId: 'v_KDX131Y', occurredAt: hoursAgo(2) },
        { vehicleId: 'v_KDX131Y', occurredAt: hoursAgo(3), alertType: 'HARSH_BRAKING' },
        { vehicleId: 'v_KDX132Y', occurredAt: hoursAgo(4), alertType: 'HARSH_BRAKING' },
      ],
      alarms: [
        { vehicleId: 'v_KDX131Y', occurredAt: hoursAgo(5), code: 125 },   // no seatbelt
        { vehicleId: 'v_KDX131Y', occurredAt: hoursAgo(6), code: 116 },   // on phone
        { vehicleId: 'v_KDX132Y', occurredAt: hoursAgo(7), code: 123 },   // camera covered
        { vehicleId: 'v_KDX132Y', occurredAt: hoursAgo(8), code: 0 },     // no type: not counted
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.breaches).toBe(6)
    expect(d.kpis.vehicles).toBe(2)
    expect(d.breachesByType).toEqual([
      { type: 'Harsh acceleration', count: 1, vehicles: 1 },
      { type: 'Harsh braking', count: 2, vehicles: 2 },
      { type: 'Harsh cornering', count: 0, vehicles: 0 },
      { type: 'No seatbelt', count: 1, vehicles: 1 },
      { type: 'On phone', count: 1, vehicles: 1 },
      { type: 'Camera covered', count: 1, vehicles: 1 },
    ])
    expect(d.integrity.untypedAlarms).toBe(1)
    // Overspeeding is the Overspeeding report's: not even read
    expect(prismaMock.speedingIncident.findMany).not.toHaveBeenCalled()
  })

  it('counts a truck\'s units once, taking each kind from the one that saw most', async () => {
    // A tracker and a dashcam unit under one plate report the same braking
    const trk = { ...vehicle('KDX 131Y'), id: 'v_trk' }
    const cam = { ...vehicle('KDX 131Y'), id: 'v_cam' }
    world({
      vehicles: [trk, cam],
      harsh: [
        { vehicleId: 'v_trk', occurredAt: hoursAgo(2), alertType: 'HARSH_BRAKING' },
        { vehicleId: 'v_trk', occurredAt: hoursAgo(3), alertType: 'HARSH_BRAKING' },
        { vehicleId: 'v_cam', occurredAt: hoursAgo(2), alertType: 'HARSH_BRAKING' },
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.breaches).toBe(2)
    expect(d.kpis.vehicles).toBe(1)
  })

  it('counts what operators logged, once: an entry near a dashcam alarm of its kind is that alarm', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      alarms: [{ vehicleId: 'v_KDX131Y', occurredAt: hoursAgo(5), code: 125 }],
      logged: [
        { vehicleId: 'v_KDX131Y', at: new Date(hoursAgo(5).getTime() + 2 * 60_000), kind: 'seatbelt' },
        { vehicleId: 'v_KDX131Y', at: hoursAgo(2), kind: 'phone' },
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.breaches).toBe(2)
    expect(d.kpis.logged).toBe(1)
  })

  it('reads no dashcam alarm for a fleet with no dashcams, and still counts what operators logged', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cameras: 0,
      logged: [{ vehicleId: 'v_KDX131Y', at: hoursAgo(2), kind: 'seatbelt' }],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(dashcam.getAlarms).not.toHaveBeenCalled()
    expect(d.meta.dashcams).toBe(false)
    expect(d.kpis.breaches).toBe(1)
  })

  it('says so when the dashcam alarms cannot be read, and counts what operators logged', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cameras: 3,
      logged: [{ vehicleId: 'v_KDX131Y', at: hoursAgo(2), kind: 'phone' }],
    })
    ;(dashcam.getAlarms as any).mockRejectedValue(new Error('VSS is down'))
    const d = await getConductDashboard(ORG, 7)
    expect(d.meta.dashcamFailed).toBe(true)
    expect(d.kpis.breaches).toBe(1)
  })

  it('counts the dashcam\'s alarms only within the 14 days it reaches back, and says from when', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      alarms: [
        { vehicleId: 'v_KDX131Y', occurredAt: daysAgo(20), code: 125 },
        { vehicleId: 'v_KDX131Y', occurredAt: daysAgo(2), code: 125 },
      ],
    })
    const d = await getConductDashboard(ORG, 30)
    expect(d.kpis.breaches).toBe(1)
    expect(Date.parse(d.meta.dashcamFrom!)).toBeGreaterThan(Date.now() - 14 * DAY - 60_000)
    // The 30 days before reach further back still: comparing with them would measure the reach
    expect(d.kpis.breachesPrev).toBeNull()

    const week = await getConductDashboard(ORG, 7)
    expect(week.meta.dashcamFrom).toBeNull()
  })

  it('compares with the period before, counted the same way, where the two are alike', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      harsh: [
        { vehicleId: 'v_KDX131Y', occurredAt: dayAt(1) },
        { vehicleId: 'v_KDX131Y', occurredAt: dayAt(8) },
        { vehicleId: 'v_KDX131Y', occurredAt: dayAt(9) },
      ],
      alarms: [{ vehicleId: 'v_KDX131Y', occurredAt: dayAt(10), code: 116 }],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.breaches).toBe(1)
    expect(d.kpis.breachesPrev).toBe(3)
  })

  it('reads harsh cornering only for a day or less, as the report does, without naming places', async () => {
    const yesterday = fleetDayOf(dayAt(1))
    world({
      vehicles: [vehicle('KDX 131Y')],
      corners: [{ vehicleId: 'v_KDX131Y', at: dayAt(1, 9) }],
    })
    const one = await getConductDashboard(ORG, { from: yesterday, to: yesterday })
    expect(one.meta.cornerCounted).toBe(true)
    expect(one.breachesByType.find((k) => k.type === 'Harsh cornering')?.count).toBe(1)
    expect((movements.getMovementEvents as any).mock.calls[0][4]).toEqual({ places: false })

    vi.clearAllMocks()
    world({ vehicles: [vehicle('KDX 131Y')], corners: [{ vehicleId: 'v_KDX131Y', at: dayAt(1, 9) }] })
    const week = await getConductDashboard(ORG, 7)
    expect(week.meta.cornerCounted).toBe(false)
    expect(week.kpis.breaches).toBe(0)
    expect(movements.getMovementEvents).not.toHaveBeenCalled()
  })

  it('puts a group\'s incidents on its card', async () => {
    world({
      vehicles: [vehicle('KDX 131Y', 'TRUCK'), vehicle('KTCC 100G', 'UNSPECIFIED')],
      harsh: [
        { vehicleId: 'v_KDX131Y', occurredAt: hoursAgo(2) },
        { vehicleId: 'v_KTCC100G', occurredAt: hoursAgo(2) },
        { vehicleId: 'v_KTCC100G', occurredAt: hoursAgo(3) },
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(Object.fromEntries(d.groups.map((g) => [g.group, g.breaches]))).toEqual({ Trucks: 1, Tractors: 2 })
  })
})

describe('the cases of the period', () => {
  it('takes a case by the day it is about, as the report does, not by when it was opened', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ day: fleetDayOf(daysAgo(9)), openedAt: hoursAgo(1) }),   // an old day, opened today
        openCase({ day: fleetDayOf(dayAt(2)), openedAt: hoursAgo(1) }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.cases).toBe(1)
  })
})

/**
 * Actioned means the feedback column names someone (operator, 15 Dec 2026).
 * `dismissed` keeps its own meaning - closed "No action needed" - so the two
 * overlap and are never added together.
 */
describe('actioned means feedback was given', () => {
  it('counts a case with feedback, whatever its action says', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        // Closed "No action needed", but somebody came back on it: actioned.
        openCase({ status: 'done', action: 'No action needed', actedAt: hoursAgo(1), feedbackBy: 'Safety Trainer' }),
        // Closed "No action needed" and nobody did: not actioned.
        openCase({ status: 'done', action: 'No action needed', actedAt: hoursAgo(1) }),
        // A real action, but no feedback recorded: no longer actioned.
        openCase({ status: 'done', action: 'Supervisor informed', actedAt: hoursAgo(1) }),
        openCase(),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.cases).toBe(4)
    expect(d.kpis.acted).toBe(1)
    expect(d.kpis.dismissed).toBe(2)
    expect(d.kpis.stillOpen).toBe(1)
    expect(d.kpis.actionRate).toBe(25)
    // What was done is still listed by the action itself, not by feedback.
    expect(d.actionsByType).toEqual([{ action: 'Supervisor informed', count: 1 }])
  })

  it('counts any value, placeholders included, as the operator chose', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ status: 'done', action: 'Verbal warning', actedAt: hoursAgo(1), feedbackBy: 'Not applicable' }),
        openCase({ status: 'done', action: 'Verbal warning', actedAt: hoursAgo(1), feedbackBy: '   ' }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.acted).toBe(1)
  })

  it('carries the same rule into the group cards and the weekly trend', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ status: 'done', action: 'Verbal warning', actedAt: hoursAgo(1) }),
        openCase({ status: 'done', action: 'No action needed', actedAt: hoursAgo(1), feedbackBy: 'Management' }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.groups.reduce((n, g) => n + g.acted, 0)).toBe(1)
    expect(d.trend.reduce((n, t) => n + t.actioned, 0)).toBe(1)
  })
})

describe('scope: this organisation only', () => {
  it("drops cases recorded against another company's vehicles", async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase(),
        openCase({ plate: 'KCA 227M' }),   // a Menengai tanker
        openCase({ plate: 'KAR 389E' }),   // Timsales
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.cases).toBe(1)
    expect(d.integrity.casesOnOtherFleets).toBe(2)
  })
})

describe('grouping', () => {
  it('groups a case by its vehicle, so the cards do not read zero', async () => {
    world({
      vehicles: [vehicle('KDX 131Y', 'TRUCK'), vehicle('KTCC 100G', 'UNSPECIFIED')],
      cases: [
        // groupName on the real rows is null or another company's vocabulary;
        // the service never reads it, so it is not even selected.
        openCase({ plate: 'KDX 131Y' }),
        openCase({ plate: 'KTCC 100G' }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    const byName = Object.fromEntries(d.groups.map((g) => [g.group, g.cases]))
    expect(byName).toEqual({ Trucks: 1, Tractors: 1 })
  })

  it('puts an untyped KTC plate in Tractors, as the reports do', async () => {
    world({ vehicles: [vehicle('KTCC 100G', 'UNSPECIFIED')] })
    const d = await getConductDashboard(ORG, 7)
    expect(d.groups[0].group).toBe('Tractors')
  })
})

describe('coverage', () => {
  it('states how much of the fleet reported, overall and per group', async () => {
    world({
      vehicles: [vehicle('KDX 131Y'), vehicle('KDX 132Y'), vehicle('KTCC 100G', 'UNSPECIFIED')],
      reporting: ['v_KDX131Y'],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.coverage.activeUnits).toBe(3)
    expect(d.coverage.reportingUnits).toBe(1)
    expect(d.coverage.percent).toBe(33)
    expect(d.coverage.byGroup.Trucks).toEqual({ active: 2, reporting: 1 })
    expect(d.coverage.byGroup.Tractors).toEqual({ active: 1, reporting: 0 })
  })
})

describe('overdue', () => {
  it('counts an open case only once it is past the 48 hours', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ openedAt: hoursAgo(OVERDUE_HOURS + 1) }),
        openCase({ openedAt: hoursAgo(1) }),
        // Closed, however old — it is not waiting on anyone.
        openCase({ openedAt: hoursAgo(200), status: 'done', action: 'Verbal warning', actedAt: hoursAgo(190) }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.overdue).toBe(1)
    expect(d.groups[0].overdue).toBe(1)
  })
})

describe('the effect of action taken', () => {
  it('gives every driver in the cohort the same observation window', async () => {
    // Actioned 45 days ago: inside the cohort window, and the full 30 days
    // have since elapsed. A driver actioned yesterday must NOT be in it.
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(46), status: 'done', action: 'Supervisor informed', actedAt: daysAgo(45) }),
        openCase({ plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(40), status: 'pending', action: null, actedAt: null }),
        openCase({ plate: 'KDX 131Y', driver: 'BOB', openedAt: daysAgo(44), status: 'done', action: 'Verbal warning', actedAt: daysAgo(43) }),
        openCase({ plate: 'KDX 131Y', driver: 'CAROL', openedAt: daysAgo(2), status: 'done', action: 'Supervisor informed', actedAt: daysAgo(1) }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.effect.cohort).toBe(2)
    expect(d.effect.drivers.map((r) => r.driver).sort()).toEqual(['ALICE', 'BOB'])
    expect(d.effect.reoffended).toBe(1)
    expect(d.effect.rate).toBe(50)
  })

  it('does not treat a dismissal as action', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(46), status: 'done', action: 'No action needed', actedAt: daysAgo(45) }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.effect.cohort).toBe(0)
  })

  it('counts a further case only inside the observation window', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(60), status: 'done', action: 'Verbal warning', actedAt: daysAgo(59) }),
        // 31 days after the action — outside the window, so not a re-offence.
        openCase({ plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(59 - OBSERVE_DAYS - 1), status: 'pending', action: null, actedAt: null }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.effect.cohort).toBe(1)
    expect(d.effect.reoffended).toBe(0)
  })
})

describe('repeat offenders', () => {
  it('names drivers with three or more cases in 30 days, and keeps dismissals out of the actions', async () => {
    const three = [1, 2, 3].map((n) => openCase({ driver: 'ALICE', openedAt: daysAgo(n) }))
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        ...three,
        openCase({ driver: 'ALICE', openedAt: daysAgo(4), status: 'done', action: 'No action needed', actedAt: daysAgo(4) }),
        openCase({ driver: 'ALICE', openedAt: daysAgo(5), status: 'done', action: 'Supervisor informed', actedAt: daysAgo(5) }),
        openCase({ driver: 'BOB', openedAt: daysAgo(1) }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.repeatOffenders).toHaveLength(1)
    const [alice] = d.repeatOffenders
    expect(alice.driver).toBe('ALICE')
    expect(alice.cases).toBe(5)
    expect(alice.acted).toBe(1)
    expect(alice.dismissed).toBe(1)
    expect(alice.measures).toEqual(['Supervisor informed'])
  })

  it('does not invent a driver for a case recorded without one', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [1, 2, 3].map((n) => openCase({ driver: '', openedAt: daysAgo(n) })),
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.repeatOffenders).toEqual([])
    expect(d.integrity.casesWithoutDriver).toBe(3)
  })
})

describe('the rate per 1,000 km', () => {
  it('divides by the km actually driven, and leaves it null when nothing moved', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      harsh: [{ vehicleId: 'v_KDX131Y', occurredAt: hoursAgo(2) }],
      trips: [{ vehicleId: 'v_KDX131Y', _sum: { mileageKm: 500 } }],
    })
    const driven = await getConductDashboard(ORG, 7)
    expect(driven.kpis.km).toBe(500)
    expect(driven.kpis.ratePer1000).toBe(2)

    world({ vehicles: [vehicle('KDX 131Y')] })
    const still = await getConductDashboard(ORG, 7)
    expect(still.kpis.ratePer1000).toBeNull()
  })
})

describe('the daily series', () => {
  it('draws whole days, ending yesterday, counted as the period is', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      harsh: [
        { vehicleId: 'v_KDX131Y', occurredAt: dayAt(1) },
        { vehicleId: 'v_KDX131Y', occurredAt: dayAt(1, 14) },
        { vehicleId: 'v_KDX131Y', occurredAt: dayAt(3) },
        { vehicleId: 'v_KDX131Y', occurredAt: new Date(Math.min(Date.now() - 60_000, todayStart() + 60_000)) },
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.daily).toHaveLength(TREND_DAYS)
    expect(d.daily.at(-1)).toMatchObject({ day: fleetDayOf(dayAt(1)), breaches: 2 })
    expect(d.daily.at(-3)).toMatchObject({ day: fleetDayOf(dayAt(3)), breaches: 1 })
    // Today is not over, so it is not on the line
    expect(d.daily.some((r) => r.day === fleetDayOf(new Date()))).toBe(false)
  })

  it('draws the moving average only once it has a full window behind it', async () => {
    world({ vehicles: [vehicle('KDX 131Y')] })
    const d = await getConductDashboard(ORG, 7)
    expect(d.daily.slice(0, 6).every((r) => r.average === null)).toBe(true)
    expect(d.daily[6]!.average).toBe(0)
  })
})

describe("an organisation's own prime-mover list", () => {
  it('puts a plate on Sukari\'s list in Prime Movers, whatever its type says', async () => {
    // KDL 248X is one of the 47 Sukari gave us (vehicle-kind PRIME_MOVER_LISTS).
    // The group card must match every other report, or the same truck appears
    // under two headings in two places.
    world({ vehicles: [vehicle('KDL 248X', 'TRUCK'), vehicle('KDX 131Y', 'TRUCK')] })
    const d = await getConductDashboard(ORG, 7)
    expect(d.groups.map((g) => g.group).sort()).toEqual(['Prime Movers', 'Trucks'])
  })
})

describe('handling, as the operator\'s sample reads it (15 Dec 2026)', () => {
  it('measures time to first action, on time within 24 h, and the status matrix per group', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        // acted after 2 h: closed on time
        openCase({ openedAt: hoursAgo(50), status: 'done', action: 'Verbal warning', actedAt: hoursAgo(48), note: 'Warned at the gate' }),
        // acted after 30 h: closed late
        openCase({ openedAt: hoursAgo(80), status: 'done', action: 'Driver called', actedAt: hoursAgo(50), note: 'Called, he agreed' }),
        // open 10 h: within target; open 60 h: overdue
        openCase({ openedAt: hoursAgo(10) }),
        openCase({ openedAt: hoursAgo(60) }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.handling.medianFirstActionHours).toBe(16)
    expect(d.handling.onTime).toBe(1)
    expect(d.handling.onTimeRate).toBe(25)
    expect(d.groups[0]).toMatchObject({ closedOnTime: 1, closedLate: 1, openWithin: 1, overdue: 1, open: 2, onTimeRate: 25, medianHours: 16 })
  })

  it('flags closed cases whose record says too little, one issue each', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ status: 'done', action: null, actedAt: hoursAgo(1) }),
        openCase({ status: 'done', action: 'No action needed', actedAt: hoursAgo(1) }),
        openCase({ status: 'done', action: 'No action needed', actedAt: hoursAgo(1), note: 'Camera fault, not the driver' }),
        openCase({ status: 'done', action: 'Verbal warning', actedAt: hoursAgo(1) }),
        openCase({ status: 'done', action: 'Verbal warning', actedAt: hoursAgo(1), note: 'ok' }),
        openCase({ status: 'done', action: 'Verbal warning', actedAt: hoursAgo(1), note: 'Warned about the phone' }),
        openCase(),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.quality.flagged).toBe(4)
    expect(d.quality.byGroup).toEqual([{ group: 'Trucks', blank: 1, vague: 1, closedNoAction: 1, noReason: 1, flagged: 4, cases: 7, share: 57 }])
    expect(d.quality.events.map((e) => e.issue).sort()).toEqual(
      ['Blank action note', 'Closed with no action', 'No action, no reason given', 'Vague action note'])
  })

  it('lists the most recent 50 flagged cases, and every one when asked for the whole list', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: Array.from({ length: 55 }, () => openCase({ status: 'done', action: null, actedAt: hoursAgo(1) })),
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.quality.flagged).toBe(55)
    expect(d.quality.events).toHaveLength(50)
    const all = await getConductDashboard(ORG, 7, { full: true })
    expect(all.quality.events).toHaveLength(55)
  })

  it('counts who gave the feedback, whatever the case they typed it in', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ status: 'done', action: 'Driver called', actedAt: hoursAgo(3), feedbackBy: 'Site Manager' }),
        openCase({ status: 'done', action: 'Driver called', actedAt: hoursAgo(1), feedbackBy: 'site manager' }),
        openCase({ status: 'done', action: 'Driver called', actedAt: hoursAgo(2), feedbackBy: 'Osoobra' }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.feedback.map((f) => [f.name, f.cases])).toEqual([['Site Manager', 2], ['Osoobra', 1]])
  })

  // The trend used to draw eight weeks whatever period was asked for, so a
  // seven-day report showed seven empty bars. It now draws only the weeks the
  // period touches (15 Dec 2026), still capped at the old eight.
  it('draws only the Monday weeks the period covers, the last holding today', async () => {
    world({ vehicles: [vehicle('KDX 131Y')], cases: [openCase({ openedAt: hoursAgo(1) })] })
    const d = await getConductDashboard(ORG, 7)
    expect(d.weekly.length).toBeLessThanOrEqual(2)
    expect(d.weekly.every((w) => new Date(`${w.weekStart}T00:00:00Z`).getUTCDay() === 1)).toBe(true)
    expect(d.weekly.at(-1)!.reported).toBe(1)
  })

  it('caps the trend at eight weeks for a long period', async () => {
    world({ vehicles: [vehicle('KDX 131Y')], cases: [openCase({ openedAt: hoursAgo(1) })] })
    const d = await getConductDashboard(ORG, 120)
    expect(d.weekly).toHaveLength(8)
    expect(d.weekly.at(-1)!.reported).toBe(1)
  })

  it('names a repeat offender\'s last action and most recent case', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ driver: 'ALICE', openedAt: daysAgo(3), status: 'done', action: 'Verbal warning', actedAt: daysAgo(3) }),
        openCase({ driver: 'ALICE', openedAt: daysAgo(2), status: 'done', action: 'Driver called', actedAt: daysAgo(2) }),
        openCase({ driver: 'ALICE', openedAt: daysAgo(1) }),
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.repeatOffenders[0]).toMatchObject({ driver: 'ALICE', lastAction: 'Driver called', open: 1 })
    expect(d.repeatOffenders[0].mostRecent).toBe(daysAgo(1).toISOString().slice(0, 13) + d.repeatOffenders[0].mostRecent.slice(13))
  })
})

/**
 * A period reads the period it was asked for. History behind it is read only
 * where a panel that is actually drawn needs it: the comparison, where the
 * page can show one. Measured 15 Dec 2026, this was the whole of the month
 * report's 500 (operator: "if i pick a range of thirty days then we just do
 * the range of that 30 days").
 */
describe('a period reads its own range', () => {
  const trucks = [vehicle('KDX 131Y'), vehicle('KDL 241X')]

  it('asks the database nothing about the period before, on a month with cameras', async () => {
    world({ vehicles: trucks, reporting: ['v_KDX131Y'], cameras: 2 })
    const d = await getConductDashboard(ORG, 30)
    // One raw query only: this period's coverage. The second was the previous
    // period's, and it is the read that timed out.
    expect((prismaMock.$queryRaw as any).mock.calls).toHaveLength(1)
    expect(d.coverage.reportingUnitsPrev).toBe(0)
    expect(d.kpis.breachesPrev).toBeNull()
  })

  it('reads the harsh events no further back than the period itself', async () => {
    world({ vehicles: trucks, reporting: [], cameras: 2 })
    await getConductDashboard(ORG, 30)
    const where = (prismaMock.notification.findMany as any).mock.calls[0][0].where
    const askedFrom = where.occurredAt.gte.getTime()
    const periodFrom = where.occurredAt.lt.getTime() - 30 * 24 * 60 * 60 * 1000
    // Within a day of the period's own start, not a month or three behind it.
    expect(askedFrom).toBeGreaterThanOrEqual(periodFrom - 24 * 60 * 60 * 1000)
  })

  it('still compares a short period, where the page shows the comparison', async () => {
    world({ vehicles: trucks, reporting: ['v_KDX131Y'], cameras: 2 })
    await getConductDashboard(ORG, 7)
    // Seven days back is inside the dashcam's reach, so the comparison is
    // drawn and both coverage reads are made, as before.
    expect((prismaMock.$queryRaw as any).mock.calls).toHaveLength(2)
  })

  it('compares a month where the organisation has no cameras, as it always did', async () => {
    world({ vehicles: trucks, reporting: ['v_KDX131Y'], cameras: 0 })
    await getConductDashboard(ORG, 30)
    expect((prismaMock.$queryRaw as any).mock.calls).toHaveLength(2)
  })
})

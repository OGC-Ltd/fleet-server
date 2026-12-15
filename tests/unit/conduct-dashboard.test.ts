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

import { prismaMock } from '../helpers/prisma.mock.js'
const { getConductDashboard, OVERDUE_HOURS, OBSERVE_DAYS } =
  await import('../../src/modules/reports/conduct-dashboard.service.js')

const ORG = 'org_sukari'
const DAY = 86_400_000
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000)
const daysAgo = (n: number) => new Date(Date.now() - n * DAY)

/* eslint-disable @typescript-eslint/no-explicit-any */

const vehicle = (plate: string, vehicleType = 'TRUCK') =>
  ({ id: `v_${plate.replace(/\s/g, '')}`, name: `SUKARI - ${plate}`, registrationPlate: plate, vehicleType })

interface World {
  vehicles?: Array<{ id: string; name: string; registrationPlate: string; vehicleType: string }>
  reporting?: string[]
  speeding?: Array<{ vehicleId: string; startedAt: Date }>
  harsh?: Array<{ vehicleId: string; plate: string; occurredAt: Date }>
  alarms?: Array<{ vehicleId: string; plate: string; occurredAt: Date; label: string }>
  cases?: Array<Record<string, unknown>>
  prevCounts?: number[]
  trips?: Array<{ vehicleId: string; _sum: { mileageKm: number | null } }>
  daily?: Array<{ day: string; breaches: bigint }>
}

/** Stand the whole world up: one organisation, its fleet, its events. */
function world (w: World) {
  ;(prismaMock.organisation.findUnique as any).mockResolvedValue({ id: ORG, code: 'SUKARI', name: 'Sukari Industries Limited' })
  ;(prismaMock.vehicle.findMany as any).mockResolvedValue(w.vehicles ?? [])
  ;(prismaMock.speedingIncident.findMany as any).mockResolvedValue(w.speeding ?? [])
  ;(prismaMock.notification.findMany as any).mockResolvedValue(w.harsh ?? [])
  ;(prismaMock.dashcamAlarm.findMany as any).mockResolvedValue(w.alarms ?? [])
  ;(prismaMock.driverConductCase.findMany as any).mockResolvedValue(w.cases ?? [])
  ;(prismaMock.trip.groupBy as any).mockResolvedValue(w.trips ?? [])

  const counts = w.prevCounts ?? [0, 0, 0]
  ;(prismaMock.speedingIncident.count as any).mockResolvedValue(counts[0])
  ;(prismaMock.notification.count as any).mockResolvedValue(counts[1])
  ;(prismaMock.dashcamAlarm.count as any).mockResolvedValue(counts[2])

  // Three raw queries in order: units reporting now, units reporting before,
  // then the daily series.
  ;(prismaMock.$queryRaw as any)
    .mockResolvedValueOnce((w.reporting ?? []).map((id) => ({ vehicle_id: id })))
    .mockResolvedValueOnce([{ units: BigInt(0) }])
    .mockResolvedValueOnce(w.daily ?? [])
}

const openCase = (over: Record<string, unknown> = {}) => ({
  plate: 'KDX 131Y', driver: 'JOHN DOE', openedAt: hoursAgo(1),
  status: 'pending', action: null, actedAt: null, ...over,
})

beforeEach(() => { vi.clearAllMocks() })

describe('what counts as a breach', () => {
  it('does not count a dashcam wake-up or a lost SIM as a driver doing something', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      alarms: [
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(2), label: 'Wake-up: wake on Collision' },
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(3), label: 'SIM Card Lost' },
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(4), label: '' },
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(5), label: 'Harsh turn' },
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.breaches).toBe(1)
    expect(d.integrity.deviceEvents).toBe(3)
  })

  it('counts an overspeed once, from speeding_incidents, not twice', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      speeding: [{ vehicleId: 'v_KDX131Y', startedAt: hoursAgo(2) }],
      alarms: [{ vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(2), label: 'Over speed' }],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.breaches).toBe(1)
    expect(d.integrity.duplicates).toBe(1)
    expect(d.breachesByType).toEqual([{ type: 'Overspeed', count: 1 }])
  })

  it('reports only the five types the operator asked for', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      alarms: [
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(2), label: 'Harsh turn' },
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(3), label: 'No seat belt' },
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(4), label: 'Phone call' },
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(5), label: 'Yawn' },
        { vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(6), label: 'Camera covered' },
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.kpis.breaches).toBe(3)
    expect(d.breachesByType.map((b) => b.type).sort())
      .toEqual(['Harsh turn', 'No seat belt', 'Phone call'])
  })
})

describe('an action is not a dismissal', () => {
  it('leaves "No action needed" out of the action rate and counts it separately', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        openCase({ status: 'done', action: 'No action needed', actedAt: hoursAgo(1) }),
        openCase({ status: 'done', action: 'No action needed', actedAt: hoursAgo(1) }),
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
    expect(d.actionsByType).toEqual([{ action: 'Supervisor informed', count: 1 }])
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
        { plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(46), status: 'done', action: 'Supervisor informed', actedAt: daysAgo(45) },
        { plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(40), status: 'pending', action: null, actedAt: null },
        { plate: 'KDX 131Y', driver: 'BOB', openedAt: daysAgo(44), status: 'done', action: 'Verbal warning', actedAt: daysAgo(43) },
        { plate: 'KDX 131Y', driver: 'CAROL', openedAt: daysAgo(2), status: 'done', action: 'Supervisor informed', actedAt: daysAgo(1) },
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
        { plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(46), status: 'done', action: 'No action needed', actedAt: daysAgo(45) },
      ],
    })
    const d = await getConductDashboard(ORG, 7)
    expect(d.effect.cohort).toBe(0)
  })

  it('counts a further case only inside the observation window', async () => {
    world({
      vehicles: [vehicle('KDX 131Y')],
      cases: [
        { plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(60), status: 'done', action: 'Verbal warning', actedAt: daysAgo(59) },
        // 31 days after the action — outside the window, so not a re-offence.
        { plate: 'KDX 131Y', driver: 'ALICE', openedAt: daysAgo(59 - OBSERVE_DAYS - 1), status: 'pending', action: null, actedAt: null },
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
      alarms: [{ vehicleId: 'v_KDX131Y', plate: 'KDX 131Y', occurredAt: hoursAgo(2), label: 'Harsh turn' }],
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
  it('draws the moving average only once it has a full window behind it', async () => {
    const days = Array.from({ length: 10 }, (_, i) => ({
      day: `2026-12-${String(i + 1).padStart(2, '0')}`,
      breaches: BigInt(10),
    }))
    world({ vehicles: [vehicle('KDX 131Y')], daily: days })
    const d = await getConductDashboard(ORG, 7)
    expect(d.daily).toHaveLength(10)
    expect(d.daily.slice(0, 6).every((r) => r.average === null)).toBe(true)
    expect(d.daily[6].average).toBe(10)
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

  it('gives eight Monday weeks, the last holding today', async () => {
    world({ vehicles: [vehicle('KDX 131Y')], cases: [openCase({ openedAt: hoursAgo(1) })] })
    const d = await getConductDashboard(ORG, 7)
    expect(d.weekly).toHaveLength(8)
    expect(d.weekly.every((w) => new Date(`${w.weekStart}T00:00:00Z`).getUTCDay() === 1)).toBe(true)
    expect(d.weekly[7].reported).toBe(1)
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

/**
 * Dashcam Health Report — which fitted cameras have actually stopped working.
 *
 * The rule was rewritten on 2026-12-07 after the old one (offline now, or no
 * alarm in 3 days) flagged 274 of 528 fitted cameras, including one the
 * operator was streaming live from at the time. What these cases protect:
 *
 *   · a parked truck's camera is unpowered, not broken
 *   · an alarm proves the camera worked, whatever VSS says this instant
 *   · silence on a truck that never moved means nothing
 *
 * The endpoint is also mounted under /organisations/:orgId, so the report must
 * cover that organisation and no other.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

const vss = vi.hoisted(() => ({ devices: [] as unknown[] }))
vi.mock('../../src/providers/vss/index.js', async (orig) => {
  const real = await orig<typeof import('../../src/providers/vss/index.js')>()
  return { ...real, listDevices: async () => vss.devices }
})

import { prismaMock } from '../helpers/prisma.mock.js'
const { getDashcamHealthReport, SEEN_DAYS, QUIET_DAYS } =
  await import('../../src/modules/dashcam/dashcam-health.service.js')

const ORG = 'org_sukari'
const NOW = new Date('2026-12-07T12:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000)

const ONLINE = 5, OFFLINE = -1

const device = (deviceId: string, name: string, accessMode: number) =>
  ({ deviceId, name, plate: '', accessMode, channels: ['INCAB', 'ROAD', 'DMS'] })

const vehicle = (id: string, plate: string) =>
  ({ id, name: `SUKARI - ${plate}`, registrationPlate: plate, organisationId: ORG, organisation: { name: 'West Kenya Sugar' } })

/** Set the fleet up: devices, vehicles, last alarms, days driven. */
function fleet(units: { plate: string; id: string; mode: number; lastAlarm: Date | null; drove?: number }[]) {
  vss.devices = units.map(u => device(`d_${u.id}`, `SUKARI - ${u.plate}`, u.mode))
  ;(prismaMock.vehicle.findMany as any).mockResolvedValue(units.map(u => vehicle(u.id, u.plate)))
  ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue(
    units.filter(u => u.lastAlarm).map(u => ({ vehicleId: u.id, _max: { occurredAt: u.lastAlarm } })),
  )
  ;(prismaMock.$queryRaw as any).mockResolvedValue(
    units.filter(u => u.drove).map(u => ({ vehicle_id: u.id, days: BigInt(u.drove!) })),
  )
}

beforeEach(() => {
  ;(prismaMock.organisation.findUnique as any).mockResolvedValue({ name: 'West Kenya Sugar', code: 'SUKARI' })
  fleet([])
})

describe('a parked truck is not a broken camera', () => {
  it('does not flag a camera that is offline now but alarmed yesterday', async () => {
    // The ignition is off, so the camera is unpowered. It worked yesterday.
    fleet([{ plate: 'KCS 075M', id: 'v1', mode: OFFLINE, lastAlarm: daysAgo(1) }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows).toEqual([])
    expect(r.totalFitted).toBe(1)
  })

  it('flags a camera that is offline and has not alarmed for longer than the window', async () => {
    fleet([{ plate: 'KCX 788S', id: 'v1', mode: OFFLINE, lastAlarm: daysAgo(SEEN_DAYS + 1) }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows.map(x => [x.plate, x.reason, x.fault])).toEqual([['KCX 788S', 'NOT_SEEN', true]])
  })

  it('flags a camera that is offline with no alarm on record at all', async () => {
    fleet([{ plate: 'KDJ 821Z', id: 'v1', mode: OFFLINE, lastAlarm: null }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows[0]).toMatchObject({ reason: 'NOT_SEEN', fault: true, lastAlarmAt: null, daysSinceAlarm: null })
  })
})

describe('an alarm proves the camera works', () => {
  it('never calls a connected camera a fault, however long it has been quiet', async () => {
    // KCS 653G: streaming live, 249 alarms on record, nothing since 28 Nov.
    fleet([{ plate: 'KCS 653G', id: 'v1', mode: ONLINE, lastAlarm: daysAgo(9), drove: 0 }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows.filter(x => x.fault)).toEqual([])
    expect(r.totalFaults).toBe(0)
  })

  it('does not flag a connected camera that alarmed recently', async () => {
    fleet([{ plate: 'KDE 572S', id: 'v1', mode: ONLINE, lastAlarm: daysAgo(1) }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows).toEqual([])
  })
})

describe('silence only counts when the truck was working', () => {
  it('leaves a quiet camera alone when the unit never moved', async () => {
    fleet([{ plate: 'KTCC 332C', id: 'v1', mode: ONLINE, lastAlarm: null, drove: 0 }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows).toEqual([])
  })

  it('notes a quiet camera on a unit that drove — as a note, not a fault', async () => {
    fleet([{ plate: 'KTCC 110C', id: 'v1', mode: ONLINE, lastAlarm: null, drove: 3 }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows[0]).toMatchObject({ reason: 'QUIET', fault: false, daysDriven: 3 })
    expect(r.totalQuiet).toBe(1)
    expect(r.totalFaults).toBe(0)
  })

  it('asks about movement only for the quiet candidates, in one query', async () => {
    fleet([
      { plate: 'A 1', id: 'v1', mode: ONLINE, lastAlarm: null, drove: 2 },      // quiet: asked about
      { plate: 'B 2', id: 'v2', mode: ONLINE, lastAlarm: daysAgo(1) },           // fine: not asked
      { plate: 'C 3', id: 'v3', mode: OFFLINE, lastAlarm: daysAgo(30) },         // fault: not asked
    ])
    await getDashcamHealthReport(ORG, NOW)
    expect((prismaMock.$queryRaw as any).mock.calls).toHaveLength(1)
    // A tagged template: [strings, ...values]; the ids are the first value.
    const [, ids] = (prismaMock.$queryRaw as any).mock.calls[0]
    expect(ids).toEqual(['v1'])
  })

  it('asks nothing of the database when no camera is quiet', async () => {
    fleet([{ plate: 'B 2', id: 'v2', mode: ONLINE, lastAlarm: daysAgo(1) }])
    await getDashcamHealthReport(ORG, NOW)
    expect((prismaMock.$queryRaw as any).mock.calls).toHaveLength(0)
  })
})

describe('the shape of the report', () => {
  it('puts real faults above notes, longest silent first', async () => {
    fleet([
      { plate: 'QUIET 1', id: 'v1', mode: ONLINE, lastAlarm: daysAgo(8), drove: 2 },
      { plate: 'DEAD 30', id: 'v2', mode: OFFLINE, lastAlarm: daysAgo(30) },
      { plate: 'DEAD 400', id: 'v3', mode: OFFLINE, lastAlarm: null },
    ])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows.map(x => x.plate)).toEqual(['DEAD 400', 'DEAD 30', 'QUIET 1'])
    expect(r.totalFaults).toBe(2)
    expect(r.totalQuiet).toBe(1)
  })

  it('counts every fitted unit, flagged or not', async () => {
    fleet([
      { plate: 'A 1', id: 'v1', mode: ONLINE, lastAlarm: daysAgo(1) },
      { plate: 'B 2', id: 'v2', mode: OFFLINE, lastAlarm: null },
    ])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.totalFitted).toBe(2)
    expect(r.rows).toHaveLength(1)
  })

  it('leaves out a vehicle with no VSS device — nothing is fitted to flag', async () => {
    vss.devices = []
    ;(prismaMock.vehicle.findMany as any).mockResolvedValue([vehicle('v9', 'KBZ 000A')])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.totalFitted).toBe(0)
    expect(r.rows).toEqual([])
  })

  it('carries the device, cameras and connection state on each row', async () => {
    fleet([{ plate: 'KCX 788S', id: 'v1', mode: OFFLINE, lastAlarm: null }])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows[0]).toMatchObject({ deviceId: 'd_v1', channels: 3, accessMode: OFFLINE })
  })

  it('reports the window it judged on', async () => {
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.faultDays).toBe(SEEN_DAYS)
    expect(QUIET_DAYS).toBeGreaterThan(0)
  })
})

describe('organisation scoping', () => {
  it('asks only for the requested organisation’s vehicles', async () => {
    await getDashcamHealthReport(ORG, NOW)
    expect((prismaMock.vehicle.findMany as any).mock.calls[0][0].where)
      .toMatchObject({ isActive: true, organisationId: ORG })
  })

  it('asks only for the requested organisation’s alarms', async () => {
    await getDashcamHealthReport(ORG, NOW)
    expect((prismaMock.dashcamAlarm.groupBy as any).mock.calls[0][0].where)
      .toMatchObject({ organisationId: ORG })
  })

  it('names the organisation it covers', async () => {
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r).toMatchObject({ organisationId: ORG, organisationName: 'West Kenya Sugar', organisationCode: 'SUKARI' })
  })

  it('still reports when the organisation has no code', async () => {
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue({ name: 'Naitiri', code: null })
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.organisationCode).toBeNull()
  })
})

describe('every fitted camera, working or not', () => {
  it('lists each camera with its state, faults first, and counts the working ones', async () => {
    fleet([
      { plate: 'KAA 001A', id: 'on',    mode: ONLINE,  lastAlarm: daysAgo(30) },
      { plate: 'KAA 002A', id: 'parked', mode: OFFLINE, lastAlarm: daysAgo(1) },
      { plate: 'KAA 003A', id: 'quiet', mode: ONLINE,  lastAlarm: daysAgo(QUIET_DAYS + 2), drove: 3 },
      { plate: 'KAA 004A', id: 'dead',  mode: OFFLINE, lastAlarm: daysAgo(SEEN_DAYS + 5) },
    ])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.cameras.map(c => [c.vehicleId, c.state, c.working])).toEqual([
      ['dead', 'NOT_SEEN', false],
      ['quiet', 'QUIET', true],
      ['parked', 'WORKING', true],
      ['on', 'ONLINE', true],
    ])
    expect(r.totalWorking).toBe(3)
    expect(r.cameras.find(c => c.vehicleId === 'on')!.onlineNow).toBe(true)
    // The faults-and-notes list is unchanged
    expect(r.rows.map(x => x.vehicleId)).toEqual(['dead', 'quiet'])
  })
})

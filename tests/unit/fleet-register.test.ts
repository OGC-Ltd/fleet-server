/**
 * Fleet Register: one row per active unit with GPS and dashcam fitted/state.
 *
 * What these cases protect:
 *   · GPS status uses the map's windows (2 h online, 24 h connected)
 *   · dashcam status uses the Dashcam Health rule: a parked camera that alarmed
 *     recently is WORKING, not broken
 *   · Monitoring Category is what is FITTED, regardless of state
 *   · VSS down never fails the report: dashcam columns read UNKNOWN
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

const vss = vi.hoisted(() => ({ devices: [] as unknown[], fail: false }))
vi.mock('../../src/providers/vss/index.js', async (orig) => {
  const real = await orig<typeof import('../../src/providers/vss/index.js')>()
  return {
    ...real,
    listDevices: async () => { if (vss.fail) throw new Error('VSS down'); return vss.devices },
    devicesFetchedAt: () => null,
  }
})

import { prismaMock } from '../helpers/prisma.mock.js'
const { getFleetRegister } = await import('../../src/modules/reports/fleet-register.service.js')

const ORG = 'org_sukari'
const NOW = new Date('2026-12-10T12:00:00Z')
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 3_600_000)

const vehicle = (id: string, plate: string, deviceId: string) => ({
  id, name: `SUKARI - ${plate}`, registrationPlate: plate, vehicleType: 'TRUCK', deviceId,
  organisation: { name: 'West Kenya Sugar' },
})
const device = (deviceId: string, plate: string, accessMode: number) =>
  ({ deviceId, name: `SUKARI - ${plate}`, plate: '', accessMode, channels: [] })

beforeEach(() => {
  vss.fail = false
  vss.devices = []
  ;(prismaMock.organisation.findUnique as any).mockResolvedValue({ name: 'West Kenya Sugar' })
  ;(prismaMock.vehicle.findMany as any).mockResolvedValue([])
  ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue([])
  ;(prismaMock.$queryRaw as any).mockResolvedValue([])
})

function fleet(vs: ReturnType<typeof vehicle>[], frames: Record<string, Date>, alarms: Record<string, Date> = {}) {
  ;(prismaMock.vehicle.findMany as any).mockResolvedValue(vs)
  ;(prismaMock.$queryRaw as any).mockResolvedValue(Object.entries(frames).map(([vehicle_id, last_at]) => ({ vehicle_id, last_at })))
  ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue(
    Object.entries(alarms).map(([vehicleId, occurredAt]) => ({ vehicleId, _max: { occurredAt } })))
}

describe('GPS status', () => {
  it('follows the map windows', async () => {
    fleet([
      vehicle('a', 'KDA 001A', 'wialon:1'),
      vehicle('b', 'KDB 002B', 'wialon:2'),
      vehicle('c', 'KDC 003C', 'wialon:3'),
      vehicle('d', 'KDD 004D', 'fs-uuid-4'),
    ], { a: hoursAgo(1), b: hoursAgo(5) })
    const r = await getFleetRegister(ORG, null, NOW)
    const by = Object.fromEntries(r.rows.map(x => [x.vehicleId, x]))
    expect(by.a!.gpsStatus).toBe('ONLINE')
    expect(by.b!.gpsStatus).toBe('OFFLINE')
    expect(by.c!.gpsStatus).toBe('NOT_REPORTING')
    expect(by.d!.gpsStatus).toBe('NOT_FITTED')
    expect(by.d!.gpsTracker).toBe(false)
    expect(by.a!.gpsUnitId).toBe('1')
    expect(r.totals.gpsFitted).toBe(3)
  })
})

describe('dashcam status and category', () => {
  it('uses the health rule and derives the category from what is fitted', async () => {
    vss.devices = [device('d1', 'KDA 001A', 1), device('d2', 'KDB 002B', -1), device('d3', 'KDC 003C', -1), device('d4', 'KDD 004D', -1)]
    fleet([
      vehicle('a', 'KDA 001A', 'wialon:1'),
      vehicle('b', 'KDB 002B', 'wialon:2'),
      vehicle('c', 'KDC 003C', 'wialon:3'),
      vehicle('d', 'KDD 004D', 'fs-uuid-4'),
      vehicle('e', 'KDE 005E', 'fs-uuid-5'),
    ], {}, { b: hoursAgo(48), c: hoursAgo(24 * 30) })
    const r = await getFleetRegister(ORG, null, NOW)
    const by = Object.fromEntries(r.rows.map(x => [x.vehicleId, x]))
    expect(by.a!.dashcamStatus).toBe('ONLINE')
    expect(by.b!.dashcamStatus).toBe('WORKING')
    expect(by.c!.dashcamStatus).toBe('NOT_SEEN')
    expect(by.e!.dashcamStatus).toBe('NOT_FITTED')
    expect(by.a!.monitoringCategory).toBe('GPS_AND_DASHCAM')
    expect(by.d!.monitoringCategory).toBe('DASHCAM_ONLY')
    expect(by.e!.monitoringCategory).toBe('NOT_MONITORED')
    expect(r.totals.byCategory).toEqual({ GPS_AND_DASHCAM: 3, GPS_ONLY: 0, DASHCAM_ONLY: 1, NOT_MONITORED: 1 })
  })

  it('reads UNKNOWN when VSS is down, without failing', async () => {
    vss.fail = true
    fleet([vehicle('a', 'KDA 001A', 'wialon:1'), vehicle('b', 'KDB 002B', 'wialon:2')], {}, { a: hoursAgo(2) })
    const r = await getFleetRegister(ORG, null, NOW)
    expect(r.dashcamsKnown).toBe(false)
    expect(r.rows.every(x => x.dashcamStatus === 'UNKNOWN')).toBe(true)
    expect(r.rows[0]!.dashcam).toBe(true) // alarms prove a camera is fitted
    expect(r.rows[1]!.monitoringCategory).toBe('GPS_ONLY')
  })
})

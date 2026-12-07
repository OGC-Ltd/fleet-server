/**
 * The dashcam block on a unit's Faults tab: is a dashcam fitted at all, which
 * device, how many cameras, when VSS last saw it, when it last sent an alarm.
 *
 * The tab reads this only when it is opened, so each case here is one VSS read.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/config/env.js', async (orig) => {
  const real = await orig<typeof import('../../src/config/env.js')>()
  return { ...real, env: { ...real.env, VSS_BASE_URL: 'https://vss.example.com', VSS_STREAM_PORT: 36301, VSS_TIMEZONE: 'Africa/Nairobi' } }
})

const vss = vi.hoisted(() => ({
  available: true,
  devices: [] as unknown[],
  status: {} as unknown,
  listThrows: null as unknown,
  statusThrows: null as unknown,
  statusCalls: [] as string[],
}))
vi.mock('../../src/providers/vss/index.js', async (orig) => {
  const real = await orig<typeof import('../../src/providers/vss/index.js')>()
  return {
    ...real,
    vssAvailable: () => vss.available,
    listDevices: async () => { if (vss.listThrows) throw vss.listThrows; return vss.devices },
    deviceStatus: async (id: string) => {
      vss.statusCalls.push(id)
      if (vss.statusThrows) throw vss.statusThrows
      return vss.status
    },
  }
})

import { prismaMock } from '../helpers/prisma.mock.js'
const { getVehicleDashcam } = await import('../../src/modules/camera/camera.service.js')
const { parseChannels } = await import('../../src/providers/vss/index.js')

const ORG = 'org_sukari'
const VEHICLE = 'veh_237x'
const DEVICE = '73225699'

// 5 Dec 2026 16:59:43 and 17:44:27 as VSS writes them, in Africa/Nairobi (UTC+3)
const ONLINE_AT  = '2026-12-05 16:59:43'
const OFFLINE_AT = '2026-12-05 17:44:27'

beforeEach(() => {
  vss.available = true
  vss.listThrows = null
  vss.statusThrows = null
  vss.statusCalls = []
  vss.devices = [{
    deviceId: DEVICE, name: 'SUKARI - KDL 237X', plate: '', accessMode: -1,
    channels: parseChannels('INCAB;ROAD;DMS', 3),
  }]
  vss.status = { accessMode: -1, lastOnlineTime: ONLINE_AT, lastOfflineTime: OFFLINE_AT }
  ;(prismaMock.vehicle.findFirst as any).mockResolvedValue({ registrationPlate: 'KDL 237X', name: 'SUKARI - KDL 237X' })
  ;(prismaMock.dashcamAlarm.findFirst as any).mockResolvedValue(null)
})

describe('getVehicleDashcam — is one fitted', () => {
  it('reports a fitted dashcam with its device, name and cameras', async () => {
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.fitted).toBe(true)
    expect(d.deviceId).toBe(DEVICE)
    expect(d.deviceName).toBe('SUKARI - KDL 237X')
    expect(d.channels.map(c => c.name)).toEqual(['INCAB', 'ROAD', 'DMS'])
  })

  it('says not fitted when no VSS device carries the unit’s plate', async () => {
    vss.devices = []
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.fitted).toBe(false)
    expect(d.state).toBe('no_camera')
    expect(d.deviceId).toBeNull()
    expect(d.channels).toEqual([])
    expect(d.message).toBeNull()        // not fitted is an answer, not a failure
  })

  it('does not ask VSS for a status when nothing is fitted', async () => {
    vss.devices = []
    await getVehicleDashcam(ORG, VEHICLE)
    expect(vss.statusCalls).toEqual([])
  })

  it('reads the status once, for the matched device only', async () => {
    await getVehicleDashcam(ORG, VEHICLE)
    expect(vss.statusCalls).toEqual([DEVICE])
  })
})

describe('getVehicleDashcam — when VSS last saw it', () => {
  it('turns VSS’s clock into real times', async () => {
    const d = await getVehicleDashcam(ORG, VEHICLE)
    // 16:59:43 in Nairobi (UTC+3) is 13:59:43 UTC
    expect(d.lastOnlineAt?.toISOString()).toBe('2026-12-05T13:59:43.000Z')
    expect(d.lastOfflineAt?.toISOString()).toBe('2026-12-05T14:44:27.000Z')
  })

  it('calls a device VSS is not connected to offline', async () => {
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.state).toBe('offline')
    expect(d.accessMode).toBe(-1)
  })

  it('calls a connected device live', async () => {
    vss.status = { accessMode: 5, lastOnlineTime: ONLINE_AT, lastOfflineTime: null }
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.state).toBe('live')
    expect(d.lastOfflineAt).toBeNull()
  })

  it('leaves the times out when VSS has none', async () => {
    vss.status = { accessMode: 0, lastOnlineTime: null, lastOfflineTime: null }
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.lastOnlineAt).toBeNull()
    expect(d.lastOfflineAt).toBeNull()
    expect(d.fitted).toBe(true)         // still fitted; we just cannot say when
  })
})

describe('getVehicleDashcam — the last alarm', () => {
  it('reports the most recent alarm we hold, with its label', async () => {
    const at = new Date('2026-12-05T02:41:00.000Z')
    ;(prismaMock.dashcamAlarm.findFirst as any).mockResolvedValue({ occurredAt: at, label: 'Wake-up: wake on Collision' })
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.lastAlarmAt).toEqual(at)
    expect(d.lastAlarmLabel).toBe('Wake-up: wake on Collision')
  })

  it('asks only for this unit’s alarms, in this organisation, newest first', async () => {
    await getVehicleDashcam(ORG, VEHICLE)
    const args = (prismaMock.dashcamAlarm.findFirst as any).mock.calls[0][0]
    expect(args.where).toMatchObject({ vehicleId: VEHICLE, organisationId: ORG })
    expect(args.orderBy).toMatchObject({ occurredAt: 'desc' })
  })

  it('says so when the unit has never sent one', async () => {
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.lastAlarmAt).toBeNull()
    expect(d.lastAlarmLabel).toBeNull()
  })

  it('still gives the last alarm when VSS does not answer', async () => {
    const at = new Date('2026-12-05T02:41:00.000Z')
    ;(prismaMock.dashcamAlarm.findFirst as any).mockResolvedValue({ occurredAt: at, label: 'Collision' })
    vss.statusThrows = new Error('vss down')
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.state).toBe('unavailable')
    expect(d.lastAlarmAt).toEqual(at)   // ours, not VSS's
    expect(d.fitted).toBe(true)
    expect(d.deviceId).toBe(DEVICE)
  })
})

describe('getVehicleDashcam — when things are not working', () => {
  it('says the service is not set up when VSS has no credentials', async () => {
    vss.available = false
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.state).toBe('not_configured')
    expect(d.fitted).toBe(false)
  })

  it('does not claim "not fitted" when the device list failed', async () => {
    vss.listThrows = new Error('vss down')
    const d = await getVehicleDashcam(ORG, VEHICLE)
    expect(d.state).toBe('unavailable')
    expect(d.message).toBeTruthy()
  })

  it('refuses a vehicle in another organisation', async () => {
    ;(prismaMock.vehicle.findFirst as any).mockResolvedValue(null)
    await expect(getVehicleDashcam(ORG, VEHICLE)).rejects.toThrow('Vehicle not found')
  })

  it('looks the vehicle up inside the organisation', async () => {
    await getVehicleDashcam(ORG, VEHICLE)
    const args = (prismaMock.vehicle.findFirst as any).mock.calls[0][0]
    expect(args.where).toMatchObject({ id: VEHICLE, organisationId: ORG })
  })
})

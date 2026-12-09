/**
 * The nightly sweep that records when each dashcam last connected to VSS.
 *
 * The behaviour that matters is what it does NOT ask for: VSS has no bulk
 * call and every request is paced 2 s apart, so a sweep that asked about all
 * 630 devices would take twice as long for no gain. A camera connected right
 * now was last online now.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

const vss = vi.hoisted(() => ({
  devices: [] as unknown[],
  statusCalls: [] as string[],
  statusThrowsFor: null as string | null,
}))
vi.mock('../../src/providers/vss/index.js', async (orig) => {
  const real = await orig<typeof import('../../src/providers/vss/index.js')>()
  return {
    ...real,
    vssAvailable: () => true,
    listDevices: async () => vss.devices,
    deviceStatus: async (id: string) => {
      vss.statusCalls.push(id)
      if (vss.statusThrowsFor === id) throw new Error('VSS busy')
      return { accessMode: -1, lastOnlineTime: '2026-12-01 08:15:00', lastOfflineTime: '2026-12-01 09:00:00' }
    },
  }
})

import { prismaMock } from '../helpers/prisma.mock.js'
const { sweepLastSeen, stampOnline, resetStampThrottle } = await import('../../src/modules/dashcam/vss-last-seen.js')

const device = (deviceId: string, accessMode: number) =>
  ({ deviceId, name: `cam ${deviceId}`, plate: `K ${deviceId}`, channels: [], accessMode })

beforeEach(() => {
  vss.devices = []
  vss.statusCalls = []
  vss.statusThrowsFor = null
  prismaMock.$queryRaw.mockResolvedValue([{ ok: true }])
  prismaMock.vssDeviceStatus.findMany.mockResolvedValue([] as never)
  prismaMock.vssDeviceStatus.upsert.mockResolvedValue({} as never)
  prismaMock.$executeRaw.mockResolvedValue(0 as never)
  resetStampThrottle()
})

describe('sweepLastSeen', () => {
  it('asks VSS only about the cameras that are NOT connected', async () => {
    vss.devices = [device('a', 5), device('b', -1), device('c', 1), device('d', 0)]
    const out = await sweepLastSeen()
    // 'd' is accessMode 0 — unknown, not connected, so it is asked about too
    expect(vss.statusCalls.sort()).toEqual(['b', 'd'])
    expect(out.online).toBe(2)
    expect(out.asked).toBe(2)
    expect(out.failed).toBe(0)
    // Every device got a row, asked about or not
    expect(prismaMock.vssDeviceStatus.upsert).toHaveBeenCalledTimes(4)
  })

  it('writes nothing and says so when the table is not there yet', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ ok: false }])
    vss.devices = [device('a', -1)]
    const out = await sweepLastSeen()
    expect(out.noTable).toBe(true)
    expect(vss.statusCalls).toEqual([])
    expect(prismaMock.vssDeviceStatus.upsert).not.toHaveBeenCalled()
  })

  it('carries on when one device fails, and counts it', async () => {
    vss.devices = [device('a', -1), device('b', -1), device('c', -1)]
    vss.statusThrowsFor = 'b'
    const out = await sweepLastSeen()
    expect(vss.statusCalls).toEqual(['a', 'b', 'c'])
    expect(out.asked).toBe(2)
    expect(out.failed).toBe(1)
  })

  it('stops at its budget and reports what is left for the next night', async () => {
    vss.devices = [device('a', -1), device('b', -1), device('c', -1)]
    let t = 0
    const out = await sweepLastSeen({ budgetMs: 10, now: () => (t += 8) })
    expect(out.skipped).toBeGreaterThan(0)
    expect(out.asked).toBeLessThan(3)
  })

  it('refreshes the stalest reading first, so a short budget never starves one', async () => {
    vss.devices = [device('new', -1), device('old', -1)]
    prismaMock.vssDeviceStatus.findMany.mockResolvedValue([
      { deviceId: 'new', checkedAt: new Date('2026-12-09T00:00:00Z') },
      { deviceId: 'old', checkedAt: new Date('2026-01-01T00:00:00Z') },
    ] as never)
    await sweepLastSeen()
    expect(vss.statusCalls[0]).toBe('old')
  })
})

describe('the report when the sweep has never run', () => {
  it('still answers, with the last-connected column blank', async () => {
    const { unitStatus } = await import('../../src/modules/dashcam/unit-status.service.js')
    prismaMock.organisation.findUnique.mockResolvedValue({ id: 'o1', name: 'Sukari', code: 'SUKARI' } as never)
    prismaMock.vehicle.findMany.mockResolvedValue([
      { id: 'v1', name: 'KCS 655G', registrationPlate: 'KCS 655G', deviceId: 'wialon:1' },
    ] as never)
    prismaMock.$queryRaw.mockResolvedValue([{ vehicle_id: 'v1', last_at: new Date('2026-12-09T06:00:00Z') }] as never)
    // The table is not there: the read throws, as Postgres would
    prismaMock.vssDeviceStatus.findMany.mockRejectedValue(new Error('relation "vss_device_status" does not exist'))
    vss.devices = []

    const out = await unitStatus('o1')
    expect(out.rows).toHaveLength(1)
    expect(out.sweptAt).toBeNull()
    expect(out.rows[0]!.vssLastOnlineAt).toBeNull()
    expect(out.rows[0]!.trackerLastAt).toBe('2026-12-09T06:00:00.000Z')
  })
})

/*
 * Looking at the Unit Status report records whichever cameras are online at
 * that moment (operator, 9 Dec 2026). It is free — the bulk list already said
 * so — and it is what keeps a camera that comes up at midday from waiting
 * until 03:00 to be noticed.
 */
describe('stampOnline', () => {
  it('records the connected cameras and ignores the rest', async () => {
    const n = await stampOnline([device('a', 5), device('b', -1), device('c', 4), device('d', 0)])
    expect(n).toBe(2)
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
  })

  it('writes nothing when none are connected', async () => {
    expect(await stampOnline([device('b', -1), device('d', 0)])).toBe(0)
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled()
  })

  // A page refreshed every few seconds must not rewrite the same rows each time.
  it('throttles repeat calls', async () => {
    const now = () => 1_000_000
    expect(await stampOnline([device('a', 5)], { now })).toBe(1)
    expect(await stampOnline([device('a', 5)], { now })).toBe(0)
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
  })

  it('writes again once the throttle has passed', async () => {
    let t = 1_000_000
    expect(await stampOnline([device('a', 5)], { now: () => t })).toBe(1)
    t += 61_000
    expect(await stampOnline([device('a', 5)], { now: () => t })).toBe(1)
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(2)
  })

  // The report calls this without awaiting it: a failed write is a log, never
  // a failed page. Includes the table not existing yet.
  it('never throws when the write fails', async () => {
    prismaMock.$executeRaw.mockRejectedValue(new Error('relation does not exist') as never)
    await expect(stampOnline([device('a', 5)])).resolves.toBe(0)
  })
})

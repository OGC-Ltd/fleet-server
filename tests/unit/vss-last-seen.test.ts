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

/* Wialon's own connection flag, which is what paints the tracker dot. Null by
   default — "not reconciled yet" — so only the test that needs a CONNECTED box
   sets one. */
const conn = vi.hoisted(() => ({ online: {} as Record<string, boolean> }))
vi.mock('../../src/lib/connection-state.js', async (orig) => {
  const real = await orig<typeof import('../../src/lib/connection-state.js')>()
  return {
    ...real,
    connectionStatus: (deviceId: string) =>
      deviceId in conn.online ? { online: conn.online[deviceId]!, since: new Date(0) } : null,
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
  conn.online = {}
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
 * The fuel probe column (operator, 17 Dec 2026): "a new column of fuel probe
 * status, then we have its last date of reporting … those reported more than a
 * week should be highlighted in red".
 *
 * Built around the unit it was asked for. KCC 386Z of Menengai has a fuel
 * sensor configured in Wialon (29.Virtual Tank, synced that morning) and last
 * sent a level on 28 October 2026 — seven weeks earlier, and long out of the
 * telemetry table, so the date can only come from the daily rollup.
 */
describe('the fuel probe column', () => {
  const vehicle = { id: 'v1', name: 'KCC 386Z', registrationPlate: 'KCC 386Z', deviceId: 'wialon:1' }
  const read = async (o: { sensor: boolean; rollup?: Date | null; today?: Date | null }) => {
    const { unitStatus } = await import('../../src/modules/dashcam/unit-status.service.js')
    prismaMock.organisation.findUnique.mockResolvedValue({ id: 'o1', name: 'Menengai', code: 'MENENGAI' } as never)
    prismaMock.vehicle.findMany.mockResolvedValue([vehicle] as never)
    prismaMock.$queryRaw.mockResolvedValue([
      { vehicle_id: 'v1', last_at: new Date('2026-12-17T06:57:49Z'), last_level_at: o.today ?? null },
    ] as never)
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    ;(prismaMock.vehicleDailyStat.groupBy as any).mockResolvedValue(
      [{ vehicleId: 'v1', _max: { lastLevelAt: o.rollup ?? null } }] as never,
    )
    prismaMock.vehicleSensor.findMany.mockResolvedValue((o.sensor ? [{ vehicleId: 'v1' }] : []) as never)
    vss.devices = []
    return (await unitStatus('o1', { now: Date.parse('2026-12-17T10:00:00Z') })).rows[0]!
  }

  it('names the date the probe last sent a level, months back if need be', async () => {
    const row = await read({ sensor: true, rollup: new Date('2026-10-28T19:12:20Z') })
    expect(row.probeFitted).toBe(true)
    expect(row.probeLastAt).toBe('2026-10-28T19:12:20.000Z')
    // Over a week: red on the screen and in the file.
    expect(row.probeDot).toBe('stale')
  })

  it('prefers today over the rollup, which has no row for the day still running', async () => {
    const row = await read({
      sensor: true,
      rollup: new Date('2026-12-16T20:00:00Z'),
      today: new Date('2026-12-17T09:30:00Z'),
    })
    expect(row.probeLastAt).toBe('2026-12-17T09:30:00.000Z')
    expect(row.probeDot).toBe('online')
  })

  it('leaves a unit with no fuel sensor blank rather than calling it broken', async () => {
    const row = await read({ sensor: false, rollup: null })
    expect(row.probeFitted).toBe(false)
    expect(row.probeLastAt).toBeNull()
    expect(row.probeDot).toBe('unknown')
  })

  it('counts the overdue probes for the masthead', async () => {
    const { unitStatus } = await import('../../src/modules/dashcam/unit-status.service.js')
    prismaMock.organisation.findUnique.mockResolvedValue({ id: 'o1', name: 'Menengai', code: 'MENENGAI' } as never)
    prismaMock.vehicle.findMany.mockResolvedValue([
      vehicle, { id: 'v2', name: 'KBR 316T', registrationPlate: 'KBR 316T', deviceId: 'wialon:2' },
    ] as never)
    prismaMock.$queryRaw.mockResolvedValue([
      { vehicle_id: 'v1', last_at: new Date('2026-12-17T06:57:49Z'), last_level_at: null },
      { vehicle_id: 'v2', last_at: new Date('2026-12-17T06:57:49Z'), last_level_at: new Date('2026-12-17T09:00:00Z') },
    ] as never)
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    ;(prismaMock.vehicleDailyStat.groupBy as any).mockResolvedValue([
      { vehicleId: 'v1', _max: { lastLevelAt: new Date('2026-10-28T19:12:20Z') } },
      { vehicleId: 'v2', _max: { lastLevelAt: new Date('2026-12-16T20:00:00Z') } },
    ] as never)
    prismaMock.vehicleSensor.findMany.mockResolvedValue([{ vehicleId: 'v1' }, { vehicleId: 'v2' }] as never)
    vss.devices = []

    const out = await unitStatus('o1', { now: Date.parse('2026-12-17T10:00:00Z') })
    expect(out.totals.probeFitted).toBe(2)
    // Both units are talking today, so neither tracker is overdue.
    expect(out.totals.trackerOverdue).toBe(0)
    expect(out.totals.probeStale).toBe(1)
    expect(out.totals.probeOnline).toBe(1)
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


/*
 * A tracker that is CONNECTED and has not sent a position for months (operator,
 * 17 Dec 2026: "how is the unit online yet its last message is jan 2026").
 *
 * KCY 509U of West Kenya is the unit: its SIM is dialled in to Wialon, so the
 * dot is green, while its GPS has been stuck since 13 January 2026 — we hold
 * one frame for it, stamped that day and received on 2 September. The dot and
 * the date measure different things and both are right, so the count the page
 * needs is the DATE's, which `trackerStale` cannot give: that is dot-driven and
 * a connected unit never reaches it.
 */
describe('trackers that are connected but dark', () => {
  it('counts a unit whose last message is months old, green dot and all', async () => {
    const { unitStatus } = await import('../../src/modules/dashcam/unit-status.service.js')
    prismaMock.organisation.findUnique.mockResolvedValue({ id: 'o1', name: 'West Kenya Sugar', code: 'WESTKENY' } as never)
    prismaMock.vehicle.findMany.mockResolvedValue([
      { id: 'v1', name: 'WKS - Naitiri - KCY 509U', registrationPlate: 'KCY 509U', deviceId: 'wialon:29961274' },
      { id: 'v2', name: 'WKS - Naitiri - KCY 510U', registrationPlate: 'KCY 510U', deviceId: 'wialon:2' },
      { id: 'v3', name: 'WKS - never heard', registrationPlate: 'KCY 511U', deviceId: 'wialon:3' },
    ] as never)
    prismaMock.$queryRaw.mockResolvedValue([
      { vehicle_id: 'v1', last_at: new Date('2026-01-13T09:47:56Z'), last_level_at: null },
      { vehicle_id: 'v2', last_at: new Date('2026-12-17T09:00:00Z'), last_level_at: null },
      { vehicle_id: 'v3', last_at: null, last_level_at: null },
    ] as never)
    // The SIM is dialled in to Wialon on all three: every dot is green.
    conn.online = { 'wialon:29961274': true, 'wialon:2': true, 'wialon:3': true }
    vss.devices = []

    const out = await unitStatus('o1', { now: Date.parse('2026-12-17T10:00:00Z') })
    expect(out.rows[0]!.trackerLastAt).toBe('2026-01-13T09:47:56.000Z')
    expect(out.rows[0]!.trackerDot).toBe('online')
    // Dark since January, and never heard from at all: both are overdue.
    expect(out.totals.trackerOverdue).toBe(2)
    // The dot-driven count sees neither, which is why it is not the one on the tile.
    expect(out.totals.trackerStale).toBe(0)
  })
})

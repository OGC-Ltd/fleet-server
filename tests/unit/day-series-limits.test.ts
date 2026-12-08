/**
 * The speed limit at each reading of a unit's day (`lim`): drawn for the unit card's speed chart,
 * left out for the 10-day route, whose reports only sum the day (9 Dec 2026: the Operations
 * performance report's "Each unit's days" was slow on Kasulu, where each limit is a zone lookup).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/lib/prisma.js', () => ({
  prisma: { vehicle: { findUnique: vi.fn(async () => ({ vehicleType: 'TRUCK', registrationPlate: 'KDP 365T' })) } },
}))
vi.mock('../../src/modules/telemetry/telemetry.repository.js', () => ({
  findDaySeries: vi.fn(async () => ({
    truncated: false,
    cols: { t: [0, 60, 120], lat: [-4.5, -4.5, -4.6], lng: [30.1, 30.1, 30.2], spd: [0, 30, 50], eng: [1, 1, 1],
      fuelMl: [null, null, null], hrs: [null, null, null], alt: [null, null, null], vext: [27, 27, 27], vint: [null, null, null] },
  })),
}))
let policy: object | null = { any: true }
vi.mock('../../src/lib/speed-policy.js', () => ({
  warmSpeedPolicy: vi.fn(async () => {}),
  speedPolicyFor: () => policy,
  vehicleSpeedLimitFor: () => null,
}))
const limitAt = vi.fn(() => 40)
vi.mock('../../src/lib/derived-alerts.js', () => ({ overspeedLimitFor: limitAt }))

const { getVehicleDaySeries, readVehicleDaySeries } = await import('../../src/modules/telemetry/telemetry.service.js')
const q = { day: '2026-11-10' } as Parameters<typeof getVehicleDaySeries>[2]

beforeEach(() => { limitAt.mockClear(); policy = { any: true } })

describe('the speed limit at each reading', () => {
  it('is drawn for the day route, one lookup per place', async () => {
    const d = await getVehicleDaySeries('veh1', 'org1', q)
    expect(d.lim).toEqual([40, 40, 40])
    expect(limitAt).toHaveBeenCalledTimes(2)
    expect('limitsLeftOut' in d).toBe(false)
  })

  it('is left out, and said to be, when the reader asks for none', async () => {
    const r = await readVehicleDaySeries('veh1', 'org1', q, undefined, { limits: false })
    expect('lim' in r.data).toBe(false)
    expect(r.limitsLeftOut).toBe(true)
    expect(limitAt).not.toHaveBeenCalled()
    expect(r.data.t).toEqual([0, 60, 120])
  })

  it('leaves nothing out where the org draws no limits', async () => {
    policy = null
    const r = await readVehicleDaySeries('veh1', 'org1', q, undefined, { limits: false })
    expect(r.limitsLeftOut).toBe(false)
    expect('lim' in r.data).toBe(false)
  })
})

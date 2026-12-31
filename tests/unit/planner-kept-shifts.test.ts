import { describe, it, expect, vi, beforeEach } from 'vitest'

// The kept shift figures (fuel-befores) for a range: the Monthly report's machinery.
// A plain function, not a spy: a spy keeps hold of a rejected promise and the test sees it again
let read: (args: unknown) => Promise<unknown[]> = async () => []
const calls: unknown[] = []
vi.mock('../../src/lib/report-db.js', () => ({ reportDb: () => ({ factorySuiteFuelBefore: { findMany: (args: unknown) => { calls.push(args); return read(args) } } }) }))
vi.mock('../../src/lib/prisma.js', () => ({ prisma: {} }))

const { keptShiftsFor } = await import('../../src/modules/planner/work-plans.service.js')

const row = (o: Record<string, unknown>) => ({
  lineId: 'L1', day: '2026-11-12', machine: 'EX-01', vehicleId: 'v1',
  windowStart: new Date('2026-11-12T05:00:00Z'), windowEnd: new Date('2026-11-12T15:00:00Z'),
  hours: 8.5, km: 3, issuedL: 120, consumedL: 110, probeUsedL: 105,
  shiftFuellings: [{ issueId: 'a', siv: 'S1', litres: 120, at: '2026-11-12T16:00:00Z', probeFilledL: 118, counted: false }], ...o,
})

describe('keptShiftsFor', () => {
  beforeEach(() => { calls.length = 0 })

  it('reads the organisation\'s kept lines for the days, oldest first', async () => {
    read = async () => ([row({})])
    const out = await keptShiftsFor('org1', '2026-11-01', '2026-11-30')
    expect(calls[0]).toEqual(expect.objectContaining({
      where: { organisationId: 'org1', day: { gte: '2026-11-01', lte: '2026-11-30' } },
      orderBy: [{ day: 'asc' }, { machine: 'asc' }],
    }))
    expect(out).toEqual({ from: '2026-11-01', to: '2026-11-30', shifts: [{
      lineId: 'L1', day: '2026-11-12', machine: 'EX-01', vehicleId: 'v1',
      windowStart: '2026-11-12T05:00:00.000Z', windowEnd: '2026-11-12T15:00:00.000Z',
      hours: 8.5, km: 3, issuedL: 120, consumedL: 110, probeUsedL: 105, fuellings: [{ issueId: 'a', litres: 120, counted: false }],
    }] })
  })

  it('a unit outside the caller\'s vehicles comes with no tracker figures; the pump\'s stay', async () => {
    read = async () => ([row({}), row({ lineId: 'L2', vehicleId: 'v2' })])
    const out = await keptShiftsFor('org1', '2026-11-01', '2026-11-30', new Set(['v1']))
    expect(out.shifts[0]).toMatchObject({ vehicleId: 'v1', hours: 8.5 })
    expect(out.shifts[1]).toMatchObject({ vehicleId: null, hours: null, km: null, consumedL: null, probeUsedL: null, issuedL: 120 })
  })

  it('no table yet: nothing kept, not an error', async () => {
    read = async () => { throw Object.assign(new Error('relation "factorysuite_fuel_befores" does not exist'), { code: 'P2021' }) }
    expect(await keptShiftsFor('org1', '2026-11-01', '2026-11-30')).toEqual({ from: '2026-11-01', to: '2026-11-30', shifts: [] })
  })
})

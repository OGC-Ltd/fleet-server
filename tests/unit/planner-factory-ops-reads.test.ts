import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Operations performance report's FactorySuite read (factoryOpsFor). 9 Dec 2026: FactorySuite
// sent 1 to 7 Dec's 516 pump vouchers in 19.7 s, the client's 20 s limit cut the read off, and the
// page said only "An unexpected error occurred". The vouchers are now read two days at a time, and
// a read FactorySuite does not answer in time is said as such. 23 Dec 2026: the month's reads all at once
// each waited behind the rest and ran past 20 s, so they now go three at a time, and reads that are
// over are kept in Redis.
const sivDays: Array<[string, string]> = []
let slow: string | null = null
let inFlight = 0
let mostInFlight = 0
const store = new Map<string, Buffer>()
const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
vi.mock('../../src/providers/raifactorysuite/raifactorysuite.client.js', () => ({
  RaiFactorySuiteClient: class {
    isConfigured = true
    async listSivs(a: string, b: string) {
      sivDays.push([a, b])
      inFlight++; mostInFlight = Math.max(mostInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight--
      if (slow === 'fills') throw aborted()
      return [{ sivNo: `${a}..${b}` }]
    }
    async listFuelRequests() { if (slow === 'requests') throw aborted(); return [] }
    async listWorkPlans() { if (slow === 'plans') throw aborted(); return [] }
    async listFieldRecords() { return [] }
    async listMachines() { return [] }
  },
}))
vi.mock('../../src/lib/prisma.js', () => ({
  prisma: {
    organisation: { findUnique: async () => ({ code: 'KASULU' }) },
    geofence: { findMany: async () => [] },
  },
}))

vi.mock('../../src/lib/redis.js', () => ({
  getCacheRedis: () => ({
    getBuffer: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: Buffer) => { store.set(k, v); return 'OK' },
  }),
}))

const { factoryOpsFor } = await import('../../src/modules/planner/work-plans.service.js')

// Each test its own month: the read is cached by factory, organisation and dates
beforeEach(() => { sivDays.length = 0; slow = null; inFlight = 0; mostInFlight = 0; store.clear() })

describe('factoryOpsFor', () => {
  it('reads the pump vouchers two days at a time', async () => {
    const out = await factoryOpsFor('org1', '2026-12-01', '2026-12-09')
    expect(out.factory).toBe('MUFINDI PAPER MILLS')
    expect(sivDays.sort()).toEqual([
      ['2026-12-01', '2026-12-02'], ['2026-12-03', '2026-12-04'], ['2026-12-05', '2026-12-06'],
      ['2026-12-07', '2026-12-08'], ['2026-12-09', '2026-12-09'],
    ])
  })

  it('says FactorySuite took too long, with a 503, when a voucher read runs out of time', async () => {
    slow = 'fills'
    await expect(factoryOpsFor('org1', '2026-10-01', '2026-10-31')).rejects.toMatchObject({
      statusCode: 503, message: 'FactorySuite took too long to send the pump vouchers. Try again in a minute.',
    })
  })

  it('names the fuel requests and the work plans the same way', async () => {
    slow = 'requests'
    await expect(factoryOpsFor('org1', '2026-09-01', '2026-09-30')).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining('fuel requests') })
    slow = 'plans'
    await expect(factoryOpsFor('org1', '2026-08-01', '2026-08-31')).rejects.toMatchObject({ statusCode: 503, message: expect.stringContaining('work plans') })
  })

  it('reads again after a failure rather than keeping it', async () => {
    slow = 'fills'
    await expect(factoryOpsFor('org1', '2026-07-01', '2026-07-31')).rejects.toMatchObject({ statusCode: 503 })
    slow = null
    await expect(factoryOpsFor('org1', '2026-07-01', '2026-07-31')).resolves.toMatchObject({ factory: 'MUFINDI PAPER MILLS' })
  })

  it('reads at most three voucher reads at a time', async () => {
    await factoryOpsFor('org1', '2026-06-01', '2026-06-30')
    expect(sivDays).toHaveLength(15)
    expect(mostInFlight).toBe(3)
  })

  it('keeps the vouchers of reads that are over and does not read them again', async () => {
    await factoryOpsFor('org1', '2026-05-01', '2026-05-04')
    expect(sivDays).toHaveLength(2)
    expect([...store.keys()].sort()).toEqual([
      'ofill:v1:MUFINDI PAPER MILLS:2026-05-01:2026-05-02', 'ofill:v1:MUFINDI PAPER MILLS:2026-05-03:2026-05-04',
    ])
    sivDays.length = 0
    // Another organisation of the factory (its own in-memory entry): nothing read from FactorySuite
    await factoryOpsFor('org2', '2026-05-01', '2026-05-04')
    expect(sivDays).toEqual([])
  })

  it('reads recent days again each time and does not keep them', async () => {
    const today = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
    await factoryOpsFor('org3', today, today)
    expect(sivDays).toEqual([[today, today]])
    expect(store.size).toBe(0)
  })
})

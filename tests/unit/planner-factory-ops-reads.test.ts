import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Operations performance report's FactorySuite read (factoryOpsFor). 9 Dec 2026: FactorySuite
// sent 1 to 7 Dec's 516 pump vouchers in 19.7 s, the client's 20 s limit cut the read off, and the
// page said only "An unexpected error occurred". The vouchers are now read two days at a time, and
// a read FactorySuite does not answer in time is said as such.
const sivDays: Array<[string, string]> = []
let slow: string | null = null
const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
vi.mock('../../src/providers/raifactorysuite/raifactorysuite.client.js', () => ({
  RaiFactorySuiteClient: class {
    isConfigured = true
    async listSivs(a: string, b: string) { sivDays.push([a, b]); if (slow === 'fills') throw aborted(); return [] }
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

const { factoryOpsFor } = await import('../../src/modules/planner/work-plans.service.js')

// Each test its own month: the read is cached by factory, organisation and dates
beforeEach(() => { sivDays.length = 0; slow = null })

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
})

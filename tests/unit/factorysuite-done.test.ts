import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
const holds = vi.hoisted(() => vi.fn(async (_req: unknown, _slug: string) => false))
const strict = vi.hoisted(() => vi.fn((slug: string) => (_req: unknown, _res: unknown, next: (e?: unknown) => void) => next(`strict:${slug}`)))
vi.mock('../../src/middleware/authorize.js', () => ({ holdsPermission: holds, requirePermissionStrict: strict }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { assigneeMayVerify, doneInFactorySuite } from '../../src/modules/repairs/factorysuite-done.js'
import { requireVerifier } from '../../src/modules/repairs/repairs.authz.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

const done = (over: Record<string, unknown> = {}) => ({
  stage: 'completed', completedById: null, assignedToId: 'qa', assignmentStatus: 'accepted',
  stageHistory: [
    { stage: 'awaiting_assessment', byName: 'QA' },
    { stage: 'completed', byName: 'FactorySuite', note: 'Repair done by Test Control Tech in FactorySuite (SR-2026-0004)' },
  ],
  ...over,
})

describe('doneInFactorySuite', () => {
  it('completed by FactorySuite, nobody here', () => {
    expect(doneInFactorySuite(done())).toBe(true)
  })
  it('not when someone here completed it, the last move to completed was not FactorySuite\'s, or it is not completed', () => {
    expect(doneInFactorySuite(done({ completedById: 'tech' }))).toBe(false)
    expect(doneInFactorySuite(done({ stageHistory: [{ stage: 'completed', byName: 'FactorySuite' }, { stage: 'fixing', byName: 'QA' }, { stage: 'completed', byName: 'QA' }] }))).toBe(false)
    expect(doneInFactorySuite(done({ stage: 'fixing' }))).toBe(false)
    expect(doneInFactorySuite(done({ stageHistory: null }))).toBe(false)
  })
  it('acknowledgements logged after FactorySuite completed it do not count as the move (MUFINDI - FT 13, SR-2026-0003)', () => {
    const trail = [
      { stage: 'awaiting_assessment', byName: 'QA' },
      { stage: 'awaiting_assessment', byName: 'FactorySuite', note: 'Accepted in FactorySuite by Rai logistics (SR-2026-0003)' },
      { stage: 'completed', byName: 'FactorySuite', note: 'Repair done by Rai logistics in FactorySuite (SR-2026-0003)' },
      { stage: 'completed', byName: 'FactorySuite', note: 'FactorySuite: Work done (SR-2026-0003)' },
      { stage: 'completed', byName: 'Offgrid', note: 'Offgrid acknowledged the accepted job' },
      { byName: 'Offgrid', note: '' },
      { stage: 'completed', byName: 'Offgrid', note: 'Offgrid acknowledged the accepted job' },
    ]
    expect(doneInFactorySuite(done({ stageHistory: trail }))).toBe(true)
    expect(assigneeMayVerify(done({ stageHistory: trail }), 'qa')).toBe(true)
  })
  it('a job sent back and completed again here is judged on the second move in', () => {
    expect(doneInFactorySuite(done({ stageHistory: [
      { stage: 'completed', byName: 'FactorySuite' }, { stage: 'fixing', byName: 'Room' },
      { stage: 'completed', byName: 'QA' }, { stage: 'completed', byName: 'Offgrid' },
    ] }))).toBe(false)
  })
})

describe('assigneeMayVerify', () => {
  it('only the technician who accepted the job', () => {
    expect(assigneeMayVerify(done(), 'qa')).toBe(true)
    expect(assigneeMayVerify(done(), 'someone-else')).toBe(false)
    expect(assigneeMayVerify(done({ assignmentStatus: 'pending' }), 'qa')).toBe(false)
    expect(assigneeMayVerify(done(), null)).toBe(false)
    expect(assigneeMayVerify(done({ completedById: 'qa' }), 'qa')).toBe(false)
  })
})

describe('requireVerifier', () => {
  const run = async (userId: string) => {
    const next = vi.fn()
    requireVerifier({ user: { id: userId }, params: { orgId: 'org', itemId: 'item' } } as never, {} as never, next)
    await vi.waitFor(() => expect(next).toHaveBeenCalled())
    return next.mock.calls[0]![0]
  }
  beforeEach(() => { holds.mockReset(); holds.mockResolvedValue(false); p.repairReportItem.findFirst.mockResolvedValue(done()) })

  it('a holder of repair:verify goes through the usual strict check', async () => {
    holds.mockResolvedValue(true)
    expect(await run('room')).toBe('strict:repair:verify')
    expect(p.repairReportItem.findFirst).not.toHaveBeenCalled()
  })
  it('the accepting technician of a FactorySuite-done job goes through as a technician (repair:resolve)', async () => {
    expect(await run('qa')).toBe('strict:repair:resolve')
  })
  it('anyone else, or the same technician on any other job, gets the usual refusal', async () => {
    expect(await run('other-tech')).toBe('strict:repair:verify')
    p.repairReportItem.findFirst.mockResolvedValue(done({ completedById: 'tech' }))
    expect(await run('qa')).toBe('strict:repair:verify')
  })
  it('a job not in the organisation is not found', async () => {
    p.repairReportItem.findFirst.mockResolvedValue(null)
    const err = await run('qa') as Error
    expect(err.message).toBe('Repair job not found')
  })
})

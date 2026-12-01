/**
 * The monthly report's Repairs block reads FactorySuite's job cards over a
 * month (operator, 2026-12-01: "repairs this month should reflect what is from
 * FactorySuite"): every card in the workshop at any time over the range, East
 * Africa days, both ends inclusive.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/redis.js', () => ({
  getCacheRedis: () => null,
  getQueueRedis: () => null,
  isRedisConfigured: () => false,
  CACHE_DB: 0, QUEUE_DB: 1,
  disconnectRedis: async () => {},
}))
vi.mock('../../src/lib/sse.js', () => ({ emitDashboardRepairChanged: vi.fn() }))

import { prismaMock, resetPrismaMock } from '../../src/lib/__mocks__/prisma.js'
import { jobCardsBetween } from '../../src/modules/repairs/factorysuite-workshop.sync.js'
import { cardsRangeQuery } from '../../src/modules/repairs/factorysuite-workshop.controller.js'

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('FactorySuite job cards over a range', () => {
  beforeEach(() => resetPrismaMock())

  it('asks for cards checked in before the range ends and not released before it began', async () => {
    prismaMock.factorySuiteJobCard.findMany.mockResolvedValue([] as any)
    const out = await jobCardsBetween('org-kasulu', '2026-11-01', '2026-11-30')
    expect(out).toEqual({ from: '2026-11-01', to: '2026-11-30', cards: [] })
    const where = (prismaMock.factorySuiteJobCard.findMany.mock.calls[0]![0] as any).where
    expect(where.organisationId).toBe('org-kasulu')
    // 1 Dec 00:00 EAT = 30 Nov 21:00 UTC; 1 Nov 00:00 EAT = 31 Oct 21:00 UTC
    expect(where.checkedInAt.lt.toISOString()).toBe('2026-11-30T21:00:00.000Z')
    expect(where.OR).toEqual([{ releasedAt: null }, { releasedAt: { gte: new Date('2026-10-31T21:00:00.000Z') } }])
  })

  it('takes two days in order, at most 92 days apart', () => {
    expect(cardsRangeQuery.safeParse({ from: '2026-11-01', to: '2026-11-30' }).success).toBe(true)
    expect(cardsRangeQuery.safeParse({ from: '2026-11-30', to: '2026-11-01' }).success).toBe(false)
    expect(cardsRangeQuery.safeParse({ from: '2026-01-01', to: '2026-06-30' }).success).toBe(false)
    expect(cardsRangeQuery.safeParse({ from: 'Nov', to: '2026-11-30' }).success).toBe(false)
  })
})

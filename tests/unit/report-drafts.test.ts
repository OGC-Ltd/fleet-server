/**
 * Saved report drafts: kept per organisation, opened and saved over by anyone who may make the
 * report, never another organisation's; the page's data checked for size only.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { listDrafts, getDraft, createDraft, updateDraft, deleteDraft } from '../../src/modules/reports/report-drafts.service.js'
import { createDraftSchema, listDraftsQuerySchema, updateDraftSchema, DRAFT_MAX_CHARS } from '../../src/modules/reports/report-drafts.schema.js'

const by = { id: 'u1', name: 'Reuben' }

describe('report drafts', () => {
  it('lists an organisation\'s drafts of one report, newest first, without their data', async () => {
    prismaMock.reportDraft.findMany.mockResolvedValue([] as never)
    await listDrafts('org1', { kind: 'monthly2', period: '2026-11' })
    const arg = prismaMock.reportDraft.findMany.mock.calls[0]![0]!
    expect(arg.where).toEqual({ organisationId: 'org1', kind: 'monthly2', period: '2026-11' })
    expect(arg.orderBy).toEqual({ updatedAt: 'desc' })
    expect((arg.select as Record<string, unknown>).data).toBeUndefined()
  })

  it('opens a draft only within its organisation', async () => {
    prismaMock.reportDraft.findFirst.mockResolvedValue(null as never)
    await expect(getDraft('org2', 'd1')).rejects.toThrow('That draft was not found')
    expect(prismaMock.reportDraft.findFirst.mock.calls[0]![0]!.where).toEqual({ id: 'd1', organisationId: 'org2' })
  })

  it('saves as the signed-in user, and saves over only within the organisation', async () => {
    prismaMock.reportDraft.create.mockResolvedValue({ id: 'd1' } as never)
    await createDraft('org1', { kind: 'monthly2', period: '2026-11', title: 'November', data: { a: 1 } }, by)
    expect(prismaMock.reportDraft.create.mock.calls[0]![0]!.data).toMatchObject({ organisationId: 'org1', savedById: 'u1', savedBy: 'Reuben', data: { a: 1 } })

    prismaMock.reportDraft.updateMany.mockResolvedValue({ count: 0 } as never)
    await expect(updateDraft('org2', 'd1', { data: { a: 2 } }, by)).rejects.toThrow('That draft was not found')
    expect(prismaMock.reportDraft.updateMany.mock.calls[0]![0]!.where).toEqual({ id: 'd1', organisationId: 'org2' })

    prismaMock.reportDraft.deleteMany.mockResolvedValue({ count: 0 } as never)
    await expect(deleteDraft('org2', 'd1')).rejects.toThrow('That draft was not found')
  })

  it('checks what the page sends: the report, the month, an object of data not too big', () => {
    expect(createDraftSchema.safeParse({ kind: 'monthly2', period: '2026-11', data: { figures: {} } }).success).toBe(true)
    expect(createDraftSchema.safeParse({ kind: 'other', period: '2026-11', data: {} }).success).toBe(false)
    expect(createDraftSchema.safeParse({ kind: 'monthly2', period: 'November', data: {} }).success).toBe(false)
    expect(createDraftSchema.safeParse({ kind: 'monthly2', period: '2026-11', data: 'text' }).success).toBe(false)
    expect(updateDraftSchema.safeParse({ data: { big: 'x'.repeat(DRAFT_MAX_CHARS) } }).success).toBe(false)
    expect(listDraftsQuerySchema.safeParse({ kind: 'monthly2' }).success).toBe(true)
  })
})

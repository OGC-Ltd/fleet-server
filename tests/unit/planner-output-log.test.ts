/** The daily output log: who saves it, what a save replaces, and what the report reads. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { outputLogFor, requireOutputLogEditor, saveOutputLogFor } from '../../src/modules/planner/output-log.js'
import { OUTPUT_LOG_MAX, saveOutputLogSchema } from '../../src/modules/planner/planner.schema.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any
const group = (name: string) => p.user.findUnique.mockResolvedValue({ userRoles: [{ role: { slug: 'super_admin' } }], groups: [{ group: { slug: name.toLowerCase(), name } }] })
const entry = (o = {}) => ({ day: '2026-12-30', machine: 'MTR 10', department: 'TRANSPORT', planned: 4, actual: 3, unit: 'trips', sheet: 'LOG', row: 12, ...o })

beforeEach(() => {
  p.organisation.findUnique.mockResolvedValue({ code: 'KASULU' })
  p.outputLogEntry.findMany.mockResolvedValue([])
  p.outputLogEntry.deleteMany.mockReturnValue('delete')
  p.outputLogEntry.createMany.mockReturnValue('create')
  p.$transaction.mockResolvedValue([])
})

describe('who may save the output log', () => {
  const ask = async (user?: { id: string }) => {
    const next = vi.fn()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await requireOutputLogEditor({ user } as any, {} as any, next)
    return next.mock.calls[0]![0]
  }
  it('lets the Offgrid group through', async () => {
    group('Offgrid')
    expect(await ask({ id: 'u1' })).toBeUndefined()
  })
  it('keeps everyone else out, a system administrator included', async () => {
    group('Mufindi')
    expect((await ask({ id: 'u1' })).statusCode).toBe(403)
    expect((await ask()).statusCode).toBe(403)
  })
})

describe('saving', () => {
  it('replaces the days the upload holds, in one transaction, and no other day nor a figure typed on the page', async () => {
    const out = await saveOutputLogFor('org1', { id: 'u1', name: 'Ann' }, {
      fileName: 'log.xlsx', entries: [entry(), entry({ day: '2026-12-29', row: 9 }), entry({ machine: 'FT 01', actual: 0 })],
    })
    expect(out).toEqual({ days: 2, entries: 3, from: '2026-12-29', to: '2026-12-30' })
    expect(p.outputLogEntry.deleteMany).toHaveBeenCalledWith({ where: { organisationId: 'org1', day: { in: ['2026-12-29', '2026-12-30'] }, lineId: null } })
    expect(p.$transaction).toHaveBeenCalledWith(['delete', 'create'])
    const data = p.outputLogEntry.createMany.mock.calls[0][0].data
    expect(data).toHaveLength(3)
    expect(data[0]).toMatchObject({ organisationId: 'org1', day: '2026-12-30', machine: 'MTR 10', actual: 3, rowNumber: 12, fileName: 'log.xlsx', savedById: 'u1', savedByName: 'Ann' })
    expect(data[2].actual).toBe(0)
  })
  it('is for an organisation with a FactorySuite factory', async () => {
    p.organisation.findUnique.mockResolvedValue({ code: 'KABRAS' })
    await expect(saveOutputLogFor('org1', { id: 'u1', name: 'Ann' }, { fileName: 'log.xlsx', entries: [entry()] })).rejects.toMatchObject({ statusCode: 404 })
    expect(p.$transaction).not.toHaveBeenCalled()
  })
  it('takes only whole entries', () => {
    const ok = (entries: unknown[]) => saveOutputLogSchema.safeParse({ fileName: 'log.xlsx', entries }).success
    expect(ok([entry()])).toBe(true)
    expect(ok([entry({ department: null, planned: null, unit: null, sheet: null, row: null })])).toBe(true)
    expect(ok([])).toBe(false)
    expect(ok([entry({ day: '30/12/2026' })])).toBe(false)
    expect(ok([entry({ actual: -1 })])).toBe(false)
    expect(ok([entry({ actual: null })])).toBe(false)
    expect(ok([entry({ machine: ' ' })])).toBe(false)
    expect(ok(Array.from({ length: OUTPUT_LOG_MAX + 1 }, () => entry()))).toBe(false)
  })
})

describe('reading', () => {
  const row = (o = {}) => ({ id: 'a', ...entry(), rowNumber: 12, fileName: 'old.xlsx', savedByName: 'Ann', savedAt: new Date('2026-12-30T10:00:00Z'), ...o })
  it('gives the days’ entries, the last upload, and whether this person may save', async () => {
    group('Offgrid')
    p.outputLogEntry.findMany.mockResolvedValue([row(), row({ id: 'b', day: '2026-12-31', fileName: 'new.xlsx', savedByName: 'Ben', savedAt: new Date('2026-12-31T10:00:00Z') })])
    const out = await outputLogFor('org1', '2026-12-01', '2026-12-31', 'u1')
    expect(p.outputLogEntry.findMany.mock.calls[0][0].where).toEqual({ organisationId: 'org1', day: { gte: '2026-12-01', lte: '2026-12-31' } })
    expect(out.entries[0]).toEqual(entry())
    expect(out.lastSaved).toEqual({ fileName: 'new.xlsx', by: 'Ben', at: '2026-12-31T10:00:00.000Z' })
    expect(out.maySave).toBe(true)
  })
  it('is read by others, who may not save it', async () => {
    group('Mufindi')
    expect(await outputLogFor('org1', '2026-12-01', '2026-12-31', 'u1')).toMatchObject({ entries: [], lastSaved: null, maySave: false })
  })
  it('is empty for an organisation without a factory', async () => {
    p.organisation.findUnique.mockResolvedValue({ code: 'KABRAS' })
    expect(await outputLogFor('org1', '2026-12-01', '2026-12-31', 'u1')).toMatchObject({ entries: [], maySave: false })
    expect(p.outputLogEntry.findMany).not.toHaveBeenCalled()
  })
})

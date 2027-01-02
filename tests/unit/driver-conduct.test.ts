/**
 * Driver conduct follow-up kept on the server: a report run's cases merged
 * without touching what operators recorded, actions by the signed-in user,
 * a browser's cases and logged incidents brought over once.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import {
  planFound, planImport, mergeFound, recordAction, setCaseShared, importCases, saveIncident, deleteIncident, importIncidents, pendingCount,
} from '../../src/modules/reports/driver-conduct.service.js'
import { foundCasesSchema, caseActionSchema, incidentSchema, importCasesSchema } from '../../src/modules/reports/driver-conduct.schema.js'

const T = Date.parse('2026-11-01T08:00:00Z')
const found = (unit: string, day = '2026-11-01', over: object = {}) => ({
  id: `${unit}|${day}`, day, unitKey: unit, plate: unit, group: 'Tankers', driver: 'John Sialo',
  accel: 1, brake: 0, seatbelt: 0, phone: 2, covered: 0, corner: 0, openedAt: T, ...over,
})
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const row = (over: any = {}) => ({
  id: 'c1', organisationId: 'org1', caseKey: 'KCK345G|2026-11-01', day: '2026-11-01', unitKey: 'KCK345G', plate: 'KCK 345G',
  groupName: 'Tankers', driver: 'John Sialo', accel: 1, brake: 0, seatbelt: 0, phone: 2, covered: 0, corner: 0,
  openedAt: new Date(T), status: 'pending', action: null, note: '', actedBy: '', feedbackBy: '', actedAt: null,
  sharedAt: null, sharedBy: '', createdAt: new Date(T), updatedAt: new Date(T), ...over,
})

describe('a report run\'s cases', () => {
  // A case as stored, matching found(unit) exactly unless overridden.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const held = (unit: string, over: any = {}) => ({
    caseKey: `${unit}|2026-11-01`, day: '2026-11-01', unitKey: unit, plate: unit, groupName: 'Tankers', driver: 'John Sialo',
    accel: 1, brake: 0, seatbelt: 0, phone: 2, covered: 0, corner: 0, openedAt: new Date(T), ...over,
  })
  const storedOf = (...rows: ReturnType<typeof held>[]) => new Map(rows.map(({ caseKey, ...s }) => [caseKey, s]))

  it('opens the new ones and updates the counts of the known, keeping the earlier opening', () => {
    const stored = storedOf(held('A', { openedAt: new Date(T - 3_600_000) }))
    const { create, update } = planFound(stored, [found('A', '2026-11-01', { phone: 5, openedAt: T }), found('B')])
    expect(create.map((c) => c.id)).toEqual(['B|2026-11-01'])
    expect(update).toHaveLength(1)
    expect(update[0]!.data).toMatchObject({ phone: 5, openedAt: new Date(T - 3_600_000) })
    // What an operator recorded is not among what a run writes
    expect(Object.keys(update[0]!.data)).not.toEqual(expect.arrayContaining(['status', 'action', 'note', 'actedBy', 'actedAt']))
  })

  it('leaves a known case alone when the run would write it back as it is', () => {
    const stored = storedOf(held('A'), held('B', { openedAt: new Date(T - 60_000) }), held('C'), held('D'), held('E'))
    const { create, update } = planFound(stored, [
      found('A'),                                   // identical
      found('B'),                                   // opened later than stored: the earlier opening stands, so identical
      found('C', '2026-11-01', { driver: 'Ann W' }), // driver changed
      found('D', '2026-11-01', { group: null }),     // group dropped
      found('E', '2026-11-01', { openedAt: T - 1 }), // opened earlier
    ])
    expect(create).toEqual([])
    expect(update.map((u) => u.caseKey)).toEqual(['C|2026-11-01', 'D|2026-11-01', 'E|2026-11-01'])
  })

  it('writes the changed ones in a single statement, beside the new ones, and answers with every case', async () => {
    prismaMock.driverConductCase.findMany
      .mockResolvedValueOnce([held('KCK345G', { phone: 1 }), held('KDA001A')] as never)
      .mockResolvedValueOnce([row({ status: 'done', action: 'Driver called' })] as never)
    const all = await mergeFound('org1', [found('KCK345G'), found('KDA001A'), found('KBT114R')])
    expect(prismaMock.driverConductCase.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ organisationId: 'org1', caseKey: 'KBT114R|2026-11-01', phone: 2 })], skipDuplicates: true,
    }))
    // No per-case UPDATE any more: one bulk statement for the one changed case
    expect(prismaMock.driverConductCase.update).not.toHaveBeenCalled()
    expect(prismaMock.$executeRaw).toHaveBeenCalledOnce()
    const [sql, ...values] = (prismaMock.$executeRaw as unknown as { mock: { calls: [string[], ...unknown[]][] } }).mock.calls[0]!
    expect(sql.join('?')).toMatch(/UPDATE driver_conduct_cases[\s\S]*FROM unnest\(/)
    expect(values).toContainEqual(['KCK345G|2026-11-01'])
    expect(values).toContainEqual([2]) // the new phone count
    expect(values).toContainEqual([new Date(T).toISOString()])
    expect(values).toContain('org1')
    expect(prismaMock.$transaction).toHaveBeenCalledOnce()
    expect((prismaMock.$transaction.mock.calls[0]![0] as unknown as unknown[]).length).toBe(2)
    expect(all[0]).toMatchObject({ id: 'KCK345G|2026-11-01', status: 'done', action: 'Driver called', openedAt: T })
  })

  it('writes nothing when the run changes nothing', async () => {
    prismaMock.driverConductCase.findMany
      .mockResolvedValueOnce([held('KCK345G')] as never)
      .mockResolvedValueOnce([row()] as never)
    const all = await mergeFound('org1', [found('KCK345G')])
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled()
    expect(prismaMock.driverConductCase.createMany).not.toHaveBeenCalled()
    expect(all).toHaveLength(1)
  })

  it('closes the pending cases left with nothing but false alarms, and no others', async () => {
    prismaMock.driverConductCase.findMany
      .mockResolvedValueOnce([held('KCK345G')] as never)
      .mockResolvedValueOnce([] as never)
    await mergeFound('org1', [found('KCK345G')], ['KDA001A|2026-11-01', 'KCK345G|2026-11-01'])
    // Only where nobody recorded an action; a case the same run found stays open
    expect(prismaMock.driverConductCase.updateMany).toHaveBeenCalledWith({
      where: { organisationId: 'org1', caseKey: { in: ['KDA001A|2026-11-01'] }, status: 'pending', action: null, actedAt: null },
      data: { status: 'false_alarm' },
    })
    // And the list sent back leaves closed ones out
    expect(prismaMock.driverConductCase.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organisationId: 'org1', status: { not: 'false_alarm' } }),
    }))
  })

  it('closes cases when the run found none at all, and nothing when it names none', async () => {
    prismaMock.driverConductCase.findMany.mockResolvedValue([] as never)
    await mergeFound('org1', [], ['KDA001A|2026-11-01'])
    expect(prismaMock.driverConductCase.updateMany).toHaveBeenCalledOnce()
    await mergeFound('org1', [])
    expect(prismaMock.driverConductCase.updateMany).toHaveBeenCalledOnce()
  })

  it('a case closed as a false alarm and found again is written, to be pending again', () => {
    const { update } = planFound(storedOf(held('A', { status: 'false_alarm' }), held('B', { status: 'done' })), [found('A'), found('B')])
    expect(update.map((u) => u.caseKey)).toEqual(['A|2026-11-01'])
  })

  it('takes a run from an older page, which names no false alarms', () => {
    expect(foundCasesSchema.parse({ cases: [] })).toEqual({ cases: [], falseAlarms: [] })
  })

  it('counts what is pending, for the sidebar', async () => {
    prismaMock.driverConductCase.count.mockResolvedValueOnce(4)
    expect(await pendingCount('org1')).toBe(4)
    expect(prismaMock.driverConductCase.count).toHaveBeenCalledWith({ where: { organisationId: 'org1', status: 'pending' } })
  })
})

describe('an action on a case', () => {
  it('is recorded as the signed-in user, now', async () => {
    prismaMock.driverConductCase.findUnique.mockResolvedValueOnce({ id: 'c1' } as never)
    prismaMock.driverConductCase.update.mockResolvedValueOnce(row({ status: 'done', action: 'Verbal warning', actedBy: 'Ann Operator', actedAt: new Date() }) as never)
    const c = await recordAction('org1', 'KCK345G|2026-11-01', { action: 'Verbal warning', note: 'Called at 9', feedbackBy: ' Site Manager ' }, 'Ann Operator')
    expect(prismaMock.driverConductCase.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'done', action: 'Verbal warning', note: 'Called at 9', actedBy: 'Ann Operator', feedbackBy: 'Site Manager' }),
    }))
    expect(c.status).toBe('done')
  })

  it('a null action reopens it', async () => {
    prismaMock.driverConductCase.findUnique.mockResolvedValueOnce({ id: 'c1' } as never)
    prismaMock.driverConductCase.update.mockResolvedValueOnce(row() as never)
    await recordAction('org1', 'KCK345G|2026-11-01', { action: null, note: '', feedbackBy: '' }, 'Ann')
    expect(prismaMock.driverConductCase.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: 'pending', action: null, note: '', actedBy: '', feedbackBy: '', actedAt: null },
    }))
  })

  it('on a case of another organisation, or none, is not found', async () => {
    prismaMock.driverConductCase.findUnique.mockResolvedValueOnce(null)
    await expect(recordAction('org1', 'X|2026-11-01', { action: 'Driver called', note: '', feedbackBy: '' }, 'Ann')).rejects.toThrow(/not found/)
  })
})

describe('a case shared on WhatsApp', () => {
  it('is marked shared by the signed-in user, now, and stays pending', async () => {
    prismaMock.driverConductCase.findUnique.mockResolvedValueOnce({ id: 'c1' } as never)
    prismaMock.driverConductCase.update.mockResolvedValueOnce(row({ sharedAt: new Date(T + 5), sharedBy: 'Ann Operator' }) as never)
    const c = await setCaseShared('org1', 'KCK345G|2026-11-01', true, 'Ann Operator')
    const { data } = prismaMock.driverConductCase.update.mock.calls[0]![0] as { data: Record<string, unknown> }
    // Only the share is written: nothing a report counts on
    expect(Object.keys(data).sort()).toEqual(['sharedAt', 'sharedBy'])
    expect(data.sharedBy).toBe('Ann Operator')
    expect(data.sharedAt).toBeInstanceOf(Date)
    expect(c).toMatchObject({ status: 'pending', action: null, sharedAt: T + 5, sharedBy: 'Ann Operator' })
  })

  it('can be unmarked', async () => {
    prismaMock.driverConductCase.findUnique.mockResolvedValueOnce({ id: 'c1' } as never)
    prismaMock.driverConductCase.update.mockResolvedValueOnce(row() as never)
    const c = await setCaseShared('org1', 'KCK345G|2026-11-01', false, 'Ann')
    expect(prismaMock.driverConductCase.update).toHaveBeenCalledWith(expect.objectContaining({ data: { sharedAt: null, sharedBy: '' } }))
    expect(c.sharedAt).toBeNull()
  })

  it('on a case of another organisation, or none, is not found', async () => {
    prismaMock.driverConductCase.findUnique.mockResolvedValueOnce(null)
    await expect(setCaseShared('org1', 'X|2026-11-01', true, 'Ann')).rejects.toThrow(/not found/)
    expect(prismaMock.driverConductCase.update).not.toHaveBeenCalled()
  })
})

describe('a browser\'s cases brought over', () => {
  it('adds those not held and takes a held one only when acted on later', () => {
    const stored = new Map([
      ['A|2026-11-01', { actedAt: new Date(T) }],
      ['B|2026-11-01', { actedAt: new Date(T + 10_000) }],
    ])
    const c = (id: string, actedAt: number | null) => ({ ...found(id), status: 'done' as const, action: 'Driver called', note: '', by: 'Ann', feedbackBy: '', actedAt })
    const { create, update } = planImport(stored, [c('A', T + 5_000), c('B', T), c('C', null)])
    expect(update.map((x) => x.id)).toEqual(['A|2026-11-01'])
    expect(create.map((x) => x.id)).toEqual(['C|2026-11-01'])
  })

  it('keeps who acted and when, as the browser had it', async () => {
    prismaMock.driverConductCase.findMany.mockResolvedValueOnce([] as never).mockResolvedValueOnce([] as never)
    const out = await importCases('org1', [{ ...found('A'), status: 'done', action: 'Driver called', note: 'ok', by: 'Ann', feedbackBy: 'Site Manager', actedAt: T + 1 }])
    expect(out.added).toBe(1)
    expect(prismaMock.driverConductCase.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ status: 'done', action: 'Driver called', actedBy: 'Ann', actedAt: new Date(T + 1) })],
    }))
  })
})

describe('incidents operators logged', () => {
  const entry = { id: 'oi-1', kind: 'phone' as const, other: '', at: T, vehicleId: 'v1', plate: 'KBT 114R', driver: '', location: '', status: 'Online' as const, details: '', by: '' }

  it('a new one is logged by the signed-in user', async () => {
    prismaMock.operatorIncident.findUnique.mockResolvedValueOnce(null)
    prismaMock.operatorIncident.create.mockResolvedValueOnce({ ...entry, organisationId: 'org1', at: new Date(T), loggedBy: 'Ann', loggedAt: new Date(T), updatedAt: new Date(T) } as never)
    const e = await saveIncident('org1', entry, 'Ann')
    expect(prismaMock.operatorIncident.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: 'oi-1', organisationId: 'org1', loggedBy: 'Ann' }) })
    expect(e).toMatchObject({ id: 'oi-1', by: 'Ann', at: T })
  })

  it('one belonging to another organisation cannot be changed or deleted', async () => {
    prismaMock.operatorIncident.findUnique.mockResolvedValueOnce({ organisationId: 'org2' } as never)
    await expect(saveIncident('org1', entry, 'Ann')).rejects.toThrow(/not found/)
    prismaMock.operatorIncident.deleteMany.mockResolvedValueOnce({ count: 0 })
    await expect(deleteIncident('org1', 'oi-1')).rejects.toThrow(/not found/)
  })

  it('a browser\'s entries come over once, keeping who logged them', async () => {
    prismaMock.operatorIncident.createMany.mockResolvedValueOnce({ count: 1 })
    const out = await importIncidents('org1', [{ ...entry, by: 'Bob', loggedAt: T }])
    expect(out.added).toBe(1)
    expect(prismaMock.operatorIncident.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ loggedBy: 'Bob', loggedAt: new Date(T) })], skipDuplicates: true,
    }))
  })
})

describe('requests', () => {
  it('a run sends fleet days and counts; anything else is refused', () => {
    expect(foundCasesSchema.safeParse({ cases: [found('A')] }).success).toBe(true)
    expect(foundCasesSchema.safeParse({ cases: [found('A', '1 Nov')] }).success).toBe(false)
    expect(caseActionSchema.safeParse({ action: null }).success).toBe(true)
    expect(caseActionSchema.safeParse({ action: '' }).success).toBe(false)
    expect(importCasesSchema.safeParse({ cases: [{ ...found('A'), status: 'weird' }] }).data?.cases[0]?.status).toBe('pending')
  })

  it('an incident needs a known kind and a unit', () => {
    expect(incidentSchema.safeParse({ id: 'x', kind: 'phone', at: T, plate: 'KBT 114R' }).success).toBe(true)
    expect(incidentSchema.safeParse({ id: 'x', kind: 'speeding', at: T, plate: 'KBT 114R' }).success).toBe(false)
    expect(incidentSchema.safeParse({ id: 'x', kind: 'phone', at: T }).success).toBe(false)
  })
})

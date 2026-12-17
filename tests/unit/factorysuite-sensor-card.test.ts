import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/sse.js', () => ({ emitDashboardRepairChanged: vi.fn() }))
vi.mock('../../src/modules/fuel/fuel-followup.service.js', () => ({ repairSignedOff: vi.fn(async () => {}) }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { syncJobCards } from '../../src/modules/repairs/factorysuite-workshop.sync.js'
import { repairSignedOff } from '../../src/modules/fuel/fuel-followup.service.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

const job = {
  id: 'item', organisationId: 'org', vehicleId: 'veh', stage: 'forwarded', stageHistory: [], resolvedAt: null,
  outcome: 'flagged', targetKind: 'unit', faultKind: null, faultCategory: 'fuel_probe', faultCategories: ['fuel_probe'],
  queue: 'controltech', path: null, ticketNo: 'RT-2026-00123', assignedToId: 'tech1', assignmentStatus: 'accepted',
  workshopTechnicianId: null, damageClass: null, completedById: null, stageChangedAt: null, diagnosis: null, fixNote: null,
  vehicle: { registrationPlate: 'KDA 001A' },
}
const card = (status: string, over: Record<string, unknown> = {}) => ({
  id: 'card1', factoryCode: 'SOMEWHERE NOT MAPPED', cardNumber: 'MUF-JC-2026-0412', machine: 'MTR-14', status,
  checkedInAt: '2026-12-17T10:00:00Z', repairStartedAt: '2026-12-17T11:00:00Z', releasedAt: status === 'RELEASED' ? '2026-12-17T14:00:00Z' : null,
  diagnosis: 'Probe cable replaced', ...over,
})

beforeEach(() => {
  p.organisation.findUnique.mockResolvedValue(null)
  p.integrationEvent.findMany.mockResolvedValue([
    { organisationId: 'org', repairItemId: 'item', ticketNo: 'RT-2026-00123', ackCardNumber: 'MUF-JC-2026-0412' },
  ])
  p.repairReportItem.findMany.mockResolvedValue([{ id: 'item', vehicleId: 'veh' }])
  p.factorySuiteJobCard.findMany.mockResolvedValue([])
  p.factorySuiteJobCard.findUnique.mockResolvedValue(null)
  p.repairReportItem.findFirst.mockResolvedValue(job)
  p.repairReportItem.updateMany.mockResolvedValue({ count: 1 })
})

describe('a FactorySuite card opened for our sensor ticket', () => {
  it('moves our ticket, keeps our ticket number and ControlTech queue', async () => {
    const r = await syncJobCards([card('IN_PROGRESS')] as never, { silent: true })
    expect(r.adopted).toBe(1)
    expect(p.factorySuiteJobCard.update).toHaveBeenCalledWith({ where: { id: 'card1' }, data: { repairItemId: 'item' } })
    const data = p.repairReportItem.updateMany.mock.calls.at(-1)[0].data
    expect(data.stage).toBe('fixing')
    expect(data).not.toHaveProperty('ticketNo')
    expect(data).not.toHaveProperty('queue')
  })

  it('released stops at completed for the Control Room to verify', async () => {
    p.factorySuiteJobCard.findUnique.mockResolvedValue({ repairItemId: 'item', appliedStage: 'fixing' })
    p.repairReportItem.findFirst.mockResolvedValue({ ...job, stage: 'fixing' })
    await syncJobCards([card('RELEASED')] as never, { silent: true })
    const data = p.repairReportItem.updateMany.mock.calls.at(-1)[0].data
    expect(data.stage).toBe('completed')
    expect(data.completedAt).toBeInstanceOf(Date)
    expect(data.resolvedAt).toBeUndefined()
    expect(data.verifiedAt).toBeUndefined()
    expect(data.stageHistory.at(-1).note).toMatch(/awaiting Control Room verification/)
    expect(repairSignedOff).not.toHaveBeenCalled()
  })

  it('a duplicate job the card raised before it was linked is voided into our ticket', async () => {
    p.factorySuiteJobCard.findUnique.mockResolvedValue({ repairItemId: 'dup', appliedStage: 'fixing' })
    p.repairReportItem.findFirst.mockImplementation(async (a: { where: { id: string } }) =>
      a.where.id === 'dup' ? { stage: 'fixing', stageHistory: [] } : job)
    p.repairReportItem.findUnique.mockResolvedValue({ ticketNo: 'RT-2026-00123' })
    await syncJobCards([card('IN_PROGRESS')] as never, { silent: true })
    const voided = p.repairReportItem.updateMany.mock.calls.find((c: [{ where: { id: string } }]) => c[0].where.id === 'dup')
    expect(voided[0].data).toMatchObject({ stage: 'void', voidReason: expect.stringMatching(/RT-2026-00123/) })
  })
})

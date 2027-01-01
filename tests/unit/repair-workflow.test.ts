/**
 * The Vehicle Support and Repair Workflow's rules, pinned
 * (docs/vehicle-support-repair-workflow-plan.md).
 *
 *   - telematics faults go to the ControlTech queue, mechanical ones straight
 *     to the workshop for assessment;
 *   - an immobile unit is always assessed with a reason;
 *   - the workshop takes at most 3 booked vehicles a day, and a full day
 *     names the next free one;
 *   - a repair is verified by someone other than the person who completed it;
 *   - a workshop job is classified before it is completed;
 *   - a security investigation never gates the repair;
 *   - the Control Room is supervisor, fleet analyst and operator, and only the
 *     supervisor of the three assesses and verifies.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const tx = vi.hoisted(() => ({
  repairReportItem:   { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  repairAssessment:   { findFirst: vi.fn(), create: vi.fn() },
  workshop:           { findFirst: vi.fn() },
  workshopBooking:    { count: vi.fn(), create: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
  securityInvestigation: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
  repairSparePart:    { findMany: vi.fn() },
  repairWorkEntry:    { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), delete: vi.fn() },
  user:               { findUnique: vi.fn() },
  $queryRaw:          vi.fn(),
}))
const prismaMock = vi.hoisted(() => ({
  ...tx,
  $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
}))
vi.mock('../../src/lib/prisma.js', () => ({ prisma: prismaMock }))
vi.mock('../../src/modules/fuel/fuel-followup.service.js', () => ({ repairSignedOff: vi.fn() }))
vi.mock('../../src/modules/repairs/repairs.workflow.notify.js', () => ({
  notifyWorkflow: vi.fn(async () => ({ to: [], accepted: [] })),
  rightHolderEmails: vi.fn(async () => []),
  SECURITY_RIGHT: 'security_case:hold',
  TICKET_PUSH: ['notification:push_tickets'],
  COMPLETED_PUSH: ['notification:push_completed'],
}))

import { assessmentSchema, checklistFor, flagUnitsSchema, queueFor, spotFixSchema, CHECKLISTS } from '../../src/modules/repairs/repairs.workflow.schema.js'
import { addWork, book, complete, deleteWork, editWork, decidePath, flagUnits, mine, movePhase, verify, workflowSweep } from '../../src/modules/repairs/repairs.workflow.js'
import { ROLE_DEFINITIONS } from '../../src/lib/permissions.js'
import { notifyWorkflow } from '../../src/modules/repairs/repairs.workflow.notify.js'
import { ConflictError, ForbiddenError, UnprocessableError } from '../../src/core/errors/errors.js'

const ORG = 'org-1'

function job(over: Record<string, unknown> = {}) {
  return {
    id: 'job-1', organisationId: ORG, vehicleId: 'v-1', stage: 'awaiting_assessment', stageHistory: [],
    resolvedAt: null, outcome: 'flagged', targetKind: 'unit', faultKind: null, faultCategory: 'brakes',
    queue: 'workshop', path: 'physical', ticketNo: null, assignedToId: null, assignmentStatus: 'accepted',
    workshopTechnicianId: null, damageClass: null, completedById: null,
    vehicle: { registrationPlate: 'KDA 001A' },
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  tx.user.findUnique.mockResolvedValue({ fullName: 'Pat Doe' })
  tx.repairReportItem.updateMany.mockResolvedValue({ count: 1 })
  tx.repairSparePart.findMany.mockResolvedValue([])
  tx.repairWorkEntry.create.mockResolvedValue({})
  tx.repairWorkEntry.findMany.mockResolvedValue([{ text: 'Replaced the probe' }])
  tx.repairWorkEntry.findFirst.mockResolvedValue(null)
  tx.$queryRaw.mockResolvedValue([{ ok: 1 }])
})

describe('routing by fault category', () => {
  it('sends telematics faults to the ControlTech queue', () => {
    for (const c of ['fuel_probe', 'tracker', 'gps', 'ignition', 'sensor'] as const) expect(queueFor(c)).toBe('controltech')
  })

  it('sends mechanical faults to the workshop', () => {
    for (const c of ['engine', 'transmission', 'brakes', 'tyres', 'hydraulics'] as const) expect(queueFor(c)).toBe('workshop')
  })

  it('lets the flagger route "other", defaulting to the workshop', () => {
    expect(queueFor('other', 'controltech')).toBe('controltech')
    expect(queueFor('other')).toBe('workshop')
  })

  it('keeps the five probe components every existing inspection row uses', () => {
    expect(CHECKLISTS.fuel_probe).toEqual(['probe', 'probe_cable', 'tank_bracket', 'tracker', 'calibration'])
    // A job from before the workflow has no category and is a probe job.
    expect(checklistFor(null)).toEqual(CHECKLISTS.fuel_probe)
  })
})

describe('one flag, several faults (2026-10-22)', () => {
  it('takes a list of categories across groups, deduplicated', () => {
    const b = flagUnitsSchema.parse({ vehicleIds: ['v1'], faultCategories: ['gps', 'brakes', 'gps'], suspectedFault: 'x' })
    expect(b.faultCategories).toEqual(['gps', 'brakes'])
  })

  it('still reads the single faultCategory an older client sends', () => {
    expect(flagUnitsSchema.parse({ vehicleIds: ['v1'], faultCategory: 'ignition', suspectedFault: 'x' }).faultCategories).toEqual(['ignition'])
  })

  it('refuses a flag that names no fault', () => {
    expect(() => flagUnitsSchema.parse({ vehicleIds: ['v1'], suspectedFault: 'x' })).toThrow()
    expect(() => flagUnitsSchema.parse({ vehicleIds: ['v1'], faultCategories: [], suspectedFault: 'x' })).toThrow()
  })

  it('makes one ControlTech job per unit for its telematics faults, and one workshop job per mechanical fault (2026-11-21)', async () => {
    const create = vi.fn(async ({ data }: { data: { items: { create: Array<Record<string, unknown>> } } }) => ({
      items: data.items.create.map((it, i) => ({ id: `j${i}`, ...it })),
    }))
    const extra = prismaMock as unknown as Record<string, unknown>
    extra.vehicle = { findMany: vi.fn(async () => [{ id: 'v1', registrationPlate: 'KBL 126W' }, { id: 'v2', registrationPlate: 'KDJ 820Z' }]) }
    extra.repairReport = { create }
    tx.repairReportItem.findMany.mockResolvedValueOnce([])
    tx.repairReportItem.findFirst.mockResolvedValue(null)
    tx.user.findUnique.mockResolvedValue({ name: 'Control Room' })

    await flagUnits(ORG, 'u1', flagUnitsSchema.parse({
      vehicleIds: ['v1', 'v2'], faultCategories: ['gps', 'ignition', 'brakes'], suspectedFault: 'No fix since 13:54',
    }), null).catch(() => undefined)

    const items = create.mock.calls[0][0].data.items.create
    expect(items).toHaveLength(4)
    const of = (v: string, c: string) => items.find((i) => i.vehicleId === v && i.faultCategory === c)
    expect(of('v1', 'gps')).toMatchObject({ targetKind: 'unit', queue: 'controltech', stage: 'forwarded', faultCategories: ['gps', 'ignition'] })
    expect(of('v2', 'gps')).toMatchObject({ queue: 'controltech', faultCategories: ['gps', 'ignition'] })
    expect(of('v1', 'ignition')).toBeUndefined()
    expect(of('v1', 'brakes')).toMatchObject({ queue: 'workshop', stage: 'awaiting_assessment', path: 'physical', faultCategories: ['brakes'] })
    // One ticket per ControlTech job, issued at the flag.
    expect(items.filter((i) => i.queue === 'controltech').every((i) => typeof i.ticketNo === 'string')).toBe(true)
  })

  it('leads the ControlTech job with the fuel probe, so it stays a probe job', async () => {
    const create = vi.fn(async ({ data }: { data: { items: { create: Array<Record<string, unknown>> } } }) => ({
      items: data.items.create.map((it, i) => ({ id: `j${i}`, ...it })),
    }))
    const extra = prismaMock as unknown as Record<string, unknown>
    extra.vehicle = { findMany: vi.fn(async () => [{ id: 'v1', registrationPlate: 'KBL 126W' }]) }
    extra.repairReport = { create }
    tx.repairReportItem.findMany.mockResolvedValueOnce([])
    tx.repairReportItem.findFirst.mockResolvedValue(null)

    await flagUnits(ORG, 'u1', flagUnitsSchema.parse({
      vehicleIds: ['v1'], faultCategories: ['gps', 'tracker', 'fuel_probe'], suspectedFault: 'Silent since noon',
    }), null).catch(() => undefined)

    const items = create.mock.calls[0][0].data.items.create
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      targetKind: 'probe', faultCategory: 'fuel_probe', faultKind: 'fuel_probe_dead',
      faultCategories: ['fuel_probe', 'gps', 'tracker'], queue: 'controltech', stage: 'forwarded',
    })
    expect(items[0]!.ticketNo).toMatch(/^RT-/)
  })

  it('sends one notice per unit, naming every fault, not one per job', async () => {
    const plates: Record<string, string> = { v1: 'KBL 126W', v2: 'KDJ 820Z' }
    const create = vi.fn(async ({ data }: { data: { items: { create: Array<Record<string, unknown>> } } }) => ({
      items: data.items.create.map((it, i) => ({ id: `j${i}`, ...it, vehicle: { registrationPlate: plates[it.vehicleId as string] } })),
    }))
    const extra = prismaMock as unknown as Record<string, unknown>
    extra.vehicle = { findMany: vi.fn(async () => [{ id: 'v1', registrationPlate: 'KBL 126W' }, { id: 'v2', registrationPlate: 'KDJ 820Z' }]) }
    extra.repairReport = { create }
    tx.repairReportItem.findMany.mockResolvedValueOnce([])
    tx.repairReportItem.findFirst.mockResolvedValue(null)
    let n = 40
    tx.$queryRaw.mockImplementation(async () => [{ n: BigInt(++n) }])

    await flagUnits(ORG, 'u1', flagUnitsSchema.parse({
      vehicleIds: ['v1', 'v2'], faultCategories: ['transmission', 'fuel_probe'], suspectedFault: 'Slipping gears',
    }), null).catch(() => undefined)

    const all = vi.mocked(notifyWorkflow).mock.calls
    const calls = all.filter(([, ev]) => ev.key === 'flagged')
    expect(calls).toHaveLength(2)
    expect(calls.map(([ref]) => ref.plate).sort()).toEqual(['KBL 126W', 'KDJ 820Z'])
    for (const [ref, ev] of calls) {
      expect(ref.label.split(', ')).toHaveLength(2)
      expect(ev.key).toBe('flagged')
      expect(ev.audience).toEqual([])
      expect(ev.source).toBe('repair_flag')
    }

    // Both are ticketed at the flag: transmission for the workshop, the fuel
    // probe for ControlTech (2026-11-21). Still one ticket notice per unit.
    const items = create.mock.calls[0][0].data.items.create
    expect(items.filter((i) => i.ticketNo)).toHaveLength(4)
    const tickets = all.filter(([, ev]) => ev.key === 'ticket')
    expect(tickets).toHaveLength(2)
    for (const [ref, ev] of tickets) {
      expect(ref.ticketNo).toMatch(/^RT-\d{4}-000\d\d, RT-\d{4}-000\d\d$/)
      expect(ev.audience).toEqual([])
      expect(ev.push).toEqual(['notification:push_tickets'])
      expect(ev.source).toBe('repair_ticket')
    }
  })

  it('refuses the whole flag when any of its faults is already open, naming it', async () => {
    const extra = prismaMock as unknown as Record<string, unknown>
    extra.vehicle = { findMany: vi.fn(async () => [{ id: 'v1', registrationPlate: 'KBL 126W' }]) }
    tx.repairReportItem.findMany.mockResolvedValueOnce([{ targetKind: 'unit', faultCategory: 'gps', vehicle: { registrationPlate: 'KBL 126W' } }])
    await expect(flagUnits(ORG, 'u1', flagUnitsSchema.parse({
      vehicleIds: ['v1'], faultCategories: ['gps', 'brakes'], suspectedFault: 'x',
    }), null)).rejects.toThrow('A gps repair is already open for KBL 126W')
  })

  it('checks every part of every fault on a consolidated job', () => {
    const list = checklistFor('gps', ['gps', 'tracker'])
    for (const c of [...CHECKLISTS.gps, ...CHECKLISTS.tracker]) expect(list).toContain(c)
    expect(new Set(list).size).toBe(list.length)
    expect(checklistFor('gps', ['gps'])).toEqual(CHECKLISTS.gps)
  })

  it('refuses a flag naming a fault a consolidated job already holds', async () => {
    const extra = prismaMock as unknown as Record<string, unknown>
    extra.vehicle = { findMany: vi.fn(async () => [{ id: 'v1', registrationPlate: 'KBL 126W' }]) }
    tx.repairReportItem.findMany.mockResolvedValueOnce([{ targetKind: 'probe', faultCategory: 'fuel_probe', faultCategories: ['fuel_probe', 'gps'], vehicle: { registrationPlate: 'KBL 126W' } }])
    await expect(flagUnits(ORG, 'u1', flagUnitsSchema.parse({
      vehicleIds: ['v1'], faultCategories: ['gps'], suspectedFault: 'x',
    }), null)).rejects.toThrow('A gps repair is already open for KBL 126W')
  })

  it('gives GPS and ignition their own checklists', () => {
    expect(CHECKLISTS.gps.length).toBeGreaterThan(0)
    expect(CHECKLISTS.ignition.length).toBeGreaterThan(0)
  })
})

describe('assessing a unit', () => {
  it('demands a reason when the unit cannot reach the workshop', () => {
    const r = assessmentSchema.safeParse({ roadworthy: false, intervention: 'tow' })
    expect(r.success).toBe(false)
    expect(assessmentSchema.safeParse({ roadworthy: false, intervention: 'tow', reason: 'Seized gearbox' }).success).toBe(true)
  })

  it('drives a roadworthy unit in, and tows or inspects an immobile one', () => {
    expect(assessmentSchema.safeParse({ roadworthy: true, intervention: 'tow' }).success).toBe(false)
    expect(assessmentSchema.safeParse({ roadworthy: false, intervention: 'workshop', reason: 'x' }).success).toBe(false)
  })
})

describe('the workshop takes 3 booked vehicles a day', () => {
  beforeEach(() => {
    tx.repairReportItem.findFirst.mockResolvedValue(job())
    tx.repairAssessment.findFirst.mockResolvedValue({ roadworthy: true })
    tx.workshop.findFirst.mockResolvedValue({ id: 'w-1', name: 'Auto Workshop', dailyCapacity: 3 })
  })

  it('refuses a full day and names the next free one', async () => {
    tx.workshopBooking.count
      .mockResolvedValueOnce(3)   // the day asked for
      .mockResolvedValueOnce(3)   // the day after: also full
      .mockResolvedValueOnce(1)   // two days after: free
    const date = new Date('2030-01-10T00:00:00.000Z')
    const err = await book(ORG, 'job-1', 'u-1', { workshopId: 'w-1', date }, null).catch((e) => e)
    expect(err).toBeInstanceOf(ConflictError)
    expect(String(err.message)).toContain('full on 2030-01-10')
    expect(String(err.message)).toContain('next free day is 2030-01-12')
    expect(tx.workshopBooking.create).not.toHaveBeenCalled()
  })

  it('takes the booking when a slot is free, under the per-day lock', async () => {
    tx.workshopBooking.count.mockResolvedValueOnce(2)
    await book(ORG, 'job-1', 'u-1', { workshopId: 'w-1', date: new Date('2030-01-10T00:00:00.000Z') }, null)
    expect(tx.$queryRaw).toHaveBeenCalled()
    expect(tx.workshopBooking.create).toHaveBeenCalledOnce()
  })

  it('refuses to book a unit assessed as not roadworthy', async () => {
    tx.repairAssessment.findFirst.mockResolvedValue({ roadworthy: false })
    await expect(book(ORG, 'job-1', 'u-1', { workshopId: 'w-1', date: new Date('2030-01-10T00:00:00.000Z') }, null))
      .rejects.toBeInstanceOf(ConflictError)
  })

  it('refuses a scoped user a unit outside their scope', async () => {
    await expect(book(ORG, 'job-1', 'u-1', { workshopId: 'w-1', date: new Date('2030-01-10T00:00:00.000Z') }, new Set(['v-other'])))
      .rejects.toBeInstanceOf(ForbiddenError)
  })
})

describe('a ticket for every fix, remote or physical (2026-10-27)', () => {
  it.each([['remote', 'remote_fix'], ['physical', 'awaiting_assessment']] as const)(
    'issues the ticket when the path is %s, in the one notice for that step', async (path, stage) => {
      tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'forwarded', queue: 'controltech', faultCategory: 'gps', path: null }))
      tx.$queryRaw.mockResolvedValue([{ n: 77n }])
      await decidePath(ORG, 'job-1', 'u-1', { path }).catch(() => undefined)
      expect(tx.repairReportItem.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ stage, path, ticketNo: `RT-${new Date().getUTCFullYear()}-00077` }),
      }))
      // One notice for the step, carrying the ticket: not a second one.
      const calls = vi.mocked(notifyWorkflow).mock.calls
      expect(calls).toHaveLength(1)
      expect(calls[0]![0].ticketNo).toBe(`RT-${new Date().getUTCFullYear()}-00077`)
      expect(calls[0]![1]).toMatchObject({
        key: path === 'remote' ? 'path-remote' : 'path-physical', audience: [], source: 'repair_ticket',
        push: ['notification:push_tickets'], text: expect.stringContaining('· ticket issued'),
      })
    })

  it('keeps the ticket a job already has', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'remote_fix', ticketNo: 'RT-2026-00005', path: 'remote' }))
    await decidePath(ORG, 'job-1', 'u-1', { path: 'physical' }).catch(() => undefined)
    expect(tx.$queryRaw).not.toHaveBeenCalled()
    const calls = vi.mocked(notifyWorkflow).mock.calls
    expect(calls).toHaveLength(1)
    expect(calls[0]![1].push).toBeUndefined()
    expect(calls[0]![1].audience).toEqual(['control_room'])
  })

  it('completes a ticketed remote fix with no damage step', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'remote_fix', path: 'remote', ticketNo: 'RT-2026-00005' }))
    const out = await complete(ORG, 'job-1', 'u-1', { testResult: 'pass', fixNote: 'Reconfigured the tracker' }).catch((e) => e)
    expect(out).not.toBeInstanceOf(UnprocessableError)
  })
})

describe('who hears about completion and verification (2026-10-27)', () => {
  it('tells the operator, supervisor and security heads a repair is completed and tested', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'fixing', ticketNo: 'RT-2026-00001', damageClass: 'genuine' }))
    await complete(ORG, 'job-1', 'u-1', { testResult: 'pass', fixNote: 'Pads replaced' }).catch(() => undefined)
    const [, ev] = vi.mocked(notifyWorkflow).mock.calls.find(([, e]) => e.key === 'completed')!
    expect(ev).toMatchObject({ source: 'repair_ticket', audience: ['channel'] })
    expect(ev.push).toEqual(['notification:push_completed'])
  })

  it('starts the two push rights on the roles that were pushed to by name (2026-11-14)', () => {
    const holders = (right: string) => ROLE_DEFINITIONS.filter((r) => r.permissions.includes(right as never)).map((r) => r.slug).sort()
    expect(holders('notification:push_tickets')).toEqual(['asst_head_of_security', 'head_of_security', 'operator'])
    expect(holders('notification:push_completed')).toEqual(['asst_head_of_security', 'head_of_security', 'operator', 'supervisor'])
  })

  it('tells the technicians on the job once the Control Room verifies it', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({
      stage: 'completed', completedById: 'tech-1', assignedToId: 'tech-2', workshopTechnicianId: null,
    }))
    await verify(ORG, 'job-1', 'cr-1', { decision: 'accept' }, null).catch(() => undefined)
    const [, ev] = vi.mocked(notifyWorkflow).mock.calls.find(([, e]) => e.key === 'verified')!
    expect(ev).toMatchObject({ source: 'repair_verified', audience: ['channel'] })
    expect(ev.pushUsers).toEqual(['tech-1', 'tech-2', null])
  })
})

describe('moving a job by hand to any phase (2026-10-27)', () => {
  const stageSet = () => tx.repairReportItem.updateMany.mock.calls.at(-1)?.[0]?.data

  it('goes back from Repair to Assessment and cancels a live booking', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'fixing', ticketNo: 'RT-2026-00003' }))
    await movePhase(ORG, 'job-1', 'u-1', { phase: 'assess', note: 'Clicked the wrong button' }).catch(() => undefined)
    expect(tx.workshopBooking.updateMany).toHaveBeenCalledWith({ where: { repairItemId: 'job-1', status: 'booked' }, data: { status: 'cancelled' } })
    expect(stageSet()).toMatchObject({ stage: 'awaiting_assessment' })
    const trail = stageSet().stageHistory.at(-1)
    expect(trail.note).toBe('Moved by hand from Repair to Assessment: Clicked the wrong button')
  })

  it('goes forward to Repair and issues the ticket a remote job lacks', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'forwarded', queue: 'controltech', faultCategory: 'gps', path: 'remote' }))
    tx.$queryRaw.mockResolvedValue([{ n: 91n }])
    await movePhase(ORG, 'job-1', 'u-1', { phase: 'repair' }).catch(() => undefined)
    expect(stageSet()).toMatchObject({ stage: 'remote_fix', ticketNo: `RT-${new Date().getUTCFullYear()}-00091` })
  })

  it('clears the completion when it leaves Verification', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'completed', completedById: 'u-9', ticketNo: 'RT-2026-00003' }))
    await movePhase(ORG, 'job-1', 'u-1', { phase: 'repair' }).catch(() => undefined)
    expect(stageSet()).toMatchObject({ stage: 'fixing', completedAt: null, completedById: null, testResult: null })
  })

  it('refuses triage for a mechanical fault, and a move to where it already is', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'awaiting_assessment', queue: 'workshop' }))
    await expect(movePhase(ORG, 'job-1', 'u-1', { phase: 'triage' })).rejects.toBeInstanceOf(ConflictError)
    await expect(movePhase(ORG, 'job-1', 'u-1', { phase: 'assess' })).rejects.toBeInstanceOf(ConflictError)
  })
})

describe('completing and verifying', () => {
  it('classifies a workshop job before it is completed', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'fixing', ticketNo: 'RT-2026-00001' }))
    await expect(complete(ORG, 'job-1', 'u-1', { testResult: 'pass', fixNote: 'Pads replaced' }))
      .rejects.toBeInstanceOf(UnprocessableError)
  })

  it('a security investigation never gates the repair', async () => {
    // No securityInvestigation on the mock at all: if completing consulted
    // it, this would throw rather than complete.
    tx.repairReportItem.findFirst.mockResolvedValue(job({
      stage: 'fixing', ticketNo: 'RT-2026-00001', damageClass: 'suspected_malicious',
    }))
    const out = await complete(ORG, 'job-1', 'u-1', { testResult: 'pass', fixNote: 'Cable re-run and sealed' })
    expect(out.testFailed).toBe(false)
    expect(tx.repairReportItem.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ stage: 'completed', completedById: 'u-1' }),
    }))
  })

  it('records a failed test without completing', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'remote_fix', path: 'remote' }))
    const out = await complete(ORG, 'job-1', 'u-1', { testResult: 'fail', testNote: 'Still reads 0 L', fixNote: 'Recalibrated' })
    expect(out.testFailed).toBe(true)
    expect(tx.repairReportItem.updateMany).not.toHaveBeenCalled()
  })

  it('is verified by someone other than the person who completed it', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'completed', completedById: 'u-1' }))
    await expect(verify(ORG, 'job-1', 'u-1', { decision: 'accept' }, null)).rejects.toBeInstanceOf(ForbiddenError)
  })

  it('closes the job fixed on acceptance', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'completed', completedById: 'u-1' }))
    await verify(ORG, 'job-1', 'u-2', { decision: 'accept' }, null)
    expect(tx.repairReportItem.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ stage: 'fixed', verifiedById: 'u-2', resolvedById: 'u-1' }),
    }))
  })
})

describe('the Control Room and the Head of Security', () => {
  const perms = (slug: string) => new Set(ROLE_DEFINITIONS.find((r) => r.slug === slug)!.permissions)

  it('lets supervisor and fleet analyst flag and book', () => {
    for (const slug of ['supervisor', 'fleet_analyst']) {
      for (const p of ['repair:read', 'repair:flag', 'repair:book']) expect(perms(slug).has(p as never), `${slug} ${p}`).toBe(true)
    }
    for (const p of ['repair:read', 'repair:flag', 'repair:book']) {
      expect(perms('operator').has(p as never), `operator ${p}`).toBe(false)
    }
  })

  it('keeps assessing and verifying with the supervisor of the three', () => {
    expect(perms('supervisor').has('repair:assess' as never)).toBe(true)
    expect(perms('supervisor').has('repair:verify' as never)).toBe(true)
    for (const slug of ['fleet_analyst', 'operator']) {
      expect(perms(slug).has('repair:assess' as never), slug).toBe(false)
      expect(perms(slug).has('repair:verify' as never), slug).toBe(false)
    }
  })

  it('gives security cases to the Head of Security, not the Head of Section', () => {
    expect(perms('head_of_security').has('security_case:update' as never)).toBe(true)
    expect(perms('asst_head_of_security').has('security_case:read' as never)).toBe(true)
    expect(perms('asst_head_of_security').has('security_case:update' as never)).toBe(false)
    expect(perms('hos').has('security_case:read' as never)).toBe(false)
  })

  it('lets ControlTech technicians claim and source, and nothing more', () => {
    expect(perms('technician').has('repair:claim' as never)).toBe(true)
    expect(perms('technician').has('repair:parts_source' as never)).toBe(true)
    expect(perms('technician').has('repair:verify' as never)).toBe(false)
  })
})

describe('one road for every repair', () => {
  const spot = { vehicleIds: ['v-1'], suspectedFault: 'Probe reading flat', fixNote: 'Re-seated the probe connector' }

  it('lets a technician record an on-the-spot fix only when nothing came from stores', () => {
    expect(spotFixSchema.safeParse({ ...spot, storePartTaken: false }).success).toBe(true)
    const r = spotFixSchema.safeParse({ ...spot, storePartTaken: true })
    expect(r.success).toBe(false)
    expect(r.error?.issues[0]?.path).toEqual(['storePartTaken'])
  })

  it('takes old open jobs into the workflow where they stand', async () => {
    tx.workshopBooking.findMany.mockResolvedValue([])
    tx.securityInvestigation.findMany.mockResolvedValue([])
    tx.repairReportItem.findMany
      .mockResolvedValueOnce([
        job({ id: 'old-pending', stage: 'pending', outcome: 'audit', queue: null, path: null, faultCategory: 'fuel_probe', targetKind: 'probe' }),
        job({ id: 'old-fixing', stage: 'fixing', outcome: 'fixing', queue: null, path: null, faultCategory: null, targetKind: 'probe' }),
      ])
      .mockResolvedValue([])
    tx.$queryRaw.mockResolvedValue([{ n: 7n }])
    await workflowSweep(new Date('2026-10-21T08:00:00Z'))

    const writes = tx.repairReportItem.updateMany.mock.calls.map(([a]) => a as { where: { id: string }; data: Record<string, unknown> })
    const pending = writes.find((w) => w.where.id === 'old-pending')!
    expect(pending.data).toMatchObject({ queue: 'controltech', stage: 'forwarded' })
    expect(pending.data.ticketNo).toBeUndefined()
    const fixing = writes.find((w) => w.where.id === 'old-fixing')!
    expect(fixing.data).toMatchObject({ queue: 'controltech', path: 'physical', faultCategory: 'fuel_probe', ticketNo: `RT-${new Date().getUTCFullYear()}-00007` })
    expect(fixing.data.stage).toBeUndefined()
  })
})

describe('work log opens by stage', () => {
  const tech = (over: Record<string, unknown> = {}) => job({ assignedToId: 'tech-1', assignmentStatus: 'accepted', ticketNo: 'RT-1', damageClass: 'genuine', ...over })
  type Kind = 'diagnosis' | 'repair' | 'test' | 'note' | 'verification'
  // What an entry that finishes its stage carries.
  const NEEDS: Partial<Record<Kind, object>> = { diagnosis: { damageClass: 'genuine' }, test: { testResult: 'fail' }, verification: { verdict: 'accept' } }
  const log = (kind: Kind, userId = 'tech-1') => addWork(ORG, 'job-1', userId, { kind, text: 'done', ...NEEDS[kind] })

  it('opens diagnosis to the technician at triage and in the workshop, not repair or test', async () => {
    for (const stage of ['forwarded', 'in_workshop', 'field_inspection']) {
      tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage }))
      await expect(log('diagnosis')).resolves.toBeDefined()
      await expect(log('repair')).rejects.toBeInstanceOf(ConflictError)
      await expect(log('test')).rejects.toBeInstanceOf(ConflictError)
    }
  })

  it('opens repair and test together while fixing, not diagnosis', async () => {
    for (const stage of ['remote_fix', 'fixing']) {
      tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage }))
      await expect(log('repair')).resolves.toBeDefined()
      await expect(log('test')).resolves.toBeDefined()
      await expect(log('diagnosis')).rejects.toBeInstanceOf(ConflictError)
    }
  })

  it('opens repair but not test while waiting on parts', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'spare_outsourced' }))
    await expect(log('repair')).resolves.toBeDefined()
    await expect(log('test')).rejects.toBeInstanceOf(ConflictError)
  })

  it("refuses a technician's entry from anyone but the job's technician", async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'fixing' }))
    await expect(log('repair', 'supervisor-1')).rejects.toBeInstanceOf(ForbiddenError)
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'fixing', assignmentStatus: 'pending' }))
    await expect(log('repair')).rejects.toBeInstanceOf(ForbiddenError)
    tx.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'in_workshop', workshopTechnicianId: 'ws-1', ticketNo: 'RT-1' }))
    await expect(log('diagnosis', 'ws-1')).resolves.toBeDefined()
  })

  it('opens only verification once completed, to the Control Room', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'completed', completedById: 'tech-1' }))
    await expect(log('verification', 'supervisor-1')).resolves.toBeDefined()
    await expect(log('test')).rejects.toBeInstanceOf(ConflictError)
    await expect(log('note')).rejects.toBeInstanceOf(ConflictError)
  })

  it('opens nothing while flagged, awaiting assessment or booked', async () => {
    for (const stage of ['pending', 'awaiting_assessment', 'booked', 'towing']) {
      tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage }))
      for (const kind of ['diagnosis', 'repair', 'test', 'note', 'verification'] as const) {
        await expect(log(kind)).rejects.toBeInstanceOf(ConflictError)
      }
    }
    expect(tx.repairWorkEntry.create).not.toHaveBeenCalled()
  })
})

describe('the work moves the job on', () => {
  const tech = (over: Record<string, unknown> = {}) => job({ assignedToId: 'tech-1', assignmentStatus: 'accepted', ticketNo: 'RT-1', ...over })
  const movedTo = () => tx.repairReportItem.updateMany.mock.calls.map((c) => (c[0] as { data: { stage?: string } }).data.stage).filter(Boolean)
  const entries = () => tx.repairWorkEntry.create.mock.calls.map((c) => (c[0] as { data: { kind: string, text: string } }).data)

  it('a workshop diagnosis with its damage class starts the repair', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'in_workshop' }))
    await addWork(ORG, 'job-1', 'tech-1', { kind: 'diagnosis', text: 'Probe cable chafed', damageClass: 'genuine' })
    expect(movedTo()).toEqual(['fixing'])
    expect(entries()).toEqual([expect.objectContaining({ kind: 'diagnosis', text: 'Probe cable chafed' })])
  })

  it('asks a workshop diagnosis for the damage class', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'in_workshop' }))
    await expect(addWork(ORG, 'job-1', 'tech-1', { kind: 'diagnosis', text: 'x' })).rejects.toBeInstanceOf(UnprocessableError)
  })

  it('logs a triage diagnosis without moving the job: the path is still to decide', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'forwarded', queue: 'controltech' }))
    await addWork(ORG, 'job-1', 'tech-1', { kind: 'diagnosis', text: 'No data since 04:00' })
    expect(movedTo()).toEqual([])
  })

  it('a passed test completes the job, with the logged repair as its account', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'fixing', damageClass: 'genuine' }))
    await addWork(ORG, 'job-1', 'tech-1', { kind: 'test', text: 'Road test 3 km', testResult: 'pass' })
    expect(movedTo()).toEqual(['completed'])
    const data = (tx.repairReportItem.updateMany.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(data).toMatchObject({ fixNote: 'Replaced the probe', testNote: 'Road test 3 km', testResult: 'pass' })
  })

  it('a passed test needs the repair logged first', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'remote_fix' }))
    tx.repairWorkEntry.findMany.mockResolvedValue([])
    await expect(addWork(ORG, 'job-1', 'tech-1', { kind: 'test', text: 'x', testResult: 'pass' })).rejects.toBeInstanceOf(UnprocessableError)
  })

  it('a failed test is logged and the work goes on', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'fixing', damageClass: 'genuine' }))
    await addWork(ORG, 'job-1', 'tech-1', { kind: 'test', text: 'Still reads zero', testResult: 'fail' })
    expect(movedTo()).toEqual([])
    expect(entries()).toEqual([expect.objectContaining({ kind: 'test', text: 'Test failed: Still reads zero' })])
  })

  it('a verification verifies, and is logged', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'completed', completedById: 'tech-1' }))
    await addWork(ORG, 'job-1', 'sup-1', { kind: 'verification', text: 'Reads true on the map', verdict: 'accept' })
    expect(movedTo()).toEqual(['fixed'])
    expect(entries()).toEqual([expect.objectContaining({ kind: 'verification', text: 'Verified: Reads true on the map' })])
  })

  it('a rejected verification sends the job back to fixing', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'completed', completedById: 'tech-1' }))
    await addWork(ORG, 'job-1', 'sup-1', { kind: 'verification', text: 'Still drops out', verdict: 'reject' })
    expect(movedTo()).toEqual(['fixing'])
  })

  it('keeps the completer from verifying their own repair', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ stage: 'completed', completedById: 'sup-1' }))
    await expect(addWork(ORG, 'job-1', 'sup-1', { kind: 'verification', text: 'ok', verdict: 'accept' })).rejects.toBeInstanceOf(ForbiddenError)
    expect(tx.repairWorkEntry.create).not.toHaveBeenCalled()
  })
})

describe('one entry of each kind per stage, edited or deleted by its author', () => {
  const since = new Date('2026-10-27T05:00:00Z')
  const tech = (over: Record<string, unknown> = {}) =>
    job({ stage: 'fixing', assignedToId: 'tech-1', assignmentStatus: 'accepted', ticketNo: 'RT-1', damageClass: 'genuine', stageChangedAt: since, ...over })
  const entry = (over: Record<string, unknown> = {}) =>
    ({ id: 'e1', repairItemId: 'job-1', organisationId: ORG, byId: 'tech-1', kind: 'repair', text: 'Refitted', at: new Date('2026-10-27T05:17:00Z'), ...over })

  it('refuses a second entry of a kind already logged at this stage', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech())
    tx.repairWorkEntry.findFirst.mockResolvedValue({ id: 'e1' })
    await expect(addWork(ORG, 'job-1', 'tech-1', { kind: 'repair', text: 'again' })).rejects.toBeInstanceOf(ConflictError)
    expect(tx.repairWorkEntry.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ kind: 'repair', at: { gte: since } }),
    }))
  })

  it('edits an entry in place and leaves the job where it stands', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ fixNote: 'Refitted' }))
    tx.repairWorkEntry.findFirst.mockResolvedValue(entry())
    tx.repairWorkEntry.update.mockResolvedValue({})
    await editWork(ORG, 'job-1', 'e1', 'tech-1', { text: 'Refitted the probe', labourMinutes: 25 })
    expect(tx.repairWorkEntry.update).toHaveBeenCalledWith({ where: { id: 'e1' }, data: { text: 'Refitted the probe', labourMinutes: 25 } })
    const writes = tx.repairReportItem.update.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data)
    expect(writes).toContainEqual({ fixNote: 'Refitted the probe' })
    expect(writes.some((d) => 'stage' in d)).toBe(false)
  })

  it('edits an earlier stage’s entry too', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech({ diagnosis: 'Cable chafed' }))
    tx.repairWorkEntry.findFirst.mockResolvedValue(entry({ kind: 'diagnosis', text: 'Cable chafed', at: new Date('2026-10-27T04:00:00Z') }))
    tx.repairWorkEntry.update.mockResolvedValue({})
    await editWork(ORG, 'job-1', 'e1', 'tech-1', { text: 'Cable chafed at the tank entry' })
    const writes = tx.repairReportItem.update.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data)
    expect(writes).toContainEqual({ diagnosis: 'Cable chafed at the tank entry' })
  })

  it('lets only the author change an entry', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech())
    tx.repairWorkEntry.findFirst.mockResolvedValue(entry({ byId: 'someone-else' }))
    await expect(editWork(ORG, 'job-1', 'e1', 'tech-1', { text: 'x' })).rejects.toBeInstanceOf(ForbiddenError)
    await expect(deleteWork(ORG, 'job-1', 'e1', 'tech-1')).rejects.toBeInstanceOf(ForbiddenError)
  })

  it('deletes an entry of this stage, which opens its kind again', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech())
    tx.repairWorkEntry.findFirst.mockResolvedValue(entry())
    tx.repairWorkEntry.delete.mockResolvedValue({})
    await expect(deleteWork(ORG, 'job-1', 'e1', 'tech-1')).resolves.toEqual({ deleted: 'e1' })
    expect(tx.repairWorkEntry.delete).toHaveBeenCalledWith({ where: { id: 'e1' } })
  })

  it('keeps an earlier stage’s entry: edit, not delete', async () => {
    tx.repairReportItem.findFirst.mockResolvedValue(tech())
    tx.repairWorkEntry.findFirst.mockResolvedValue(entry({ kind: 'diagnosis', at: new Date('2026-10-27T05:20:00Z') }))

    await expect(deleteWork(ORG, 'job-1', 'e1', 'tech-1')).rejects.toBeInstanceOf(ConflictError)
    tx.repairWorkEntry.findFirst.mockResolvedValue(entry({ at: new Date('2026-10-27T04:00:00Z') }))
    await expect(deleteWork(ORG, 'job-1', 'e1', 'tech-1')).rejects.toBeInstanceOf(ConflictError)
    expect(tx.repairWorkEntry.delete).not.toHaveBeenCalled()
  })
})

describe("a technician's own jobs (2026-10-27)", () => {
  it('lists every job assigned to them or given to them in the workshop, open or closed, unscoped by unit', async () => {
    prismaMock.repairReportItem.findMany.mockResolvedValueOnce([
      { id: 'j2', stage: 'in_workshop', resolvedAt: null, assignedToId: 'u1' },
      { id: 'j1', stage: 'fixed', resolvedAt: new Date('2026-10-26T08:00:00Z'), workshopTechnicianId: 'u1' },
    ])
    const rows = await mine('org-1', 'u1')
    expect(rows.map((r) => r.id)).toEqual(['j2', 'j1'])
    const where = prismaMock.repairReportItem.findMany.mock.calls.at(-1)![0].where
    expect(where).toEqual({ organisationId: 'org-1', OR: [{ assignedToId: 'u1' }, { workshopTechnicianId: 'u1' }] })
  })
})

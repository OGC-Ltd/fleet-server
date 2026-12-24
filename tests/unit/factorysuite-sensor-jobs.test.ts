import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/sse.js', () => ({ emitDashboardRepairChanged: vi.fn() }))
vi.mock('../../src/modules/repairs/repairs.workflow.notify.js', () => ({ notifyWorkflow: vi.fn(async () => {}), COMPLETED_PUSH: {} }))
const enqueueMail = vi.hoisted(() => vi.fn(async () => ({ queued: true as const })))
vi.mock('../../src/lib/queues/outbound.js', () => ({ enqueueMail }))

import { prismaMock } from '../helpers/prisma.mock.js'
import {
  dayLabel, eatStamp, readable, sensorCheckLine, sensorJobSteps, stageAfter, syncSensorChecks, syncSensorJobs,
} from '../../src/modules/repairs/factorysuite-sensor-jobs.js'
import { isMailAllowed } from '../../src/lib/mailer/mailer.js'
import { isWorkshopEvent, sensorEventKind } from '../../src/modules/repairs/factorysuite-workshop.runner.js'
import type { RaiFactorySuiteSensorJobRow } from '../../src/providers/raifactorysuite/raifactorysuite.client.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

/** FT 01 as GET /sensor-jobs gave it on 2026-12-23. */
const ft01 = (over: Partial<RaiFactorySuiteSensorJobRow> = {}): RaiFactorySuiteSensorJobRow => ({
  id: 'ade41d16', factoryCode: 'MUFINDI PAPER MILLS', ticketNo: 'RT-2026-00992', cardNumber: 'SR-2026-0004',
  machine: 'FT-01', sensors: 'TRACKER', status: 'DONE', technician: 'Test Control Tech',
  acceptedAt: '2026-12-23T10:18:29.040049Z', place: null, visitDay: null, arrivedAt: null, releasedAt: null,
  diagnosis: 'Test', workDone: 'Test', readingBefore: '100', readingAfter: '90',
  doneAt: '2026-12-23T10:35:37.340499Z', parts: [], remarks: [], ...over,
})

const job = (over: Record<string, unknown> = {}) => ({
  id: 'item', organisationId: 'org', vehicleId: 'veh', stage: 'awaiting_assessment', stageHistory: [], resolvedAt: null,
  outcome: 'flagged', targetKind: 'unit', faultKind: null, faultCategory: 'tracker', faultCategories: ['tracker'],
  queue: 'controltech', path: 'physical', ticketNo: 'RT-2026-00992', assignedToId: 'qa', assignmentStatus: 'accepted',
  workshopTechnicianId: 'fs-tech', damageClass: null, completedById: null, stageChangedAt: null, diagnosis: null, fixNote: null,
  vehicle: { registrationPlate: 'MUFINDI - FT 01' }, ...over,
})

describe('sensorJobSteps', () => {
  it('FT 01: accepted, then done, with the diagnosis, work and readings', () => {
    const steps = sensorJobSteps(ft01())
    expect(steps.map((s) => s.trail)).toEqual([
      'Accepted in FactorySuite by Test Control Tech (SR-2026-0004)',
      'Repair done by Test Control Tech in FactorySuite (SR-2026-0004) · Diagnosis: Test · Work done: Test · Reading 100 → 90',
    ])
    expect(steps[1]!.stage).toBe('completed')
    expect(steps[1]!.at).toBe('2026-12-23T10:35:37.340499Z')
    expect(steps[1]!.log).toEqual({
      kind: 'repair',
      text: 'Done by Test Control Tech in FactorySuite (SR-2026-0004). Diagnosis: Test. Work done: Test. Reading 100 → 90. No parts.',
    })
  })

  it('a workshop visit: booked, arrived, released, then done', () => {
    const steps = sensorJobSteps(ft01({
      visitDay: '2026-12-24', place: 'Mufindi workshop', arrivedAt: '2026-12-24T06:00:00Z', releasedAt: '2026-12-24T12:00:00Z',
    }))
    expect(steps.map((s) => s.stage)).toEqual([null, 'booked', 'fixing', null, 'completed'])
    expect(steps[1]!.trail).toBe('Workshop day booked in FactorySuite: Thu 24 Dec at Mufindi workshop (SR-2026-0004)')
    expect(steps[2]!.trail).toBe('Arrived at the workshop (Mufindi workshop) (SR-2026-0004)')
    expect(steps[3]!.trail).toBe('Released from the workshop (SR-2026-0004)')
  })

  it('waiting and accepted only: no stage, nothing done', () => {
    const steps = sensorJobSteps(ft01({ status: 'ACCEPTED', doneAt: null, diagnosis: null, workDone: null, readingBefore: null, readingAfter: null }))
    expect(steps).toHaveLength(1)
    expect(steps[0]!.stage).toBeNull()
    expect(sensorJobSteps(ft01({ status: 'WAITING', technician: null, acceptedAt: null, doneAt: null }))).toEqual([])
  })

  it('parts and remarks become work-log lines, whatever their shape', () => {
    const steps = sensorJobSteps(ft01({
      parts: [{ name: 'Probe cable', quantity: 2 }, 'Fuse'],
      remarks: [{ text: 'Cable chewed', by: 'Test Control Tech' }, 'Retest tomorrow'],
    }))
    expect(steps.filter((s) => !s.trail).map((s) => s.log!.text)).toEqual([
      'Part (SR-2026-0004): Probe cable × 2',
      'Part (SR-2026-0004): Fuse',
      'FactorySuite remark (SR-2026-0004): Cable chewed (Test Control Tech)',
      'FactorySuite remark (SR-2026-0004): Retest tomorrow',
    ])
    // With parts, the done line does not say "No parts".
    expect(steps.find((s) => s.stage === 'completed')!.log!.text).not.toMatch(/No parts/)
  })

  it('a job FactorySuite has not numbered yet carries no card in its lines', () => {
    expect(sensorJobSteps(ft01({ cardNumber: null, status: 'ACCEPTED', doneAt: null }))[0]!.trail).toBe('Accepted in FactorySuite by Test Control Tech')
  })

  it('reads the same job to the same lines every time', () => {
    expect(sensorJobSteps(ft01())).toEqual(sensorJobSteps(ft01()))
  })
})

describe('stageAfter', () => {
  const steps = (...s: string[]) => s.map((stage) => ({ at: null, stage: stage as never, trail: stage, log: null }))
  it('moves forward to the furthest step, never back, never past completed', () => {
    expect(stageAfter('awaiting_assessment', steps('booked', 'fixing'))).toBe('fixing')
    expect(stageAfter('fixing', steps('booked'))).toBe('fixing')
    expect(stageAfter('awaiting_assessment', steps('completed'))).toBe('completed')
    expect(stageAfter('remote_fix', steps('completed'))).toBe('completed')
    for (const settled of ['completed', 'fixed', 'failed', 'void']) expect(stageAfter(settled, steps('fixing'))).toBe(settled)
  })
})

describe('eatStamp', () => {
  it('Kenyan time, day month hours:minutes', () => {
    expect(eatStamp('2026-12-23T10:35:37.340499Z')).toBe('23 Dec 13:35')
    expect(eatStamp('2026-12-31T22:10:00Z')).toBe('1 Jan 01:10')
    expect(eatStamp(null)).toBeNull()
    expect(eatStamp('soon')).toBeNull()
  })
})

describe('dayLabel', () => {
  it('a date as the trail writes it, anything else as given', () => {
    expect(dayLabel('2026-12-24')).toBe('Thu 24 Dec')
    expect(dayLabel('2026-12-24T00:00:00Z')).toBe('Thu 24 Dec')
    expect(dayLabel('tomorrow')).toBe('tomorrow')
  })
})

describe('isWorkshopEvent: the sensor job events FactorySuite sends', () => {
  it('sensorjob.updated and sensorcheck.updated ask for a pass', () => {
    for (const k of ['sensorjob.updated', 'sensorcheck.updated', 'sensor.job.updated', 'event.sensorcheck.updated']) expect(isWorkshopEvent(k)).toBe(true)
    expect(isWorkshopEvent('sensortechnician.updated')).toBe(false)
  })
})

describe('syncSensorJobs', () => {
  beforeEach(() => {
    enqueueMail.mockClear()
    p.user.findUnique.mockResolvedValue({ fullName: 'QA', email: 'qa@mufindi.example' })
    p.organisation.findUnique.mockResolvedValue({ name: 'Mufindi Paper Mills' })
    p.repairReportItem.findMany.mockResolvedValue([job()])
    p.repairReportItem.updateMany.mockResolvedValue({ count: 1 })
    p.repairReportItem.findFirst.mockResolvedValue(null)
    p.integrationEvent.findMany.mockResolvedValue([{ ticketNo: 'RT-2026-00992', repairItemId: 'item' }])
    p.repairWorkEntry.findMany.mockResolvedValue([])
    p.repairWorkEntry.create.mockResolvedValue({})
  })

  it('FT 01: the ticket moves to completed for the Control Room, with the trail and work log', async () => {
    const now = new Date('2026-12-23T14:00:00Z')
    const r = await syncSensorJobs([ft01()], { silent: true, now })
    expect(r).toMatchObject({ jobs: 1, matched: 1, moved: 1 })
    expect(p.repairReportItem.findMany.mock.calls[0][0].where).toEqual({ resolvedAt: null, OR: [{ ticketNo: { in: ['RT-2026-00992'] } }, { id: { in: ['item'] } }] })
    const { where, data } = p.repairReportItem.updateMany.mock.calls[0][0]
    expect(where).toEqual({ id: 'item', resolvedAt: null, stage: 'awaiting_assessment' })
    expect(data.stage).toBe('completed')
    expect(data.completedAt).toEqual(new Date('2026-12-23T10:35:37.340499Z'))
    expect(data).toMatchObject({ testResult: 'pass', testNote: 'Reading 100 → 90', fixNote: 'Test', diagnosis: 'Test', completedById: null })
    // Not closed here: the Control Room verifies.
    expect(data.resolvedAt).toBeUndefined()
    expect(data.verifiedAt).toBeUndefined()
    expect(data.stageHistory.map((e: { stage: string; byName: string }) => [e.stage, e.byName])).toEqual([
      ['awaiting_assessment', 'FactorySuite'], ['completed', 'FactorySuite'], ['completed', 'FactorySuite'],
    ])
    // The ticket now goes by FactorySuite's card number (operator, 2026-12-24).
    expect(data.ticketNo).toBe('SR-2026-0004')
    expect(data.stageHistory.at(-1).note).toBe("Ticket RT-2026-00992 now goes by FactorySuite's job card SR-2026-0004")
    expect(p.repairWorkEntry.create).toHaveBeenCalledTimes(1)
    expect(p.repairWorkEntry.create.mock.calls[0][0].data).toMatchObject({ kind: 'repair', byName: 'FactorySuite', byId: null, repairItemId: 'item' })
  })

  it('FT 01: emails the technician who accepted the job to confirm it, even on the first (silent) pass', async () => {
    await syncSensorJobs([ft01()], { silent: true })
    expect(p.user.findUnique.mock.calls[0][0].where).toEqual({ id: 'qa' })
    expect(enqueueMail).toHaveBeenCalledTimes(1)
    const [to, name, mail] = enqueueMail.mock.calls[0] as unknown as [string, string, { subject: string; text: string; category: string; html: string }]
    expect([to, name]).toEqual(['qa@mufindi.example', 'QA'])
    expect(mail.subject).toBe('MUFINDI - FT 01 · RT-2026-00992: done in FactorySuite, please confirm')
    expect(mail.category).toBe('sensor-job-done')
    expect(isMailAllowed(mail.category)).toBe(true)
    for (const line of [
      'Hello QA,', 'The job you accepted has been marked done in FactorySuite.', 'Unit: MUFINDI - FT 01',
      'Ticket: RT-2026-00992 · Job card SR-2026-0004', 'Done by: Test Control Tech, 23 Dec 13:35',
      'Diagnosis: Test', 'Work done: Test', 'Reading: 100 → 90', 'Please check the work and confirm it on the ticket.',
    ]) expect(mail.text).toContain(line)
    expect(mail.html).toContain('Done in FactorySuite, please confirm')
  })

  it('the email links to the site when it knows its address', async () => {
    const { sensorJobDoneEmail } = await import('../../src/lib/mailer/templates.js')
    const m = sensorJobDoneEmail({ technicianName: 'QA', orgName: 'Mufindi', plate: 'MUFINDI - FT 01', ticketNo: 'RT-2026-00992', link: 'https://logistics.example' })
    expect(m.text).toContain('Open the ticket: https://logistics.example')
    expect(m.html).toContain('Open the ticket')
    expect(sensorJobDoneEmail({ technicianName: 'QA', orgName: 'M', plate: 'P' }).text).not.toContain('Open the ticket')
  })

  it('no email for a step short of done, nor without an accepted technician or an address', async () => {
    await syncSensorJobs([ft01({ status: 'ACCEPTED', doneAt: null, visitDay: '2026-12-24' })], { silent: false })
    expect(enqueueMail).not.toHaveBeenCalled()
    p.repairReportItem.findMany.mockResolvedValue([job({ assignedToId: null, assignmentStatus: null })])
    await syncSensorJobs([ft01()], { silent: false })
    p.repairReportItem.findMany.mockResolvedValue([job()])
    p.user.findUnique.mockResolvedValue({ fullName: 'QA', email: null })
    await syncSensorJobs([ft01()], { silent: false })
    expect(enqueueMail).not.toHaveBeenCalled()
  })

  it('a rejected verification stays rejected: the done already on the trail does not move it back', async () => {
    const first = sensorJobSteps(ft01())
    p.repairReportItem.findMany.mockResolvedValue([job({
      stage: 'fixing', ticketNo: 'SR-2026-0004',
      stageHistory: first.filter((s) => s.trail).map((s) => ({ stage: 'completed', at: '', by: null, byName: 'FactorySuite', note: s.trail })),
    })])
    p.repairWorkEntry.findMany.mockResolvedValue(first.filter((s) => s.log).map((s) => ({ text: s.log!.text })))
    const r = await syncSensorJobs([ft01()], { silent: false })
    expect(r.moved).toBe(0)
    expect(p.repairReportItem.updateMany).not.toHaveBeenCalled()
    expect(enqueueMail).not.toHaveBeenCalled()
  })

  it('a second read of the same job writes nothing', async () => {
    const first = sensorJobSteps(ft01())
    p.repairReportItem.findMany.mockResolvedValue([job({
      stage: 'completed', ticketNo: 'SR-2026-0004',
      stageHistory: first.filter((s) => s.trail).map((s) => ({ stage: 'completed', at: '', by: null, byName: 'FactorySuite', note: s.trail })),
    })])
    p.repairWorkEntry.findMany.mockResolvedValue(first.filter((s) => s.log).map((s) => ({ text: s.log!.text })))
    const r = await syncSensorJobs([ft01()], { silent: true })
    expect(r.moved).toBe(0)
    expect(r.lines).toBe(0)
    expect(p.repairReportItem.updateMany).not.toHaveBeenCalled()
    expect(p.repairWorkEntry.create).not.toHaveBeenCalled()
  })

  it('a job with no ticket of ours, or a ticket already closed, is left alone', async () => {
    p.repairReportItem.findMany.mockResolvedValue([])
    const r = await syncSensorJobs([ft01({ ticketNo: null }), ft01({ ticketNo: 'RT-2026-00001' })], { silent: true })
    expect(r).toMatchObject({ jobs: 2, matched: 0, moved: 0 })
    expect(p.repairReportItem.findMany.mock.calls[0][0].where.OR[0].ticketNo).toEqual({ in: ['RT-2026-00001'] })
    expect(p.repairReportItem.updateMany).not.toHaveBeenCalled()
  })

  it('a renamed job is still found through the RT number its events carried', async () => {
    p.repairReportItem.findMany.mockResolvedValue([job({ ticketNo: 'SR-2026-0004' })])
    const r = await syncSensorJobs([ft01()], { silent: true })
    expect(r).toMatchObject({ matched: 1, moved: 1 })
    expect(p.repairReportItem.updateMany.mock.calls[0][0].data.ticketNo).toBeUndefined()
  })

  it('a card number another job already goes by is not taken', async () => {
    p.repairReportItem.findFirst.mockResolvedValue({ id: 'other' })
    await syncSensorJobs([ft01()], { silent: true })
    expect(p.repairReportItem.updateMany.mock.calls[0][0].data.ticketNo).toBeUndefined()
  })

  it('a move made meanwhile wins: no work-log lines on a lost race', async () => {
    p.repairReportItem.updateMany.mockResolvedValue({ count: 0 })
    const r = await syncSensorJobs([ft01()], { silent: true })
    expect(r.moved).toBe(0)
    expect(p.repairWorkEntry.create).not.toHaveBeenCalled()
  })

  it('a booked visit on an assessed ticket moves it to the Workshop phase only', async () => {
    await syncSensorJobs([ft01({ status: 'ACCEPTED', doneAt: null, visitDay: '2026-12-24' })], { silent: true })
    const { data } = p.repairReportItem.updateMany.mock.calls[0][0]
    expect(data.stage).toBe('booked')
    expect(data.completedAt).toBeUndefined()
  })
})

describe('listSensorJobs', () => {
  it('reads the { jobs: [...] } body and asks for the factory by name', async () => {
    const { RaiFactorySuiteClient } = await import('../../src/providers/raifactorysuite/raifactorysuite.client.js')
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ jobs: [ft01()] }) }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const rows = await new RaiFactorySuiteClient('https://fs.example/api/external/v1', 'key').listSensorJobs('MUFINDI PAPER MILLS')
      expect(rows.map((r) => r.ticketNo)).toEqual(['RT-2026-00992'])
      expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe('https://fs.example/api/external/v1/sensor-jobs?factoryCode=MUFINDI%20PAPER%20MILLS')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

/** sensorjob.updated's data, as FactorySuite described it on 2026-12-23 (their example, our ticket and card). */
const partNeeded = (over: Partial<RaiFactorySuiteSensorJobRow> = {}): RaiFactorySuiteSensorJobRow => ft01({
  stage: 'PART_NEEDED', status: 'OPEN', technician: 'Jane Doe', acceptedAt: '2026-12-23T08:00:00Z',
  place: 'WORKSHOP', visitDay: '2026-12-24', dateState: 'AGREED',
  diagnosis: 'Probe cable cut', workDone: null, readingBefore: null, readingAfter: null, doneAt: null,
  parts: [{ id: 'p1', approval: 'PENDING', part: 'Probe cable', quantity: 1, status: 'NEEDED',
    expectedOn: null, orderedAt: null, receivedAt: null, fittedAt: null }],
  remarks: [{ text: 'Cable chewed', by: 'Jane Doe', role: 'CONTROL_TECH', at: '2026-12-23T10:30:00Z' }],
  ...over,
})

describe('the card shows what FactorySuite reports', () => {
  it('readable: FactorySuite capitals made readable, anything else as written', () => {
    expect(readable('PART_NEEDED')).toBe('Part needed')
    expect(readable('CONTROL_TECH')).toBe('Control tech')
    expect(readable('WORKSHOP')).toBe('Workshop')
    expect(readable('Mufindi workshop')).toBe('Mufindi workshop')
    expect(readable('  ')).toBeNull()
    expect(readable(null)).toBeNull()
  })

  it('sensorjob.updated: its stage, the day with its state, the part with its status, the remark with its role and time', () => {
    const steps = sensorJobSteps(partNeeded())
    expect(steps.filter((s) => s.trail).map((s) => s.trail)).toEqual([
      'Accepted in FactorySuite by Jane Doe (SR-2026-0004)',
      'Workshop day in FactorySuite: Thu 24 Dec at Workshop (agreed) (SR-2026-0004)',
      'FactorySuite: Part needed (SR-2026-0004)',
    ])
    expect(steps.filter((s) => !s.trail).map((s) => [s.log!.text, s.at])).toEqual([
      ['Part (SR-2026-0004): Probe cable × 1 · Needed · Approval pending', null],
      ['FactorySuite remark (SR-2026-0004): Cable chewed (Jane Doe, Control tech)', '2026-12-23T10:30:00Z'],
    ])
    // The stage line moves nothing; the agreed day still books the ticket.
    expect(steps.find((s) => s.latest)!.stage).toBeNull()
    expect(steps[1]!.stage).toBe('booked')
  })

  it('each change of a part is its own line', () => {
    const line = (part: Record<string, unknown>) =>
      sensorJobSteps(partNeeded({ parts: [{ part: 'Probe cable', quantity: 1, ...part }] })).find((s) => s.log?.text.startsWith('Part'))!.log!.text
    expect(line({ status: 'ORDERED', approval: 'APPROVED', expectedOn: '2026-12-28' }))
      .toBe('Part (SR-2026-0004): Probe cable × 1 · Ordered · Approval approved · Expected Mon 28 Dec')
    expect(line({ status: 'FITTED', approval: 'APPROVED' })).toBe('Part (SR-2026-0004): Probe cable × 1 · Fitted · Approval approved')
  })

  it('a day without a state reads as before, so tickets already booked get no second line', () => {
    expect(sensorJobSteps(partNeeded({ dateState: null, place: 'Mufindi workshop' }))[1]!.trail)
      .toBe('Workshop day booked in FactorySuite: Thu 24 Dec at Mufindi workshop (SR-2026-0004)')
  })
})

describe('syncSensorJobs: FactorySuite stage lines', () => {
  beforeEach(() => {
    p.repairReportItem.updateMany.mockReset()
    p.repairReportItem.updateMany.mockResolvedValue({ count: 1 })
    p.repairWorkEntry.findMany.mockResolvedValue([])
    p.repairWorkEntry.create.mockReset()
    p.repairWorkEntry.create.mockResolvedValue({})
  })
  const onTrail = (...notes: string[]) => notes.map((note) => ({ stage: 'booked', at: '', by: null, byName: 'FactorySuite', note }))
  const written = () => (p.repairReportItem.updateMany.mock.calls.at(-1)?.[0].data.stageHistory ?? [])
    .map((e: { note: string }) => e.note).filter((n: string) => n.startsWith('FactorySuite: '))

  it('a new stage is written; the same stage read again is not', async () => {
    p.repairReportItem.findMany.mockResolvedValue([job({ stage: 'booked', stageHistory: onTrail(...sensorJobSteps(partNeeded()).filter((s) => s.trail && !s.latest).map((s) => s.trail!), 'FactorySuite: Waiting (SR-2026-0004)') })])
    await syncSensorJobs([partNeeded()], { silent: true })
    expect(written()).toEqual(['FactorySuite: Waiting (SR-2026-0004)', 'FactorySuite: Part needed (SR-2026-0004)'])

    p.repairReportItem.updateMany.mockClear()
    p.repairReportItem.findMany.mockResolvedValue([job({ stage: 'booked', ticketNo: 'SR-2026-0004', stageHistory: onTrail(...sensorJobSteps(partNeeded()).filter((s) => s.trail).map((s) => s.trail!)) })])
    await syncSensorJobs([partNeeded()], { silent: true })
    expect(p.repairReportItem.updateMany).not.toHaveBeenCalled()
  })

  it('back to a stage it was at before: shown again', async () => {
    const base = sensorJobSteps(partNeeded()).filter((s) => s.trail && !s.latest).map((s) => s.trail!)
    p.repairReportItem.findMany.mockResolvedValue([job({ stage: 'booked', stageHistory: onTrail(...base, 'FactorySuite: Part needed (SR-2026-0004)', 'FactorySuite: In repair (SR-2026-0004)') })])
    await syncSensorJobs([partNeeded()], { silent: true })
    expect(written().at(-1)).toBe('FactorySuite: Part needed (SR-2026-0004)')
    expect(written()).toHaveLength(3)
  })
})

describe('sensor checks', () => {
  const check = {
    id: 'c1', stage: 'CHECKED', factoryCode: 'MUFINDI PAPER MILLS', machine: 'FT-01', machineName: 'Fuel tanker',
    jobCardNumber: 'JC-0412', technicianId: 't1', technician: 'Jane Doe',
    requestedAt: '2026-12-23T11:00:00Z', checkedAt: '2026-12-23T13:20:00Z', checkedBy: 'Jane Doe',
    result: 'FAULT', note: 'Fuel sensor not reading',
  }
  const factories = { 'MUFINDI PAPER MILLS': 'KASULU' }

  it('the line: stage, result, who, the note', () => {
    expect(sensorCheckLine(check)).toBe('Sensor check in FactorySuite (JC-0412): Checked · Result: Fault · By Jane Doe · Fuel sensor not reading')
    expect(sensorCheckLine({ ...check, stage: 'REQUESTED', result: null, checkedAt: null, checkedBy: null, note: null }))
      .toBe('Sensor check in FactorySuite (JC-0412): Requested · Technician: Jane Doe')
    expect(sensorCheckLine({ machine: 'FT-01' })).toBeNull()
  })

  beforeEach(() => {
    p.organisation.findUnique.mockResolvedValue({ id: 'org' })
    p.vehicle.findMany.mockResolvedValue([{ id: 'veh', equipmentReference: 'ft-01 ' }, { id: 'other', equipmentReference: 'FT-02' }])
    p.repairReportItem.findFirst.mockResolvedValue(job({ stage: 'completed' }))
    p.repairReportItem.updateMany.mockReset()
    p.repairReportItem.updateMany.mockResolvedValue({ count: 1 })
  })

  it("goes on the machine's open ticket as a line, without moving it", async () => {
    const r = await syncSensorChecks([check], factories)
    expect(r).toEqual({ checks: 1, written: 1, noTicket: 0 })
    expect(p.organisation.findUnique.mock.calls.at(-1)[0].where).toEqual({ code: 'KASULU' })
    expect(p.repairReportItem.findFirst.mock.calls.at(-1)[0].where).toMatchObject({ vehicleId: { in: ['veh'] }, resolvedAt: null })
    const { data } = p.repairReportItem.updateMany.mock.calls[0][0]
    expect(data.stage).toBeUndefined()
    expect(data.stageHistory.at(-1)).toMatchObject({
      stage: 'completed', at: '2026-12-23T13:20:00Z', byName: 'FactorySuite',
      note: 'Sensor check in FactorySuite (JC-0412): Checked · Result: Fault · By Jane Doe · Fuel sensor not reading',
    })
  })

  it('already on the ticket, no open ticket, or a factory we do not serve: nothing written', async () => {
    p.repairReportItem.findFirst.mockResolvedValue(job({ stageHistory: [{ stage: 'booked', at: '', by: null, note: sensorCheckLine(check) }] }))
    expect((await syncSensorChecks([check], factories)).written).toBe(0)
    p.repairReportItem.findFirst.mockResolvedValue(null)
    expect(await syncSensorChecks([check], factories)).toEqual({ checks: 1, written: 0, noTicket: 1 })
    expect((await syncSensorChecks([{ ...check, factoryCode: 'ELSEWHERE' }], factories)).written).toBe(0)
    expect(p.repairReportItem.updateMany).not.toHaveBeenCalled()
  })
})

describe('sensorEventKind: whose body the card shows', () => {
  it('sensor jobs and checks, not the job card events', () => {
    expect(sensorEventKind('sensorjob.updated')).toBe('job')
    expect(sensorEventKind('event.sensor.job.updated')).toBe('job')
    expect(sensorEventKind('sensorcheck.updated')).toBe('check')
    for (const k of ['sensor.job.card.created', 'sensorjobcard.updated', 'jobcard.updated']) expect(sensorEventKind(k)).toBeNull()
  })
})

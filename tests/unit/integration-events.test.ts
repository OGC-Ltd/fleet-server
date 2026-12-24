import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/sse.js', () => ({ emitDashboardRepairChanged: vi.fn() }))
vi.mock('../../src/modules/repairs/factorysuite-workshop.runner.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/repairs/factorysuite-workshop.runner.js')>()
  return { ...real, requestWorkshopSync: vi.fn() }
})

import { prismaMock } from '../helpers/prisma.mock.js'
import {
  isOurTicket, isSensorJob, linkTicketOf, publishProbeAccepted, publishProbeAssessed, publishProbeVerified, technicianOf,
  PROBE_ACCEPTED, PROBE_ASSESSED, PROBE_VERIFIED,
} from '../../src/modules/integration-events/integration-events.js'
import { backoffMs, pushDue, sign } from '../../src/modules/integration-events/integration-events.push.js'
import { handleAck, isAckEvent, parseAck, shortCard } from '../../src/modules/integration-events/integration-events.ack.js'
import { isWorkshopEvent, requestWorkshopSync } from '../../src/modules/repairs/factorysuite-workshop.runner.js'
import { linkFor } from '../../src/modules/repairs/factorysuite-workshop.sync.js'
import { emitDashboardRepairChanged } from '../../src/lib/sse.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

const ct = { queue: 'controltech', targetKind: 'unit', faultCategory: null, faultCategories: [] as string[] }

describe('isSensorJob', () => {
  it('a ControlTech job with a fuel probe, sensor, tracker or GPS fault', () => {
    expect(isSensorJob({ ...ct, faultCategories: ['gps', 'fuel_probe'] })).toBe(true)
    expect(isSensorJob({ ...ct, faultCategories: ['tracker', 'gps'] })).toBe(true)
    expect(isSensorJob({ ...ct, faultCategory: 'gps' })).toBe(true)
    expect(isSensorJob({ ...ct, faultCategory: 'sensor' })).toBe(true)
    expect(isSensorJob({ ...ct, targetKind: 'probe', faultCategory: 'fuel_probe' })).toBe(true)
  })
  it('not an ignition or mechanical job, nor anything in the workshop queue', () => {
    expect(isSensorJob({ ...ct, faultCategories: ['ignition'] })).toBe(false)
    expect(isSensorJob({ ...ct, faultCategories: ['engine'] })).toBe(false)
    expect(isSensorJob({ ...ct, queue: 'workshop', faultCategory: 'fuel_probe' })).toBe(false)
  })
})

describe('signing and backoff', () => {
  it('signs the exact body as sha256=<hex HMAC>', () => {
    const body = '{"a":1}'
    expect(sign(body, 's3cret')).toBe(`sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`)
  })
  it('backs off 30 s doubling, capped at an hour', () => {
    expect(backoffMs(1)).toBe(30_000)
    expect(backoffMs(2)).toBe(60_000)
    expect(backoffMs(4)).toBe(240_000)
    expect(backoffMs(20)).toBe(3_600_000)
  })
})

describe('publishProbeAccepted', () => {
  const job = { organisationId: 'org', ticketNo: 'RT-2026-00123', ...ct, faultCategories: ['fuel_probe'], assignedToId: 'tech1' }
  const full = {
    id: 'item', organisationId: 'org', ticketNo: 'RT-2026-00123', ticketIssuedAt: new Date('2026-12-17T08:00:00Z'), stage: 'forwarded',
    targetKind: 'unit', queue: 'controltech', faultCategory: 'fuel_probe', faultCategories: ['fuel_probe'],
    suspectedFault: 'Probe reads zero', problemNote: null, createdAt: new Date('2026-12-17T07:00:00Z'), forwardedAt: null,
    assignedAt: new Date('2026-12-17T09:00:00Z'),
    organisation: { id: 'org', code: 'KASULU', name: 'Kasulu' },
    report: { reportedAt: new Date('2026-12-17T07:00:00Z'), reportedBy: { id: 'op', fullName: 'Operator' } },
    assignedTo: { id: 'tech1', fullName: 'Tech One', email: 't@x', phone: null, employeeId: null },
    faultEpisode: null,
    vehicle: {
      id: 'veh', name: 'MTR-14', registrationPlate: 'KDA 001A', externalId: 'wialon:1', vehicleType: 'TRACTOR', model: null,
      tankCapacityLitres: 300, machineId: 'm1', equipmentReference: 'MTR-14', machineName: 'Tractor 14',
    },
  }

  beforeEach(() => {
    p.repairReportItem.findUnique.mockImplementation(async (a: { select: Record<string, unknown> }) => ('vehicle' in a.select ? full : job))
    p.vehicleSensor.findMany.mockResolvedValue([{ externalId: '7', name: 'Fuel', type: 'fuel level', parameter: 'io_270', calibrationPoints: 12, calibratedMax: 300 }])
    p.vehicleDailyStat.aggregate.mockResolvedValue({ _max: { lastLevelAt: new Date('2026-12-16T22:00:00Z') } })
    p.sensorFaultEpisode.findMany.mockResolvedValue([])
    p.integrationEvent.findFirst.mockResolvedValue(null)
    p.integrationEvent.create.mockResolvedValue({ id: 'e', seq: 1n })
  })

  it('records the event with the ticket, unit, sensor and technician', async () => {
    const id = await publishProbeAccepted('item')
    expect(id).toBeTruthy()
    const data = p.integrationEvent.create.mock.calls[0][0].data
    expect(data).toMatchObject({ id, organisationId: 'org', type: PROBE_ACCEPTED, repairItemId: 'item', ticketNo: 'RT-2026-00123' })
    expect(data.payload).toMatchObject({
      eventId: id, event: 'event.probe.accepted',
      ticket: { number: 'RT-2026-00123', faultCategories: ['fuel_probe'], suspectedFault: 'Probe reads zero' },
      vehicle: { plate: 'KDA 001A', machine: { reference: 'MTR-14' } },
      sensor: { sensors: [{ type: 'fuel level', parameter: 'io_270' }] },
      technician: { id: 'tech1', name: 'Tech One', acceptedAt: '2026-12-17T09:00:00.000Z' },
    })
  })

  it('owes a delivery to every subscription that wants it', async () => {
    p.eventSubscription.findMany.mockResolvedValue([{ id: 'sub1' }, { id: 'sub2' }])
    const id = await publishProbeAccepted('item')
    expect(p.eventDelivery.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ eventId: id, subscriptionId: 'sub1', nextAttemptAt: expect.any(Date) }),
      expect.objectContaining({ eventId: id, subscriptionId: 'sub2' }),
    ])
    const [types, scope] = p.eventSubscription.findMany.mock.calls[0][0].where.AND
    expect(types.OR).toEqual([{ events: { has: 'event.probe.accepted' } }, { events: { has: '*' } }])
    // FactorySuite's own, or a developer approved for this organisation.
    expect(scope.OR).toEqual([{ developerId: null }, { developer: { status: 'approved', organisationIds: { has: 'org' } } }])
  })

  it('records the event even with no subscriber (pull feed only)', async () => {
    expect(await publishProbeAccepted('item')).toBeTruthy()
    expect(p.eventDelivery.createMany).not.toHaveBeenCalled()
  })

  it('is not published twice for the same technician', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ payload: { technician: { id: 'tech1' } } })
    expect(await publishProbeAccepted('item')).toBeNull()
    expect(p.integrationEvent.create).not.toHaveBeenCalled()
  })

  it('is published again when another technician accepts', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ payload: { technician: { id: 'someone-else' } } })
    expect(await publishProbeAccepted('item')).toBeTruthy()
  })

  it('is published for a tracker job', async () => {
    const cats = { faultCategory: 'tracker', faultCategories: ['tracker', 'gps'] }
    p.repairReportItem.findUnique.mockImplementation(async (a: { select: Record<string, unknown> }) => ('vehicle' in a.select ? { ...full, ...cats } : { ...job, ...cats }))
    expect(await publishProbeAccepted('item')).toBeTruthy()
    expect(p.integrationEvent.create.mock.calls[0][0].data.payload.ticket.faultCategories).toEqual(['tracker', 'gps'])
  })

  it('says nothing for a job that is not about a sensor', async () => {
    p.repairReportItem.findUnique.mockResolvedValue({ ...job, faultCategories: ['ignition'] })
    expect(await publishProbeAccepted('item')).toBeNull()
  })

  it('never throws: a failed write is logged, the accept stands', async () => {
    p.integrationEvent.create.mockRejectedValue(new Error('db down'))
    await expect(publishProbeAccepted('item')).resolves.toBeNull()
  })

  it('the assessment follows an accepted event, with the path and who decided', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ id: 'acc' })
    p.user.findUnique.mockResolvedValue({ id: 'tech1', fullName: 'Tech One' })
    const id = await publishProbeAssessed('item', { path: 'physical', note: 'Probe head cracked', by: 'tech1' })
    expect(id).toBeTruthy()
    const data = p.integrationEvent.create.mock.calls[0][0].data
    expect(data).toMatchObject({ type: PROBE_ASSESSED, repairItemId: 'item', ticketNo: 'RT-2026-00123' })
    expect(data.payload).toMatchObject({
      event: 'event.probe.assessed', ticket: { number: 'RT-2026-00123' }, vehicle: { plate: 'KDA 001A' },
      assessment: { path: 'physical', note: 'Probe head cracked', decidedBy: { id: 'tech1', name: 'Tech One' } },
    })
  })

  it('the verification says passed or failed', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ id: 'acc' })
    p.user.findUnique.mockResolvedValue({ id: 'cr', fullName: 'Control Room' })
    await publishProbeVerified('item', { passed: false, note: 'Still reads zero', by: 'cr' })
    const data = p.integrationEvent.create.mock.calls[0][0].data
    expect(data.type).toBe(PROBE_VERIFIED)
    expect(data.payload).toMatchObject({ event: 'event.probe.verified', verification: { result: 'failed', note: 'Still reads zero', verifiedBy: { name: 'Control Room' } } })
  })

  it('no follow-up for a ticket FactorySuite was never told about', async () => {
    p.integrationEvent.findFirst.mockResolvedValue(null)
    expect(await publishProbeAssessed('item', { path: 'remote', by: 'tech1' })).toBeNull()
    expect(await publishProbeVerified('item', { passed: true, by: 'cr' })).toBeNull()
    expect(p.integrationEvent.create).not.toHaveBeenCalled()
  })

  it('technicianOf reads an earlier payload', () => {
    expect(technicianOf({ technician: { id: 'a' } })).toBe('a')
    expect(technicianOf(null)).toBeNull()
  })
})

describe('pushDue', () => {
  const realFetch = globalThis.fetch
  const sub = { id: 'sub1', url: 'https://fs.example/events', secret: 'whsec_x', active: true, deletedAt: null, developer: null }
  const row = {
    id: 'd1', attempts: 0, createdAt: new Date(), nextAttemptAt: new Date(0),
    event: { id: 'ev1', type: PROBE_ACCEPTED, payload: { eventId: 'ev1' } }, subscription: sub,
  }
  beforeEach(() => {
    p.eventDelivery.findMany.mockResolvedValue([row])
    p.eventDelivery.updateMany.mockResolvedValue({ count: 1 })
    p.eventDelivery.update.mockResolvedValue({})
    p.deliveryAttempt.create.mockResolvedValue({})
  })
  afterEach(() => { globalThis.fetch = realFetch })

  it("posts to the subscription's URL, signed with its secret, and marks it delivered", async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    expect(await pushDue()).toEqual({ sent: 1, retry: 0, gaveUp: 0 })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://fs.example/events')
    const h = init.headers as Record<string, string>
    expect(h['x-event-id']).toBe('ev1')
    expect(h['x-subscription-id']).toBe('sub1')
    expect(h['x-signature']).toBe(sign(init.body as string, 'whsec_x'))
    expect(init.redirect).toBe('manual')
    expect(p.eventDelivery.update.mock.calls[0][0].data).toMatchObject({ nextAttemptAt: null, status: 200, attempts: 1 })
  })

  it('schedules a retry on a refusal', async () => {
    globalThis.fetch = vi.fn(async () => new Response('busy', { status: 503 })) as unknown as typeof fetch
    expect(await pushDue()).toEqual({ sent: 0, retry: 1, gaveUp: 0 })
    const data = p.eventDelivery.update.mock.calls[0][0].data
    expect(data.status).toBe(503)
    expect(data.nextAttemptAt).toBeInstanceOf(Date)
  })

  it('gives up after three days; the pull feed still has it', async () => {
    p.eventDelivery.findMany.mockResolvedValue([{ ...row, createdAt: new Date(Date.now() - 4 * 86_400_000) }])
    globalThis.fetch = vi.fn(async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
    expect(await pushDue()).toEqual({ sent: 0, retry: 0, gaveUp: 1 })
    expect(p.eventDelivery.update.mock.calls[0][0].data.nextAttemptAt).toBeNull()
  })

  it('skips a row another sender has just claimed', async () => {
    p.eventDelivery.updateMany.mockResolvedValue({ count: 0 })
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    expect(await pushDue()).toEqual({ sent: 0, retry: 0, gaveUp: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends nothing to a subscription paused since the event', async () => {
    p.eventDelivery.findMany.mockResolvedValue([{ ...row, subscription: { ...sub, active: false } }])
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    await pushDue()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(p.eventDelivery.update.mock.calls[0][0].data.nextAttemptAt).toBeNull()
  })
})

describe('the acknowledgement', () => {
  const stored = { id: 'ev1', organisationId: 'org', repairItemId: 'item', ticketNo: 'RT-2026-00123', ackedAt: null, ackCardNumber: null }
  beforeEach(() => {
    p.integrationEvent.findFirst.mockResolvedValue(stored)
    p.repairReportItem.findUnique.mockResolvedValue({ stage: 'forwarded', stageHistory: [] })
  })

  it('is known by name', () => {
    expect(isAckEvent('event.probe.acknowledged')).toBe(true)
    expect(isAckEvent('jobcard.opened')).toBe(false)
  })

  it('reads the field spellings FactorySuite may use', () => {
    expect(parseAck({ eventId: 'e', ticketNumber: 'RT-1', jobCardNumber: 'MUF-JC-2026-0412' }))
      .toEqual({ eventId: 'e', ticketNo: 'RT-1', cardNumber: 'MUF-JC-2026-0412' })
    expect(parseAck({ event_id: 'e', ticket: { number: 'RT-2' }, cardNumber: 'JC-1' }))
      .toEqual({ eventId: 'e', ticketNo: 'RT-2', cardNumber: 'JC-1' })
    expect(shortCard('MUFINDI PAPER MILLS-JC-2026-0412')).toBe('JC-2026-0412')
  })

  it('the accepted event is acknowledged as received: no card, no sync', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ ...stored, type: 'event.probe.accepted' })
    expect(await handleAck({ eventId: 'ev1' })).toBe('acknowledged')
    expect(p.integrationEvent.update.mock.calls[0][0].data.ackCardNumber).toBeUndefined()
    const history = p.repairReportItem.update.mock.calls[0][0].data.stageHistory
    expect(history.at(-1)).toMatchObject({ note: 'FactorySuite acknowledged the accepted job' })
    expect(requestWorkshopSync).not.toHaveBeenCalled()
  })

  it('records the card, notes it on the ticket, and reads the feed now', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ ...stored, type: 'event.probe.assessed' })
    expect(await handleAck({ eventId: 'ev1', jobCardNumber: 'MUF-JC-2026-0412' })).toBe('acknowledged')
    expect(p.integrationEvent.update.mock.calls[0][0].data).toMatchObject({ ackCardNumber: 'MUF-JC-2026-0412' })
    const history = p.repairReportItem.update.mock.calls[0][0].data.stageHistory
    expect(history.at(-1)).toMatchObject({ stage: 'forwarded', byName: 'FactorySuite', note: 'FactorySuite acknowledged the assessment and opened job card JC-2026-0412' })
    expect(requestWorkshopSync).toHaveBeenCalled()
    expect(emitDashboardRepairChanged).toHaveBeenCalledWith('org')
  })

  it('the job then goes by the card\'s number, unless another job already does (operator, 2026-12-24)', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ ...stored, type: 'event.probe.accepted' })
    p.repairReportItem.findUnique.mockResolvedValue({ stage: 'awaiting_assessment', stageHistory: [], ticketNo: 'RT-2026-00939' })
    p.repairReportItem.findFirst.mockResolvedValue(null)
    expect(await handleAck({ eventId: 'ev1', jobCardNumber: 'SR-2026-0003' }, new Date(), { orgIds: ['org'], by: 'Offgrid' })).toBe('acknowledged')
    const data = p.repairReportItem.update.mock.calls[0][0].data
    expect(data.ticketNo).toBe('SR-2026-0003')
    expect(data.stageHistory.at(-1).note).toBe('Offgrid acknowledged the accepted job and opened job card SR-2026-0003: the ticket now goes by SR-2026-0003')

    p.repairReportItem.update.mockClear()
    p.integrationEvent.findFirst.mockResolvedValue({ ...stored, type: 'event.probe.accepted' })
    p.repairReportItem.findFirst.mockResolvedValue({ id: 'other' })
    await handleAck({ eventId: 'ev1', jobCardNumber: 'SR-2026-0003' })
    expect(p.repairReportItem.update.mock.calls[0][0].data.ticketNo).toBeUndefined()
  })

  it('finds the event by our ticket when no eventId comes', async () => {
    expect(await handleAck({ ticketNumber: 'RT-2026-00123' })).toBe('acknowledged')
    expect(p.integrationEvent.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { ticketNo: 'RT-2026-00123' } }))
  })

  it('a repeat with nothing new changes nothing', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ ...stored, ackedAt: new Date(), ackCardNumber: 'JC-1' })
    expect(await handleAck({ eventId: 'ev1', jobCardNumber: 'JC-1' })).toBe('repeat')
    expect(p.integrationEvent.update).not.toHaveBeenCalled()
  })

  it('an event we do not hold is reported, not failed', async () => {
    p.integrationEvent.findFirst.mockResolvedValue(null)
    expect(await handleAck({ eventId: 'nope' })).toBe('unknown')
  })
})

describe('sensor job cards', () => {
  const link = { orgId: 'org', repairItemId: 'item', vehicleId: 'veh' }
  const ctx = { links: { byCard: new Map([['JC-2026-0412', link]]), byTicket: new Map([['RT-2026-00123', link]]) } }
  const card = (over: Record<string, unknown>) => ({ id: 'c', factoryCode: 'X', cardNumber: 'MUF-JC-2026-0999', machine: 'M', status: 'IN_PROGRESS', ...over })

  it('links the card the acknowledgement named', () => {
    expect(linkFor(ctx, card({ cardNumber: 'MUFINDI PAPER MILLS-JC-2026-0412' }) as never)).toBe(link)
  })
  it('links a card that quotes our ticket', () => {
    expect(linkFor(ctx, card({ reportedFault: 'Fuel probe per RT-2026-00123' }) as never)).toBe(link)
  })
  it('leaves any other card to the workshop rules', () => {
    expect(linkFor(ctx, card({ reportedFault: 'Puncture' }) as never)).toBeNull()
  })
  it('the sensor job card event names wake the workshop sync', () => {
    for (const k of ['event.sensor.job.card', 'sensor.job.card.updated', 'sensorjobcard.released', 'jobcard.opened']) {
      expect(isWorkshopEvent(k)).toBe(true)
    }
    expect(isWorkshopEvent('event.probe.acknowledged')).toBe(false)
  })
})

describe('linkTicketOf: FactorySuite keeps hearing our RT number', () => {
  it('our number as it is; a card number gives way to the RT number the first event carried', async () => {
    expect(isOurTicket('RT-2026-00939')).toBe(true)
    expect(isOurTicket('SR-2026-0003')).toBe(false)
    p.integrationEvent.findFirst.mockReset()
    expect(await linkTicketOf('item', 'RT-2026-00939')).toBe('RT-2026-00939')
    expect(p.integrationEvent.findFirst).not.toHaveBeenCalled()
    p.integrationEvent.findFirst.mockResolvedValue({ ticketNo: 'RT-2026-00939' })
    expect(await linkTicketOf('item', 'SR-2026-0003')).toBe('RT-2026-00939')
    p.integrationEvent.findFirst.mockResolvedValue(null)
    expect(await linkTicketOf('item', 'JC-2026-1353')).toBe('JC-2026-1353')
    expect(await linkTicketOf('item', null)).toBeNull()
  })
})

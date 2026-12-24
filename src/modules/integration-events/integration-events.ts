/**
 * Events we publish to partners: FactorySuite first.
 *
 *   operator flags ──▶ ControlTech technician accepts (claim)
 *        └─▶ event.probe.accepted   FactorySuite acknowledges receipt only
 *   technician decides remote or physical (decidePath)
 *        └─▶ event.probe.assessed   FactorySuite opens its job card and
 *            acknowledges with { eventId, jobCardNumber }: the card is linked
 *            to our ticket (integration-events.ack)
 *   FactorySuite jobcard.* ──▶ the workshop sync moves the linked ticket
 *        (repairs/factorysuite-workshop.sync), released ─▶ completed
 *   a technician is assigned (assessment, or Assign a technician)
 *        └─▶ event.probe.technician_assigned   technician.email is the person
 *            FactorySuite's job card goes to
 *   Control Room verifies (verify)
 *        └─▶ event.probe.verified   passed (fixed) or failed (back to fixing)
 *
 * The assessed and verified events follow an accepted one: only a ticket
 * FactorySuite was told about is followed up.
 *
 * Every event is a row in integration_events (an outbox) BEFORE anything is
 * sent, so a FactorySuite outage loses nothing: the push loop retries, and the
 * pull feed serves whatever is recorded. The payload is frozen at the moment of
 * the event, so a later edit to the job never rewrites what was published.
 * See docs/factorysuite-probe-events.md for the contract.
 */

import { Prisma } from '../../../generated/prisma/client.js'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { PROBE_ACCEPTED, PROBE_ASSESSED, PROBE_TECHNICIAN_ASSIGNED, PROBE_VERIFIED } from './event-types.js'
import { subscribersOf } from './subscriptions.js'

export { PROBE_ACCEPTED, PROBE_ASSESSED, PROBE_TECHNICIAN_ASSIGNED, PROBE_VERIFIED, EVENT_TYPES } from './event-types.js'
export const CONTRACT_VERSION = 1

/** Categories whose acceptance FactorySuite is told about: the probe, other
 * sensors, and the tracker itself (a tracker or GPS fault is fixed at the unit
 * like a probe). Ignition and mechanical faults are not. */
const SENSOR_CATEGORIES = ['fuel_probe', 'sensor', 'tracker', 'gps'] as const

export interface ProbeJob {
  targetKind: string
  queue: string | null
  faultCategory: string | null
  faultCategories: string[]
}

/** A ControlTech job about a sensor: a fuel probe, another sensor, the tracker or GPS. */
export function isSensorJob(job: ProbeJob): boolean {
  if (job.queue !== 'controltech') return false
  if (job.targetKind === 'probe') return true
  const cats = new Set([...(job.faultCategories ?? []), ...(job.faultCategory ? [job.faultCategory] : [])])
  return SENSOR_CATEGORIES.some((c) => cats.has(c))
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

/** One of our ticket numbers: RT-2026-00123. */
export const isOurTicket = (t: string | null | undefined) => !!t && /^RT-\d{4}-\d{5}$/.test(t.trim())

/**
 * The ticket number FactorySuite knows the job by. Once FactorySuite opens a
 * job card for one of our tickets, the job goes by the card's number
 * (operator, 2026-12-24: "the ticket number changed to that of the job created
 * in factorysuite"), but FactorySuite links its cards and our events by OUR
 * number, so every event keeps sending the RT number the first one carried.
 */
export async function linkTicketOf(itemId: string, current: string | null): Promise<string | null> {
  if (!current || isOurTicket(current)) return current
  const first = await prisma.integrationEvent.findFirst({
    where: { repairItemId: itemId, ticketNo: { startsWith: 'RT-' } }, orderBy: { seq: 'asc' }, select: { ticketNo: true },
  })
  return first?.ticketNo ?? current
}

/**
 * Everything FactorySuite needs about the accepted job: our ticket, the unit
 * (with FactorySuite's own machine reference where we hold it), the sensor as
 * Wialon describes it, the open sensor faults on the unit, and the technician.
 */
export async function buildProbeAccepted(itemId: string, eventId: string, at: Date, type: string = PROBE_ACCEPTED) {
  const job = await prisma.repairReportItem.findUnique({
    where: { id: itemId },
    select: {
      id: true, organisationId: true, ticketNo: true, ticketIssuedAt: true, stage: true,
      targetKind: true, queue: true, faultCategory: true, faultCategories: true,
      suspectedFault: true, problemNote: true, createdAt: true, forwardedAt: true, assignedAt: true,
      organisation: { select: { id: true, code: true, name: true } },
      report: { select: { reportedAt: true, reportedBy: { select: { id: true, fullName: true } } } },
      assignedTo: { select: { id: true, fullName: true, email: true, phone: true, employeeId: true } },
      workshopTechnicianId: true, workshopTechnicianName: true, workshopTechnicianEmail: true, workshopTechnicianFsId: true,
      workshopTechnician: { select: { id: true, fullName: true, email: true, phone: true, employeeId: true } },
      faultEpisode: { select: { id: true, kind: true, severity: true, startedAt: true, lastSeenAt: true, detail: true, lastPlace: true } },
      vehicle: {
        select: {
          id: true, name: true, registrationPlate: true, externalId: true, vehicleType: true, model: true,
          tankCapacityLitres: true, machineId: true, equipmentReference: true, machineName: true,
        },
      },
    },
  })
  if (!job) return null
  const vehicleId = job.vehicle.id
  const [sensors, lastLevel, openFaults] = await Promise.all([
    prisma.vehicleSensor.findMany({
      where: { vehicleId },
      select: { externalId: true, name: true, type: true, parameter: true, calibrationPoints: true, calibratedMax: true },
      orderBy: [{ type: 'asc' }, { calibrationPoints: 'desc' }],
    }),
    prisma.vehicleDailyStat.aggregate({ where: { vehicleId }, _max: { lastLevelAt: true } }),
    prisma.sensorFaultEpisode.findMany({
      where: { vehicleId, recoveredAt: null },
      select: { id: true, kind: true, severity: true, startedAt: true, lastSeenAt: true, detail: true },
      orderBy: { startedAt: 'desc' },
      take: 20,
    }),
  ])
  const v = job.vehicle
  const ticketNo = await linkTicketOf(job.id, job.ticketNo)
  return {
    version: CONTRACT_VERSION,
    eventId,
    event: type,
    occurredAt: at.toISOString(),
    organisation: job.organisation,
    ticket: {
      number: ticketNo,
      issuedAt: iso(job.ticketIssuedAt),
      jobId: job.id,
      stage: job.stage,
      faultCategories: job.faultCategories.length ? job.faultCategories : job.faultCategory ? [job.faultCategory] : [],
      suspectedFault: job.suspectedFault ?? job.problemNote,
      flaggedAt: iso(job.report.reportedAt ?? job.createdAt),
      flaggedBy: job.report.reportedBy ? { id: job.report.reportedBy.id, name: job.report.reportedBy.fullName } : null,
      forwardedAt: iso(job.forwardedAt),
    },
    vehicle: {
      id: v.id,
      plate: v.registrationPlate,
      name: v.name,
      type: v.vehicleType,
      model: v.model,
      trackerUnitId: v.externalId,
      tankCapacityLitres: v.tankCapacityLitres,
      // FactorySuite's own register, where the unit is on it (Mufindi today).
      machine: v.machineId || v.equipmentReference
        ? { id: v.machineId, reference: v.equipmentReference, name: v.machineName }
        : null,
    },
    sensor: {
      // The fuel-level sensor first; every other sensor Wialon lists after it.
      sensors: sensors.map((s) => ({
        id: s.externalId, name: s.name, type: s.type, parameter: s.parameter,
        calibrationPoints: s.calibrationPoints, calibratedMaxLitres: s.calibratedMax,
      })),
      lastFuelLevelAt: iso(lastLevel._max.lastLevelAt),
      fault: job.faultEpisode
        ? { ...job.faultEpisode, startedAt: iso(job.faultEpisode.startedAt), lastSeenAt: iso(job.faultEpisode.lastSeenAt) }
        : null,
      openFaults: openFaults.map((f) => ({ ...f, startedAt: iso(f.startedAt), lastSeenAt: iso(f.lastSeenAt) })),
    },
    technician: technicianSection(job, at),
    // Who on our support team accepted the job. Until a technician is
    // assigned, `technician` above names the same person.
    supportTechnician: job.assignedTo
      ? {
        id: job.assignedTo.id, name: job.assignedTo.fullName, email: job.assignedTo.email,
        phone: job.assignedTo.phone, employeeId: job.assignedTo.employeeId,
        acceptedAt: iso(job.assignedAt ?? at),
      }
      : null,
  }
}

interface Person { id: string; fullName: string | null; email: string | null; phone: string | null; employeeId: string | null }

/**
 * The technician FactorySuite's job card goes to (FactorySuite, 2026-12-21:
 * "send that email as technician.email in the ticket events, so the job
 * reaches the right person"). The technician our support team assigned, once
 * one is; before that, the one who accepted the job, as the contract always
 * said. `source` says which: factorysuite (its register), account (ours) or
 * named (a typed name, no email).
 */
export function technicianSection(job: {
  assignedTo: Person | null; assignedAt: Date | null
  workshopTechnicianName: string | null; workshopTechnicianEmail: string | null; workshopTechnicianFsId: string | null
  workshopTechnician: Person | null
}, at: Date) {
  const assigned = job.workshopTechnicianName || job.workshopTechnician
  if (assigned) {
    const u = job.workshopTechnician
    return {
      id: job.workshopTechnicianFsId ?? u?.id ?? null,
      name: job.workshopTechnicianName ?? u?.fullName ?? null,
      email: job.workshopTechnicianEmail ?? u?.email ?? null,
      phone: u?.phone ?? null, employeeId: u?.employeeId ?? null,
      acceptedAt: iso(job.assignedAt ?? at),
      source: job.workshopTechnicianFsId ? 'factorysuite' : u ? 'account' : 'named',
      assigned: true,
    }
  }
  return job.assignedTo
    ? {
      id: job.assignedTo.id, name: job.assignedTo.fullName, email: job.assignedTo.email,
      phone: job.assignedTo.phone, employeeId: job.assignedTo.employeeId,
      acceptedAt: iso(job.assignedAt ?? at), source: 'account', assigned: false,
    }
    : null
}

/** The technician id an earlier event named. */
export function technicianOf(payload: unknown): string | null {
  const p = payload as { technician?: { id?: unknown }; supportTechnician?: { id?: unknown } } | null
  // The one who accepted: supportTechnician since 2026-12-21, technician before.
  const t = p && 'supportTechnician' in p ? p.supportTechnician : p?.technician
  return typeof t?.id === 'string' ? t.id : null
}

/**
 * Write an event to the outbox, with a delivery due now for every active
 * subscription that wants its type (subscriptions). One transaction: an event
 * is never recorded without the deliveries it was owed.
 */
export async function recordEvent(e: {
  id: string; organisationId: string; type: string; repairItemId?: string | null; ticketNo?: string | null; payload: unknown
}) {
  const subs = await subscribersOf(e.type, e.organisationId)
  const now = new Date()
  const [event] = await prisma.$transaction([
    prisma.integrationEvent.create({
      data: {
        id: e.id, organisationId: e.organisationId, type: e.type,
        repairItemId: e.repairItemId ?? null, ticketNo: e.ticketNo ?? null,
        payload: e.payload as Prisma.InputJsonValue,
      },
      select: { id: true, seq: true },
    }),
    ...(subs.length
      ? [prisma.eventDelivery.createMany({ data: subs.map((subscriptionId) => ({ eventId: e.id, subscriptionId, nextAttemptAt: now })) })]
      : []),
  ])
  return { ...event!, deliveries: subs.length }
}

/**
 * After a ControlTech technician accepts a job: publish event.probe.accepted
 * when the job is about a sensor. Never throws: the claim has committed, and a
 * failure to record the event is logged, not turned into a failed accept.
 */
export async function publishProbeAccepted(itemId: string): Promise<string | null> {
  try {
    const job = await prisma.repairReportItem.findUnique({
      where: { id: itemId },
      select: { organisationId: true, ticketNo: true, targetKind: true, queue: true, faultCategory: true, faultCategories: true, assignedToId: true },
    })
    if (!job || !isSensorJob(job)) return null
    // Once per technician: a repeat accept (a claim answered again) is not news.
    // A job rejected and accepted by someone else is published again.
    const prior = await prisma.integrationEvent.findFirst({
      where: { repairItemId: itemId, type: PROBE_ACCEPTED }, orderBy: { seq: 'desc' }, select: { payload: true },
    })
    if (prior && technicianOf(prior.payload) === job.assignedToId) return null
    const id = crypto.randomUUID()
    const at = new Date()
    const payload = await buildProbeAccepted(itemId, id, at)
    if (!payload) return null
    const ticketNo = await linkTicketOf(itemId, job.ticketNo)
    await recordEvent({ id, organisationId: job.organisationId, type: PROBE_ACCEPTED, repairItemId: itemId, ticketNo, payload })
    logger.info({ eventId: id, itemId, ticketNo }, 'event.probe.accepted recorded')
    return id
  } catch (err) {
    logger.error({ err, itemId }, 'event.probe.accepted could not be recorded')
    return null
  }
}

/** Who did it, as the payload names people: id and name. */
async function person(userId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, fullName: true } })
  return u ? { id: u.id, name: u.fullName } : { id: userId, name: null }
}

/**
 * A follow-up on a ticket FactorySuite was told about: the same frozen picture
 * of the job as event.probe.accepted, plus one section saying what happened.
 * Never throws, like publishProbeAccepted: the workflow step has committed.
 */
async function publishFollowUp(itemId: string, type: string, section: Record<string, unknown>): Promise<string | null> {
  try {
    const accepted = await prisma.integrationEvent.findFirst({
      where: { repairItemId: itemId, type: PROBE_ACCEPTED }, select: { id: true },
    })
    if (!accepted) return null
    const job = await prisma.repairReportItem.findUnique({ where: { id: itemId }, select: { organisationId: true, ticketNo: true } })
    if (!job) return null
    const id = crypto.randomUUID()
    const base = await buildProbeAccepted(itemId, id, new Date(), type)
    if (!base) return null
    const ticketNo = await linkTicketOf(itemId, job.ticketNo)
    await recordEvent({ id, organisationId: job.organisationId, type, repairItemId: itemId, ticketNo, payload: { ...base, ...section } })
    logger.info({ eventId: id, itemId, ticketNo }, `${type} recorded`)
    return id
  } catch (err) {
    logger.error({ err, itemId }, `${type} could not be recorded`)
    return null
  }
}

/** The technician's call, remote or physical: FactorySuite opens its job card on this. */
export async function publishProbeAssessed(itemId: string, a: { path: 'remote' | 'physical'; note?: string | null | undefined; by: string; at?: Date }) {
  const at = a.at ?? new Date()
  return publishFollowUp(itemId, PROBE_ASSESSED, {
    assessment: { path: a.path, note: a.note ?? null, decidedBy: await person(a.by), decidedAt: at.toISOString() },
  })
}

/** A technician was assigned (at the assessment, or changed later): `technician` names them. */
export async function publishTechnicianAssigned(itemId: string, a: { by: string; at?: Date }) {
  const at = a.at ?? new Date()
  return publishFollowUp(itemId, PROBE_TECHNICIAN_ASSIGNED, {
    assignment: { assignedBy: await person(a.by), assignedAt: at.toISOString() },
  })
}

/** The Control Room's verification: passed, the unit is fixed; failed, back to fixing. */
export async function publishProbeVerified(itemId: string, v: { passed: boolean; note?: string | null | undefined; by: string; at?: Date }) {
  const at = v.at ?? new Date()
  return publishFollowUp(itemId, PROBE_VERIFIED, {
    verification: { result: v.passed ? 'passed' : 'failed', note: v.note ?? null, verifiedBy: await person(v.by), verifiedAt: at.toISOString() },
  })
}

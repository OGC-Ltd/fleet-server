/**
 * FactorySuite's acknowledgement of an event we published, posted to the same
 * POST /webhook/rai as its other events:
 *
 *   { "event": "event.probe.acknowledged",
 *     "data": { "eventId": "<ours>", "ticketNumber": "RT-2026-00123",
 *               "jobCardNumber": "MUF-JC-2026-0412", "receivedAt": "…" } }
 *
 * `eventId` finds the event; without it, our ticket number does (the latest
 * event for that ticket). event.probe.accepted is acknowledged as received,
 * with no card; event.probe.assessed is acknowledged with the job card number
 * FactorySuite opened for it. The card number links that card to our ticket:
 * from then on its jobcard.* events move the ticket
 * (repairs/factorysuite-workshop.sync). Each new card number is recorded,
 * whichever event the acknowledgement names.
 */

import { Prisma } from '../../../generated/prisma/client.js'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { emitDashboardRepairChanged } from '../../lib/sse.js'
import { isOurTicket } from './integration-events.js'
import { appendStage } from '../repairs/repairs.repository.js'
import type { Stage } from '../repairs/repairs.schema.js'
import { requestWorkshopSync } from '../repairs/factorysuite-workshop.runner.js'

const ACK_EVENTS = new Set(['event.probe.acknowledged', 'probe.acknowledged', 'event.probe.ack'])

export function isAckEvent(kind: string): boolean {
  return ACK_EVENTS.has(kind)
}

const str = (o: Record<string, unknown>, ...keys: string[]) => {
  for (const k of keys) {
    const v = o[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

export interface Ack { eventId: string | null; ticketNo: string | null; cardNumber: string | null }

export function parseAck(item: unknown): Ack {
  const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
  const ticket = o['ticket'] && typeof o['ticket'] === 'object' ? o['ticket'] as Record<string, unknown> : {}
  return {
    eventId: str(o, 'eventId', 'event_id', 'id'),
    ticketNo: str(o, 'ticketNumber', 'ticketNo', 'ticket_number') ?? (typeof o['ticket'] === 'string' ? (o['ticket'] as string).trim() : str(ticket, 'number')),
    cardNumber: str(o, 'jobCardNumber', 'cardNumber', 'job_card_number', 'jobCardNo'),
  }
}

/** Card numbers come as MUF-JC-2026-0412 or JC-2026-0412; our tickets name the short form. */
export const shortCard = (n: string) => n.replace(/^.*-JC-/, 'JC-')

export type AckResult = 'acknowledged' | 'repeat' | 'unknown'

/**
 * `scope` is set when a developer account acknowledges through the API: only
 * events of its organisations are found, and the note on the ticket names it.
 */
export async function handleAck(
  item: unknown, now = new Date(), scope?: { orgIds: string[]; by: string },
): Promise<AckResult> {
  const ack = parseAck(item)
  const inScope = scope ? { organisationId: { in: scope.orgIds } } : {}
  const event = ack.eventId
    ? await prisma.integrationEvent.findFirst({ where: { id: ack.eventId, ...inScope } }).catch(() => null)
    : null
  const found = event ?? (ack.ticketNo
    ? await prisma.integrationEvent.findFirst({ where: { ticketNo: ack.ticketNo, ...inScope }, orderBy: { seq: 'desc' } })
    : null)
  if (!found) {
    logger.warn({ ack }, 'FactorySuite acknowledged an event we do not hold')
    return 'unknown'
  }
  const newCard = ack.cardNumber && ack.cardNumber !== found.ackCardNumber ? ack.cardNumber : null
  if (found.ackedAt && !newCard) return 'repeat'

  await prisma.$transaction(async (tx) => {
    await tx.integrationEvent.update({
      where: { id: found.id },
      data: {
        ackedAt: found.ackedAt ?? now,
        ...(newCard ? { ackCardNumber: newCard } : {}),
        ackPayload: item as Prisma.InputJsonValue,
      },
    })
    if (!found.repairItemId) return
    const job = await tx.repairReportItem.findUnique({ where: { id: found.repairItemId }, select: { stage: true, stageHistory: true, ticketNo: true } })
    if (!job) return
    // The job goes by the card's number from now on (operator, 2026-12-24);
    // our RT number stays the link FactorySuite matches on (linkTicketOf).
    const card = newCard ? shortCard(newCard) : null
    const rename = !!card && isOurTicket(job.ticketNo) && card !== job.ticketNo
      && !(await tx.repairReportItem.findFirst({ where: { ticketNo: card }, select: { id: true } }))
    const who = scope?.by ?? 'FactorySuite'
    const what = found.type === 'event.probe.assessed' ? 'the assessment'
      : found.type === 'event.probe.verified' ? 'the verification' : 'the accepted job'
    const note = newCard
      ? `${who} acknowledged ${what} and opened job card ${shortCard(newCard)}`
      : `${who} acknowledged ${what}`
    await tx.repairReportItem.update({
      where: { id: found.repairItemId },
      data: {
        stageHistory: appendStage(job.stageHistory, {
          stage: job.stage as Stage, at: now.toISOString(), by: null, byName: who,
          note: rename ? `${note}: the ticket now goes by ${card}` : note,
        }) as unknown as Prisma.InputJsonValue,
        ...(rename ? { ticketNo: card } : {}),
      },
    })
  })
  emitDashboardRepairChanged(found.organisationId)
  // The card may already be in FactorySuite's feed: read it now, not in 5 minutes.
  if (newCard) requestWorkshopSync('event.probe.acknowledged')
  logger.info({ eventId: found.id, ticketNo: found.ticketNo, cardNumber: newCard }, 'FactorySuite acknowledged an integration event')
  return 'acknowledged'
}

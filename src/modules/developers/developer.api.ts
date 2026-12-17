/**
 * The data API a developer calls from their own systems, with an API key:
 *
 *   GET  /api/v1/integrations/me                       who the key belongs to and what it may read
 *   GET  /api/v1/integrations/events?after=&limit=&type=   the pull feed, their organisations only
 *   POST /api/v1/integrations/acknowledgements         { eventId?, ticketNumber?, jobCardNumber? }
 *
 * The feed and acknowledgement are the same as FactorySuite's
 * (/webhook/events, event.probe.acknowledged), limited to the organisations
 * the account was approved for.
 */

import type { Request, Response, NextFunction } from 'express'
import { prisma } from '../../lib/prisma.js'
import { sendSuccess } from '../../core/response/response.js'
import { developerOf, failed } from './developer.auth.js'
import { FEED_QUERY_ERROR, parseFeedQuery, readFeed } from '../integration-events/integration-events.feed.js'
import { handleAck, parseAck } from '../integration-events/integration-events.ack.js'
import { EVENT_TYPES } from '../integration-events/event-types.js'

export async function whoami(_req: Request, res: Response, next: NextFunction) {
  try {
    const dev = developerOf(res)
    const orgs = await prisma.organisation.findMany({ where: { id: { in: dev.organisationIds } }, select: { id: true, name: true, code: true } })
    sendSuccess(res, { developer: { id: dev.id, name: dev.name, company: dev.company }, organisations: orgs, events: EVENT_TYPES })
  } catch (err) { next(err) }
}

export async function events(req: Request, res: Response, next: NextFunction) {
  try {
    const q = parseFeedQuery(req.query)
    if (!q) return failed(res, 400, FEED_QUERY_ERROR)
    sendSuccess(res, await readFeed(q, developerOf(res).organisationIds))
  } catch (err) { next(err) }
}

export async function acknowledge(req: Request, res: Response, next: NextFunction) {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    // Accept the same envelope as the webhook ({ event, data }) or the bare data.
    const item = body['data'] && typeof body['data'] === 'object' ? body['data'] : body
    const ack = parseAck(item)
    if (!ack.eventId && !ack.ticketNo) return failed(res, 400, 'Send eventId or ticketNumber')
    const dev = developerOf(res)
    const result = await handleAck(item, new Date(), { orgIds: dev.organisationIds, by: dev.company || dev.name })
    if (result === 'unknown') return failed(res, 404, 'No event of yours matches that eventId or ticketNumber')
    sendSuccess(res, { result })
  } catch (err) { next(err) }
}

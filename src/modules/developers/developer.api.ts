/**
 * The data API a developer calls from their own systems, with an API key:
 *
 *   GET  /api/v1/integrations/me                       who the key belongs to and what it may read
 *   GET  /api/v1/integrations/events?after=&limit=&type=   the pull feed, their organisations only
 *   POST /api/v1/integrations/acknowledgements         { eventId?, ticketNumber?, jobCardNumber? }
 *   GET  /api/v1/integrations/vehicles?organisationId=  the active fleet register, their organisations only
 *   GET  /api/v1/integrations/user-groups?organisationId=  user groups and their active members, their organisations only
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

/**
 * The active fleet register, for systems that need to know which vehicles exist
 * (a control room logging events against a registration). Identity only: no
 * positions, fuel or drivers. Decommissioned vehicles are left out.
 */
export async function vehicles(req: Request, res: Response, next: NextFunction) {
  try {
    const allowed = developerOf(res).organisationIds
    const asked = typeof req.query['organisationId'] === 'string' ? req.query['organisationId'] : undefined
    if (asked && !allowed.includes(asked)) return failed(res, 404, 'No organisation of yours has that id')
    const orgIds = asked ? [asked] : allowed
    const [organisations, rows] = await Promise.all([
      prisma.organisation.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } }),
      prisma.vehicle.findMany({
        where: { organisationId: { in: orgIds }, isActive: true },
        select: {
          id: true, organisationId: true, registrationPlate: true, name: true, vehicleType: true, model: true, status: true,
          vehicleGroup: { select: { name: true } },
        },
        orderBy: { registrationPlate: 'asc' },
      }),
    ])
    sendSuccess(res, {
      organisations,
      vehicles: rows.map(({ vehicleGroup, ...v }) => ({ ...v, group: vehicleGroup?.name ?? null })),
    })
  } catch (err) { next(err) }
}

/**
 * The user groups of the key's organisations and who is in each, for systems
 * that pick people by team (a control room tagging a site's supervisors).
 * Contact identity only: name, phone and email. Deleted and inactive people
 * are left out. A group shared to several organisations is listed once, with
 * every one of them in organisationIds.
 */
export async function userGroups(req: Request, res: Response, next: NextFunction) {
  try {
    const allowed = developerOf(res).organisationIds
    const asked = typeof req.query['organisationId'] === 'string' ? req.query['organisationId'] : undefined
    if (asked && !allowed.includes(asked)) return failed(res, 404, 'No organisation of yours has that id')
    const orgIds = asked ? [asked] : allowed
    const [organisations, rows] = await Promise.all([
      prisma.organisation.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } }),
      prisma.userGroup.findMany({
        where: { organisations: { some: { organisationId: { in: orgIds } } } },
        select: {
          id: true, slug: true, name: true, description: true,
          organisations: { select: { organisationId: true } },
          users: {
            where: { user: { deletedAt: null, status: 'ACTIVE' } },
            select: { user: { select: { id: true, fullName: true, phone: true, email: true } } },
          },
        },
        orderBy: { name: 'asc' },
      }),
    ])
    sendSuccess(res, {
      organisations,
      groups: rows.map(({ organisations: orgs, users, ...g }) => ({
        ...g,
        // Only the organisations this key may read.
        organisationIds: orgs.map((o) => o.organisationId).filter((id) => orgIds.includes(id)),
        members: users.map((m) => m.user).sort((a, b) => a.fullName.localeCompare(b.fullName)),
      })),
    })
  } catch (err) { next(err) }
}

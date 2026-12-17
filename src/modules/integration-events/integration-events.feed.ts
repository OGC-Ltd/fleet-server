/**
 * GET /webhook/events?after=<seq>&limit=<n>
 *
 * The pull feed, for a partner that would rather ask than be called. Events
 * come oldest first after the cursor; `next` is the cursor for the following
 * call (the last seq returned, or `after` again when there is nothing new).
 * Authenticated like FactorySuite's webhooks to us (middleware/webhookAuth):
 * their shared secret in X-Webhook-Secret / X-Api-Key, or an HMAC of the
 * (empty) body. Read-only, apart from noting when an event was first pulled.
 */

import type { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { prisma } from '../../lib/prisma.js'
import { sendError, sendSuccess } from '../../core/response/response.js'

const query = z.object({
  after: z.coerce.bigint().min(0n).default(0n),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  type:  z.string().max(100).optional(),
})

export type FeedQuery = z.infer<typeof query>

export function parseFeedQuery(raw: unknown): FeedQuery | null {
  const q = query.safeParse(raw)
  return q.success ? q.data : null
}

/**
 * Events after the cursor, oldest first. `orgIds` limits them to those
 * organisations (a developer account); null = every organisation (FactorySuite).
 */
export async function readFeed({ after, limit, type }: FeedQuery, orgIds: string[] | null) {
  const rows = await prisma.integrationEvent.findMany({
    where: { seq: { gt: after }, ...(type ? { type } : {}), ...(orgIds ? { organisationId: { in: orgIds } } : {}) },
    select: { id: true, seq: true, type: true, payload: true, createdAt: true, ackedAt: true, ackCardNumber: true, firstPulledAt: true },
    orderBy: { seq: 'asc' },
    take: limit,
  })
  const unseen = rows.filter((r) => !r.firstPulledAt).map((r) => r.id)
  if (unseen.length) {
    await prisma.integrationEvent.updateMany({ where: { id: { in: unseen }, firstPulledAt: null }, data: { firstPulledAt: new Date() } })
  }
  const last = rows[rows.length - 1]
  return {
    events: rows.map((r) => ({
      seq: r.seq.toString(),
      eventId: r.id,
      event: r.type,
      createdAt: r.createdAt.toISOString(),
      acknowledged: !!r.ackedAt,
      jobCardNumber: r.ackCardNumber,
      data: r.payload,
    })),
    next: (last?.seq ?? after).toString(),
    more: rows.length === limit,
  }
}

export const FEED_QUERY_ERROR = 'after must be a whole number, limit 1–500'

export async function eventFeed(req: Request, res: Response, next: NextFunction) {
  try {
    const q = parseFeedQuery(req.query)
    if (!q) return sendError(res, 400, FEED_QUERY_ERROR)
    sendSuccess(res, await readFeed(q, null))
  } catch (err) {
    next(err)
  }
}

/**
 * Approving developer accounts. A platform decision: an approved account reads
 * vehicle plates and technicians' names and phone numbers, so the gate is
 * `organisation:create`, which only the platform administrator holds.
 *
 *   GET  /api/v1/developer-accounts?status=pending|approved|suspended
 *   POST /api/v1/developer-accounts/:id/approve   { organisationIds: [...], note? }
 *   POST /api/v1/developer-accounts/:id/suspend   { note? }
 *   DELETE /api/v1/developer-accounts/:id         → deleted now, purged after 30 days
 *
 * Deleting is in two steps. At once the account is marked 'deleted': it cannot
 * sign in, its keys and hooks stop, and nothing is pushed to it. The row and
 * everything under it (keys, hooks, deliveries, request log) stay in the
 * database, inactive, for PURGE_AFTER_DAYS; then the daily purge removes them
 * for good. The clock is the row's updatedAt: nothing writes to a deleted row.
 */

import type { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { sendError, sendSuccess } from '../../core/response/response.js'
import { stopDeliveries } from '../integration-events/subscriptions.js'

export const PURGE_AFTER_DAYS = 30
const DAY_MS = 86_400_000
const purgeOn = (deletedAt: Date) => new Date(deletedAt.getTime() + PURGE_AFTER_DAYS * DAY_MS)

const listQuery = z.object({ status: z.enum(['pending', 'approved', 'suspended', 'deleted']).optional() })
const approveSchema = z.object({
  organisationIds: z.array(z.string().min(1)).min(1, 'Pick at least one organisation').max(50),
  note: z.string().trim().max(500).optional(),
})
const suspendSchema = z.object({ note: z.string().trim().max(500).optional() })

export async function list(req: Request, res: Response, next: NextFunction) {
  try {
    const q = listQuery.safeParse(req.query)
    if (!q.success) return sendError(res, 400, 'status must be pending, approved, suspended or deleted')
    const rows = await prisma.developerAccount.findMany({
      where: q.data.status ? { status: q.data.status } : {},
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      select: {
        id: true, email: true, name: true, company: true, status: true, mode: true, intendedUse: true,
        organisationIds: true, statusNote: true, approvedAt: true, createdAt: true, updatedAt: true, lastLoginAt: true,
        _count: { select: { keys: { where: { revokedAt: null } }, subscriptions: { where: { deletedAt: null } } } },
      },
    })
    sendSuccess(res, {
      developers: rows.map(({ _count, updatedAt, ...r }) => ({
        ...r, purgeAt: r.status === 'deleted' ? purgeOn(updatedAt).toISOString() : null, approvedAt: r.approvedAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
        lastLoginAt: r.lastLoginAt?.toISOString() ?? null, keys: _count.keys, hooks: _count.subscriptions,
      })),
    })
  } catch (err) { next(err) }
}

export async function approve(req: Request, res: Response, next: NextFunction) {
  try {
    const body = approveSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, body.error.issues[0]?.message ?? 'Invalid approval')
    const id = String(req.params['id'])
    const orgIds = [...new Set(body.data.organisationIds)]
    const found = await prisma.organisation.count({ where: { id: { in: orgIds } } })
    if (found !== orgIds.length) return sendError(res, 400, 'Unknown organisation')
    const { count } = await prisma.developerAccount.updateMany({
      where: { id, status: { not: 'deleted' } },
      data: { status: 'approved', organisationIds: orgIds, approvedById: req.user!.id, approvedAt: new Date(), statusNote: body.data.note ?? null },
    })
    if (!count) return sendError(res, 404, 'Developer not found')
    logger.info({ developerId: id, organisationIds: orgIds, by: req.user!.id }, 'Developer account approved')
    sendSuccess(res, { id, status: 'approved', organisationIds: orgIds })
  } catch (err) { next(err) }
}

export async function suspend(req: Request, res: Response, next: NextFunction) {
  try {
    const body = suspendSchema.safeParse(req.body ?? {})
    if (!body.success) return sendError(res, 400, 'Invalid note')
    const id = String(req.params['id'])
    const { count } = await prisma.developerAccount.updateMany({
      where: { id, status: { not: 'deleted' } }, data: { status: 'suspended', statusNote: body.data.note ?? null },
    })
    if (!count) return sendError(res, 404, 'Developer not found')
    // What was waiting to be pushed is not sent.
    const hooks = await prisma.eventSubscription.findMany({ where: { developerId: id }, select: { id: true } })
    for (const h of hooks) await stopDeliveries(h.id)
    logger.info({ developerId: id, by: req.user!.id }, 'Developer account suspended')
    sendSuccess(res, { id, status: 'suspended' })
  } catch (err) { next(err) }
}

export async function remove(req: Request, res: Response, next: NextFunction) {
  try {
    const id = String(req.params['id'])
    const { count } = await prisma.developerAccount.updateMany({
      where: { id, status: { not: 'deleted' } }, data: { status: 'deleted', statusNote: `Deleted by ${req.user!.id}` },
    })
    if (!count) return sendError(res, 404, 'Developer not found')
    const hooks = await prisma.eventSubscription.findMany({ where: { developerId: id }, select: { id: true } })
    for (const h of hooks) await stopDeliveries(h.id)
    const purgeAt = purgeOn(new Date())
    logger.info({ developerId: id, by: req.user!.id, purgeAt }, 'Developer account deleted; purged after 30 days')
    sendSuccess(res, { id, status: 'deleted', purgeAt: purgeAt.toISOString() })
  } catch (err) { next(err) }
}

/** Remove accounts deleted more than PURGE_AFTER_DAYS ago; their keys, hooks and logs cascade. */
export async function purgeDeletedDevelopers(now = new Date()): Promise<number> {
  const { count } = await prisma.developerAccount.deleteMany({
    where: { status: 'deleted', updatedAt: { lt: new Date(now.getTime() - PURGE_AFTER_DAYS * DAY_MS) } },
  })
  if (count) logger.info({ count }, 'Deleted developer accounts purged')
  return count
}

/** Runs the purge an hour after start, then daily. */
export function startDeveloperPurge(): () => void {
  const run = () => { purgeDeletedDevelopers().catch((err) => logger.warn({ err }, 'Developer purge failed')) }
  const first = setTimeout(run, 3_600_000)
  const daily = setInterval(run, DAY_MS)
  first.unref(); daily.unref()
  return () => { clearTimeout(first); clearInterval(daily) }
}

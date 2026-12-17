/**
 * Approving developer accounts. A platform decision: an approved account reads
 * vehicle plates and technicians' names and phone numbers, so the gate is
 * `organisation:create`, which only the platform administrator holds.
 *
 *   GET  /api/v1/developer-accounts?status=pending|approved|suspended
 *   POST /api/v1/developer-accounts/:id/approve   { organisationIds: [...], note? }
 *   POST /api/v1/developer-accounts/:id/suspend   { note? }
 */

import type { Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { sendError, sendSuccess } from '../../core/response/response.js'
import { stopDeliveries } from '../integration-events/subscriptions.js'

const listQuery = z.object({ status: z.enum(['pending', 'approved', 'suspended']).optional() })
const approveSchema = z.object({
  organisationIds: z.array(z.string().min(1)).min(1, 'Pick at least one organisation').max(50),
  note: z.string().trim().max(500).optional(),
})
const suspendSchema = z.object({ note: z.string().trim().max(500).optional() })

export async function list(req: Request, res: Response, next: NextFunction) {
  try {
    const q = listQuery.safeParse(req.query)
    if (!q.success) return sendError(res, 400, 'status must be pending, approved or suspended')
    const rows = await prisma.developerAccount.findMany({
      where: q.data.status ? { status: q.data.status } : {},
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      select: {
        id: true, email: true, name: true, company: true, status: true, mode: true, intendedUse: true,
        organisationIds: true, statusNote: true, approvedAt: true, createdAt: true, lastLoginAt: true,
        _count: { select: { keys: { where: { revokedAt: null } }, subscriptions: { where: { deletedAt: null } } } },
      },
    })
    sendSuccess(res, {
      developers: rows.map(({ _count, ...r }) => ({
        ...r, approvedAt: r.approvedAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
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
      where: { id },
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
      where: { id }, data: { status: 'suspended', statusNote: body.data.note ?? null },
    })
    if (!count) return sendError(res, 404, 'Developer not found')
    // What was waiting to be pushed is not sent.
    const hooks = await prisma.eventSubscription.findMany({ where: { developerId: id }, select: { id: true } })
    for (const h of hooks) await stopDeliveries(h.id)
    logger.info({ developerId: id, by: req.user!.id }, 'Developer account suspended')
    sendSuccess(res, { id, status: 'suspended' })
  } catch (err) { next(err) }
}

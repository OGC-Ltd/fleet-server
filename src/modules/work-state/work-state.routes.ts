/**
 * Work in progress, per user (work-state.service): GET, PUT and DELETE
 * /organisations/:orgId/work-state/:key. Any member of the organisation keeps
 * their own; nobody reads another's.
 */

import { Router, type Request, type RequestHandler } from 'express'
import { z } from 'zod'
import { authenticate, requireOrgAccess } from '../../middleware/auth.js'
import { sendSuccess } from '../../core/response/response.js'
import { BadRequestError, UnauthorizedError } from '../../core/errors/errors.js'
import { dropWork, readWork, saveWork, WORK_KEY, WORK_MAX_CHARS } from './work-state.service.js'

const router = Router({ mergeParams: true })
router.use(authenticate, requireOrgAccess)

export const saveBody = z.object({ data: z.unknown() })
  .refine((b) => b.data !== undefined, { message: 'data is required' })
  .refine((b) => JSON.stringify(b.data).length <= WORK_MAX_CHARS, { message: 'Too much to keep in one place' })

/** The organisation, the signed-in user and the page's key, checked. */
function whose(req: Request) {
  const userId = req.user?.id
  if (!userId) throw new UnauthorizedError()
  const key = String(req.params.key ?? '')
  if (!WORK_KEY.test(key)) throw new BadRequestError('Not a work key')
  return { orgId: String(req.params.orgId), userId, key }
}

const handle = (fn: (req: Request) => Promise<unknown>): RequestHandler =>
  async (req, res, next) => {
    try { sendSuccess(res, await fn(req)) } catch (err) { next(err) }
  }

router.get('/:key', handle((req) => {
  const w = whose(req)
  return readWork(w.orgId, w.userId, w.key)
}))

router.put('/:key', handle((req) => {
  const w = whose(req)
  const body = saveBody.safeParse(req.body)
  if (!body.success) throw new BadRequestError(body.error.issues[0]?.message ?? 'Nothing to keep')
  return saveWork(w.orgId, w.userId, w.key, body.data.data)
}))

router.delete('/:key', handle(async (req) => {
  const w = whose(req)
  await dropWork(w.orgId, w.userId, w.key)
  return { key: w.key, dropped: true }
}))

export default router

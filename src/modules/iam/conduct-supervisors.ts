/**
 * /api/v1/iam/conduct-supervisors — the System Administrator's list of the
 * people who may be named under "Feedback provided by" on a driver conduct
 * case (operator, 16 Dec 2026: "a systems page where admin only can add
 * supervisors of specific organizations, whose names would also appear under
 * the drop down").
 *
 * Here rather than under /organisations/:orgId because it is administration,
 * not the reports surface: the whole router is behind `platform:admin`
 * (iam.routes), which a Director or an organisation's own Admin does not hold.
 * The organisation travels as ?org=, exactly as the deactivated-units route
 * beside it does.
 *
 * The dialog's own read stays where it is used, on
 * /organisations/:orgId/driver-conduct/supervisors behind `analytics:read` —
 * every operator must be able to read the list, and none of them may change it.
 */
import type { RequestHandler } from 'express'
import { z } from 'zod'
import { sendSuccess } from '../../core/response/response.js'
import { BadRequestError } from '../../core/errors/errors.js'
import { prisma } from '../../lib/prisma.js'
import {
  adminList, addSupervisor, updateSupervisor, NAME_MAX,
} from '../reports/conduct-supervisors.service.js'

export const supervisorQuerySchema = z.object({ org: z.string().min(1).max(64) })

export const addSupervisorSchema = z.object({
  org: z.string().min(1).max(64),
  name: z.string().min(1).max(NAME_MAX),
  title: z.string().max(120).default(''),
})

/** Every field optional: the page sends only what it changed. */
export const updateSupervisorSchema = z.object({
  org: z.string().min(1).max(64),
  name: z.string().min(1).max(NAME_MAX).optional(),
  title: z.string().max(120).optional(),
  active: z.boolean().optional(),
})

/** The organisation must exist; its id is never taken on trust from the page. */
const orgOr400 = async (orgId: string): Promise<string> => {
  const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { id: true } })
  if (!org) throw new BadRequestError('No such organisation')
  return org.id
}

const who = (req: Parameters<RequestHandler>[0]) => req.user?.fullName || req.user?.email || 'Unknown user'

/** GET …/conduct-supervisors?org= — the list, with the names used on cases. */
export const listSupervisorsForAdmin: RequestHandler = async (req, res, next) => {
  try {
    const orgId = await orgOr400(String(req.query['org']))
    sendSuccess(res, { people: await adminList(orgId) })
  } catch (err) { next(err) }
}

/** POST …/conduct-supervisors — add someone to one organisation's list. */
export const createSupervisor: RequestHandler = async (req, res, next) => {
  try {
    const body = req.body as z.infer<typeof addSupervisorSchema>
    const orgId = await orgOr400(body.org)
    sendSuccess(res, { person: await addSupervisor(orgId, body, who(req)) })
  } catch (err) { next(err) }
}

/** PUT …/conduct-supervisors/:id — rename, retitle, or retire. */
export const editSupervisor: RequestHandler = async (req, res, next) => {
  try {
    const body = req.body as z.infer<typeof updateSupervisorSchema>
    const orgId = await orgOr400(body.org)
    sendSuccess(res, { person: await updateSupervisor(orgId, String(req.params['id']), body) })
  } catch (err) { next(err) }
}

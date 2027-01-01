import type { RequestHandler } from 'express'
import { prisma } from '../../lib/prisma.js'
import { ForbiddenError } from '../../core/errors/errors.js'

/**
 * Who may see the CCTV cameras (operator, 15 Dec 2026: "cctv cameras should be
 * only viewed by the directors and accounts under offgrid group").
 *
 * Two ways in, and no other right opens it, not even the wildcard:
 *
 *   - a live grant of the Director role (slug `director`, the platform role);
 *   - membership of the Offgrid user group. Groups are made in the app, so the
 *     group is known by its name rather than an id: any group whose slug or
 *     name, read without case, spaces or punctuation, contains "offgrid"
 *     ("Offgrid", "Off-Grid Consulting", "offgrid-staff").
 *
 * Asked on every camera request rather than cached with the authz subject: the
 * cameras are read on a plan's first draw and on a press, so this is a handful
 * of indexed reads, and a person taken out of the group loses the cameras at
 * once rather than within the subject's TTL.
 */
export const OFFGRID = 'offgrid'
export const DIRECTOR = 'director'

/** "Off-Grid Consulting" → "offgridconsulting". */
const squash = (s: string | null | undefined) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')

export const isOffgridGroup = (g: { slug?: string | null; name?: string | null }) =>
  squash(g.slug).includes(OFFGRID) || squash(g.name).includes(OFFGRID)

export async function maySeeCctv (userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      userRoles: { where: { revokedAt: null }, select: { role: { select: { slug: true } } } },
      groups:    { select: { group: { select: { slug: true, name: true } } } },
    },
  })
  if (!user) return false
  if (user.userRoles.some((r) => r.role.slug === DIRECTOR)) return true
  return user.groups.some((m) => isOffgridGroup(m.group))
}

/** Whether a person is in the Offgrid user group: no role stands in for it. */
export async function inOffgridGroup (userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { groups: { select: { group: { select: { slug: true, name: true } } } } },
  })
  return Boolean(user?.groups.some((m) => isOffgridGroup(m.group)))
}

export const requireCctvViewer: RequestHandler = async (req, _res, next) => {
  try {
    const id = req.user?.id
    if (!id || !(await maySeeCctv(id))) {
      next(new ForbiddenError('The CCTV cameras are for directors and the Offgrid group only'))
      return
    }
    next()
  } catch (err) { next(err) }
}

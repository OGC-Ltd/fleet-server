import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import { UnauthorizedError } from '../../core/errors/errors.js'
import { prisma } from '../../lib/prisma.js'
import { permissionsIn, resolveSubject } from '../../lib/authz/subject.js'
import * as authService from './auth.service.js'
import { setAuthCookies, clearAuthCookies, REFRESH_COOKIE } from './auth.cookies.js'
import type { LoginDto, RefreshDto } from './auth.schema.js'

/** Who is asking, for the session row. Best-effort; neither is trusted. */
const context = (req: Parameters<RequestHandler>[0]) => ({
  userAgent: req.get('user-agent') ?? null,
  ip:        req.ip ?? null,
})

/**
 * The refresh token, from the cookie first.
 *
 * A browser sends `fleet_rt` by itself and the page script never sees it. The
 * body field is the fallback for non-browser callers and for the shape the
 * previous API used.
 */
const refreshTokenFrom = (req: Parameters<RequestHandler>[0]): string => {
  const cookies = (req as { cookies?: Record<string, string> }).cookies
  return cookies?.[REFRESH_COOKIE] ?? (req.body as RefreshDto | undefined)?.refreshToken ?? ''
}

export const loginHandler: RequestHandler = async (req, res, next) => {
  try {
    const result = await authService.login(req.body as LoginDto, context(req))
    // The fourth argument is what makes "keep me signed in" visible in the
    // browser: true writes cookies with an expiry, false writes session
    // cookies that go when the window does.
    setAuthCookies(res, result.accessToken, result.refreshToken, result.remember)
    // The tokens stay in the body too: `fetch` callers send the access token as
    // a Bearer header, and a non-browser client has no cookie jar.
    sendSuccess(res, result, 200)
  } catch (err) {
    next(err)
  }
}

export const refreshHandler: RequestHandler = async (req, res, next) => {
  try {
    const result = await authService.refresh(refreshTokenFrom(req), context(req))
    // `result.remember` came off the row being rotated, so a session that was
    // never meant to outlive the window does not acquire an expiry here.
    setAuthCookies(res, result.accessToken, result.refreshToken, result.remember)
    sendSuccess(res, result, 200)
  } catch (err) {
    // A refused refresh means this browser's cookies are worthless — most often
    // because reuse was detected and the family was revoked. Clearing them stops
    // the client retrying with a token that can only fail.
    clearAuthCookies(res)
    next(err)
  }
}

export const logoutHandler: RequestHandler = async (req, res, next) => {
  try {
    await authService.logout(refreshTokenFrom(req))
    clearAuthCookies(res)
    sendSuccess(res, null, 200)
  } catch (err) {
    next(err)
  }
}

/**
 * Everything the dashboard needs to render itself for this person: who they
 * are, which organisations they may open, what they may do in each, and — where
 * their view is narrowed — which vehicles they may see.
 *
 * One call rather than several, because the client cannot draw its navigation,
 * its organisation switcher or its map controls until it has all of it.
 */
export const meHandler: RequestHandler = async (req, res, next) => {
  try {
    const userId = req.user?.id
    if (!userId) throw new UnauthorizedError('Not authenticated')

    const subject = await resolveSubject(userId)

    // Platform roles reach every organisation without a membership row, so the
    // list has to come from the organisations table rather than from the
    // subject's own memberships.
    const orgIds = subject.isPlatform ? undefined : [...subject.orgs.keys()]
    const [orgs, seen, held] = await Promise.all([
      prisma.organisation.findMany({
        where:   orgIds ? { id: { in: orgIds } } : undefined,
        select:  { id: true, name: true, code: true },
        orderBy: { createdAt: 'asc' },
      }),
      // The first-time tour version shown to this person (account.routes
      // /tour). Read here and not cached with the identity, so a tour seen on
      // one machine is known to the next sign-in on any other. Never worth a
      // failed sign-in: unreadable, the field is left out and the dashboard
      // falls back to its own per-browser record.
      prisma.user.findUnique({ where: { id: userId }, select: { tourSeenVersion: true } })
        .catch(() => undefined),
      // The roles this person holds, by slug: one role reaches every organisation they belong to, so the
      // same slug repeats once per membership. Other apps that sign in with Logistics (Rai's console)
      // decide what the person may do from it.
      prisma.userRole.findMany({
        where:  { userId, revokedAt: null },
        select: { role: { select: { slug: true, name: true } } },
        orderBy: { assignedAt: 'desc' },
      }),
    ])
    const roles = [...new Map(held.map((h) => [h.role.slug, h.role])).values()]

    sendSuccess(res, {
      user: seen === undefined ? req.user : { ...req.user, tourSeenVersion: seen?.tourSeenVersion ?? null },
      isPlatform: subject.isPlatform,
      /** Every role held, newest first; `role` is the first (a person holds one role everywhere). */
      roles,
      role: roles[0] ?? null,
      platformPermissions: [...subject.platformPermissions],
      organisations: orgs.map((o) => {
        const grant = subject.orgs.get(o.id)
        return {
          ...o,
          // permissionsIn, not a merge done here: it is the one place a
          // personal denial (IAM) is taken off a platform role's set.
          permissions: [...permissionsIn(subject, o.id)],
          // null = the whole fleet. An array, however short, is the complete
          // list of what this person may see in that organisation.
          vehicleIds: subject.isPlatform ? null : (grant?.vehicleIds ? [...grant.vehicleIds] : null),
        }
      }),
    }, 200)
  } catch (err) {
    next(err)
  }
}

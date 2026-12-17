/**
 * Two credentials for people building against our events, neither of them a
 * fleet user's:
 *
 *  - the PORTAL SESSION, a JWT with typ 'developer' signed with JWT_SECRET.
 *    middleware/auth.authenticate only takes typ 'access', so a developer's
 *    session can never be used as a fleet login, nor a fleet login here.
 *  - the API KEY (rk_live_…), for calls from the developer's own systems.
 *    Only its SHA-256 is stored; it is shown once.
 *
 * Every call made with an API key is written to developer_requests, refusals
 * included, so the portal can show what failed and why.
 */

import type { Request, Response, RequestHandler } from 'express'
import jwt from 'jsonwebtoken'
import { randomBytes } from 'node:crypto'
import { env } from '../../config/env.js'
import { hashToken } from '../../lib/tokens.js'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { sendError } from '../../core/response/response.js'

const SESSION_TTL_S = 12 * 3600

export interface DeveloperContext {
  id: string
  email: string
  name: string
  company: string | null
  status: string
  organisationIds: string[]
  keyId?: string
}

export function signDeveloperSession(dev: { id: string; email: string }): string {
  return jwt.sign({ sub: dev.id, email: dev.email, typ: 'developer' }, env.JWT_SECRET, { expiresIn: SESSION_TTL_S })
}

/** The developer this request is for (set by the two middlewares below). */
export const developerOf = (res: Response) => res.locals['developer'] as DeveloperContext

const DEV_SELECT = { id: true, email: true, name: true, company: true, status: true, organisationIds: true } as const

/** Portal calls: `Authorization: Bearer <session>`. */
export const developerSession: RequestHandler = async (req, res, next) => {
  try {
    const header = req.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null
    if (!token) return sendError(res, 401, 'Sign in to the developer portal')
    let payload: { sub?: string; typ?: string }
    try { payload = jwt.verify(token, env.JWT_SECRET) as typeof payload } catch { return sendError(res, 401, 'Session expired: sign in again') }
    if (payload.typ !== 'developer' || !payload.sub) return sendError(res, 401, 'Not a developer session')
    const dev = await prisma.developerAccount.findUnique({ where: { id: payload.sub }, select: DEV_SELECT })
    if (!dev || dev.status === 'deleted') return sendError(res, 401, 'Account not found')
    res.locals['developer'] = dev satisfies DeveloperContext
    next()
  } catch (err) { next(err) }
}

/** Portal calls that hand out credentials or data need an approved account. */
export const requireApproved: RequestHandler = (_req, res, next) => {
  const dev = developerOf(res)
  if (dev.status === 'approved') return next()
  return sendError(res, 403, dev.status === 'suspended'
    ? 'This account is suspended. Contact the Logistics team.'
    : 'This account is awaiting approval by the Logistics team.')
}

export const KEY_PREFIX = 'rk_live_'

export function mintApiKey(): { key: string; prefix: string; hash: string } {
  const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`
  return { key, prefix: key.slice(0, KEY_PREFIX.length + 6), hash: hashToken(key) }
}

function keyFrom(req: Request): string | null {
  const x = req.headers['x-api-key']
  if (typeof x === 'string' && x.trim()) return x.trim()
  const header = req.headers.authorization
  return header?.startsWith('Bearer ') ? header.slice(7).trim() : null
}

/** Write one developer_requests row when the response is finished. */
function logRequest(req: Request, res: Response, developerId: string, keyId: string | null, started: number) {
  res.on('finish', () => {
    const error = typeof res.locals['logError'] === 'string' ? res.locals['logError'] as string : null
    prisma.developerRequest.create({
      data: {
        developerId, keyId, method: req.method, path: req.originalUrl.split('?')[0]!.slice(0, 300),
        status: res.statusCode, durationMs: Date.now() - started, error: error?.slice(0, 500) ?? null,
      },
    }).catch((err) => logger.warn({ err }, 'Developer request could not be logged'))
  })
}

/** Refuse, and say why in the developer's request log too. */
function refuse(res: Response, status: number, message: string) {
  res.locals['logError'] = message
  sendError(res, status, message)
}

/** Data API calls: `X-Api-Key: rk_live_…` or `Authorization: Bearer rk_live_…`. */
export const apiKeyAuth: RequestHandler = async (req, res, next) => {
  const started = Date.now()
  try {
    const raw = keyFrom(req)
    if (!raw || !raw.startsWith(KEY_PREFIX)) return sendError(res, 401, 'Send your API key in X-Api-Key')
    const key = await prisma.developerApiKey.findUnique({
      where: { keyHash: hashToken(raw) },
      select: { id: true, revokedAt: true, developer: { select: DEV_SELECT } },
    })
    if (!key) return sendError(res, 401, 'Unknown API key')
    logRequest(req, res, key.developer.id, key.id, started)
    if (key.revokedAt) return refuse(res, 401, 'This API key was revoked')
    if (key.developer.status !== 'approved') {
      return refuse(res, 403, key.developer.status === 'suspended' ? 'Account suspended'
        : key.developer.status === 'deleted' ? 'Account deleted' : 'Account awaiting approval')
    }
    res.locals['developer'] = { ...key.developer, keyId: key.id } satisfies DeveloperContext
    // At most one write a minute per key for "last used".
    prisma.developerApiKey.updateMany({
      where: { id: key.id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(Date.now() - 60_000) } }] },
      data: { lastUsedAt: new Date() },
    }).catch(() => {})
    next()
  } catch (err) { next(err) }
}

/** For handlers behind apiKeyAuth: note why a call failed, for the request log. */
export function failed(res: Response, status: number, message: string) {
  refuse(res, status, message)
}



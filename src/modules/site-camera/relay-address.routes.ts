import { Router, type RequestHandler } from 'express'
import { timingSafeEqual } from 'crypto'
import { env } from '../../config/env.js'
import { sendSuccess } from '../../core/response/response.js'
import { BadRequestError, NotFoundError, UnauthorizedError } from '../../core/errors/errors.js'
import { relayBase, relayUrlProblem, setRelayBase } from './relay-address.js'

/**
 * The camera relay reporting where it is. Called by the relay's keeper, not by
 * a person, so it is not under an organisation and asks for no user session:
 * it holds `X-Relay-Token`, which must equal UNIFI_RELAY_TOKEN.
 *
 *   PUT /api/v1/site-camera-relay   { "url": "https://<name>.trycloudflare.com" }
 *   GET /api/v1/site-camera-relay   -> the address the server hands out now
 *
 * With no UNIFI_RELAY_TOKEN set the routes answer 404, as if absent.
 * See relay-address.ts for what may be pushed and why it wins over the env.
 */

function tokenMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  if (a.length !== b.length) { timingSafeEqual(b, b); return false }
  return timingSafeEqual(a, b)
}

export const requireRelayToken: RequestHandler = (req, _res, next) => {
  const expected = env.UNIFI_RELAY_TOKEN
  if (!expected) return next(new NotFoundError('Route'))
  if (!tokenMatches(req.headers['x-relay-token'], expected)) return next(new UnauthorizedError('Invalid relay token'))
  next()
}

const current: RequestHandler = (_req, res) => {
  sendSuccess(res, { url: relayBase() || null })
}

const update: RequestHandler = async (req, res, next) => {
  try {
    const url = (req.body as { url?: unknown } | undefined)?.url
    const problem = relayUrlProblem(url)
    if (problem) throw new BadRequestError(problem)
    sendSuccess(res, await setRelayBase(url as string))
  } catch (err) { next(err) }
}

const router = Router()
router.get('/', requireRelayToken, current)
router.put('/', requireRelayToken, update)
export default router

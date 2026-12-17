/**
 * Partners manage their own push subscriptions. Nothing is configured on our
 * side: FactorySuite registers the URL it wants our events at.
 *
 *   POST   /webhook/subscriptions          { url, events?, name? }  → { id, secret, … }
 *   GET    /webhook/subscriptions                                    → their subscriptions (no secrets)
 *   PATCH  /webhook/subscriptions/:id      { url?, events?, active?, rotateSecret? }
 *   DELETE /webhook/subscriptions/:id
 *
 * Authenticated like FactorySuite's webhooks to us (middleware/webhookAuth):
 * either of its secrets, as a header or as an HMAC of the body.
 *
 * The signing secret is ours to generate and is returned ONCE, on create and on
 * rotation. Every push to the URL is signed with it (X-Signature: sha256=…),
 * so FactorySuite can tell our events from anyone else's. A subscription gets
 * events recorded from the moment it exists; the pull feed has the history.
 */

import type { Request, Response, NextFunction } from 'express'
import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { sendError, sendSuccess } from '../../core/response/response.js'
import { EVENT_TYPES } from './event-types.js'

/** Every partner authenticates with a FactorySuite webhook secret today. */
const OWNER = 'factorysuite'

export const newSecret = () => `whsec_${randomBytes(32).toString('base64url')}`

/**
 * Where we are willing to POST: http or https, never to this box or a private
 * network. A subscription is an instruction to make our server send requests,
 * so it must not be a way to reach what only the server can reach. Every body
 * is signed, so a plain-http receiver can still tell our events from forgeries.
 *
 * TEST_HOOK_URL is a pseudo URL for a developer with no server yet: deliveries
 * to it never leave this box and are logged as answered 200, so the activity
 * log shows events arriving before they point a hook at a real address.
 */
export const TEST_HOOK_URL = 'test://inbox'
export const isTestHook = (url: string) => url === TEST_HOOK_URL

export function urlProblem(raw: string): string | null {
  if (isTestHook(raw)) return null
  let u: URL
  try { u = new URL(raw) } catch { return 'url must be an absolute URL' }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return `url must be http, https or ${TEST_HOOK_URL}`
  if (u.username || u.password) return 'url must not carry credentials'
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    return 'url must be a public address'
  }
  if (isIP(host) && privateIp(host)) return 'url must be a public address'
  return null
}

function privateIp(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase()
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:')
  }
  const [a, b] = ip.split('.').map(Number) as [number, number]
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

export const eventsSchema = z.array(z.string().refine((e) => e === '*' || (EVENT_TYPES as readonly string[]).includes(e), {
  message: `events must be '*' or among: ${EVENT_TYPES.join(', ')}`,
})).min(1).max(20)

const createSchema = z.object({
  url: z.string().max(2000),
  events: eventsSchema.default(['*']),
  name: z.string().trim().max(120).optional(),
})

const updateSchema = z.object({
  url: z.string().max(2000).optional(),
  events: eventsSchema.optional(),
  name: z.string().trim().max(120).optional(),
  active: z.boolean().optional(),
  rotateSecret: z.boolean().optional(),
})

export const view = (s: { id: string; name: string | null; url: string; events: string[]; active: boolean; createdAt: Date; updatedAt: Date }) => ({
  id: s.id, name: s.name, url: s.url, events: s.events, active: s.active,
  createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString(),
})

export const SELECT = { id: true, name: true, url: true, events: true, active: true, createdAt: true, updatedAt: true } as const

export async function createSubscription(req: Request, res: Response, next: NextFunction) {
  try {
    const body = createSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, body.error.issues[0]?.message ?? 'Invalid subscription')
    const problem = urlProblem(body.data.url)
    if (problem) return sendError(res, 400, problem)
    const secret = newSecret()
    const sub = await prisma.eventSubscription.create({
      data: { owner: OWNER, name: body.data.name ?? null, url: body.data.url, secret, events: body.data.events },
      select: SELECT,
    })
    logger.info({ subscriptionId: sub.id, url: sub.url, events: sub.events }, 'Event subscription created')
    sendSuccess(res, { ...view(sub), secret, signature: 'X-Signature: sha256=<hex HMAC-SHA256 of the raw body, keyed with secret>' }, 201)
  } catch (err) { next(err) }
}

export async function listSubscriptions(_req: Request, res: Response, next: NextFunction) {
  try {
    const subs = await prisma.eventSubscription.findMany({
      where: { owner: OWNER, developerId: null, deletedAt: null }, select: SELECT, orderBy: { createdAt: 'asc' },
    })
    // Delivery health per subscription: what is waiting, and the last failure.
    const pending = await prisma.eventDelivery.groupBy({
      by: ['subscriptionId'], where: { subscriptionId: { in: subs.map((s) => s.id) }, nextAttemptAt: { not: null } }, _count: true,
    })
    const waiting = new Map(pending.map((p) => [p.subscriptionId, p._count]))
    sendSuccess(res, { subscriptions: subs.map((s) => ({ ...view(s), pendingDeliveries: waiting.get(s.id) ?? 0 })) })
  } catch (err) { next(err) }
}

async function owned(id: string) {
  return prisma.eventSubscription.findFirst({ where: { id, owner: OWNER, developerId: null, deletedAt: null }, select: { id: true } })
}

export async function updateSubscription(req: Request, res: Response, next: NextFunction) {
  try {
    const id = String(req.params['id'])
    const body = updateSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, body.error.issues[0]?.message ?? 'Invalid update')
    if (!(await owned(id))) return sendError(res, 404, 'Subscription not found')
    if (body.data.url) {
      const problem = urlProblem(body.data.url)
      if (problem) return sendError(res, 400, problem)
    }
    const secret = body.data.rotateSecret ? newSecret() : null
    const sub = await prisma.eventSubscription.update({
      where: { id },
      data: {
        ...(body.data.url ? { url: body.data.url } : {}),
        ...(body.data.events ? { events: body.data.events } : {}),
        ...(body.data.name !== undefined ? { name: body.data.name } : {}),
        ...(body.data.active !== undefined ? { active: body.data.active } : {}),
        ...(secret ? { secret } : {}),
      },
      select: SELECT,
    })
    // Paused: what was waiting is not sent. It stays on the pull feed.
    if (body.data.active === false) await stopDeliveries(id)
    logger.info({ subscriptionId: id, changed: Object.keys(body.data) }, 'Event subscription updated')
    sendSuccess(res, { ...view(sub), ...(secret ? { secret } : {}) })
  } catch (err) { next(err) }
}

export async function deleteSubscription(req: Request, res: Response, next: NextFunction) {
  try {
    const id = String(req.params['id'])
    if (!(await owned(id))) return sendError(res, 404, 'Subscription not found')
    await prisma.eventSubscription.update({ where: { id }, data: { active: false, deletedAt: new Date() } })
    await stopDeliveries(id)
    logger.info({ subscriptionId: id }, 'Event subscription deleted')
    sendSuccess(res, { id, deleted: true })
  } catch (err) { next(err) }
}

export async function stopDeliveries(subscriptionId: string) {
  await prisma.eventDelivery.updateMany({
    where: { subscriptionId, nextAttemptAt: { not: null } },
    data: { nextAttemptAt: null, lastError: 'Subscription paused or deleted before delivery' },
  })
}

/**
 * Active subscriptions that want an event of this type from this organisation.
 * FactorySuite's own (no developer account) get every organisation; a
 * developer's only those it was approved for, and only while approved.
 */
export async function subscribersOf(type: string, organisationId: string): Promise<string[]> {
  const subs = await prisma.eventSubscription.findMany({
    where: {
      active: true, deletedAt: null,
      AND: [
        { OR: [{ events: { has: type } }, { events: { has: '*' } }] },
        { OR: [{ developerId: null }, { developer: { status: 'approved', organisationIds: { has: organisationId } } }] },
      ],
    },
    select: { id: true },
  })
  return subs.map((s) => s.id)
}

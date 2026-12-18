/**
 * The developer portal (/developers in the web app).
 *
 *   POST  /api/v1/developers/signup        { email, password, name?, company?, intendedUse?, mode? }
 *   POST  /api/v1/developers/login         { email, password }
 *   GET   /api/v1/developers/me            account, organisations, keys, hooks, delivery health
 *   PATCH /api/v1/developers/me            { name?, company?, mode? }   mode: api | hooks | both
 *   POST  /api/v1/developers/me/password   { currentPassword, newPassword }
 *
 *   POST   /api/v1/developers/keys              { label }  → key, once
 *   DELETE /api/v1/developers/keys/:id          revoke
 *   POST   /api/v1/developers/hooks             { url, events?, name? } → secret, once
 *   PATCH  /api/v1/developers/hooks/:id         { url?, events?, name?, active?, rotateSecret? }
 *   DELETE /api/v1/developers/hooks/:id
 *   POST   /api/v1/developers/hooks/:id/test    a signed event.ping, answered inline
 *
 *   GET  /api/v1/developers/deliveries?result=failed|ok&hook=&before=&limit=
 *   POST /api/v1/developers/deliveries/:id/retry
 *   GET  /api/v1/developers/requests?result=failed|ok&before=&limit=
 *
 * Signing up gives a session straight away, so the developer can read the docs
 * and see where their account stands; keys and hooks wait for approval
 * (developer.admin).
 */

import type { Request, Response, NextFunction } from 'express'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { sendError, sendSuccess } from '../../core/response/response.js'
import { developerOf, signDeveloperSession, mintApiKey } from './developer.auth.js'
import { eventsSchema, isTestHook, newSecret, stopDeliveries, urlProblem } from '../integration-events/subscriptions.js'
import { retryDelivery, sign } from '../integration-events/integration-events.push.js'
import { fetchErrorText } from '../../lib/fetch-error.js'

const MAX_KEYS = 10
const MAX_HOOKS = 5
const BCRYPT_ROUNDS = 12
/** Compared against when the email is unknown, so both answers take as long. */
let dummyHash: Promise<string> | null = null
const dummy = () => (dummyHash ??= bcrypt.hash('not-a-real-password', BCRYPT_ROUNDS))

const email = z.string().trim().toLowerCase().email().max(254)
const password = z.string().min(10, 'Password must be at least 10 characters').max(200)
// 'both': they pull the feed and take hooks. Display only, like the other two: both work once approved
const mode = z.enum(['hooks', 'api', 'both'])

const signupSchema = z.object({
  email, password,
  // Optional: the sign-up form asks only for email and password. Without one
  // the account is named from the address, and Overview renames it.
  name: z.string().trim().min(2).max(120).optional(),
  company: z.string().trim().max(160).optional(),
  intendedUse: z.string().trim().max(1000).optional(),
  mode: mode.default('api'),
})
const loginSchema = z.object({ email, password: z.string().min(1).max(200) })
const updateMeSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  company: z.string().trim().max(160).optional(),
  mode: mode.optional(),
})
const passwordSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword: password })
const keySchema = z.object({ label: z.string().trim().min(1).max(80) })
const hookSchema = z.object({
  url: z.string().max(2000),
  events: eventsSchema.default(['*']),
  name: z.string().trim().max(120).optional(),
})
const hookUpdateSchema = z.object({
  url: z.string().max(2000).optional(),
  events: eventsSchema.optional(),
  name: z.string().trim().max(120).optional(),
  active: z.boolean().optional(),
  rotateSecret: z.boolean().optional(),
})
const logQuery = z.object({
  result: z.enum(['all', 'failed', 'ok']).default('all'),
  hook: z.string().uuid().optional(),
  before: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

const first = (e: z.ZodError) => e.issues[0]?.message ?? 'Invalid request'

const accountView = (d: {
  id: string; email: string; name: string; company: string | null; status: string; mode: string
  intendedUse: string | null; statusNote: string | null; approvedAt: Date | null; createdAt: Date
}) => ({
  id: d.id, email: d.email, name: d.name, company: d.company, status: d.status, mode: d.mode,
  intendedUse: d.intendedUse, statusNote: d.statusNote,
  approvedAt: d.approvedAt?.toISOString() ?? null, createdAt: d.createdAt.toISOString(),
})

const ACCOUNT_SELECT = {
  id: true, email: true, name: true, company: true, status: true, mode: true, intendedUse: true,
  statusNote: true, approvedAt: true, createdAt: true, organisationIds: true,
} as const

const HOOK_SELECT = { id: true, name: true, url: true, events: true, active: true, createdAt: true, updatedAt: true } as const

const hookView = (s: { id: string; name: string | null; url: string; events: string[]; active: boolean; createdAt: Date; updatedAt: Date }) => ({
  id: s.id, name: s.name, url: s.url, events: s.events, active: s.active,
  createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString(),
})

// ── Account ────────────────────────────────────────────────────────────────

export async function signup(req: Request, res: Response, next: NextFunction) {
  try {
    const body = signupSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, first(body.error))
    const { email, password, company, intendedUse, mode } = body.data
    const name = body.data.name ?? email.split('@')[0]!.slice(0, 120)
    if (await prisma.developerAccount.findUnique({ where: { email }, select: { id: true } })) {
      return sendError(res, 409, 'An account with this email already exists. Sign in instead.')
    }
    const dev = await prisma.developerAccount.create({
      data: {
        email, name, company: company || null, intendedUse: intendedUse || null, mode,
        passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS), organisationIds: [],
      },
      select: ACCOUNT_SELECT,
    })
    logger.info({ developerId: dev.id, email, company }, 'Developer account signed up; awaiting approval')
    sendSuccess(res, { token: signDeveloperSession(dev), account: accountView(dev) }, 201)
  } catch (err) { next(err) }
}

export async function login(req: Request, res: Response, next: NextFunction) {
  try {
    const body = loginSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, 'Enter your email and password')
    const dev = await prisma.developerAccount.findUnique({ where: { email: body.data.email }, select: { ...ACCOUNT_SELECT, passwordHash: true } })
    const ok = await bcrypt.compare(body.data.password, dev?.passwordHash ?? await dummy())
    if (!dev || !ok) return sendError(res, 401, 'Email or password is wrong')
    if (dev.status === 'deleted') return sendError(res, 403, 'This account was deleted. Contact the Logistics team.')
    await prisma.developerAccount.update({ where: { id: dev.id }, data: { lastLoginAt: new Date() } })
    sendSuccess(res, { token: signDeveloperSession(dev), account: accountView(dev) })
  } catch (err) { next(err) }
}

export async function me(_req: Request, res: Response, next: NextFunction) {
  try {
    const { id } = developerOf(res)
    const dev = await prisma.developerAccount.findUniqueOrThrow({ where: { id }, select: ACCOUNT_SELECT })
    const [orgs, keys, hooks] = await Promise.all([
      dev.organisationIds.length
        ? prisma.organisation.findMany({ where: { id: { in: dev.organisationIds } }, select: { id: true, name: true, code: true }, orderBy: { name: 'asc' } })
        : [],
      prisma.developerApiKey.findMany({
        where: { developerId: id }, orderBy: { createdAt: 'desc' },
        select: { id: true, label: true, prefix: true, createdAt: true, lastUsedAt: true, revokedAt: true },
      }),
      prisma.eventSubscription.findMany({ where: { developerId: id, deletedAt: null }, select: HOOK_SELECT, orderBy: { createdAt: 'asc' } }),
    ])
    sendSuccess(res, {
      account: accountView(dev),
      organisations: orgs,
      keys: keys.map((k) => ({
        id: k.id, label: k.label, prefix: k.prefix, createdAt: k.createdAt.toISOString(),
        lastUsedAt: k.lastUsedAt?.toISOString() ?? null, revokedAt: k.revokedAt?.toISOString() ?? null,
      })),
      hooks: hooks.map(hookView),
      health: await health(id, hooks.map((h) => h.id)),
    })
  } catch (err) { next(err) }
}

/** The last 24 hours at a glance, for the top of the portal. */
async function health(developerId: string, hookIds: string[]) {
  const since = new Date(Date.now() - 24 * 3_600_000)
  const [okPush, failedPush, pending, lastOk, lastFail, okCalls, failedCalls] = await Promise.all([
    prisma.deliveryAttempt.count({ where: { subscriptionId: { in: hookIds }, at: { gte: since }, ok: true } }),
    prisma.deliveryAttempt.count({ where: { subscriptionId: { in: hookIds }, at: { gte: since }, ok: false } }),
    prisma.eventDelivery.count({ where: { subscriptionId: { in: hookIds }, nextAttemptAt: { not: null } } }),
    prisma.deliveryAttempt.findFirst({ where: { subscriptionId: { in: hookIds }, ok: true }, orderBy: { at: 'desc' }, select: { at: true } }),
    prisma.deliveryAttempt.findFirst({ where: { subscriptionId: { in: hookIds }, ok: false }, orderBy: { at: 'desc' }, select: { at: true, error: true } }),
    prisma.developerRequest.count({ where: { developerId, at: { gte: since }, status: { lt: 400 } } }),
    prisma.developerRequest.count({ where: { developerId, at: { gte: since }, status: { gte: 400 } } }),
  ])
  return {
    deliveries24h: { ok: okPush, failed: failedPush, pending },
    lastDeliveredAt: lastOk?.at.toISOString() ?? null,
    lastFailure: lastFail ? { at: lastFail.at.toISOString(), error: lastFail.error } : null,
    requests24h: { ok: okCalls, failed: failedCalls },
  }
}

export async function updateMe(req: Request, res: Response, next: NextFunction) {
  try {
    const body = updateMeSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, first(body.error))
    const dev = await prisma.developerAccount.update({
      where: { id: developerOf(res).id },
      data: {
        ...(body.data.name ? { name: body.data.name } : {}),
        ...(body.data.company !== undefined ? { company: body.data.company || null } : {}),
        ...(body.data.mode ? { mode: body.data.mode } : {}),
      },
      select: ACCOUNT_SELECT,
    })
    sendSuccess(res, { account: accountView(dev) })
  } catch (err) { next(err) }
}

export async function changePassword(req: Request, res: Response, next: NextFunction) {
  try {
    const body = passwordSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, first(body.error))
    const { id } = developerOf(res)
    const dev = await prisma.developerAccount.findUniqueOrThrow({ where: { id }, select: { passwordHash: true } })
    if (!(await bcrypt.compare(body.data.currentPassword, dev.passwordHash))) return sendError(res, 400, 'Current password is wrong')
    await prisma.developerAccount.update({ where: { id }, data: { passwordHash: await bcrypt.hash(body.data.newPassword, BCRYPT_ROUNDS) } })
    sendSuccess(res, { changed: true })
  } catch (err) { next(err) }
}

// ── API keys ───────────────────────────────────────────────────────────────

export async function createKey(req: Request, res: Response, next: NextFunction) {
  try {
    const body = keySchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, first(body.error))
    const { id: developerId } = developerOf(res)
    const live = await prisma.developerApiKey.count({ where: { developerId, revokedAt: null } })
    if (live >= MAX_KEYS) return sendError(res, 400, `At most ${MAX_KEYS} keys: revoke one first`)
    const { key, prefix, hash } = mintApiKey()
    const row = await prisma.developerApiKey.create({
      data: { developerId, label: body.data.label, prefix, keyHash: hash },
      select: { id: true, label: true, prefix: true, createdAt: true },
    })
    logger.info({ developerId, keyId: row.id }, 'Developer API key created')
    sendSuccess(res, { id: row.id, label: row.label, prefix: row.prefix, createdAt: row.createdAt.toISOString(), key }, 201)
  } catch (err) { next(err) }
}

export async function revokeKey(req: Request, res: Response, next: NextFunction) {
  try {
    const { id: developerId } = developerOf(res)
    const { count } = await prisma.developerApiKey.updateMany({
      where: { id: String(req.params['id']), developerId, revokedAt: null }, data: { revokedAt: new Date() },
    })
    if (!count) return sendError(res, 404, 'Key not found')
    logger.info({ developerId, keyId: req.params['id'] }, 'Developer API key revoked')
    sendSuccess(res, { id: req.params['id'], revoked: true })
  } catch (err) { next(err) }
}

// ── Hooks ──────────────────────────────────────────────────────────────────

async function ownHook(res: Response, id: string) {
  return prisma.eventSubscription.findFirst({
    where: { id, developerId: developerOf(res).id, deletedAt: null }, select: { id: true, url: true, secret: true },
  })
}

export async function createHook(req: Request, res: Response, next: NextFunction) {
  try {
    const body = hookSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, first(body.error))
    const problem = urlProblem(body.data.url)
    if (problem) return sendError(res, 400, problem)
    const { id: developerId } = developerOf(res)
    const count = await prisma.eventSubscription.count({ where: { developerId, deletedAt: null } })
    if (count >= MAX_HOOKS) return sendError(res, 400, `At most ${MAX_HOOKS} hooks: delete one first`)
    const secret = newSecret()
    const hook = await prisma.eventSubscription.create({
      data: { owner: `developer:${developerId}`, developerId, name: body.data.name ?? null, url: body.data.url, secret, events: body.data.events },
      select: HOOK_SELECT,
    })
    logger.info({ developerId, subscriptionId: hook.id, url: hook.url }, 'Developer hook created')
    sendSuccess(res, { ...hookView(hook), secret }, 201)
  } catch (err) { next(err) }
}

export async function updateHook(req: Request, res: Response, next: NextFunction) {
  try {
    const id = String(req.params['id'])
    const body = hookUpdateSchema.safeParse(req.body)
    if (!body.success) return sendError(res, 400, first(body.error))
    if (!(await ownHook(res, id))) return sendError(res, 404, 'Hook not found')
    if (body.data.url) {
      const problem = urlProblem(body.data.url)
      if (problem) return sendError(res, 400, problem)
    }
    const secret = body.data.rotateSecret ? newSecret() : null
    const hook = await prisma.eventSubscription.update({
      where: { id },
      data: {
        ...(body.data.url ? { url: body.data.url } : {}),
        ...(body.data.events ? { events: body.data.events } : {}),
        ...(body.data.name !== undefined ? { name: body.data.name || null } : {}),
        ...(body.data.active !== undefined ? { active: body.data.active } : {}),
        ...(secret ? { secret } : {}),
      },
      select: HOOK_SELECT,
    })
    if (body.data.active === false) await stopDeliveries(id)
    logger.info({ developerId: developerOf(res).id, subscriptionId: id, changed: Object.keys(body.data) }, 'Developer hook updated')
    sendSuccess(res, { ...hookView(hook), ...(secret ? { secret } : {}) })
  } catch (err) { next(err) }
}

export async function deleteHook(req: Request, res: Response, next: NextFunction) {
  try {
    const id = String(req.params['id'])
    if (!(await ownHook(res, id))) return sendError(res, 404, 'Hook not found')
    await prisma.eventSubscription.update({ where: { id }, data: { active: false, deletedAt: new Date() } })
    await stopDeliveries(id)
    sendSuccess(res, { id, deleted: true })
  } catch (err) { next(err) }
}

/**
 * Send a signed event.ping to the hook now and report what it answered. Not
 * recorded as an event or a delivery: it exists to check signature handling.
 */
export async function testHook(req: Request, res: Response, next: NextFunction) {
  try {
    const hook = await ownHook(res, String(req.params['id']))
    if (!hook) return sendError(res, 404, 'Hook not found')
    const id = crypto.randomUUID()
    const body = JSON.stringify({ version: 1, eventId: id, event: 'event.ping', occurredAt: new Date().toISOString(), data: { hello: 'from Logistics' } })
    const started = Date.now()
    let status: number | null = null
    let error: string | null = null
    try {
      if (isTestHook(hook.url)) status = 200 // the pseudo URL: nothing leaves this box
      else {
      const r = await fetch(hook.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', 'x-event-id': id, 'x-event-type': 'event.ping',
          'x-subscription-id': hook.id, 'x-signature': sign(body, hook.secret),
        },
        body, redirect: 'manual', signal: AbortSignal.timeout(10_000),
      })
      status = r.status
      if (!r.ok) error = `HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 300)}`
      }
    } catch (err) {
      error = fetchErrorText(err, 10_000)
    }
    sendSuccess(res, { ok: !error, status, error, durationMs: Date.now() - started })
  } catch (err) { next(err) }
}

// ── Logs ───────────────────────────────────────────────────────────────────

export async function deliveries(req: Request, res: Response, next: NextFunction) {
  try {
    const q = logQuery.safeParse(req.query)
    if (!q.success) return sendError(res, 400, first(q.error))
    const { result, hook, before, limit } = q.data
    const mine = await prisma.eventSubscription.findMany({ where: { developerId: developerOf(res).id }, select: { id: true, url: true, name: true } })
    const ids = hook ? mine.filter((h) => h.id === hook).map((h) => h.id) : mine.map((h) => h.id)
    const rows = await prisma.deliveryAttempt.findMany({
      where: {
        subscriptionId: { in: ids },
        ...(result === 'failed' ? { ok: false } : result === 'ok' ? { ok: true } : {}),
        ...(before ? { at: { lt: before } } : {}),
      },
      orderBy: { at: 'desc' },
      take: limit,
      select: {
        id: true, deliveryId: true, subscriptionId: true, eventId: true, eventType: true, attempt: true,
        at: true, ok: true, status: true, durationMs: true, error: true, manual: true,
        delivery: { select: { deliveredAt: true, nextAttemptAt: true } },
      },
    })
    const byId = new Map(mine.map((h) => [h.id, h]))
    sendSuccess(res, {
      attempts: rows.map((r) => ({
        id: r.id, deliveryId: r.deliveryId, eventId: r.eventId, event: r.eventType, attempt: r.attempt,
        at: r.at.toISOString(), ok: r.ok, status: r.status, durationMs: r.durationMs, error: r.error, manual: r.manual,
        hook: { id: r.subscriptionId, url: byId.get(r.subscriptionId)?.url ?? null, name: byId.get(r.subscriptionId)?.name ?? null },
        // Where the delivery stands now, which a later attempt may have changed.
        delivery: r.delivery.deliveredAt ? 'delivered' : r.delivery.nextAttemptAt ? 'retrying' : 'stopped',
        nextAttemptAt: r.delivery.nextAttemptAt?.toISOString() ?? null,
      })),
      before: rows.length === limit ? rows[rows.length - 1]!.at.toISOString() : null,
    })
  } catch (err) { next(err) }
}

export async function retry(req: Request, res: Response, next: NextFunction) {
  try {
    const id = String(req.params['id'])
    const owned = await prisma.eventDelivery.findFirst({ where: { id, subscription: { developerId: developerOf(res).id, deletedAt: null } }, select: { id: true } })
    if (!owned) return sendError(res, 404, 'Delivery not found')
    const result = await retryDelivery(id)
    const last = await prisma.deliveryAttempt.findFirst({ where: { deliveryId: id }, orderBy: { at: 'desc' }, select: { ok: true, status: true, error: true, at: true } })
    sendSuccess(res, { result, attempt: last ? { ...last, at: last.at.toISOString() } : null })
  } catch (err) { next(err) }
}

export async function requests(req: Request, res: Response, next: NextFunction) {
  try {
    const q = logQuery.safeParse(req.query)
    if (!q.success) return sendError(res, 400, first(q.error))
    const { result, before, limit } = q.data
    const rows = await prisma.developerRequest.findMany({
      where: {
        developerId: developerOf(res).id,
        ...(result === 'failed' ? { status: { gte: 400 } } : result === 'ok' ? { status: { lt: 400 } } : {}),
        ...(before ? { at: { lt: before } } : {}),
      },
      orderBy: { at: 'desc' },
      take: limit,
      select: { id: true, keyId: true, method: true, path: true, status: true, durationMs: true, error: true, at: true },
    })
    sendSuccess(res, {
      requests: rows.map((r) => ({ ...r, ok: r.status < 400, at: r.at.toISOString() })),
      before: rows.length === limit ? rows[rows.length - 1]!.at.toISOString() : null,
    })
  } catch (err) { next(err) }
}

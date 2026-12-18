/**
 * Push delivery: each event_deliveries row is one event owed to one partner
 * subscription (subscriptions.ts). The partner chose the URL; we sign with the
 * secret we gave it at subscription:
 *
 *   POST <subscription url>
 *   X-Event-Id, X-Event-Type, X-Subscription-Id
 *   X-Signature: sha256=<hex HMAC-SHA256 of the exact body, keyed with the secret>
 *
 * A 2xx is delivery; anything else, or no answer in 10 s, is retried with
 * backoff (30 s doubling to 1 h) for up to 3 days, then given up and logged.
 * The event stays on the pull feed either way.
 *
 * Delivery is not acknowledgement: that is the partner's own
 * event.probe.acknowledged, naming its job card (integration-events.ack).
 *
 * Every attempt is written to delivery_attempts (status, time, how long, the
 * error) so a developer can see on the portal what failed and when. A
 * subscription made by a developer account is only sent to while that account
 * is approved.
 *
 * Runs only on the server that runs the scheduled jobs (leader lock); each row
 * is still claimed with a guarded update, so a stray second sender skips it.
 */

import { createHmac } from 'node:crypto'
import { env } from '../../config/env.js'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { isTestHook } from './subscriptions.js'
import { fetchErrorText } from '../../lib/fetch-error.js'

const TIMEOUT_MS = 10_000
const BATCH = 25
const GIVE_UP_AFTER_MS = 3 * 24 * 3_600_000
/** While a row is being sent, it is not due again for this long. */
const LEASE_MS = 60_000
/** Attempt and request logs are kept this long. */
const LOG_KEEP_MS = 30 * 24 * 3_600_000

export function sign(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

/** Wait before attempt n+1, after n failed attempts: 30 s, 60 s, … capped at 1 h. */
export function backoffMs(attempts: number): number {
  return Math.min(3_600_000, 30_000 * 2 ** Math.max(0, attempts - 1))
}

type Row = {
  id: string; attempts: number; createdAt: Date; nextAttemptAt: Date | null
  event: { id: string; type: string; payload: unknown }
  subscription: {
    id: string; url: string; secret: string; active: boolean; deletedAt: Date | null
    developer: { status: string } | null
  }
}

const ROW_SELECT = {
  id: true, attempts: true, createdAt: true, nextAttemptAt: true,
  event: { select: { id: true, type: true, payload: true } },
  subscription: { select: { id: true, url: true, secret: true, active: true, deletedAt: true, developer: { select: { status: true } } } },
} as const

async function sendOne(row: Row, now: Date, manual = false): Promise<'sent' | 'retry' | 'gave_up' | 'skipped'> {
  // Claim it: only the sender that moves nextAttemptAt from the value it read sends it.
  const { count } = await prisma.eventDelivery.updateMany({
    where: { id: row.id, nextAttemptAt: row.nextAttemptAt },
    data: { nextAttemptAt: new Date(now.getTime() + LEASE_MS) },
  })
  if (!count) return 'skipped'
  const sub = row.subscription
  const stopped = !sub.active || sub.deletedAt ? 'Subscription paused or deleted'
    : sub.developer && sub.developer.status !== 'approved' ? 'Developer account not approved'
    : null
  if (stopped) {
    await prisma.eventDelivery.update({ where: { id: row.id }, data: { nextAttemptAt: null, lastError: stopped } })
    return 'skipped'
  }

  const body = JSON.stringify(row.event.payload)
  const attempts = row.attempts + 1
  let status: number | null = null
  let error: string | null = null
  const started = Date.now()
  try {
    if (isTestHook(sub.url)) {
      // The pseudo URL: nothing is sent; the delivery is logged as answered.
      status = 200
    } else {
    const res = await fetch(sub.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-event-id': row.event.id,
        'x-event-type': row.event.type,
        'x-subscription-id': sub.id,
        'x-signature': sign(body, sub.secret),
      },
      body,
      // Never follow a redirect: the partner registered this URL, not another.
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    status = res.status
    if (!res.ok) error = `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`
    }
  } catch (err) {
    error = fetchErrorText(err, TIMEOUT_MS)
  }
  await prisma.deliveryAttempt.create({
    data: {
      deliveryId: row.id, subscriptionId: sub.id, eventId: row.event.id, eventType: row.event.type,
      attempt: attempts, at: now, ok: !error, status, durationMs: Date.now() - started,
      error: error ? error.slice(0, 1000) : null, manual,
    },
  }).catch((err) => logger.warn({ err, deliveryId: row.id }, 'Delivery attempt could not be logged'))

  if (!error) {
    await prisma.eventDelivery.update({
      where: { id: row.id },
      data: { attempts, deliveredAt: new Date(), status, nextAttemptAt: null, lastError: null },
    })
    return 'sent'
  }
  // A manual retry that fails does not reopen a delivery that was given up.
  const giveUp = now.getTime() - row.createdAt.getTime() > GIVE_UP_AFTER_MS
  await prisma.eventDelivery.update({
    where: { id: row.id },
    data: {
      attempts, status, lastError: error.slice(0, 1000),
      nextAttemptAt: giveUp ? null : new Date(now.getTime() + backoffMs(attempts)),
    },
  })
  const ctx = { eventId: row.event.id, type: row.event.type, subscriptionId: sub.id, attempts, status, error }
  if (giveUp) logger.error(ctx, 'Event push given up; it stays on the pull feed')
  else logger.warn(ctx, 'Event push failed; will retry')
  return giveUp ? 'gave_up' : 'retry'
}

/** One pass: send every due delivery, oldest first. */
export async function pushDue(now = new Date()) {
  const rows = await prisma.eventDelivery.findMany({
    where: { nextAttemptAt: { lte: now } },
    select: ROW_SELECT,
    orderBy: { createdAt: 'asc' },
    take: BATCH,
  })
  const out = { sent: 0, retry: 0, gaveUp: 0 }
  for (const row of rows) {
    const r = await sendOne(row, now)
    if (r === 'sent') out.sent++
    else if (r === 'retry') out.retry++
    else if (r === 'gave_up') out.gaveUp++
  }
  if (out.sent || out.retry || out.gaveUp) logger.info(out, 'Integration events pushed')
  return out
}

/**
 * Send one delivery now, whatever its schedule: the developer pressed Retry.
 * A delivered one is sent again (they may have lost it); one given up gets
 * one more try. Returns null when the delivery is not found.
 */
export async function retryDelivery(deliveryId: string, now = new Date()) {
  const row = await prisma.eventDelivery.findUnique({ where: { id: deliveryId }, select: ROW_SELECT })
  if (!row) return null
  // Make it due now, then send it through the same claim as the loop.
  const due = await prisma.eventDelivery.update({
    where: { id: deliveryId }, data: { nextAttemptAt: now, deliveredAt: null }, select: { nextAttemptAt: true },
  })
  return sendOne({ ...row, nextAttemptAt: due.nextAttemptAt }, now, true)
}

/** Drop attempt and request logs older than 30 days. */
export async function pruneLogs(now = new Date()) {
  const before = new Date(now.getTime() - LOG_KEEP_MS)
  const [a, r] = await Promise.all([
    prisma.deliveryAttempt.deleteMany({ where: { at: { lt: before } } }),
    prisma.developerRequest.deleteMany({ where: { at: { lt: before } } }),
  ])
  if (a.count || r.count) logger.info({ attempts: a.count, requests: r.count }, 'Integration logs pruned')
}

let running = false
let wake: (() => void) | null = null

/** Ask the loop to run now (an event was just recorded) instead of at the next tick. */
export function requestPush() { wake?.() }

export function startIntegrationEventPush(): () => void {
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  let lastPrune = 0
  const tick = async () => {
    if (stopped || running) return
    running = true
    try {
      await pushDue()
      if (Date.now() - lastPrune > 3_600_000) { lastPrune = Date.now(); await pruneLogs() }
    } catch (err) { logger.warn({ err }, 'Integration event push pass failed') } finally { running = false }
    if (!stopped) timer = setTimeout(tick, env.INTEGRATION_EVENTS_PUSH_MS)
  }
  wake = () => { if (timer && !running) { clearTimeout(timer); timer = setTimeout(tick, 0) } }
  timer = setTimeout(tick, 5_000)
  logger.info({ everyMs: env.INTEGRATION_EVENTS_PUSH_MS }, 'Integration event push started')
  return () => { stopped = true; wake = null; if (timer) clearTimeout(timer) }
}

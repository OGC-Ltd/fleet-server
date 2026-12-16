/**
 * Where the camera relay is reachable today, as the relay itself last reported.
 *
 * ## Why the address moves
 *
 * The relay (go2rtc behind a Cloudflare quick tunnel on the office laptop; see
 * docs/unifi-site-cameras.md) gets a NEW random https address whenever its
 * tunnel restarts: a reboot, a network drop it cannot ride out, Cloudflare
 * recycling it. UNIFI_RELAY_URL in the environment cannot follow that without
 * an SSM write and a container recreate (~40 s of 502s for everyone), every
 * time, by hand.
 *
 * So the relay's keeper PUTs its address here when it changes, and the server
 * uses it from the next request on: kept in Redis, so every process and every
 * restart sees it, and read at most every FRESH_MS per process.
 *
 * ## Which wins
 *
 * A pushed address wins over UNIFI_RELAY_URL. The environment is the fallback
 * for a server that has never been told (fresh Redis, no keeper yet). Setting
 * UNIFI_RELAY_URL by hand while a pushed address exists changes nothing; clear
 * the Redis key `unifi:relay-url` (cache db 0) to hand control back to it.
 *
 * ## What may be pushed
 *
 * Only an https origin on a host the relay can actually live on (a quick tunnel
 * under trycloudflare.com, or a named tunnel under raioperations.com). It ends
 * up in every viewer's <video src>, so a stolen token must not be able to point
 * the cameras at an arbitrary site.
 */

import { getCacheRedis } from '../../lib/redis.js'
import { logger } from '../../lib/logger.js'
import { env } from '../../config/env.js'
import { ServiceUnavailableError } from '../../core/errors/errors.js'

export const RELAY_KEY = 'unifi:relay-url'
const FRESH_MS = 10_000
const HOSTS = ['.trycloudflare.com', '.raioperations.com']

let pushed: string | null = null
let readAt = 0

/** The relay's base URL with no trailing slash, or '' when none is known. */
export function relayBase(): string {
  return (pushed ?? env.UNIFI_RELAY_URL ?? '').replace(/\/+$/, '')
}

/**
 * Why `url` may not be the relay's address, or null when it may. Returns the
 * reason in words for the 400, so a keeper log says what to fix.
 */
export function relayUrlProblem(url: unknown): string | null {
  if (typeof url !== 'string' || url.length > 200) return 'url must be a string of at most 200 characters'
  let u: URL
  try { u = new URL(url) } catch { return 'url is not a URL' }
  if (u.protocol !== 'https:') return 'url must be https'
  if (u.username || u.password) return 'url must not carry credentials'
  if (u.pathname !== '/' || u.search || u.hash) return 'url must be an origin, with no path, query or fragment'
  const host = u.hostname.toLowerCase()
  if (!HOSTS.some((h) => host.endsWith(h) && host.length > h.length)) {
    return `url host must end in ${HOSTS.join(' or ')}`
  }
  return null
}

/**
 * Pick up an address another process (or a restart) stored. Cheap enough to
 * await on every camera request: one Redis GET per process per FRESH_MS, and
 * nothing at all without Redis. A Redis failure keeps the address already held.
 */
export async function refreshRelayBase(now = Date.now()): Promise<void> {
  if (now - readAt < FRESH_MS) return
  readAt = now
  const redis = getCacheRedis()
  if (!redis) return
  try {
    const v = await redis.get(RELAY_KEY)
    if (v && relayUrlProblem(v) === null) pushed = v
  } catch (err) {
    logger.warn({ err }, 'relay address: Redis read failed; keeping the one held')
  }
}

/** Store the relay's new address. Throws 503 without Redis: it would not stick. */
export async function setRelayBase(url: string): Promise<{ url: string; previous: string | null; changed: boolean }> {
  const origin = new URL(url).origin
  const redis = getCacheRedis()
  if (!redis) throw new ServiceUnavailableError('Redis is not available; the relay address cannot be stored')
  await refreshRelayBase(0)
  const previous = relayBase() || null
  await redis.set(RELAY_KEY, origin)
  pushed = origin
  readAt = Date.now()
  const changed = previous !== origin
  if (changed) logger.info({ previous, url: origin }, 'relay address changed')
  return { url: origin, previous, changed }
}

/** Tests only: forget what this process holds. */
export function _resetRelayBase(): void {
  pushed = null
  readAt = 0
}

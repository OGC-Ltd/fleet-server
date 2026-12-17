/**
 * Report days: each report's data for one organisation's fleet day, built
 * ahead by the report worker so a report opens on what is held instead of
 * reading it all again (operator, 10 Dec 2026: "by default on report we render
 * the cached data for the past 7 days inclusive the current date ... we drop
 * the oldest day on each new day ... make sure that the cache is kept updated
 * with new data for the current day").
 *
 * The window is KEEP_DAYS fleet days: today and the seven before it, so the
 * reports' default period (the last 7 days, today included) is always held,
 * also in the first minutes after midnight. Each day is one gzipped entry in
 * the Redis cache db, `rday:v1:<report>:<org>:<day>`:
 *
 *  · today is built again on every pass of the worker (REPORT_DAYS_EVERY_MIN);
 *  · a past day is built until it is final (SETTLE_MS after it ended, when
 *    late uploads are in), then left alone;
 *  · a day that leaves the window is deleted at the first pass of the new day,
 *    and expires on its own TTL_S if that pass never comes.
 *
 * Without Redis nothing is held, and every report runs live as before.
 * Nothing here throws: a Redis error reads as "not held".
 */

import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { getCacheRedis } from '../../lib/redis.js'
import { logger } from '../../lib/logger.js'
import { DAY, dayWindow, fleetDayOf } from '../dashcam/fleet-day.js'

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

/** Today and the seven fleet days before it. */
export const KEEP_DAYS = 8
/** A past day is final this long after it ended: trackers out of coverage have uploaded by then. */
export const SETTLE_MS = 3 * 3_600_000
/** A day's entry outlives the window by a day, in case the pass that drops it never runs. */
export const TTL_S = (KEEP_DAYS + 1) * 86_400

/** One report's data for one fleet day. */
export interface HeldDay<T = unknown> {
  day: string
  /** When it was built (ms). */
  builtAt: number
  /** The data covers the day up to here (ms): the build time for today, the day's end before. */
  through: number
  /** Built after the day settled: it will not be built again. */
  final: boolean
  data: T
}

export const dayKey = (report: string, orgId: string, day: string) => `rday:v1:${report}:${orgId}:${day}`

/** The fleet days held for a report at `now`, oldest first, today last. */
export function windowDays(now = Date.now()): string[] {
  const today = dayWindow(fleetDayOf(now)).from
  const out: string[] = []
  for (let i = KEEP_DAYS - 1; i >= 0; i--) out.push(fleetDayOf(today - i * DAY + 12 * 3_600_000))
  return out
}

/** Whether a day built at `at` can be final; `reachMs`: how far past its end the report's day reaches (a night). */
export const settledAt = (day: string, at: number, reachMs = 0) => at >= dayWindow(day).to + reachMs + SETTLE_MS

/** The days held for these fleet days; a day not held is left out. */
export async function readDays<T>(report: string, orgId: string, days: string[]): Promise<HeldDay<T>[]> {
  const redis = getCacheRedis()
  if (!redis || !days.length) return []
  try {
    const raws = await redis.mgetBuffer(...days.map((d) => dayKey(report, orgId, d)))
    const out: HeldDay<T>[] = []
    for (const raw of raws) {
      if (!raw) continue
      try { out.push(JSON.parse((await gunzip(raw)).toString('utf8')) as HeldDay<T>) } catch { /* a broken entry is not held */ }
    }
    return out.sort((a, b) => a.day.localeCompare(b.day))
  } catch (err) {
    logger.warn({ err, report, orgId }, 'report days: read failed')
    return []
  }
}

/** What is held about a day without its data: when it was built and whether it is final. */
export async function heldMeta(report: string, orgId: string, days: string[]): Promise<Map<string, Omit<HeldDay, 'data'>>> {
  const out = new Map<string, Omit<HeldDay, 'data'>>()
  for (const d of await readDays(report, orgId, days)) out.set(d.day, { day: d.day, builtAt: d.builtAt, through: d.through, final: d.final })
  return out
}

export async function keepDay<T>(report: string, orgId: string, held: HeldDay<T>): Promise<boolean> {
  const redis = getCacheRedis()
  if (!redis) return false
  try {
    await redis.set(dayKey(report, orgId, held.day), await gzip(JSON.stringify(held)), 'EX', TTL_S)
    return true
  } catch (err) {
    logger.warn({ err, report, orgId, day: held.day }, 'report days: write failed')
    return false
  }
}

/** Deletes the days just before the window: the oldest goes as a new day starts. */
export async function dropOld(report: string, orgId: string, now = Date.now()): Promise<number> {
  const redis = getCacheRedis()
  if (!redis) return 0
  const first = dayWindow(windowDays(now)[0]!).from
  const old = [1, 2, 3].map((i) => dayKey(report, orgId, fleetDayOf(first - i * DAY + 12 * 3_600_000)))
  try { return await redis.del(...old) } catch { return 0 }
}

/* ── Held weeks ────────────────────────────────────────────────────────────
 * A report the server works out over a whole period in one go (Fuel
 * Consumption Rate, Alarm Distribution, ...) is held as its last 7 fleet days,
 * today included, in one entry, built again on the pass. The day the period
 * starts on moves at midnight, so the oldest day drops out at the first pass
 * of a new day. */

/** One report's answer over its last 7 fleet days. */
export interface HeldWeek<T = unknown> { from: string; to: string; builtAt: number; data: T }

export const weekKey = (report: string, orgId: string) => `rweek:v1:${report}:${orgId}`

/** The last 7 fleet days at `now`, today included: the reports' default period. */
export function weekOf(now = Date.now()): { from: string; to: string } {
  const days = windowDays(now)
  return { from: days[days.length - 7]!, to: days[days.length - 1]! }
}

export async function readWeek<T>(report: string, orgId: string): Promise<HeldWeek<T> | null> {
  const redis = getCacheRedis()
  if (!redis) return null
  try {
    const raw = await redis.getBuffer(weekKey(report, orgId))
    return raw ? JSON.parse((await gunzip(raw)).toString('utf8')) as HeldWeek<T> : null
  } catch (err) {
    logger.warn({ err, report, orgId }, 'report days: week read failed')
    return null
  }
}

export async function keepWeek<T>(report: string, orgId: string, held: HeldWeek<T>): Promise<void> {
  const redis = getCacheRedis()
  if (!redis) return
  try {
    await redis.set(weekKey(report, orgId), await gzip(JSON.stringify(held)), 'EX', 2 * 86_400)
  } catch (err) {
    logger.warn({ err, report, orgId }, 'report days: week write failed')
  }
}

/** Drop a held week when a report's source data changes outside the worker. */
export async function dropWeek(report: string, orgId: string): Promise<void> {
  const redis = getCacheRedis()
  if (!redis) return
  try {
    await redis.del(weekKey(report, orgId))
  } catch (err) {
    logger.warn({ err, report, orgId }, 'report days: week invalidation failed')
  }
}

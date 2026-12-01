/**
 * Work in progress, kept per user in Redis (operator, 1 Dec 2026: "assume that I am generating a
 * report and switch tab or maybe I am editing a file and switch a tab, I should not suffer the
 * consequences ... my data or progress not lost").
 *
 * The page saves what is on it as it changes (a report as built, its corrections and notes, an
 * edited sheet) under a key of its own, and reads it back when it opens again: after a reload, a
 * browser tab Chrome put to sleep, or on another machine. One user's work is theirs alone: the
 * key carries the organisation and the signed-in user, never what the page says.
 *
 * Stored gzipped with a time to live (WORK_STATE_TTL_DAYS, 7 by default): work nobody comes back
 * to goes on its own. Without Redis nothing is kept, and the page says so rather than failing.
 */

import { gzip as gzipCb, gunzip as gunzipCb } from 'node:zlib'
import { promisify } from 'node:util'
import { env } from '../../config/env.js'
import { getCacheRedis } from '../../lib/redis.js'
import { ServiceUnavailableError } from '../../core/errors/errors.js'

const gzip = promisify(gzipCb)
const gunzip = promisify(gunzipCb)

/** A page's own name for what it keeps: "monthly2:2026-11", "sheet:speed:…". */
export const WORK_KEY = /^[A-Za-z0-9:._-]{1,160}$/
/** At most this much JSON a key (a month's report for 650 units is about 1.5 MB). */
export const WORK_MAX_CHARS = 4_000_000

const redisKey = (orgId: string, userId: string, key: string) => `ws:${orgId}:${userId}:${key}`
const ttlSeconds = () => Math.max(1, env.WORK_STATE_TTL_DAYS) * 86_400

function redis() {
  const r = getCacheRedis()
  if (!r) throw new ServiceUnavailableError('Work in progress is not being kept right now')
  return r
}

export interface WorkState {
  key: string
  data: unknown
  savedAt: string | null
}

/** What was kept under `key`, or data null when nothing is (never kept, or gone after its time). */
export async function readWork(orgId: string, userId: string, key: string): Promise<WorkState> {
  const raw = await redis().getBuffer(redisKey(orgId, userId, key))
  if (!raw) return { key, data: null, savedAt: null }
  const kept = JSON.parse((await gunzip(raw)).toString('utf8')) as { data: unknown; savedAt: string }
  return { key, data: kept.data ?? null, savedAt: kept.savedAt ?? null }
}

/** Keep `data` under `key`, over what was there; its time to live starts again. */
export async function saveWork(orgId: string, userId: string, key: string, data: unknown, now = new Date()): Promise<{ key: string; savedAt: string }> {
  const savedAt = now.toISOString()
  const packed = await gzip(Buffer.from(JSON.stringify({ data, savedAt }), 'utf8'))
  await redis().set(redisKey(orgId, userId, key), packed, 'EX', ttlSeconds())
  return { key, savedAt }
}

/** Let go of what was kept under `key` (the work was saved properly, or thrown away). */
export async function dropWork(orgId: string, userId: string, key: string): Promise<void> {
  await redis().del(redisKey(orgId, userId, key))
}

/**
 * The Operations report's pump vouchers for reads that are over (factory-ops FILL_KEEP_AFTER_DAYS),
 * kept in the Redis cache db so a month is not read from FactorySuite again each time the report
 * is opened: FactorySuite sends about 22 vouchers a second, so a whole month takes 40 s or more
 * (23 Dec 2026). One gzipped entry a read, `ofill:v1:<factory>:<from>:<to>`, for KEEP_S.
 *
 * Without Redis nothing is kept and every read goes to FactorySuite as before. Nothing here
 * throws: a Redis error reads as "not kept".
 */

import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { getCacheRedis } from '../../lib/redis.js'
import { logger } from '../../lib/logger.js'

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

/** How long a read's vouchers are kept: late corrections in FactorySuite show within this. */
export const KEEP_S = 7 * 86_400

export const fillsKey = (factory: string, from: string, to: string) => `ofill:v1:${factory}:${from}:${to}`

export async function keptFills<T>(factory: string, from: string, to: string): Promise<T[] | null> {
  const redis = getCacheRedis()
  if (!redis) return null
  try {
    const raw = await redis.getBuffer(fillsKey(factory, from, to))
    if (!raw) return null
    const rows: unknown = JSON.parse((await gunzip(raw)).toString('utf8'))
    return Array.isArray(rows) ? rows as T[] : null
  } catch (err) {
    logger.warn({ err, factory, from, to }, 'ops fills: read failed')
    return null
  }
}

export async function keepFills<T>(factory: string, from: string, to: string, rows: T[]): Promise<void> {
  const redis = getCacheRedis()
  if (!redis) return
  try {
    await redis.set(fillsKey(factory, from, to), await gzip(JSON.stringify(rows)), 'EX', KEEP_S)
  } catch (err) {
    logger.warn({ err, factory, from, to }, 'ops fills: write failed')
  }
}

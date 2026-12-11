/**
 * The report days' builders and the pass that keeps them up to date (see
 * report-days.store for what is held and for how long).
 *
 * Only the report worker runs the pass (src/report-worker.ts), every
 * REPORT_DAYS_EVERY_MIN minutes, one build at a time so the database never
 * carries more than one report's day at once. A Redis lock keeps a second
 * worker, during a deploy's overlap, from building the same days again.
 */

import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { env } from '../../config/env.js'
import { getCacheRedis } from '../../lib/redis.js'
import { dayWindow } from '../dashcam/fleet-day.js'
import { windowDays, heldMeta, keepDay, dropOld, settledAt, weekOf, readWeek, keepWeek } from './report-days.store.js'

/** How one report's day is built, and what of it a user limited to some vehicles may see. */
export interface DayBuilder<T = unknown> {
  report: string
  /** The day's data up to `upTo` (ms): the day's end, or now for today. */
  build(orgId: string, day: string, upTo: number): Promise<T>
  /** The part of the data about these vehicles. */
  scope(data: T, vehicleIds: ReadonlySet<string>): T
  /** How far past its end a day's data reaches (ms): a night runs into the next morning. */
  reachMs?: number
  /** Read only by the server's own route for the report, never served by GET /report-days. */
  serverOnly?: boolean
}

const builders = new Map<string, DayBuilder>()

export function registerDayBuilder<T>(b: DayBuilder<T>): void {
  builders.set(b.report, b as DayBuilder)
}
export const dayBuilder = (report: string): DayBuilder | undefined => builders.get(report)
export const dayReports = (): string[] => [...builders.keys()]

/** A report worked out over a whole period at once, held as its last 7 fleet days (report-days.store HeldWeek). */
export interface WeekBuilder<T = unknown> {
  report: string
  /** The answer over the fleet days `from` to `to`, both included, for the whole organisation. */
  build(orgId: string, from: string, to: string): Promise<T>
  /** How long a held week serves before it is built again; at least the pass interval. */
  everyMs?: number
}
const weekBuilders = new Map<string, WeekBuilder>()
export function registerWeekBuilder<T>(b: WeekBuilder<T>): void {
  weekBuilders.set(b.report, b as WeekBuilder)
}
export const weekBuilder = (report: string): WeekBuilder | undefined => weekBuilders.get(report)
export const weekReports = (): string[] => [...weekBuilders.keys()]

/** Whether a held week is to be built again: another period (a new day), or older than its interval. */
export const weekDue = (held: { from: string; to: string; builtAt: number } | null, now: number, everyMs: number) => {
  const want = weekOf(now)
  return !held || held.from !== want.from || held.to !== want.to || now - held.builtAt >= everyMs
}

/**
 * What a pass should build for one report and organisation: today always; a
 * past day not held, one whose data still grows (it was built before the day,
 * and whatever it reaches past its end, was over), and one held but not final
 * once it has settled.
 */
export function daysToBuild(held: Map<string, { final: boolean; through: number }>, now = Date.now(), reachMs = 0): string[] {
  const days = windowDays(now)
  const today = days[days.length - 1]!
  return days.filter((d) => {
    if (d === today) return true
    const h = held.get(d)
    if (!h) return true
    if (h.final) return false
    return h.through < dayWindow(d).to + reachMs || settledAt(d, now, reachMs)
  })
}

export interface PassResult { built: number; failed: number; dropped: number; ms: number }

/** One pass over every organisation and report. */
export async function runPass(now = Date.now(), only: string[] | null = null): Promise<PassResult> {
  const started = Date.now()
  let built = 0, failed = 0, dropped = 0
  const orgs = await prisma.organisation.findMany({ where: { vehicles: { some: {} } }, select: { id: true, code: true } })
  const reports = only ?? dayReports()
  for (const report of reports) {
    const b = builders.get(report)
    if (!b) continue
    for (const org of orgs) {
      dropped += await dropOld(report, org.id, now)
      const held = await heldMeta(report, org.id, windowDays(now))
      const reach = b.reachMs ?? 0
      for (const day of daysToBuild(held, now, reach)) {
        const at = Date.now()
        const { to } = dayWindow(day)
        const upTo = Math.min(to + reach, at)
        try {
          const data = await b.build(org.id, day, upTo)
          await keepDay(report, org.id, { day, builtAt: at, through: upTo, final: settledAt(day, at, reach), data })
          built++
          const ms = Date.now() - at
          if (ms >= 5_000) logger.info({ report, org: org.code, day, ms }, 'report days: slow build')
        } catch (err) {
          failed++
          logger.warn({ err, report, org: org.code, day }, 'report days: build failed')
        }
      }
    }
  }
  for (const report of only ?? weekReports()) {
    const w = weekBuilders.get(report)
    if (!w) continue
    const every = Math.max(w.everyMs ?? 0, (env.REPORT_DAYS_EVERY_MIN - 1) * 60_000)
    for (const org of orgs) {
      if (!weekDue(await readWeek(report, org.id), Date.now(), every)) continue
      const at = Date.now()
      const { from, to } = weekOf(at)
      try {
        await keepWeek(report, org.id, { from, to, builtAt: at, data: await w.build(org.id, from, to) })
        built++
        const ms = Date.now() - at
        if (ms >= 5_000) logger.info({ report, org: org.code, from, to, ms }, 'report days: slow week build')
      } catch (err) {
        failed++
        logger.warn({ err, report, org: org.code }, 'report days: week build failed')
      }
    }
  }
  return { built, failed, dropped, ms: Date.now() - started }
}

const LOCK = 'rday:lock'

/** Starts the pass on a timer; the first runs a minute after start. */
export function startReportDays(): { stop(): void } {
  if (env.REPORT_DAYS !== 'apply') {
    logger.info({ mode: env.REPORT_DAYS }, 'report days: not building')
    return { stop() {} }
  }
  const every = env.REPORT_DAYS_EVERY_MIN * 60_000
  let running = false
  let stopped = false
  const tick = async () => {
    if (running || stopped) return
    const redis = getCacheRedis()
    if (!redis) return
    running = true
    try {
      const got = await redis.set(LOCK, String(process.pid), 'PX', every, 'NX').catch(() => null)
      if (got !== 'OK') return
      const r = await runPass()
      logger.info({ ...r, reports: dayReports(), weeks: weekReports() }, 'report days: pass done')
      await redis.del(LOCK).catch(() => {})
    } catch (err) {
      logger.warn({ err }, 'report days: pass failed')
    } finally {
      running = false
    }
  }
  const first = setTimeout(() => void tick(), 60_000)
  const timer = setInterval(() => void tick(), every)
  first.unref(); timer.unref()
  logger.info({ everyMin: env.REPORT_DAYS_EVERY_MIN, reports: dayReports() }, 'report days: building')
  return { stop() { stopped = true; clearTimeout(first); clearInterval(timer) } }
}

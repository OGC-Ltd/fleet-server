/**
 * When each dashcam last connected to VSS, swept nightly and stored.
 *
 * ## Why this is a job and not a query
 *
 * VSS has no bulk call for it. `queryDeviceStatus.action` takes ONE deviceID
 * and answers for one device — measured 9 Dec 2026, passing three ids comma
 * separated returned only the first. Every VSS request also goes through the
 * client's single 2 s paced queue, so asking for the whole fleet costs about
 * 11.5 minutes of wall clock. That is a nightly job's work, not a page load's.
 *
 * ## What it actually asks
 *
 * Only the OFFLINE ones. A camera VSS reports as connected right now was last
 * online now, so its row is written from the bulk `listDevices()` call for
 * free. Measured on the live account the same day: 630 devices, 286 online,
 * 344 asked, 344 answered, 0 failures, 690 s.
 *
 * ## What the numbers meant on the first sweep
 *
 * Of those 344: 110 last seen within a day, 40 within a week, 191 over a week
 * and 3 never connected at all — the oldest dark since 11 September 2025. So
 * the report this feeds is expected to be mostly red, and that is the fleet,
 * not a bug in the sweep.
 */

import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { listDevices, deviceStatus, type VssDevice } from '../../providers/vss/index.js'
import { fromVssTime } from './dashcam.service.js'

export interface LastSeenSweep {
  /** Everything VSS showed us. */
  devices: number
  /** Written from the bulk call, no per-device request. */
  online: number
  /** Asked one at a time. */
  asked: number
  failed: number
  /** Ran out of budget with this many still to ask. */
  skipped: number
  ms: number
  /** The table is not there yet (migration not run). Nothing was written. */
  noTable?: true
}

/**
 * Is the table there? The job ships before the migration is applied in some
 * environments, and a cycle that cannot write should say so rather than throw
 * — the same guard dashcam-capture uses.
 */
export async function lastSeenTableReady(): Promise<boolean> {
  try {
    const [row] = await prisma.$queryRaw<{ ok: boolean }[]>`
      SELECT to_regclass('public.vss_device_status') IS NOT NULL AS ok`
    return row?.ok === true
  } catch {
    return false
  }
}

/** VSS's own clock as a string → a real instant, or null when it is not a time. */
function vssDate(s: string | null): Date | null {
  if (!s) return null
  const ms = fromVssTime(s)
  return ms == null ? null : new Date(ms)
}

async function write(d: VssDevice, o: {
  accessMode: number
  lastOnlineAt: Date | null
  lastOfflineAt: Date | null
  checkedAt: Date
}): Promise<void> {
  const data = {
    accessMode:    o.accessMode,
    lastOnlineAt:  o.lastOnlineAt,
    lastOfflineAt: o.lastOfflineAt,
    plate:         d.plate || null,
    name:          d.name || null,
    checkedAt:     o.checkedAt,
  }
  await prisma.vssDeviceStatus.upsert({
    where:  { deviceId: d.deviceId },
    create: { deviceId: d.deviceId, ...data },
    update: data,
  })
}


/**
 * A camera seen online costs nothing to learn from: the bulk device list
 * already says it is connected, so "last connected" is now. The nightly sweep
 * writes these for free, and so does every look at the Unit Status report
 * (operator, 9 Dec 2026) — which is how a camera that comes up at midday gets
 * recorded without waiting for 03:00.
 *
 * What it cannot do is help an OFFLINE camera. The bulk list carries no dates,
 * so when one was last connected still only comes from the per-device call the
 * nightly sweep makes.
 *
 * Throttled: a page refreshed every few seconds must not rewrite the same rows
 * each time. Never throws — the caller treats it as fire-and-forget, and a
 * failed stamp is worth a log and nothing more.
 */
const STAMP_EVERY_MS = 60_000
let lastStampAt = 0

export async function stampOnline(
  devices: readonly VssDevice[],
  o: { now?: () => number; force?: boolean } = {},
): Promise<number> {
  const clock = o.now ?? Date.now
  const at = clock()
  if (!o.force && at - lastStampAt < STAMP_EVERY_MS) return 0
  const online = devices.filter((d) => d.accessMode >= 1)
  if (online.length === 0) return 0
  lastStampAt = at

  try {
    const when = new Date(at)
    // One statement rather than a few hundred round trips. `lastOfflineAt` is
    // left as it was: being online now says nothing about when it last went off.
    await prisma.$executeRaw`
      INSERT INTO vss_device_status (device_id, access_mode, last_online_at, plate, name, checked_at)
      SELECT * FROM UNNEST(
        ${online.map((d) => d.deviceId)}::text[],
        ${online.map((d) => d.accessMode)}::int[],
        ${online.map(() => when)}::timestamp[],
        ${online.map((d) => d.plate || null)}::text[],
        ${online.map((d) => d.name || null)}::text[],
        ${online.map(() => when)}::timestamp[]
      )
      ON CONFLICT (device_id) DO UPDATE SET
        access_mode    = EXCLUDED.access_mode,
        last_online_at = EXCLUDED.last_online_at,
        plate          = EXCLUDED.plate,
        name           = EXCLUDED.name,
        checked_at     = EXCLUDED.checked_at`
    return online.length
  } catch (err) {
    // Includes the table not being there yet: nothing to do but carry on.
    logger.warn({ err, online: online.length }, 'VSS last-seen: online cameras not stamped')
    return 0
  }
}

/** Tests reach in to undo the throttle between cases. */
export function resetStampThrottle(): void { lastStampAt = 0 }

/**
 * One sweep. `budgetMs` stops it cleanly rather than running into the morning
 * — whatever it got is written, and the next night asks for the rest (the
 * oldest `checkedAt` first, so nothing is starved).
 */
export async function sweepLastSeen(o: { budgetMs?: number; now?: () => number } = {}): Promise<LastSeenSweep> {
  const budgetMs = o.budgetMs ?? 20 * 60_000
  const clock = o.now ?? Date.now
  const startedAt = clock()
  const out: LastSeenSweep = { devices: 0, online: 0, asked: 0, failed: 0, skipped: 0, ms: 0 }

  if (!(await lastSeenTableReady())) {
    logger.warn('VSS last-seen: vss_device_status is not there yet (migration not run) — nothing written')
    return { ...out, noTable: true, ms: clock() - startedAt }
  }

  const all = await listDevices()
  out.devices = all.length

  // Connected right now: last online IS now, and it costs no request.
  const online = all.filter((d) => d.accessMode >= 1)
  for (const d of online) {
    const at = new Date(clock())
    await write(d, { accessMode: d.accessMode, lastOnlineAt: at, lastOfflineAt: null, checkedAt: at })
  }
  out.online = online.length

  // The rest, one at a time. Oldest reading first so a short budget still
  // refreshes what is most stale rather than the same head of the list.
  const offline = all.filter((d) => d.accessMode < 1)
  const seen = await prisma.vssDeviceStatus.findMany({
    where:  { deviceId: { in: offline.map((d) => d.deviceId) } },
    select: { deviceId: true, checkedAt: true },
  })
  const checkedAt = new Map(seen.map((r) => [r.deviceId, r.checkedAt.getTime()]))
  offline.sort((a, b) => (checkedAt.get(a.deviceId) ?? 0) - (checkedAt.get(b.deviceId) ?? 0))

  for (const [i, d] of offline.entries()) {
    if (clock() - startedAt > budgetMs) {
      out.skipped = offline.length - i
      logger.warn({ asked: out.asked, skipped: out.skipped }, 'VSS last-seen: budget reached — the rest go next cycle')
      break
    }
    try {
      const s = await deviceStatus(d.deviceId)
      await write(d, {
        accessMode:    s.accessMode,
        lastOnlineAt:  vssDate(s.lastOnlineTime),
        lastOfflineAt: vssDate(s.lastOfflineTime),
        checkedAt:     new Date(clock()),
      })
      out.asked++
    } catch (err) {
      // One device failing must not abandon the sweep: its row simply keeps
      // the reading it had, and the next cycle tries it first.
      out.failed++
      logger.warn({ err, deviceId: d.deviceId }, 'VSS last-seen: device not read — tried again next cycle')
    }
  }

  out.ms = clock() - startedAt
  logger.info({ ...out }, 'VSS last-seen sweep finished')
  return out
}

/**
 * Unit Status — every active unit in one organisation, with how its tracker
 * and its dashcam are each doing (operator, 9 Dec 2026: "a page where admin
 * can view the status of the units as per the organization … the vss status,
 * if dashcams are installed or not, and if they have connected to the
 * server").
 *
 * ## Two different questions, deliberately kept apart
 *
 * A unit has a TRACKER (Wialon, or Sukari's own feed) and may have a DASHCAM
 * (VSS). They are different systems and they fail independently — the useful
 * management view is exactly the unit whose tracker is fine and whose camera
 * is dead. So there are two states per row, never one merged verdict.
 *
 * ## Why there is no "GPS fitted" column
 *
 * Every active unit has a tracker: `vehicles.device_id` is NOT NULL and
 * unique, because units are created BY the provider sync. Measured 9 Dec
 * 2026: 1,743 active units, every one with a device. A fitted column would
 * read Yes on all of them. `dashcamFitted` is the one that genuinely varies
 * — 630 cameras against those 1,743 units.
 *
 * ## Where each figure comes from
 *
 *   trackerOnline   lib/connection-state — the provider's OWN netconn flag,
 *                   not the age of the last row. The header there explains
 *                   why: an offline unit emits nothing, so frame age cannot
 *                   tell "parked and connected" from "gone". In memory, so
 *                   null until the first reconcile after a restart.
 *   trackerLastAt   the newest telemetry row. This IS the age of the last
 *                   message and is the right answer for "when did we last
 *                   hear from it", which is a different question from
 *                   whether it is connected now.
 *   dashcamFitted   matched to a VSS device by plate (vss-match). Imperfect
 *                   by nature: a camera registered under a differently typed
 *                   plate reads as not fitted.
 *   vssOnline       accessMode from the cached bulk device list — live, one
 *                   call for the whole account.
 *                   Looking at this report also RECORDS the cameras that are
 *                   online while you look (stampOnline), so one that comes up
 *                   at midday is kept without waiting for 03:00. It costs no
 *                   extra VSS call — the bulk list already said so. An offline
 *                   camera cannot be helped this way: the list carries no
 *                   dates, so its last-connected time still comes from the
 *                   nightly per-device sweep.
 *   vssLastOnlineAt the nightly sweep's stored reading (vss-last-seen). NOT
 *                   live: `sweptAt` says how old it is, and the screen shows
 *                   that so nobody reads it as now.
 *   probeFitted     a fuel-level sensor configured for the unit in Wialon
 *                   (vehicle_sensors). Unlike the tracker, this genuinely
 *                   varies: 1,487 of 1,743 units on 17 Dec 2026.
 *   probeLastAt     the last frame that carried a fuel level — `last_level_at`
 *                   from the daily rollup, which reaches back months, with
 *                   today's frames read live on top.
 *
 * ## Why the probe column does not use `classifyProbe`
 *
 * It asks a different question. `classifyProbe` decides whether a probe is
 * broken and tests `levelPings === 0` FIRST, returning NOT_FITTED — so a probe
 * that stops sending for longer than its thirty-day window stops being a fault
 * and becomes a unit with no probe. KCC 386Z (Menengai) is exactly that: fitted
 * and calibrated, last level 28 Oct 2026, and its `fuel_probe_dead` episode was
 * closed as recovered on 26 Nov because of it. This column reads the date and
 * the sensor list, which cannot go quiet.
 */

import { Prisma } from '../../../generated/prisma/client.js'
import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { connectionStatus } from '../../lib/connection-state.js'
import { devicesFetchedAt, listDevices, vssAvailable } from '../../providers/vss/index.js'
import { matchDevice } from './vss-match.js'
import { stampOnline } from './vss-last-seen.js'
import { fleetDayStart } from '../../lib/provider-time.js'

/** Over this with no VSS connection and the camera reads as long gone. */
export const STALE_DAYS = 7

/** Over this with no fuel level and the probe is no longer current. */
export const DEAD_HOURS = 24

export type Dot = 'online' | 'quiet' | 'stale' | 'never' | 'unknown'

/**
 * A fuel probe's state, from WHEN IT LAST SENT A LEVEL (operator, 17 Dec 2026).
 *
 * Not `classifyProbe`. That rule answers "is this probe broken", and it opens
 * with `levelPings === 0 -> NOT_FITTED`, which is why KCC 386Z — fitted,
 * calibrated, silent since 28 October — reads as a unit with no probe once its
 * last reading falls out of the thirty-day window. This column answers the
 * narrower question the page asks: a probe is FITTED if Wialon has a fuel-level
 * sensor configured for the unit, and the date is the last frame that carried a
 * level at all. Over a week with no level is red, as the camera column is.
 */
export function probeDotFor(fitted: boolean, lastAt: Date | null, now: number, staleDays = STALE_DAYS): Dot {
  if (!fitted) return 'unknown'
  if (lastAt == null) return 'never'
  const age = now - lastAt.getTime()
  if (age > staleDays * 86_400_000) return 'stale'
  // Green only while it is CURRENT. A probe reports with every frame, so a day
  // of silence is already a fault in the making, not a parked unit.
  return age > DEAD_HOURS * 3_600_000 ? 'quiet' : 'online'
}

export interface UnitStatusRow {
  vehicleId:       string
  registration:    string | null
  name:            string
  /** 'wialon' | 'gpsiot' | another feed's prefix, from device_id. */
  trackerSource:   string
  trackerOnline:   boolean | null
  trackerLastAt:   string | null
  trackerDot:      Dot
  dashcamFitted:   boolean
  vssDeviceId:     string | null
  vssChannels:     number | null
  vssOnline:       boolean | null
  vssLastOnlineAt: string | null
  vssDot:          Dot
  /** A fuel-level sensor is configured for the unit in Wialon. */
  probeFitted:     boolean
  /** The last frame that carried a fuel level, at all, ever. */
  probeLastAt:     string | null
  probeDot:        Dot
}

export interface UnitStatusReport {
  organisation: { id: string; name: string; code: string } | null
  generatedAt:  string
  /**
   * The OLDEST reading behind the offline cameras' dates, so the screen can
   * say how stale the column may be. Deliberately the worst case: a newest
   * would be made fresh by any single camera read a moment ago.
   */
  sweptAt:      string | null
  /**
   * When the LIVE device list was actually fetched from VSS. It is cached for
   * ten minutes, so this is older than `generatedAt` and is the honest answer
   * to "how current is the Camera column".
   */
  vssListAt:    string | null
  /** VSS could not be reached, so the dashcam columns are unknown, not "no". */
  vssReachable: boolean
  rows:         UnitStatusRow[]
  totals: {
    units: number
    trackerOnline: number; trackerQuiet: number; trackerStale: number
    fitted: number; notFitted: number
    vssOnline: number; vssQuiet: number; vssStale: number; vssNever: number
    probeFitted: number; probeOnline: number; probeQuiet: number
    probeStale: number; probeNever: number
    /**
     * Units whose last message is over a week old, HOWEVER the tracker's
     * connection flag reads.
     *
     * Not `trackerStale`, which is dot-driven and so counts none of these: the
     * dot is green whenever Wialon says the box is connected. KCY 509U of West
     * Kenya is connected and its newest frame is 13 Jan 2026 — the GPS stopped
     * while the SIM kept talking, so the unit is dark and reads green. 68 of
     * that organisation's 246 units are over a week on 17 Dec 2026.
     */
    trackerOverdue: number
  }
}


/**
 * How old the offline cameras' dates may be: the OLDEST reading among the
 * cameras that are offline right now, or among everything when VSS cannot say
 * which are which.
 *
 * The worst case on purpose. A newest would be lifted by any single camera
 * read a moment ago — seen on 9 Dec 2026, when 27 cameras stamped at 14:47
 * dropped offline and made the page claim 14:47 while three hundred others
 * still carried the 12:07 reading.
 */
export function oldestReading(
  stored: ReadonlyArray<{ deviceId: string; checkedAt: Date }>,
  offlineNow: ReadonlySet<string>,
): Date | null {
  const rows = offlineNow.size > 0 ? stored.filter((r) => offlineNow.has(r.deviceId)) : stored
  return rows.reduce<Date | null>((a, r) => (a == null || r.checkedAt < a ? r.checkedAt : a), null)
}

/**
 * VSS §8.5 access mode → connected, not connected, or genuinely unknown.
 * `>= 1` is connected (the number says which link type), `-1` is not
 * connected and `0` means VSS does not know. Reading a 0 as `false` reported
 * a camera offline on VSS's own shrug, so it answers null.
 */
export function onlineFromAccessMode(mode: number | null | undefined): boolean | null {
  if (mode == null || mode === 0 || Number.isNaN(mode)) return null
  return mode >= 1
}

/** Where a timestamp falls: now, recent, or too long ago. */
export function dotFor(online: boolean | null, lastAt: Date | null, now: number, staleDays = STALE_DAYS): Dot {
  if (online === true) return 'online'
  if (lastAt == null) return online === false ? 'never' : 'unknown'
  return now - lastAt.getTime() > staleDays * 86_400_000 ? 'stale' : 'quiet'
}

interface LastFix { vehicle_id: string; last_at: Date | null; last_level_at: Date | null }

/**
 * `vehicleIds` is the caller's vehicle scope (req.authz.vehicleIds, a Set): null
 * means the whole organisation, a list means only those. Applied in the
 * query, not after, so a scoped user never pulls rows it may not see.
 */
export async function unitStatus(
  orgId: string,
  o: { vehicleIds?: ReadonlySet<string> | string[] | null; now?: number } = {},
): Promise<UnitStatusReport> {
  const now = o.now ?? Date.now()
  const scope = o.vehicleIds == null ? null : [...o.vehicleIds]
  const org = await prisma.organisation.findUnique({
    where: { id: orgId }, select: { id: true, name: true, code: true },
  })

  const vehicles = await prisma.vehicle.findMany({
    where:  { organisationId: orgId, isActive: true, ...(scope ? { id: { in: scope } } : {}) },
    select: { id: true, name: true, registrationPlate: true, deviceId: true },
    orderBy: [{ registrationPlate: 'asc' }, { name: 'asc' }],
  })

  // Newest telemetry per unit. The LATERAL-per-vehicle shape the live map's
  // snapshot already uses for a whole organisation (dashboard.repository).
  //
  // The second LATERAL is the fuel probe's last level TODAY, and it is bounded
  // to today on purpose: without the bound a unit whose probe died weeks ago
  // makes the index scan walk every frame it has before it can answer null.
  // Everything older comes from the daily rollup below, which already stores
  // the figure.
  const todayStart = fleetDayStart(new Date(now))
  const fixes = vehicles.length
    ? await prisma.$queryRaw<LastFix[]>`
        SELECT v.id AS vehicle_id, t.captured_at AS last_at, p.captured_at AS last_level_at
        FROM vehicles v
        LEFT JOIN LATERAL (
          SELECT tt.captured_at FROM vehicle_telemetries tt
          WHERE tt.vehicle_id = v.id ORDER BY tt.captured_at DESC LIMIT 1
        ) t ON true
        LEFT JOIN LATERAL (
          SELECT tt.captured_at FROM vehicle_telemetries tt
          WHERE tt.vehicle_id = v.id
            AND tt.captured_at >= ${todayStart}
            AND tt.fuel_level_ml IS NOT NULL
          ORDER BY tt.captured_at DESC LIMIT 1
        ) p ON true
        WHERE v.id IN (${Prisma.join(vehicles.map((v) => v.id))})`
    : []
  const lastFix = new Map(fixes.map((r) => [r.vehicle_id, r.last_at]))
  const levelToday = new Map(fixes.map((r) => [r.vehicle_id, r.last_level_at]))

  /* The probe's history: `vehicle_daily_stats.last_level_at` is one row per unit
     per complete day and reaches back months, where `vehicle_telemetries` is
     held at about thirty days. Checked against KCC 386Z (Menengai) on 17 Dec
     2026: the rollup answers 2026-10-28 19:12:20, the same instant the raw
     frames give, seven weeks after the telemetry for it was aged out. */
  const [levelDays, fuelSensors] = vehicles.length
    ? await Promise.all([
        prisma.vehicleDailyStat.groupBy({
          by:    ['vehicleId'],
          where: { vehicleId: { in: vehicles.map((v) => v.id) } },
          _max:  { lastLevelAt: true },
        }),
        // Fitted means Wialon has a fuel-level sensor set up for the unit —
        // 1,487 of the fleet's units on 17 Dec 2026. A unit with no sensor has
        // no probe to be broken, and reads as a blank, not a fault.
        prisma.vehicleSensor.findMany({
          where:  { vehicleId: { in: vehicles.map((v) => v.id) }, type: 'fuel level' },
          select: { vehicleId: true },
          distinct: ['vehicleId'],
        }),
      ])
    : [[], []]
  const levelHistory = new Map(levelDays.map((r) => [r.vehicleId, r._max.lastLevelAt]))
  const probeFitted = new Set(fuelSensors.map((s) => s.vehicleId))

  // One cached call for the whole account; a VSS outage must not fail the
  // report, it just leaves the camera columns unknown.
  let devices: Awaited<ReturnType<typeof listDevices>> = []
  let vssReachable = vssAvailable()
  if (vssReachable) {
    try { devices = await listDevices() } catch (err) {
      vssReachable = false
      logger.warn({ err, orgId }, 'Unit status: VSS not reachable — dashcam columns unknown')
    }
  }

  /* Keep what this call already learned: every camera online right now has
     "last connected = now", and that is free. Deliberately NOT awaited — the
     report must not wait on a write, nor fail because one failed. */
  if (vssReachable && devices.length > 0) {
    void stampOnline(devices).catch(() => {})
  }

  // The sweep's table may not be there yet (migration not applied, or this
  // deployed ahead of it). That is a missing COLUMN of the report, not a
  // failed report: the rest still answers and `sweptAt` stays null.
  let stored: Array<{ deviceId: string; lastOnlineAt: Date | null; checkedAt: Date }> = []
  try {
    stored = await prisma.vssDeviceStatus.findMany({
      select: { deviceId: true, lastOnlineAt: true, checkedAt: true },
    })
  } catch (err) {
    logger.warn({ err, orgId }, 'Unit status: no stored VSS readings — last-connected left blank')
  }
  const storedBy = new Map(stored.map((r) => [r.deviceId, r]))
  /* How old the OFFLINE cameras' dates may be — the WORST case, not the best.
     Two earlier attempts at this were both wrong:
       · newest checked_at of all rows: stamping rewrites online rows on every
         view, so it always read "just now".
       · newest checked_at among offline rows: a camera read minutes ago and
         dropped since makes the whole column look fresh while three hundred
         others still carry the night's reading. Seen on 9 Dec 2026 — 27
         cameras stamped at 14:47 went offline, and the page claimed 14:47
         while everything else was from 12:07.
     The oldest reading is the only one that cannot overstate: the dates on
     screen are at worst this old. */
  const offlineNow = new Set(devices.filter((d) => d.accessMode < 1).map((d) => d.deviceId))
  const sweptAt = oldestReading(stored, offlineNow)

  const rows: UnitStatusRow[] = vehicles.map((v) => {
    const conn = connectionStatus(v.deviceId)
    const tLast = lastFix.get(v.id) ?? null
    const device = vssReachable ? matchDevice(devices, [v.registrationPlate, v.name]) : null
    const keep = device ? storedBy.get(device.deviceId) ?? null : null
    const vssOnline = device ? onlineFromAccessMode(device.accessMode) : null
    const vssLast = vssOnline ? new Date(now) : keep?.lastOnlineAt ?? null
    // Today's live reading or the rollup's, whichever is later: the rollup has
    // no row for the day that is still running.
    const pDays = levelHistory.get(v.id) ?? null
    const pToday = levelToday.get(v.id) ?? null
    const pLast = pDays && pToday ? (pDays > pToday ? pDays : pToday) : pDays ?? pToday
    const pFitted = probeFitted.has(v.id)
    return {
      vehicleId:       v.id,
      registration:    v.registrationPlate,
      name:            v.name,
      trackerSource:   v.deviceId.includes(':') ? v.deviceId.split(':')[0]! : 'other',
      trackerOnline:   conn?.online ?? null,
      trackerLastAt:   tLast?.toISOString() ?? null,
      trackerDot:      dotFor(conn?.online ?? null, tLast, now),
      dashcamFitted:   device != null,
      vssDeviceId:     device?.deviceId ?? null,
      vssChannels:     device?.channels.length ?? null,
      vssOnline,
      vssLastOnlineAt: vssLast?.toISOString() ?? null,
      // Not fitted is not a state of a camera: it has none.
      vssDot:          device == null ? 'unknown' : dotFor(vssOnline, vssLast, now),
      probeFitted:     pFitted,
      probeLastAt:     pLast?.toISOString() ?? null,
      probeDot:        probeDotFor(pFitted, pLast, now),
    }
  })

  const count = (p: (r: UnitStatusRow) => boolean) => rows.filter(p).length
  const overdue = (iso: string | null): boolean =>
    iso == null || now - Date.parse(iso) > STALE_DAYS * 86_400_000
  return {
    organisation: org,
    generatedAt:  new Date(now).toISOString(),
    sweptAt:      sweptAt?.toISOString() ?? null,
    vssListAt:    vssReachable ? devicesFetchedAt()?.toISOString() ?? null : null,
    vssReachable,
    rows,
    totals: {
      units:         rows.length,
      trackerOnline: count((r) => r.trackerDot === 'online'),
      trackerQuiet:  count((r) => r.trackerDot === 'quiet'),
      trackerStale:  count((r) => r.trackerDot === 'stale'),
      fitted:        count((r) => r.dashcamFitted),
      notFitted:     count((r) => !r.dashcamFitted),
      vssOnline:     count((r) => r.vssDot === 'online'),
      vssQuiet:      count((r) => r.vssDot === 'quiet'),
      vssStale:      count((r) => r.vssDot === 'stale'),
      vssNever:      count((r) => r.vssDot === 'never'),
      probeFitted:   count((r) => r.probeFitted),
      probeOnline:   count((r) => r.probeDot === 'online'),
      probeQuiet:    count((r) => r.probeDot === 'quiet'),
      probeStale:    count((r) => r.probeDot === 'stale'),
      probeNever:    count((r) => r.probeDot === 'never'),
      trackerOverdue: count((r) => overdue(r.trackerLastAt)),
    },
  }
}

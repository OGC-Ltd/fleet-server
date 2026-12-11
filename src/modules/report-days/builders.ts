/**
 * The report days' builders, one per report (report-days.ts runs them).
 *
 * Each day holds what the page used to read for that day, request by request,
 * in the shapes those requests answered with, so the page's own arithmetic
 * makes the report from it unchanged:
 *
 *  · behaviour (Driver conduct): the day's harsh accelerations and brakes, as
 *    GET /notifications?day&alertType answers, and its dashcam alarms, as
 *    GET /dashcam/alarms answers.
 *  · overspeed (Overspeeding): the day's overspeed episodes, as GET
 *    /incidents/speeding answers, with when each peaked (the page's peakFix)
 *    and, for each unit's highest of the day, the name of the place.
 *  · unitdays (Night driving, Vehicle utilization): each unit's distance, time
 *    and fuel over the day, its first hours, and the night that starts it
 *    (the page's summariseWindows, unit-day.ts).
 *  · movements (Movements): the day's movement sheet, 00:00 to 24:00.
 *
 * And the reports the server works out over a whole period, held as their
 * last 7 days in one go (registerWeekBuilder): Fuel Consumption Rate, Alarm
 * Distribution, Probe Disconnection.
 */

import { prisma } from '../../lib/prisma.js'
import { getNotifications } from '../../lib/notifications/notification.reader.js'
import { reverseGeocode } from '../../lib/geocode.js'
import { getAlarms, type DashcamIncident } from '../dashcam/dashcam.service.js'
import { dayWindow, fleetDayOf } from '../dashcam/fleet-day.js'
import { reportDb } from '../../lib/report-db.js'
import { getVehicleDaySeries } from '../telemetry/telemetry.service.js'
import { cachedDay, settled } from '../telemetry/day-series-cache.js'
import { decodeColumns, summariseWindows, type Ping as UnitPing, type WindowSum } from './unit-day.js'
import { registerDayBuilder, registerWeekBuilder } from './report-days.js'
import { fuelConsumptionRate, alarmDistribution } from '../reports/range-reports.service.js'
import { getProbeReport } from '../reports/probe-disconnection.service.js'
import { buildTatFuelDay, type TatFuelReport } from '../reports/tat-fuel-report.service.js'
import { getMovementReport, countRows, type MovementReport } from '../reports/movement-report.service.js'

const HARSH = ['HARSH_ACCELERATION', 'HARSH_BRAKING']
/** An overspeed counts in the report when it lasts longer than this (new-ui lib/fleetReports). */
export const OVERSPEED_MIN_SEC = 5
const PAGE = 500

type Item = { vehicleId?: string | null }
const inScope = <T extends Item>(xs: T[], ids: ReadonlySet<string>) => xs.filter((x) => !!x.vehicleId && ids.has(x.vehicleId))

/* ── Driver conduct ─────────────────────────────────────────────────────── */

export interface ConductDay {
  harsh: Awaited<ReturnType<typeof getNotifications>>['items']
  alarms: DashcamIncident[]
  /** Alarms VSS could not type in time. */
  untyped: number
  /** Not every alarm of the day could be read. */
  partial: boolean
}

export async function buildConductDay(orgId: string, day: string, upTo: number): Promise<ConductDay> {
  const harsh: ConductDay['harsh'] = []
  let before: Date | undefined
  for (let page = 0; page < 60; page++) {
    const r = await getNotifications(orgId, { day, limit: PAGE, before, alertTypes: HARSH, vehicleIds: null })
    harsh.push(...r.items)
    if (r.items.length < PAGE) break
    before = new Date(r.items[r.items.length - 1]!.ts)
  }
  const { from, to } = dayWindow(day)
  // As the page asked: a past day with `until`, today from its start to now
  const cam = await getAlarms(orgId, null, new Date(from).toISOString(), upTo < to ? undefined : new Date(to).toISOString())
  const alarms = cam.incidents.filter((a) => { const t = Date.parse(String(a.occurredAt)); return t >= from && t < to })
  const seen = new Set<string>()
  return {
    harsh: harsh.filter((h) => HARSH.includes(h.alertType ?? '') && !seen.has(h.id) && !!seen.add(h.id)),
    alarms,
    untyped: cam.untyped ?? 0,
    partial: Boolean(cam.partial),
  }
}

registerDayBuilder<ConductDay>({
  report: 'behaviour',
  build: buildConductDay,
  scope: (d, ids) => ({ ...d, harsh: inScope(d.harsh, ids), alarms: inScope(d.alarms, ids) }),
})

/* ── Overspeeding ───────────────────────────────────────────────────────── */

export interface Ping { t: number; speedKmh: number | null; lat: number | null; lng: number | null }
export interface Episode { startedAt: number; endedAt: number; lat?: number | null; lng?: number | null }

/** The fastest reading inside an overspeed, nearest its place then earliest on a tie (new-ui lib/fleetReports peakFix). */
export function peakFix(pings: Ping[], ep: Episode, slackMs = 1000): { at: number; kmh: number } | null {
  const away = (p: Ping) => (ep.lat == null || ep.lng == null || p.lat == null || p.lng == null ? 0
    : (p.lat - ep.lat) ** 2 + (p.lng - ep.lng) ** 2)
  let best: Ping | null = null
  for (const p of pings) {
    if (!(p.t >= ep.startedAt - slackMs && p.t <= ep.endedAt + slackMs) || !Number.isFinite(p.speedKmh)) continue
    if (!best || p.speedKmh! > best.speedKmh!
      || (p.speedKmh === best.speedKmh && (away(p) < away(best) || (away(p) === away(best) && p.t < best.t)))) best = p
  }
  return best ? { at: best.t, kmh: best.speedKmh! } : null
}

export interface OverspeedDay {
  /** The day's episodes, as GET /incidents/speeding answers them. */
  incidents: unknown[]
  /** Episode id → when it peaked. */
  peaks: Record<string, { at: number; kmh: number } | null>
  /** Episode id → where it peaked, for each unit's highest of the day. */
  places: Record<string, string>
}

export async function buildOverspeedDay(orgId: string, day: string): Promise<OverspeedDay> {
  const { from, to } = dayWindow(day)
  const incidents = await prisma.speedingIncident.findMany({
    where: { organisationId: orgId, startedAt: { gte: new Date(from), lt: new Date(to) } },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  })
  const peaks: OverspeedDay['peaks'] = {}
  const byVehicle = new Map<string, typeof incidents>()
  for (const i of incidents) {
    if (!byVehicle.has(i.vehicleId)) byVehicle.set(i.vehicleId, [])
    byVehicle.get(i.vehicleId)!.push(i)
  }
  // Each tracker's readings once, over all of its overspeeds (as the page's loadPeakTimes)
  for (const [vehicleId, list] of byVehicle) {
    const a = Math.min(...list.map((i) => i.startedAt.getTime())) - 60_000
    const b = Math.max(...list.map((i) => i.endedAt.getTime())) + 60_000
    const rows = await prisma.vehicleTelemetry.findMany({
      where: { vehicleId, capturedAt: { gte: new Date(a), lte: new Date(b) } },
      select: { capturedAt: true, speedKmh: true, lat: true, lng: true },
      orderBy: { capturedAt: 'asc' },
    })
    const pings = rows.map((r) => ({ t: r.capturedAt.getTime(), speedKmh: r.speedKmh, lat: r.lat, lng: r.lng }))
    for (const i of list) {
      peaks[i.id] = peakFix(pings, { startedAt: i.startedAt.getTime(), endedAt: i.endedAt.getTime(), lat: i.peakLat, lng: i.peakLng })
    }
  }
  // The place of each unit's highest overspeed of the day that counts (over
  // OVERSPEED_MIN_SEC, as the page's overspeedRows): a period's highest is one of these
  const places: OverspeedDay['places'] = {}
  for (const list of byVehicle.values()) {
    const long = list.filter((i) => i.durationSec > OVERSPEED_MIN_SEC)
    if (!long.length) continue
    const top = long.reduce((x, y) => (y.peakKmh > x.peakKmh ? y : x))
    if (top.peakLat == null || top.peakLng == null) continue
    const name = await reverseGeocode(top.peakLat, top.peakLng).catch(() => null)
    if (name) places[top.id] = name
  }
  return { incidents: JSON.parse(JSON.stringify(incidents)) as unknown[], peaks, places }
}

registerDayBuilder<OverspeedDay>({
  report: 'overspeed',
  build: (orgId, day) => buildOverspeedDay(orgId, day),
  scope: (d, ids) => ({ ...d, incidents: inScope(d.incidents as Item[], ids) }),
})

type Ping_ = UnitPing
/* ── Night driving and Vehicle utilization ──────────────────────────────── */

/** The night the report reads unless one is picked (new-ui lib/fleetReports NIGHT): 22:00 to 04:00. */
export const NIGHT = { start: 22, end: 4 }
const HOUR = 3_600_000
const NIGHT_SPAN_H = ((NIGHT.end - NIGHT.start + 24) % 24) || 24

export interface UnitDay {
  /** The whole fleet day. */
  day: WindowSum
  /** The day's start to the night's end (04:00): the period's first night, cut at its start. */
  morning: WindowSum
  /** The night that starts this day (22:00 to 04:00 the next morning). */
  night: WindowSum
}
/** vehicleId → its sums; a unit with no reading in any of them is left out. */
export type UnitDays = Record<string, UnitDay>

/** A unit's readings on one fleet day: the day cache when it is kept, else the report pool. */
async function dayReadings(vehicleId: string, orgId: string, day: string): Promise<Ping_[]> {
  const kept = settled(dayWindow(day).to) ? await cachedDay(vehicleId, day) : null
  if (kept) return decodeColumns(JSON.parse(kept))
  const data = await getVehicleDaySeries(vehicleId, orgId, { day } as Parameters<typeof getVehicleDaySeries>[2], reportDb())
  return decodeColumns(data as Parameters<typeof decodeColumns>[0])
}

export async function buildUnitDays(orgId: string, day: string): Promise<UnitDays> {
  const vehicles = await prisma.vehicle.findMany({ where: { organisationId: orgId, isActive: true }, select: { id: true } })
  const { from: d0, to: d1 } = dayWindow(day)
  const next = fleetDayOf(d1 + 12 * HOUR)
  const out: UnitDays = {}
  let i = 0
  const work = async () => {
    while (i < vehicles.length) {
      const id = vehicles[i++]!.id
      const today = await dayReadings(id, orgId, day)
      // The night runs into the next day's morning, once that has begun
      const after = d1 <= Date.now() ? await dayReadings(id, orgId, next) : []
      const both = [...today, ...after]
      if (!both.length) continue
      const nightFrom = d0 + NIGHT.start * HOUR
      out[id] = {
        day: summariseWindows(today, [[d0, d1]]),
        morning: summariseWindows(today, [[d0, d0 + NIGHT.end * HOUR]]),
        night: summariseWindows(both, [[nightFrom, nightFrom + NIGHT_SPAN_H * HOUR]]),
      }
    }
  }
  await Promise.all([work(), work(), work()])
  return out
}

registerDayBuilder<UnitDays>({
  report: 'unitdays',
  build: (orgId, day) => buildUnitDays(orgId, day),
  scope: (d, ids) => Object.fromEntries(Object.entries(d).filter(([id]) => ids.has(id))),
  // The night that starts on a day ends at 04:00 the next morning
  reachMs: NIGHT.end * HOUR,
})

/* ── Movements ──────────────────────────────────────────────────────────── */

/**
 * The day's movement sheet, as GET /reports/movements?from&to answers it for
 * the whole fleet day (the Movements tab's default: each day, 00:00 to 24:00),
 * today's up to the build. Each unit's distance and fuel on it come from the
 * unitdays day.
 */
export async function buildMovementsDay(orgId: string, day: string, upTo: number): Promise<MovementReport> {
  const { from, to } = dayWindow(day)
  return getMovementReport(orgId, { from, to: Math.min(to, upTo) }, null, upTo)
}

registerDayBuilder<MovementReport>({
  report: 'movements',
  build: buildMovementsDay,
  scope: (r, ids) => {
    const groups = r.groups.map((g) => ({ ...g, rows: g.rows.filter((x) => ids.has(x.vehicleId)) })).filter((g) => g.rows.length)
    return { ...r, groups, counts: countRows(groups) }
  },
})

/* ── Reports worked out over the whole period: held as the last 7 days ──── */

registerWeekBuilder({ report: 'fuelConsumption', build: (orgId, from, to) => fuelConsumptionRate(orgId, null, from, to) })
registerWeekBuilder({ report: 'alarmDist', build: (orgId, from, to) => alarmDistribution(orgId, null, from, to) })
// The probe report reads every unit's fuel level over the period (~36 s for a big fleet): hourly
registerWeekBuilder({ report: 'probes', build: (orgId, from, to) => getProbeReport(orgId, from, to, null), everyMs: 60 * 60_000 })

/* ── TAT and Fuel: the day as GET /reports/tat-fuel?day answers it, read by that route itself ── */
registerDayBuilder<TatFuelReport>({
  report: 'tatFuel',
  // Built without the held day, so a held day never feeds its own next build
  build: (orgId, day) => buildTatFuelDay(orgId, day),
  scope: (d) => d,
  serverOnly: true,
})

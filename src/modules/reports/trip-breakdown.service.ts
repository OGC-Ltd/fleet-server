/**
 * Trip breakdown (operator, 24 Dec 2026): a unit's days read straight from
 * Wialon and shaped by ./trip-breakdown.ts. Wialon and not our telemetry: our
 * rows are thinned and carry no raw probe values, and the report is cut on the
 * tracker's own odometer and the probe's own calibration.
 *
 * The Wialon unit is the one the vehicle is linked to. When that one gives no
 * litres and another Wialon unit carries the same plate with a calibrated
 * probe, that one is read instead: KCC 386Z has an old FMB140 unit beside the
 * one carrying its probes (operator: "like we did for KCC").
 *
 * Days are read one after another on one session: a week is seven message
 * loads, and reports that fanned out reads have exhausted the pool before.
 */
import { env } from '../../config/env.js'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { BadRequestError, NotFoundError } from '../../core/errors/errors.js'
import { fleetDayBounds } from '../../lib/provider-time.js'
import { reverseGeocode, cachedPlace } from '../../lib/geocode.js'
import { WialonClient } from '../../providers/wialon/wialon.client.js'
import { wialonIdOf } from './speed-report.service.js'
import { inSpans, workshopSpans } from '../repairs/workshop-presence.js'
import {
  paramsSent, pointsOf, tankLabel, tanksOf, tripDay,
  type DayEvents, type HarshEvent, type Point, type SpeedingEvent, type Tank, type TripDay, type WialonMsg, type WialonSensor,
} from './trip-breakdown.js'

export const MAX_DAYS = 7
const PAGE = 5_000
/** Place names wait no longer than this in all; any still unknown show their coordinates. */
const PLACES_BUDGET_MS = 40_000

export interface BreakdownDay {
  /** YYYY-MM-DD, Nairobi. */
  day: string
  /** The window read, ms. */
  from: number
  to: number
  /** The day had not ended when it was read. */
  running: boolean
  trip: TripDay
  /** Harsh acceleration, harsh braking and overspeeding within the window. */
  events: DayEvents
}

export interface TripBreakdown {
  plate: string
  type: string
  orgName: string
  tanks: Array<{ label: string; capacity: number }>
  days: BreakdownDay[]
  /** Full place label of a reading, by its time (s); null: none known. */
  places: Record<number, string | null>
  generatedAt: number
}

interface WialonUnit { id: number; nm: string; sens?: Record<string, WialonSensor> }

async function findUnits(client: WialonClient, spec: { propName: string; propValueMask: string }): Promise<WialonUnit[]> {
  const res = await client.call<{ items?: WialonUnit[] }>('core/search_items', {
    spec: { itemsType: 'avl_unit', sortType: spec.propName, ...spec }, force: 1, flags: 0x1 | 0x1000, from: 0, to: 0,
  })
  return res.items ?? []
}

const sensorsOf = (u: WialonUnit) => Object.values(u.sens ?? {})

/** The vehicle's own Wialon unit, or a same-plate unit that carries the probes. */
export async function pickUnit(client: WialonClient, linkedId: number, plate: string): Promise<{ unit: WialonUnit; tanks: Tank[] }> {
  const [linked] = await findUnits(client, { propName: 'sys_id', propValueMask: String(linkedId) })
  if (!linked) throw new NotFoundError('Wialon unit')
  const own = tanksOf(sensorsOf(linked))
  if (own.length) return { unit: linked, tanks: own }
  const mask = `*${plate.trim().replace(/\s+/g, '*')}*`
  const others = (await findUnits(client, { propName: 'sys_name', propValueMask: mask }).catch(() => []))
    .filter(u => u.id !== linkedId)
  for (const u of others) {
    const tanks = tanksOf(sensorsOf(u))
    if (tanks.length) return { unit: u, tanks }
  }
  return { unit: linked, tanks: [] }
}

async function readDay(client: WialonClient, itemId: number, from: number, to: number): Promise<WialonMsg[]> {
  const loaded = await client.call<{ count?: number }>('messages/load_interval', {
    itemId, timeFrom: from, timeTo: to, flags: 0, flagsMask: 0, loadCount: 0,
  })
  const total = loaded.count ?? 0
  const out: WialonMsg[] = []
  try {
    for (let i = 0; i < total; i += PAGE) {
      const page = await client.call<Record<string, WialonMsg> | WialonMsg[]>('messages/get_messages', {
        indexFrom: i, indexTo: Math.min(i + PAGE, total) - 1,
      })
      for (const m of Array.isArray(page) ? page : Object.values(page)) if (m && typeof m.t === 'number') out.push({ t: m.t, pos: m.pos, p: m.p })
    }
  } finally {
    await client.call('messages/unload', {}).catch(() => { /* best effort */ })
  }
  return out
}

/**
 * The unit's harsh acceleration, harsh braking and overspeeding over [from, to]
 * (ms), as the Trip report reads them: harsh events from the trackers' own
 * reports, overspeeding from our cases. A harsh acceleration while the unit
 * was in the workshop is not driving and is left out, as there.
 */
export async function readEvents(vehicleId: string, from: number, to: number): Promise<DayEvents> {
  const gte = new Date(from), lte = new Date(to)
  const harsh = await prisma.providerAlert.findMany({
    where: { vehicleId, type: { in: ['HARSH_ACCELERATION', 'HARSH_BRAKING'] }, createdAt: { gte, lte } },
    orderBy: { createdAt: 'asc' },
    select: { type: true, createdAt: true, raw: true },
  })
  const speeding = await prisma.speedingIncident.findMany({
    where: { vehicleId, startedAt: { gte, lte } },
    orderBy: { startedAt: 'asc' },
    select: { startedAt: true, endedAt: true, durationSec: true, peakKmh: true, limitKmh: true },
  })
  const shop = harsh.some(h => h.type === 'HARSH_ACCELERATION') ? await workshopSpans([vehicleId], gte, lte) : new Map()
  const kmhOf = (raw: unknown): number | null => {
    const v = (raw as Record<string, unknown> | null)?.['speedKmh']
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null
  }
  return {
    harsh: harsh
      .filter(h => !(h.type === 'HARSH_ACCELERATION' && inSpans(shop, vehicleId, h.createdAt)))
      .map((h): HarshEvent => ({ t: Math.floor(h.createdAt.getTime() / 1000), kind: h.type === 'HARSH_BRAKING' ? 'brake' : 'accel', kmh: kmhOf(h.raw) })),
    speeding: speeding.map((s): SpeedingEvent => ({
      t: Math.floor(s.startedAt.getTime() / 1000), endT: Math.floor(s.endedAt.getTime() / 1000),
      sec: s.durationSec, peakKmh: s.peakKmh, limitKmh: s.limitKmh,
    })),
  }
}

/** The events of [from, to] (ms), out of a range's. */
export function eventsIn(ev: DayEvents, from: number, to: number): DayEvents {
  const a = from / 1000, b = to / 1000
  return { harsh: ev.harsh.filter(h => h.t >= a && h.t < b), speeding: ev.speeding.filter(s => s.t >= a && s.t < b) }
}

/** Every YYYY-MM-DD from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = []
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

/** The readings each report names a place for: the working day's ends and every section's. */
export function namedPoints(days: BreakdownDay[]): Point[] {
  const out: Point[] = []
  for (const d of days) {
    const w = d.trip.work
    if (!w) continue
    out.push(w[0]!, w[w.length - 1]!)
    for (const s of d.trip.sections) out.push(s.start, s.end)
  }
  return out
}

async function placesFor(points: Point[]): Promise<Record<number, string | null>> {
  const out: Record<number, string | null> = {}
  const deadline = Date.now() + PLACES_BUDGET_MS
  for (const p of points) {
    if (p.t in out || p.lat == null || p.lng == null) continue
    const left = deadline - Date.now()
    out[p.t] = left <= 0
      ? cachedPlace(p.lat, p.lng)
      : await Promise.race([reverseGeocode(p.lat, p.lng), new Promise<null>(r => setTimeout(() => r(null), left))])
  }
  return out
}

/** "CPO - Menengai - KCN 913F" -> "CPO"; else our own vehicle type, in words. */
function typeOf(wialonName: string, vehicleType: string): string {
  const parts = wialonName.split(' - ').map(s => s.trim())
  if (parts.length >= 3 && parts[0]) return parts[0]
  return vehicleType.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase())
}

export async function getTripBreakdown(orgId: string, vehicleId: string, from: string, to: string, allowed: Set<string> | null, now = Date.now()): Promise<TripBreakdown> {
  const days = daysBetween(from, to)
  if (!days.length) throw new BadRequestError('The first day must not be after the last')
  if (days.length > MAX_DAYS) throw new BadRequestError(`Pick ${MAX_DAYS} days at most`)
  if (allowed && !allowed.has(vehicleId)) throw new NotFoundError('Vehicle')
  const vehicle = await prisma.vehicle.findFirst({
    where: { id: vehicleId, organisationId: orgId },
    select: { registrationPlate: true, name: true, vehicleType: true, deviceId: true, organisation: { select: { name: true } } },
  })
  if (!vehicle) throw new NotFoundError('Vehicle')
  const linkedId = wialonIdOf(vehicle.deviceId)
  if (linkedId == null) throw new BadRequestError('This unit is not on Wialon, so it has no trip breakdown')

  const client = new WialonClient(env.WIALON_TOKEN || process.env['access_token'] || '', env.WIALON_API_URL)
  try {
    const { unit } = await pickUnit(client, linkedId, vehicle.registrationPlate ?? vehicle.name)
    const read: Array<{ day: string; from: number; to: number; running: boolean; msgs: WialonMsg[] }> = []
    for (const day of days) {
      const b = fleetDayBounds(day)
      if (!b || b.from.getTime() > now) continue
      const toMs = Math.min(b.to.getTime(), now)
      const msgs = await readDay(client, unit.id, Math.floor(b.from.getTime() / 1000), Math.floor(toMs / 1000) - 1)
      read.push({ day, from: b.from.getTime(), to: toMs, running: toMs < b.to.getTime(), msgs })
    }
    if (!read.length) throw new BadRequestError('Those days have not started yet')
    // The tanks chosen from the probes the tracker actually sent over the range.
    const tanks = tanksOf(sensorsOf(unit), paramsSent(read.flatMap(r => r.msgs)))
    const out: BreakdownDay[] = read.map(({ msgs, ...r }) => ({ ...r, trip: tripDay(pointsOf(msgs, tanks)), events: { harsh: [], speeding: [] } }))
    // Read once for the whole range, then shared out day by day.
    const ev = await readEvents(vehicleId, out[0]!.from, out[out.length - 1]!.to)
    for (const d of out) d.events = eventsIn(ev, d.from, d.to)
    return {
      plate: vehicle.registrationPlate ?? vehicle.name,
      type: typeOf(unit.nm, vehicle.vehicleType),
      orgName: vehicle.organisation.name,
      tanks: tanks.map(t => ({ label: tankLabel(t), capacity: t.capacity })),
      days: out,
      places: await placesFor(namedPoints(out)),
      generatedAt: now,
    }
  } finally {
    await client.logout().catch((err: unknown) => logger.debug({ err }, 'Trip breakdown: Wialon logout failed'))
  }
}

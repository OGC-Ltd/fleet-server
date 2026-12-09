/**
 * gpsiot.net ("NTSA") as a TelemetryProvider (operator, 2026-12-02).
 *
 * Feeds the ordinary poller (lib/poller), so these units get the same
 * treatment as every Wialon unit: alerts, trips, driver stamping, raw payload
 * retention. Nothing downstream needs to know where the frames came from.
 *
 * ## Two calls, not one per vehicle
 *
 * The obvious shape — ask each unit where it is — would be 214 calls a cycle
 * against a limit of 30 a minute. Instead:
 *
 *   1. ONE call to the live feed tells us every unit's latest report time.
 *   2. `movedSince` keeps only units with something newer than we last saw.
 *   3. Those get a history call each, newest first, capped per cycle.
 *
 * Most of the fleet is parked at any moment, so in practice step 3 is a
 * handful of calls. A unit missed because the cap was reached is simply first
 * in line next cycle, and no data is lost: the next sweep asks from where this
 * one stopped.
 *
 * ## Why history rather than the live position
 *
 * The live feed's `GPSDateTime` is local-time and three units' clocks run six
 * hours fast (see gpsiot.normalise). `GetTrackerData` carries `DateInUTC`,
 * which is unambiguous, AND every intermediate point — about one every 26
 * seconds — rather than one snapshot per cycle. So the live feed decides WHO
 * to ask about; it never becomes telemetry itself.
 */

import type { TelemetryProvider, VehicleTelemetryFrame } from '../telemetry-provider.js'
import { logger } from '../../lib/logger.js'
import { env } from '../../config/env.js'
import { prisma } from '../../lib/prisma.js'
import { currentData, trackerData, GpsiotError } from './gpsiot.client.js'
import { readLive, readPoint, movedSince, deviceKeyFor, imeiFromKey, type GpsiotPoint } from './gpsiot.normalise.js'

/** Units to pull history for in one cycle. 30/min is the endpoint's limit. */
const UNITS_PER_CYCLE = 20
/**
 * How far back to ask when a unit is new to us, or we have fallen behind.
 * Not a back-fill: the operator asked to start from the day we integrate, so
 * this only covers a worker that was briefly down.
 */
const MAX_LOOKBACK_MS = 6 * 3_600_000
/** The API refuses a window over 24 hours; stay clear of the edge. */
const WINDOW_CAP_MS = 23 * 3_600_000
/** How long the list of our own gpsiot vehicles is reused for. */
const TRACKED_TTL_MS = 5 * 60_000
/** Overlap, so a point landing exactly on the boundary is never skipped. */
const OVERLAP_MS = 60_000

export class GpsiotAdapter implements TelemetryProvider {
  readonly name = 'gpsiot'

  /** Newest point we have taken per IMEI, so each sweep asks only for what is new. */
  private readonly lastSeen = new Map<string, Date>()
  /** Round-robin position, so a fleet larger than the cap is covered evenly. */
  private cursor = 0

  async fetchAll(): Promise<VehicleTelemetryFrame[]> {
    const now = Date.now()

    // Which IMEIs we actually hold a vehicle for.
    //
    // Taken from OUR database, not from gpsiot's catalogue. The account
    // carries 214 devices but only the units we registered have a vehicle row
    // (52 light motor vehicles on 2026-12-02); the rest are trucks already
    // tracked through Wialon and deliberately not taken here. Asking gpsiot's
    // catalogue would spend a rate-limited history call on each of them and
    // pull data we have decided not to store, every cycle, for ever.
    //
    // Reading our own rows also makes the boundary self-maintaining: register
    // another unit and it is included next refresh; delete one and it stops.
    const known = await this.trackedImeis()

    const live = (await currentData())
      .map((row) => readLive(row, env.GPSIOT_TIMEZONE, now))
      .filter((u): u is NonNullable<typeof u> => u !== null && known.has(u.imei))

    const suspect = live.filter((u) => u.clockSuspect).length
    const due = movedSince(live, this.lastSeen, now)
    if (!due.length) {
      logger.debug({ live: live.length, suspect }, 'gpsiot: nothing new this cycle')
      return []
    }

    // Round-robin rather than always the same head of the list: with more
    // units due than the cap allows, a fixed order would starve the tail.
    if (this.cursor >= due.length) this.cursor = 0
    const batch = [...due.slice(this.cursor), ...due.slice(0, this.cursor)].slice(0, UNITS_PER_CYCLE)
    this.cursor = due.length > UNITS_PER_CYCLE ? (this.cursor + UNITS_PER_CYCLE) % due.length : 0

    const frames: VehicleTelemetryFrame[] = []
    let failed = 0
    for (const imei of batch) {
      try {
        frames.push(...await this.pointsFor(imei, now))
      } catch (err) {
        failed++
        // One unit's failure must not cost the cycle: its lastSeen is
        // unchanged, so the next sweep asks for the same window again.
        const why = err instanceof GpsiotError ? err.message : String(err)
        logger.warn({ imei, err: why }, 'gpsiot: history not read for this unit')
      }
    }

    logger.info({
      live: live.length, due: due.length, asked: batch.length,
      frames: frames.length, failed, clockSuspect: suspect,
    }, 'gpsiot cycle')
    return frames
  }

  /** Every new point for one unit, as frames. */
  private async pointsFor(imei: string, now: number): Promise<VehicleTelemetryFrame[]> {
    const since = this.lastSeen.get(imei)
    const fromMs = since
      ? Math.max(since.getTime() - OVERLAP_MS, now - WINDOW_CAP_MS)
      : now - MAX_LOOKBACK_MS
    const rows = await trackerData(imei, new Date(fromMs), new Date(now))

    const points: GpsiotPoint[] = []
    for (const row of rows) {
      const p = readPoint(row, imei)
      // The overlap re-reads a minute we already have; drop what we have seen
      // rather than writing it twice.
      if (p && (!since || p.at.getTime() > since.getTime())) points.push(p)
    }
    if (!points.length) return []

    points.sort((a, b) => a.at.getTime() - b.at.getTime())
    this.lastSeen.set(imei, points[points.length - 1]!.at)
    return points.map((p) => toFrame(p))
  }

  /** Our own gpsiot-keyed vehicles, refreshed every few minutes. */
  private tracked: { at: number; imeis: Set<string> } | null = null

  /**
   * The IMEIs we hold a vehicle for. Nothing else is ever fetched, so a unit
   * that belongs to the Wialon side of the fleet costs us no call and writes
   * no row even if gpsiot reports it.
   */
  private async trackedImeis(): Promise<Set<string>> {
    if (this.tracked && Date.now() - this.tracked.at < TRACKED_TTL_MS) return this.tracked.imeis
    // Deliberately NOT filtered on isActive. The 52 were created inactive so
    // they stay out of the customer's fleet view until positions are flowing —
    // filtering here would make that impossible to satisfy, since there would
    // be no positions until they were already visible. The poller's own device
    // cache does not filter on it either, so an inactive vehicle ingests
    // normally and simply is not displayed.
    const rows = await prisma.vehicle.findMany({
      where: { deviceId: { startsWith: 'gpsiot:' } },
      select: { deviceId: true },
    })
    const imeis = new Set<string>()
    for (const r of rows) {
      const imei = imeiFromKey(r.deviceId)
      if (imei) imeis.add(imei)
    }
    this.tracked = { at: Date.now(), imeis }
    return imeis
  }

  /** For tests, and for a worker restart that should not re-read a day. */
  seed(imei: string, at: Date): void { this.lastSeen.set(imei, at) }
}

/**
 * One point → one frame.
 *
 * `ignitionKnown` is the field that decides what may later be CLAIMED about
 * the engine, so it is set from whether this unit actually sent an ignition
 * line, never defaulted. These trackers do send one (`Ignition`), which puts
 * them ahead of much of the Wialon fleet; where a point lacks it, `engineOn`
 * falls back to movement and says so.
 */
export function toFrame(p: GpsiotPoint): VehicleTelemetryFrame {
  const known = p.ignition !== null
  const engineOn = known ? p.ignition! : (p.speedKmh ?? 0) > 0
  return {
    deviceId: deviceKeyFor(p.imei),
    capturedAt: p.at,
    lat: p.lat,
    lng: p.lng,
    altitudeM: p.altitudeM,
    headingDeg: p.headingDeg,
    accuracyM: null,
    speedKmh: p.speedKmh,
    engineOn,
    ignitionKnown: known,
    engineHoursMeter: p.engineHours,

    // These trackers are speed limiters and small GPS boxes: no fuel probe,
    // no load cell, no door sensor, no CAN. NULL throughout rather than zero —
    // zero would read as "measured and empty", and the fuel rules would treat
    // a vehicle with no probe as one that had just been drained.
    fuelLevelMl: null,
    fuelUsedMl: null,
    cargoWeightKg: null,
    batteryVoltageV: null,
    doorStatus: 'UNKNOWN',
    panicButtonPressed: false,
    // The tracking points carry no satellite count; only the live feed does,
    // and that is a different message, so claiming it here would be a guess.
    gpsFixQuality: null,
    satelliteCount: p.satellites,
    networkType: null,
    signalStrengthPct: null,
    engineTempC: null,
    oilLevelPct: null,

    // Nothing is asserted that this provider did not measure. The poller ORs
    // on the flags our own telemetry can answer (overspeeding, idling), so
    // leaving these false adds nothing false — it only declines to invent.
    flags: {
      overspeeding: false,
      fuelInconsistency: false,
      doorOpenWhileMoving: false,
      lowFuel: false,
      engineIdling: engineOn && (p.speedKmh ?? 0) === 0,
      outsideGeofence: false,
      lowBattery: false,
      highEngineTemp: false,
      lowOil: false,
    },

    rawPayload: p.raw,
  }
}

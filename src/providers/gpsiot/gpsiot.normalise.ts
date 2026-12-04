/**
 * Reading gpsiot.net ("NTSA") rows into our own shapes. Pure: no network, no
 * database, so every rule here is unit-tested directly.
 *
 * Measured against the live account on 2026-12-02 (237 devices, 137 of them
 * reporting inside 24 h). What that showed, and what this file therefore does:
 *
 * ## Two clocks, and only one of them is trustworthy
 *
 * `GetDevicesCurrentData` carries `GPSDateTime` with NO zone marker. The docs
 * never say what zone it is. Measured: a cluster of units reported exactly
 * "16:51" while the wall clock in Nairobi read 16:51 — so it is EAT, not UTC,
 * and reading it as UTC would place every fix three hours early and file
 * anything before 03:00 on the wrong day.
 *
 * Worse, three units reported 22:51 — SIX HOURS IN THE FUTURE — and
 * `GetTrips` echoed it, returning a trip marked in progress ending at 22:51.
 * The platform stores whatever the device's clock says, drift included, and
 * the trip layer inherits it. So a timestamp from this source is a claim, not
 * a fact, and `liveTime` below refuses one that is implausibly far ahead.
 *
 * `GetTrackerData` is the way out: it carries `DateInUTC`, which is
 * unambiguous. **That is what telemetry is built from.** The live endpoint is
 * only ever used to answer "which units moved recently", never to write
 * history.
 *
 * ## Namespacing, so nothing can collide with Wialon
 *
 * `deviceId` is provider-namespaced across this codebase (`wialon:123`), and
 * the poller's cache is keyed by it, so two providers' frames can never be
 * confused. `sync-wialon` also scopes its deactivation to
 * `externalId startsWith 'wialon:'`, so rows keyed `gpsiot:` are invisible to
 * it and a Menengai Wialon sync will never switch these units off.
 *
 *   deviceId   = gpsiot:<IMEI>      the physical box; what live data carries
 *   externalId = gpsiot:<AssetId>   the logical unit; survives a box swap
 */

/** Our ingest key for a gpsiot device. */
export const deviceKeyFor = (imei: string | number): string => `gpsiot:${String(imei).trim()}`

/** Our stable registry key for a gpsiot asset. */
export const externalKeyFor = (assetId: string): string => `gpsiot:${String(assetId).trim()}`

/** The IMEI back out of a device key, or null if it is not one of ours. */
export function imeiFromKey(deviceId: string | null | undefined): string | null {
  const m = /^gpsiot:(.+)$/.exec((deviceId ?? '').trim())
  return m ? m[1]! : null
}

const str = (v: unknown): string =>
  typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

/**
 * "KDE 240P - XXXX", "KCG 223A TRACKER" → "KDE 240P", "KCG 223A".
 *
 * Asset names are typed by installers and carry suffixes: of 216 names on the
 * live account, 212 hold a Kenyan registration and the rest are test rigs
 * ("BCE TEST", "BCE TST", "MENENGAI 13"). A name with no plate in it returns
 * null and must never become a vehicle: an unidentifiable unit is worth
 * reporting, not guessing at.
 */
export function plateFromName(name: string | null | undefined): string | null {
  const m = /\b([A-Z]{3})\s*(\d{3})\s*([A-Z])\b/.exec((name ?? '').toUpperCase())
  return m ? `${m[1]} ${m[2]}${m[3]}` : null
}

/** The same, squeezed for comparison: "KDE 240P" → "KDE240P". */
export const plateKey = (s: string | null | undefined): string =>
  (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')

/**
 * A position, or null where there is none.
 *
 * `Lat`/`Lon` arrive as STRINGS, and a unit with no fix sends "0.0000" with
 * `Location: "Not Connected"`. Stored naively that is a real coordinate in the
 * Gulf of Guinea, so null island is dropped rather than believed.
 */
export function readPosition(lat: unknown, lng: unknown): { lat: number | null; lng: number | null } {
  const la = num(lat)
  const ln = num(lng)
  if (la === null || ln === null) return { lat: null, lng: null }
  if (la === 0 && ln === 0) return { lat: null, lng: null }
  if (Math.abs(la) > 90 || Math.abs(ln) > 180) return { lat: null, lng: null }
  return { lat: la, lng: ln }
}

/**
 * Are these calendar parts real?
 *
 * `Date.UTC` does not validate: month 13 silently becomes January of the next
 * year, and day 32 becomes the 1st of the next month. A malformed timestamp
 * would therefore become a confident, wrong date rather than a rejection.
 */
function validParts(y: number, mo: number, d: number, h: number, mi: number, s: number): boolean {
  if (![y, mo, d, h, mi, s].every(Number.isFinite)) return false
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false
  if (h > 23 || mi > 59 || s > 59) return false
  // Round-trip: catches the 31st of a 30-day month, and 29 Feb in a common year.
  const at = new Date(Date.UTC(y, mo - 1, d))
  return at.getUTCMonth() === mo - 1 && at.getUTCDate() === d
}

/**
 * `DateInUTC` → Date. The authoritative clock: this field is explicitly UTC,
 * so it needs no zone guessing. Fractional seconds ("…:59.61") are accepted.
 */
export function utcTime(text: unknown): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3})\d*)?/.exec(str(text))
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as number[]
  if (!validParts(y!, mo!, d!, h!, mi!, s!)) return null
  const ms = m[7]
  const at = new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, s!, ms ? Number(ms.padEnd(3, '0')) : 0))
  return Number.isFinite(at.getTime()) ? at : null
}

/** How far ahead of UTC `timeZone` is at this instant, in ms. */
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(utcMs))
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? NaN)
    const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    return Number.isFinite(local) ? local - utcMs : 0
  } catch {
    return 0
  }
}

/** How far into the future a device clock may run before we stop believing it. */
export const CLOCK_SKEW_LIMIT_MS = 60 * 60_000

/**
 * `GPSDateTime` → Date, read as the account's local zone and REFUSED when the
 * device's clock is implausible.
 *
 * Returns null for a time more than an hour ahead of `now` — three units on
 * the live account are six hours fast — and for the 2000-01-01 placeholder a
 * never-connected unit sends. A null here means "this unit's clock cannot be
 * trusted", which is a far better outcome than a fix dated tomorrow sorting
 * to the top of every "latest position" list.
 */
export function liveTime(text: unknown, timeZone: string, now: number = Date.now()): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(str(text))
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as number[]
  if (y! <= 2001) return null                       // never-connected placeholder
  if (!validParts(y!, mo!, d!, h!, mi!, s!)) return null
  const asUtc = Date.UTC(y!, mo! - 1, d!, h!, mi!, s!)
  // Read as UTC first, then subtract that instant's offset in the account's
  // zone. This way round it stays right across a DST change.
  const at = new Date(asUtc - zoneOffsetMs(asUtc, timeZone))
  if (!Number.isFinite(at.getTime())) return null
  if (at.getTime() > now + CLOCK_SKEW_LIMIT_MS) return null
  return at
}

/** One raw point from `/api/Trip/GetTrackerData`. Every field optional: firmware varies. */
export interface RawPoint {
  TrackingID?: unknown
  Latitude?: unknown
  Longitude?: unknown
  Odometer?: unknown
  DateInUTC?: unknown
  Location?: unknown
  VehicleSpeed?: unknown
  RoadSpeed?: unknown
  Heading?: unknown
  Altitude?: unknown
  /** The real field on a tracking point. Measured 2026-12-02: "true"/"false". */
  Ignition?: unknown
  /** What the LIVE feed calls it. Kept so one reader serves both shapes. */
  IsIgnitionOn?: unknown
  WorkingHours?: unknown
  EventName?: unknown
  Attributes?: unknown
}

/** A tracking point in our terms. */
export interface GpsiotPoint {
  imei: string
  at: Date
  lat: number | null
  lng: number | null
  speedKmh: number | null
  headingDeg: number | null
  altitudeM: number | null
  /** Cumulative distance counter, kilometres as the platform reports it. */
  odometerKm: number | null
  /** Cumulative engine-hours counter. */
  engineHours: number | null
  /** True/false where the unit reports an ignition line; null where it does not. */
  ignition: boolean | null
  /**
   * The platform's own limit for the road the unit is on, km/h.
   *
   * Its own field (`RoadSpeed`), not the vehicle's speed. Worth keeping: it is
   * a per-point road limit, which our overspeed rules otherwise have to infer
   * from a zone or a fleet-wide default. 0 means it knows of no limit there.
   */
  roadLimitKmh: number | null
  /** Satellites in view, out of `Attributes`. */
  satellites: number | null
  /** GSM signal strength, out of `Attributes`. */
  rssi: number | null
  event: string
  /** The platform's own reverse-geocoded place name. */
  place: string
  raw: Record<string, unknown>
}

/**
 * `IsIgnitionOn` is the STRING "True"/"False", not a boolean — and absent
 * entirely on some rows. Anything unrecognised is null, never false: "we do
 * not know" and "the engine is off" are different claims, and our telemetry
 * records which one it has (see IgnitionSource).
 */
export function readIgnition(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v
  const s = str(v).toLowerCase()
  if (s === 'true' || s === 'on' || s === '1') return true
  if (s === 'false' || s === 'off' || s === '0') return false
  return null
}

/**
 * `Attributes` is JSON **inside a JSON string**: "{\"S\":14,\"RSSI\":21,…}".
 * `S`/`Sat` is satellites, `RSSI` the signal. Needed because a fix with zero
 * satellites is a stale repeat, not a position — the mistake that has us
 * labelling no-fix Wialon units "Reporting" on the map today.
 */
export function readAttributes(v: unknown): { satellites: number | null; rssi: number | null } {
  const text = str(v)
  if (!text) return { satellites: null, rssi: null }
  let obj: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { satellites: null, rssi: null }
    obj = parsed as Record<string, unknown>
  } catch {
    return { satellites: null, rssi: null }
  }
  return { satellites: num(obj['Sat'] ?? obj['S']), rssi: num(obj['RSSI']) }
}

/**
 * One tracking point, or null when it has no usable time.
 *
 * A point without a time cannot be ordered, de-duplicated or placed on a day,
 * and would corrupt any series it entered.
 */
export function readPoint(row: RawPoint, imei: string): GpsiotPoint | null {
  const at = utcTime(row.DateInUTC)
  if (!at || !imei) return null
  const { lat, lng } = readPosition(row.Latitude, row.Longitude)
  const attrs = readAttributes(row.Attributes)
  return {
    imei: String(imei),
    at,
    lat,
    lng,
    speedKmh: num(row.VehicleSpeed),
    headingDeg: num(row.Heading),
    altitudeM: num(row.Altitude),
    odometerKm: num(row.Odometer),
    engineHours: num(row.WorkingHours),
    // A tracking point names it `Ignition`; the live feed says `IsIgnitionOn`.
    // Reading only the live spelling cost us a real ignition line and left
    // every frame claiming "unknown" (found 2026-12-02).
    ignition: readIgnition(row.Ignition ?? row.IsIgnitionOn),
    roadLimitKmh: num(row.RoadSpeed),
    satellites: attrs.satellites,
    rssi: attrs.rssi,
    event: str(row.EventName),
    place: str(row.Location),
    raw: row as Record<string, unknown>,
  }
}

/** One row of `/api/Asset/GetDevicesCurrentData` / `GetResellerDevicesCurrentData`. */
export interface RawLive {
  ImeiNumber?: unknown
  DeviceName?: unknown
  GPSDateTime?: unknown
  Lat?: unknown
  Lon?: unknown
  Location?: unknown
  EventName?: unknown
  VehicleSpeed?: unknown
  Odometer?: unknown
  WorkingHours?: unknown
  IsIgnitionOn?: unknown
  Heading?: unknown
  Altitude?: unknown
  Attributes?: unknown
}

/** Where a unit is now, as the live feed claims. */
export interface GpsiotLive {
  imei: string
  /** Null when the clock is untrustworthy or the unit has never connected. */
  at: Date | null
  lat: number | null
  lng: number | null
  speedKmh: number | null
  ignition: boolean | null
  event: string
  place: string
  /** The unit has never sent a position at all. */
  neverConnected: boolean
  /** Its clock is running more than an hour fast: believe nothing it dates. */
  clockSuspect: boolean
}

export function readLive(row: RawLive, timeZone: string, now: number = Date.now()): GpsiotLive | null {
  const imei = str(row.ImeiNumber)
  if (!imei) return null
  const text = str(row.GPSDateTime)
  const at = liveTime(text, timeZone, now)
  const yearMatch = /^(\d{4})/.exec(text)
  const neverConnected = !text || (yearMatch ? Number(yearMatch[1]) <= 2001 : false)
  const { lat, lng } = readPosition(row.Lat, row.Lon)
  return {
    imei,
    at,
    lat,
    lng,
    speedKmh: num(row.VehicleSpeed),
    ignition: readIgnition(row.IsIgnitionOn),
    event: str(row.EventName),
    place: str(row.Location),
    neverConnected,
    // Dated, not a placeholder, yet refused: the clock is ahead.
    clockSuspect: Boolean(text) && !neverConnected && at === null,
  }
}

/**
 * Which units are worth asking `GetTrackerData` about.
 *
 * The live feed is one cheap call for all 237 devices; the per-unit history
 * call is rate-limited to 30/min. Asking only about units that have moved
 * since we last heard from them turns a 137-call sweep into a handful.
 */
export function movedSince(
  live: GpsiotLive[],
  lastSeen: Map<string, Date>,
  now: number = Date.now(),
  staleAfterMs = 36 * 3_600_000,
): string[] {
  const out: string[] = []
  for (const u of live) {
    if (!u.at) continue                                   // no clock we trust
    if (now - u.at.getTime() > staleAfterMs) continue     // dormant unit
    const seen = lastSeen.get(u.imei)
    if (!seen || u.at.getTime() > seen.getTime()) out.push(u.imei)
  }
  return out
}

/**
 * Talking to gpsiot.net ("NTSA"), the Menengai NTSA-approved tracking
 * platform (operator, 2026-12-02).
 *
 * Everything this module knows was measured against the live account, because
 * the supplier is no longer available to ask. See gpsiot.normalise for what the
 * DATA turned out to be; this file is about the CALLS.
 *
 * ## Read-only is enforced here, not merely intended
 *
 * The one credential we have can also reach `/api/Gprs/SendGprsCommand` —
 * which on Teltonika hardware can include immobilisation — and the various
 * Delete endpoints for assets, geofences and users. We could not be issued a
 * scoped key, so the scope lives in `READ_ONLY_PATHS` below: `call()` throws
 * before a request is made for any path not on it. Adding a path to that set
 * is a deliberate act, and a write path never belongs there.
 *
 * (Measured: the key is in fact already restricted — the fuel endpoints and
 * CurrentDeviceStatusByImei answer 403. That is a happy accident, not a
 * guarantee, and no substitute for the allowlist.)
 *
 * ## This API answers 200 on failure
 *
 * Two documented cases, both seen:
 *   · POST /token with a field missing → 200 with `{"grant_type": "..."}`
 *   · GetTrackerData with too wide a window → 200 with the plain text
 *     "Please select time span less than 24hrs!"
 * So nothing here trusts a status code; every reply is checked for shape.
 *
 * ## Pacing
 *
 * 30 requests/minute per endpoint per IP (10/min for GetDailySummary and
 * GetAllDevice). The limit is PER ENDPOINT, so the live sweep and the
 * per-unit history calls do not compete — each path gets its own gate.
 */

import { env } from '../../config/env.js'
import { logger } from '../../lib/logger.js'

const BASE = () => env.GPSIOT_BASE_URL.replace(/\/+$/, '')

/** Only these may be called. A write path must never be added here. */
const READ_ONLY_PATHS = new Set([
  '/api/Test',
  '/api/Client/GetAllClients',
  '/api/Asset/GetResellerAssets',
  '/api/Asset/GetResellerDevices',
  '/api/Asset/GetAllAssets',
  '/api/Asset/GetResellerDevicesCurrentData',
  '/api/Asset/GetDevicesCurrentData',
  '/api/Trip/GetTrips',
  '/api/Trip/GetTripDetails',
  '/api/Trip/GetTrackerData',
  '/api/Trip/GetClientAssetsMileage',
])

/** Requests per minute allowed on a path, from the docs. */
const PER_MINUTE = (path: string): number =>
  path === '/api/DailySummary/GetDailySummary' || path === '/api/Asset/GetAllDevice' ? 10 : 30

/** Headroom under the documented limit: a 429 costs more than a small wait. */
const PACE_FACTOR = 1.4

export class GpsiotError extends Error {
  constructor(message: string, readonly status: number = 0) {
    super(message)
    this.name = 'GpsiotError'
  }
}

export const gpsiotAvailable = (): boolean =>
  Boolean(env.GPSIOT_BASE_URL && env.GPSIOT_KEY && env.GPSIOT_SECRET)

// ── session ─────────────────────────────────────────────────────────────────

let token: { value: string; expiresAt: number } | null = null
let signingIn: Promise<string> | null = null

/** Re-request this long before the token actually dies. */
const TOKEN_MARGIN_MS = 5 * 60_000

async function signIn(): Promise<string> {
  const body = new URLSearchParams({
    username: env.GPSIOT_KEY,
    password: env.GPSIOT_SECRET,
    grant_type: 'password',
  })
  const res = await fetch(`${BASE()}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(env.GPSIOT_TIMEOUT_MS),
  })
  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw new GpsiotError(`sign-in: unreadable reply (HTTP ${res.status})`, res.status)
  }
  const obj = (data ?? {}) as Record<string, unknown>
  // 200 with {"grant_type": ...} means a field was missing — not a success.
  const access = typeof obj['access_token'] === 'string' ? obj['access_token'] : ''
  if (!res.ok || !access) {
    throw new GpsiotError(`sign-in refused (HTTP ${res.status})`, res.status)
  }
  const ttlS = Number(obj['expires_in'] ?? 0)
  const ttlMs = Number.isFinite(ttlS) && ttlS > 0 ? ttlS * 1000 : 2 * 3_600_000
  token = { value: access, expiresAt: Date.now() + ttlMs - TOKEN_MARGIN_MS }
  logger.info({ ttlS }, 'gpsiot: signed in')
  return access
}

/** The live token, signing in once however many callers are waiting. */
async function bearer(): Promise<string> {
  if (token && Date.now() < token.expiresAt) return token.value
  signingIn ??= signIn().finally(() => { signingIn = null })
  return signingIn
}

// ── pacing, per endpoint ────────────────────────────────────────────────────

const gates = new Map<string, { queue: Promise<unknown>; last: number }>()

function paced<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const gap = (60_000 / PER_MINUTE(path)) * PACE_FACTOR
  const gate = gates.get(path) ?? { queue: Promise.resolve(), last: 0 }
  gates.set(path, gate)
  const run = gate.queue.then(async () => {
    const wait = gate.last + gap - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    gate.last = Date.now()
    return fn()
  })
  gate.queue = run.catch(() => undefined)
  return run
}

// ── calls ───────────────────────────────────────────────────────────────────

async function call<T>(path: string, body: Record<string, unknown> | null, method: 'GET' | 'POST' = 'POST'): Promise<T> {
  if (!READ_ONLY_PATHS.has(path)) {
    throw new GpsiotError(`refused: ${path} is not on the read-only allowlist`)
  }
  if (!gpsiotAvailable()) throw new GpsiotError('gpsiot is not configured')

  return paced(path, async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const auth = await bearer()
      const res = await fetch(BASE() + path, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          Accept: 'application/json',
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        signal: AbortSignal.timeout(env.GPSIOT_TIMEOUT_MS),
      })

      // The token expired mid-flight: sign in again, once.
      if ((res.status === 401 || res.status === 403) && attempt === 0 && token) {
        token = null
        continue
      }
      if (res.status === 429) {
        const retry = Number(res.headers.get('retry-after') ?? 0)
        throw new GpsiotError(`${path}: rate-limited, retry after ${retry || '?'}s`, 429)
      }
      if (!res.ok) throw new GpsiotError(`${path}: HTTP ${res.status}`, res.status)

      const text = await res.text()
      let data: unknown
      try {
        data = JSON.parse(text)
      } catch {
        // 200 with a plain-text complaint — GetTrackerData does this for a
        // window over 24 hours. A caller must never read it as "no data".
        throw new GpsiotError(`${path}: ${text.slice(0, 120)}`, res.status)
      }
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const msg = (data as Record<string, unknown>)['message']
        if (typeof msg === 'string' && !('Data' in (data as object))) {
          throw new GpsiotError(`${path}: ${msg}`, res.status)
        }
      }
      return data as T
    }
    throw new GpsiotError(`${path}: session could not be renewed`)
  })
}

/**
 * The list inside a reply.
 *
 * Each endpoint wraps its rows under its own key — `Data` for the live feed,
 * **`DataPoints`** for GetTrackerData — and nothing documents which. Guessing
 * wrongly cost an afternoon: the client returned an empty array for a unit
 * that actually had 2,794 points, and "no data" is indistinguishable from
 * "working fine, the truck was parked".
 *
 * So an unrecognised wrapper is LOUD. If the reply holds an array under a key
 * we were not expecting, that is a shape change and the caller must hear
 * about it rather than quietly ingest nothing for weeks.
 */
function listOf(path: string, data: unknown, ...keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(data)) return data as Record<string, unknown>[]
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    for (const k of keys) if (Array.isArray(obj[k])) return obj[k] as Record<string, unknown>[]
    const surprises = Object.entries(obj)
      .filter(([, v]) => Array.isArray(v) && (v as unknown[]).length > 0)
      .map(([k, v]) => `${k}[${(v as unknown[]).length}]`)
    if (surprises.length) {
      logger.error({ path, expected: keys, found: surprises },
        'gpsiot: rows arrived under an unexpected key — ignoring them would look like "no data"')
    }
  }
  return []
}

export interface GpsiotDevice {
  assetId: string
  deviceId: string
  imei: string
  name: string
  clientId: string
  client: string
  model: string
}

/**
 * Every device on the reseller account, with its IMEI.
 *
 * This is the join the live feed needs: live rows carry ONLY `ImeiNumber`
 * (`DeviceName` comes back empty), so without this map a position cannot be
 * attributed to anything. Measured 2026-12-02: 237 devices, all with an IMEI.
 */
export async function listDevices(): Promise<GpsiotDevice[]> {
  const data = await call<unknown>('/api/Asset/GetResellerDevices', null, 'GET')
  return listOf('/api/Asset/GetResellerDevices', data).map((d) => ({
    assetId: String(d['AssetId'] ?? ''),
    deviceId: String(d['DeviceId'] ?? ''),
    imei: String(d['Imei'] ?? ''),
    name: String(d['Name'] ?? '').trim(),
    clientId: String(d['ClientId'] ?? ''),
    client: String(d['Client'] ?? '').trim(),
    model: String(d['DeviceModel'] ?? '').trim(),
  })).filter((d) => d.imei && d.assetId)
}

/**
 * Where every device is now — ONE call for the whole account, no parameters.
 *
 * Used only to decide which units to ask for history; never written as
 * telemetry, because its `GPSDateTime` is local and three units' clocks are
 * six hours fast (see gpsiot.normalise).
 */
export async function currentData(): Promise<Record<string, unknown>[]> {
  const data = await call<unknown>('/api/Asset/GetResellerDevicesCurrentData', null, 'GET')
  return listOf('/api/Asset/GetResellerDevicesCurrentData', data, 'Data')
}

/**
 * Raw tracking points for one device over a window, from the field that is
 * explicitly UTC. **The window may not exceed 24 hours** — the API answers
 * 200 with a plain-text complaint, which `call` turns into an error.
 *
 * `StartTime`/`EndTime` go as the account's local wall clock, which is what
 * the docs specify for this endpoint, with the zone named alongside.
 */
export async function trackerData(imei: string, from: Date, to: Date): Promise<Record<string, unknown>[]> {
  if (to.getTime() - from.getTime() > 24 * 3_600_000) {
    throw new GpsiotError('trackerData: window must be 24 hours or less')
  }
  const data = await call<unknown>('/api/Trip/GetTrackerData', {
    ImeiNumber: /^\d+$/.test(imei) ? Number(imei) : imei,
    StartTime: localText(from),
    EndTime: localText(to),
    TimeZone: env.GPSIOT_WINDOWS_TZ,
  })
  // The wrapper here is `DataPoints`, NOT `Data` — measured 2026-12-02 after
  // the client silently returned nothing for a unit that had 2,794 points.
  return listOf('/api/Trip/GetTrackerData', data, 'DataPoints', 'Data')
}

/** An instant as the account's local wall clock: "2026-12-02 15:58:21". */
export function localText(at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: env.GPSIOT_TIMEZONE, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
  const hour = get('hour') === '24' ? '00' : get('hour')
  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}:${get('second')}`
}

/** For tests. */
export function resetGpsiotSession(): void {
  token = null
  signingIn = null
  gates.clear()
}

/**
 * UniFi Protect, server-side: the camera register on a factory's console, and
 * the RTSPS URLs the relay pulls from.
 *
 * Contracts below are read from Ubiquiti's own docs at developer.ui.com
 * (Protect v7.3.70, read 12 Dec 2026), not from a wrapper library:
 *
 *   GET  /v1/cameras                     -> the register
 *   POST /v1/cameras/{id}/rtsps-stream   -> {"qualities":["low"]} -> {low: "rtsps://..."}
 *   GET  /v1/cameras/{id}/snapshot       -> image/jpeg, or 503
 *
 * all under `/proxy/protect/integration` on the console, with an `X-API-Key`
 * header. There is no login call and no session to keep: one header, every
 * request. The key is an ADMIN key — Protect has no read-only one — so it can
 * do a great deal more than read cameras, and it never leaves this process.
 *
 * ## One console per factory, not one server
 *
 * This is the first way UniFi is unlike VSS. VSS is one platform for every
 * tenant, so `providers/vss` has one base URL. Protect runs ON SITE: Nzoia,
 * Kabras and Sukari each have their own console, each behind its own tunnel,
 * each with its own key. So the unit of configuration here is a SITE, keyed by
 * the same id the site plan uses (new-ui lib/sitePlans `SITE_PLANS`, and the
 * matching file in assets/site-plans) — `nzoia`, `kabras`, `sukari`. Nothing
 * in this file has a notion of "the" console.
 *
 * ## TLS: pinned, never waved through
 *
 * A Protect console serves a self-signed certificate, so ordinary verification
 * cannot pass. The usual shortcut is `rejectUnauthorized: false`, which turns
 * the tunnel into the only thing standing between us and an impostor; this
 * module will not do it. A console must carry either its own CA (`caCert`, PEM)
 * or the SHA-256 fingerprint of its certificate (`fingerprint256`), and a
 * console configured with neither is treated as not configured at all. The
 * fingerprint is checked on the established socket, so a mismatch fails the
 * request rather than being logged and ignored.
 *
 * Pinning has a cost worth knowing before Phase 0: re-generating the console's
 * certificate changes the fingerprint and every call here starts failing with
 * `UNIFI_TLS_PINNED`. That is the intended behaviour — it is the difference
 * between a cert change and a man in the middle — but it needs to be in the
 * runbook.
 *
 * ## What rotates
 *
 * The RTSPS URL carries its own credential and Protect re-issues it on
 * firmware update and whenever RTSP is re-enabled on the camera. So it is
 * fetched when needed and never stored as config; `rtspsUrl` is the only way
 * to get one, and its answer is deliberately NOT cached.
 */

import https from 'node:https'
import tls from 'node:tls'
import { env } from '../../config/env.js'
import { logger } from '../../lib/logger.js'

/** Where the Integration API hangs off a console. */
const API_BASE = '/proxy/protect/integration'
const TIMEOUT_MS = 10_000

/**
 * How long the camera register is reused. Cameras are added by an installer,
 * by hand, a handful of times a year; a camera going offline is in `state`,
 * which is what the TTL is really sized for. Five minutes means a camera
 * unplugged at a gate reads CONNECTED for at most that long — acceptable for
 * a register, and the reason the card must still handle a source that will not
 * open.
 */
const REGISTER_TTL_MS = 5 * 60_000

export class UnifiError extends Error {
  constructor(message: string, readonly status: number, readonly site?: string) {
    super(message)
    this.name = 'UnifiError'
  }
}

/** Our own codes, kept clear of HTTP's so a caller can tell them apart. */
export const UNIFI_NOT_CONFIGURED = 1001
export const UNIFI_UNREACHABLE = 1002
export const UNIFI_TLS_PINNED = 1003
export const UNIFI_BAD_ANSWER = 1004

/** A quality level Protect will mint an RTSPS URL for. */
export type UnifiQuality = 'high' | 'medium' | 'low' | 'package'

/**
 * A camera as the register reports it. A deliberate subset: Protect returns
 * LED settings, on-screen-display options, smart-detection types and much else
 * that is the console operator's business and not ours.
 */
export interface UnifiCamera {
  id: string
  /** The name given in Protect — what pairs it to a gate, read by a person. */
  name: string
  /** The device model name, e.g. "G5 Bullet". Null on some firmwares. */
  model: string | null
  mac: string
  /** CONNECTED | CONNECTING | DISCONNECTED, straight from Protect. */
  state: string
  /** Protect's own `state === 'CONNECTED'`, named for how it is used. */
  online: boolean
  /**
   * `featureFlags.supportFullHdSnapshot`. Asking for highQuality on a camera
   * that lacks it is an error, not a downgrade: operators hit "Camera does not
   * support full HD snapshot" this way, so `snapshot` reads this first.
   */
  supportsHdSnapshot: boolean
  hasPackageCamera: boolean
}

export interface UnifiConsole {
  site: string
  url: string
  apiKey: string
  caCert?: string | undefined
  fingerprint256?: string | undefined
}

// ── configuration ──────────────────────────────────────────────────────────

/**
 * The consoles, by site id. Parsed once: `env.UNIFI_CONSOLES` is already
 * validated at boot (config/env), so a bad shape never reaches here.
 */
const consoles: Map<string, UnifiConsole> = new Map(
  (env.UNIFI_CONSOLES ?? []).map((c) => [c.site, c as UnifiConsole]),
)

/**
 * Is there a usable console for this site? A console with neither a CA nor a
 * fingerprint is not usable — see the TLS note above — and says so here rather
 * than failing later on every request.
 */
export function unifiAvailable(site: string): boolean {
  const c = consoles.get(site)
  return !!c && c.url.length > 0 && c.apiKey.length > 0 && !!(c.caCert || c.fingerprint256)
}

/** The sites a console is configured for, in configuration order. */
export function unifiSites(): string[] {
  return [...consoles.keys()].filter(unifiAvailable)
}

function consoleFor(site: string): UnifiConsole {
  const c = consoles.get(site)
  if (!c || !unifiAvailable(site)) {
    throw new UnifiError(`No UniFi console configured for site "${site}"`, UNIFI_NOT_CONFIGURED, site)
  }
  return c
}

// ── transport ──────────────────────────────────────────────────────────────

interface RawAnswer {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

/**
 * One request to a console, over a socket pinned to its certificate.
 *
 * `checkServerIdentity` is where the pin is enforced. When a fingerprint is
 * configured it is the whole check: a self-signed certificate has no name
 * worth verifying and no chain to walk, and the fingerprint identifies the
 * exact certificate we were told to expect. When a CA is configured instead,
 * Node's own verification runs against that CA and nothing else.
 */
function request(c: UnifiConsole, method: string, path: string, body?: unknown): Promise<RawAnswer> {
  const target = new URL(API_BASE + path, c.url.endsWith('/') ? c.url : c.url + '/')
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
  const want = c.fingerprint256?.toUpperCase().replace(/[^0-9A-F]/g, '')

  return new Promise<RawAnswer>((resolve, reject) => {
    const req = https.request(
      {
        method,
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        timeout: TIMEOUT_MS,
        ...(c.caCert ? { ca: c.caCert } : {}),
        headers: {
          'Accept': 'application/json',
          'X-API-Key': c.apiKey,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        },
        checkServerIdentity: (host, cert) => {
          if (!want) return tls.checkServerIdentity(host, cert)
          const got = (cert.fingerprint256 || '').toUpperCase().replace(/[^0-9A-F]/g, '')
          if (got && got === want) return undefined
          return new UnifiError(
            `UniFi console ${c.site}: certificate does not match the pinned fingerprint`,
            UNIFI_TLS_PINNED, c.site,
          )
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (d: Buffer) => chunks.push(d))
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }))
      },
    )
    req.on('timeout', () => req.destroy(new UnifiError(
      `UniFi console ${c.site} did not answer in ${TIMEOUT_MS} ms`, UNIFI_UNREACHABLE, c.site)))
    req.on('error', (err) => reject(
      err instanceof UnifiError ? err
        : new UnifiError(`UniFi console ${c.site}: ${err.message}`, UNIFI_UNREACHABLE, c.site)))
    if (payload) req.write(payload)
    req.end()
  })
}

/** A request whose answer is JSON, with Protect's HTTP status mapped onto ours. */
async function json<T>(c: UnifiConsole, method: string, path: string, body?: unknown): Promise<T> {
  const res = await request(c, method, path, body)
  if (res.status < 200 || res.status >= 300) {
    throw new UnifiError(
      `UniFi ${method} ${path} on ${c.site}: HTTP ${res.status}`, res.status, c.site)
  }
  try {
    return JSON.parse(res.body.toString('utf8')) as T
  } catch {
    throw new UnifiError(`UniFi ${method} ${path} on ${c.site}: answer was not JSON`, UNIFI_BAD_ANSWER, c.site)
  }
}

// ── the register ───────────────────────────────────────────────────────────

/**
 * `name` is documented as an object and shipped as a string. Take either, and
 * take nothing else on trust: this is a device register typed in by installers
 * and read back over a tunnel.
 */
function readName(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (raw && typeof raw === 'object') {
    const inner = (raw as Record<string, unknown>)['name']
    if (typeof inner === 'string') return inner.trim()
  }
  return ''
}

function readCamera(raw: unknown): UnifiCamera | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r['id'] === 'string' ? r['id'] : ''
  if (!id) return null
  const flags = (r['featureFlags'] ?? {}) as Record<string, unknown>
  const state = typeof r['state'] === 'string' ? r['state'] : 'DISCONNECTED'
  return {
    id,
    name: readName(r['name']),
    model: typeof r['type'] === 'string' ? r['type'] : null,
    mac: typeof r['mac'] === 'string' ? r['mac'] : '',
    state,
    online: state === 'CONNECTED',
    supportsHdSnapshot: flags['supportFullHdSnapshot'] === true,
    hasPackageCamera: r['hasPackageCamera'] === true,
  }
}

const register = new Map<string, { at: number; cameras: UnifiCamera[] }>()

/** Forget a site's cached register (a camera was just added at the console). */
export function forgetCameras(site?: string): void {
  if (site) register.delete(site); else register.clear()
}

/** Every camera the site's console knows, cached for `REGISTER_TTL_MS`. */
export async function listCameras(site: string): Promise<UnifiCamera[]> {
  const c = consoleFor(site)
  const hit = register.get(site)
  if (hit && Date.now() - hit.at < REGISTER_TTL_MS) return hit.cameras

  const raw = await json<unknown>(c, 'GET', '/v1/cameras')
  if (!Array.isArray(raw)) {
    throw new UnifiError(`UniFi ${site}: /v1/cameras did not return a list`, UNIFI_BAD_ANSWER, site)
  }
  const cameras = raw.map(readCamera).filter((x): x is UnifiCamera => x !== null)
  // Dropped rows mean the register answered in a shape we do not understand;
  // that is worth a line, because the symptom downstream is a missing tile.
  if (cameras.length !== raw.length) {
    logger.warn({ site, got: raw.length, kept: cameras.length }, 'unifi: register rows without an id')
  }
  register.set(site, { at: Date.now(), cameras })
  return cameras
}

/** One camera from the register, or null if the console does not have it. */
export async function cameraById(site: string, id: string): Promise<UnifiCamera | null> {
  return (await listCameras(site)).find((c) => c.id === id) ?? null
}

// ── streams ────────────────────────────────────────────────────────────────

/**
 * A fresh RTSPS URL for one camera at one quality.
 *
 * `low` is the sub-stream the design calls for: resolution dominates every
 * cost in this feature, and all three of high/medium/low are available on
 * every camera (`package` only where `hasPackageCamera`). The answer is a
 * credential — it goes to the relay and never to a browser — so it is not
 * cached and not logged.
 *
 * Protect has been seen to answer 200 with the quality absent; that is
 * reported as null rather than as a success, because the caller's next move
 * (tell the operator this camera has no stream) is the same either way.
 */
export async function rtspsUrl(site: string, id: string, quality: UnifiQuality = 'low'): Promise<string | null> {
  const c = consoleFor(site)
  const answer = await json<Record<string, unknown>>(
    c, 'POST', `/v1/cameras/${encodeURIComponent(id)}/rtsps-stream`, { qualities: [quality] })
  const url = answer[quality]
  return typeof url === 'string' && url.length > 0 ? url : null
}

// ── snapshots ──────────────────────────────────────────────────────────────

export interface UnifiSnapshot {
  image: Buffer
  contentType: string
}

/**
 * A still from one camera.
 *
 * `highQuality` is only ever sent when the camera's own `supportFullHdSnapshot`
 * flag says it will work — asking otherwise is an error on several G4/G5/G6
 * models, and a failed tile reads to an operator as a broken camera. A camera
 * that cannot produce a frame right now answers 503, which is a real and
 * ordinary state (it is booting, or busy) and is passed up as such.
 */
export async function snapshot(
  site: string, id: string, opts: { highQuality?: boolean; channel?: 'main' | 'package' } = {},
): Promise<UnifiSnapshot> {
  const c = consoleFor(site)
  const query = new URLSearchParams()
  if (opts.channel) query.set('channel', opts.channel)
  if (opts.highQuality) {
    const cam = await cameraById(site, id)
    if (cam?.supportsHdSnapshot) query.set('highQuality', 'true')
  }
  const qs = query.toString()
  const res = await request(c, 'GET',
    `/v1/cameras/${encodeURIComponent(id)}/snapshot${qs ? '?' + qs : ''}`)
  if (res.status === 503) {
    throw new UnifiError(`UniFi ${site}: camera ${id} has no frame to give right now`, 503, site)
  }
  if (res.status < 200 || res.status >= 300) {
    throw new UnifiError(`UniFi ${site}: snapshot of ${id} failed, HTTP ${res.status}`, res.status, site)
  }
  const type = res.headers['content-type']
  return {
    image: res.body,
    contentType: (Array.isArray(type) ? type[0] : type) || 'image/jpeg',
  }
}

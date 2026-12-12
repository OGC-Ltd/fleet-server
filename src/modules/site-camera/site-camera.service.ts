/**
 * The camera watching one named feature of a site plan — a gate, a weighbridge,
 * a fuel pump. Mirrors modules/camera (the unit dashcam) deliberately: same
 * state union, same "no camera is an answer, not a failure" rule, same habit of
 * reading the device register once per open rather than once per tile.
 *
 * ## How a gate finds its camera
 *
 * By `(site, feature name)`, out of `site_cameras`. Not by position, and not by
 * geofence id — see the schema's comment on SiteCamera for why those gates are
 * survey points and deliberately not fence rows.
 *
 * The name is the surveyor's own spelling, stored verbatim and matched exactly
 * after trimming. Both sides of the comparison come from the same geojson (the
 * card offers the names it drew, the operator picks one), so they agree; the
 * failure mode of a renamed point is a quiet gate rather than a camera that
 * has silently moved to a different one.
 *
 * ## What does NOT come through here
 *
 * Live video. Protect speaks RTSPS on port 7441 and no browser plays it, so a
 * stream URL is only ever handed out when a relay is configured to transcode
 * the transport (UNIFI_RELAY_URL). With no relay the honest answer is a still
 * and `streamUrl: null` — never an rtsps:// URL the player would fail on
 * silently. Measured on the Sukari main gate: `medium` is 1280x720 at 30 fps
 * and 2.14 Mbps, which is what a relay would have to carry per open tile.
 */

import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { env } from '../../config/env.js'
import {
  unifiAvailable, listCameras, cameraById, snapshot,
  UnifiError, UNIFI_TLS_PINNED,
  type UnifiCamera, type UnifiSnapshot,
} from '../../providers/unifi/index.js'

export type SiteCameraState =
  /** No console is configured for this site, or it has no pinned certificate. */
  | 'not_configured'
  /** Nothing is paired with this feature. An answer, not a failure. */
  | 'no_camera'
  /** Paired, and Protect says the camera is not connected. */
  | 'offline'
  /** Paired and connected: a still can be fetched, and video if a relay exists. */
  | 'live'
  /** The console itself did not answer. */
  | 'unavailable'

export interface SiteCameraView {
  site:        string
  featureName: string
  state:       SiteCameraState
  cameraId:    string | null
  /** What Protect calls it now, falling back to what it was called when paired. */
  cameraName:  string | null
  model:       string | null
  /** Is there a still to fetch from the snapshot route? */
  hasSnapshot: boolean
  /** Where a player connects for live video; null until a relay is configured. */
  streamUrl:   string | null
  message:     string | null
}

const NOT_SET_UP  = 'Site cameras are not set up for this site.'
const NOT_ANSWER  = 'The camera console is not answering. Try again in a minute.'
const PINNED      = 'The camera console presented an unexpected certificate; it has not been trusted.'
const DISCONNECT  = 'Protect says this camera is not connected.'

const failure = (err: unknown) =>
  err instanceof UnifiError && err.status === UNIFI_TLS_PINNED ? PINNED : NOT_ANSWER

const empty = (
  site: string, featureName: string, state: SiteCameraState, message: string | null,
): SiteCameraView => ({
  site, featureName, state,
  cameraId: null, cameraName: null, model: null,
  hasSnapshot: false, streamUrl: null, message,
})

/**
 * Where the browser's player connects for this camera.
 *
 * go2rtc's WebSocket endpoint, with the stream named `<site>_<cameraId>` — the
 * relay holds the Protect credential and the rtsps:// URL, which is the point
 * of it: that URL carries a token Protect rotates and it must never reach a
 * browser. Null when no relay is configured, which is the state today.
 */
export function relayStreamUrl(site: string, cameraId: string): string | null {
  const base = (env.UNIFI_RELAY_URL ?? '').replace(/\/+$/, '')
  if (!base) return null
  return `${base}/api/ws?src=${encodeURIComponent(`${site}_${cameraId}`)}`
}

/** The pairing row for one feature, or null. Names are matched trimmed. */
async function pairing(orgId: string, site: string, featureName: string) {
  return prisma.siteCamera.findFirst({
    where:  { organisationId: orgId, site, featureName: featureName.trim(), disabledAt: null },
    select: { cameraId: true, cameraName: true },
  })
}

/** What one gate's camera is doing right now. */
export async function getSiteCamera(
  orgId: string, site: string, featureName: string,
): Promise<SiteCameraView> {
  const name = featureName.trim()
  const row = await pairing(orgId, site, name)
  // Asked before the console is set up: say so only if something IS paired.
  // An unpaired gate on an unconfigured site is simply a gate without a
  // camera, and telling the operator the server is misconfigured would be
  // noise on twenty-seven of the twenty-eight points.
  if (!row) {
    return empty(site, name, 'no_camera', null)
  }
  if (!unifiAvailable(site)) {
    return { ...empty(site, name, 'not_configured', NOT_SET_UP),
             cameraId: row.cameraId, cameraName: row.cameraName || null }
  }

  let cam: UnifiCamera | null
  try {
    cam = await cameraById(site, row.cameraId)
  } catch (err) {
    logger.warn({ err, site, featureName: name }, 'unifi: camera lookup failed')
    return { ...empty(site, name, 'unavailable', failure(err)),
             cameraId: row.cameraId, cameraName: row.cameraName || null }
  }

  // Paired with a camera the console no longer has: the pairing is stale, which
  // is a different thing from the console being unreachable, and the operator
  // needs to be told rather than shown an empty tile.
  if (!cam) {
    return { ...empty(site, name, 'no_camera', 'The paired camera is no longer on this console.'),
             cameraId: row.cameraId, cameraName: row.cameraName || null }
  }

  const base = {
    site, featureName: name,
    cameraId:   cam.id,
    cameraName: cam.name || row.cameraName || null,
    model:      cam.model,
  }
  if (!cam.online) {
    return { ...base, state: 'offline', hasSnapshot: false, streamUrl: null, message: DISCONNECT }
  }
  return {
    ...base,
    state:       'live',
    hasSnapshot: true,
    streamUrl:   relayStreamUrl(site, cam.id),
    message:     null,
  }
}

export interface SitePlanCameras {
  site: string
  /** Is there a usable console for this site at all? */
  configured: boolean
  cameras: SiteCameraView[]
  message: string | null
}

/**
 * Every pairing on one site plan, for the card that draws the plan: it needs to
 * know which pins have a camera before any of them is clicked.
 *
 * ONE register read, not one per pairing — the whole point of reading
 * `/v1/cameras` once is that twenty-eight tiles do not become twenty-eight
 * calls. A console that does not answer leaves every row `unavailable` rather
 * than failing the request: the plan still draws.
 */
export async function getSitePlanCameras(orgId: string, site: string): Promise<SitePlanCameras> {
  const rows = await prisma.siteCamera.findMany({
    where:   { organisationId: orgId, site, disabledAt: null },
    orderBy: { featureName: 'asc' },
    select:  { featureName: true, cameraId: true, cameraName: true },
  })
  if (rows.length === 0) {
    return { site, configured: unifiAvailable(site), cameras: [], message: null }
  }
  if (!unifiAvailable(site)) {
    return {
      site, configured: false, message: NOT_SET_UP,
      cameras: rows.map((r) => ({
        ...empty(site, r.featureName, 'not_configured', NOT_SET_UP),
        cameraId: r.cameraId, cameraName: r.cameraName || null,
      })),
    }
  }

  let register: UnifiCamera[]
  try {
    register = await listCameras(site)
  } catch (err) {
    logger.warn({ err, site }, 'unifi: register read failed')
    const message = failure(err)
    return {
      site, configured: true, message,
      cameras: rows.map((r) => ({
        ...empty(site, r.featureName, 'unavailable', message),
        cameraId: r.cameraId, cameraName: r.cameraName || null,
      })),
    }
  }

  const byId = new Map(register.map((c) => [c.id, c]))
  return {
    site, configured: true, message: null,
    cameras: rows.map((r) => {
      const cam = byId.get(r.cameraId)
      if (!cam) {
        return { ...empty(site, r.featureName, 'no_camera', 'The paired camera is no longer on this console.'),
                 cameraId: r.cameraId, cameraName: r.cameraName || null }
      }
      const base = {
        site, featureName: r.featureName,
        cameraId: cam.id, cameraName: cam.name || r.cameraName || null, model: cam.model,
      }
      return cam.online
        ? { ...base, state: 'live' as const, hasSnapshot: true, streamUrl: relayStreamUrl(site, cam.id), message: null }
        : { ...base, state: 'offline' as const, hasSnapshot: false, streamUrl: null, message: DISCONNECT }
    }),
  }
}

/**
 * A still from the camera on one gate, proxied.
 *
 * It is proxied rather than redirected because the console's API key must not
 * reach the browser, and because the console is on a factory LAN the browser
 * cannot route to. That makes this the one part of the camera path that puts
 * video bytes through the app server, which is why the card asks for a still
 * on open and on a press, never on a timer.
 *
 * Returns null when nothing is paired, so the route can answer 404 without
 * this function deciding HTTP status.
 */
export async function getSiteCameraSnapshot(
  orgId: string, site: string, featureName: string,
): Promise<UnifiSnapshot | null> {
  const row = await pairing(orgId, site, featureName)
  if (!row || !unifiAvailable(site)) return null
  return snapshot(site, row.cameraId)
}

export interface PairInput {
  cameraId:   string
  cameraName?: string | undefined
  actorId?:   string | undefined
  actorName?: string | undefined
}

/**
 * Pair a camera with a named feature, or move the pairing to another camera.
 *
 * Where a console is configured the camera id is checked against its register
 * first: a typo would otherwise be stored happily and turn up as a broken tile
 * days later, and the same read gets us the name Protect uses, so the operator
 * sees one label in both places.
 *
 * Where a console is NOT configured the id is stored unchecked, deliberately.
 * All twenty-eight pairings can then be prepared before an API key exists —
 * which is the state every site is in today — and nothing is lost by it, since
 * without a console no pairing can produce a picture to be wrong about. The
 * first read after a key lands reports a bad id as `no_camera` with "no longer
 * on this console", which is where a typo surfaces.
 */
export async function pairSiteCamera(
  orgId: string, site: string, featureName: string, input: PairInput,
): Promise<SiteCameraView> {
  const name = featureName.trim()
  let cameraName = (input.cameraName ?? '').trim()

  if (unifiAvailable(site)) {
    const cam = await cameraById(site, input.cameraId)
    if (!cam) {
      throw new UnifiError(
        `UniFi ${site}: no camera ${input.cameraId} on this console`, 404, site,
      )
    }
    cameraName = cam.name || cameraName
  }

  await prisma.siteCamera.upsert({
    where:  { organisationId_site_featureName: { organisationId: orgId, site, featureName: name } },
    create: {
      organisationId: orgId, site, featureName: name,
      cameraId: input.cameraId, cameraName,
      createdById: input.actorId ?? null, createdBy: input.actorName ?? '',
    },
    update: { cameraId: input.cameraId, cameraName, disabledAt: null },
  })
  return getSiteCamera(orgId, site, name)
}

/** Forget a pairing. Idempotent: unpairing nothing is not an error. */
export async function unpairSiteCamera(
  orgId: string, site: string, featureName: string,
): Promise<void> {
  await prisma.siteCamera.deleteMany({
    where: { organisationId: orgId, site, featureName: featureName.trim() },
  })
}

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
import {
  unifiAvailable, listCameras, cameraById, snapshot,
  UnifiError, UNIFI_TLS_PINNED,
  type UnifiCamera, type UnifiSnapshot,
} from '../../providers/unifi/index.js'
import { relayBase, refreshRelayBase } from './relay-address.js'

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
  /** Which of the feature's cameras ("Left side"); '' for a feature's only one. */
  label:       string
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

/** One feature: its first camera's view, as before, plus every camera it has. */
export interface SiteFeatureCameras extends SiteCameraView {
  /**
   * Every camera on this feature, in tile order; the first is the one the
   * top-level fields describe. A client that predates several cameras per
   * gate reads the top level and shows that one; nothing it relied on moved.
   */
  cameras: SiteCameraView[]
}

/** A view before it is told which of the feature's cameras it is. */
type Unlabelled = Omit<SiteCameraView, 'label'>

const NOT_SET_UP  = 'Site cameras are not set up for this site.'
const NOT_ANSWER  = 'The camera console is not answering. Try again in a minute.'
const PINNED      = 'The camera console presented an unexpected certificate; it has not been trusted.'
const DISCONNECT  = 'Protect says this camera is not connected.'

const failure = (err: unknown) =>
  err instanceof UnifiError && err.status === UNIFI_TLS_PINNED ? PINNED : NOT_ANSWER

const empty = (
  site: string, featureName: string, state: SiteCameraState, message: string | null,
): Unlabelled => ({
  site, featureName, state,
  cameraId: null, cameraName: null, model: null,
  hasSnapshot: false, streamUrl: null, message,
})

/**
 * Where the browser's player connects for this camera.
 *
 * go2rtc's fragmented-MP4 endpoint, which a plain `<video>` element plays with
 * no SDK and no negotiation. Lower latency is available over WebRTC through
 * `/api/ws`, but that needs a player and a signalling path out of the factory;
 * this is the form that works first.
 *
 * `name` is the relay's own name for the stream (go2rtc `src`), not anything
 * Protect knows. The relay holds the RTSP(S) URL, its static token and the
 * camera credentials -- the point of it being the relay -- so none of those
 * ever reach a browser.
 *
 * Null when no relay is configured, which is the state today.
 */
export function relayStreamUrl(name: string): string | null {
  const base = relayBase()
  if (!base || !name) return null
  return `${base}/api/stream.mp4?src=${encodeURIComponent(name)}`
}

/**
 * The relay's name for a pairing's stream.
 *
 * An explicit `streamName` wins. Where a pairing was made through the API and
 * none was given, `<site>_<cameraId>` is the convention, so a relay configured
 * by that rule needs no second column filled in by hand.
 */
function streamFor(site: string, row: { streamName: string; cameraId: string }): string {
  if (row.streamName) return row.streamName
  return row.cameraId ? `${site}_${row.cameraId}` : ''
}

const ROW = { cameraId: true, cameraName: true, streamName: true, label: true, position: true } as const
/** Tile order: position, then label so two rows at one position still sort the same way every time. */
const ORDER = [{ position: 'asc' as const }, { label: 'asc' as const }]

type Row = { cameraId: string; cameraName: string; streamName: string; label?: string; position?: number }

/**
 * One pairing row for a feature, or null. Names are matched trimmed.
 *
 * With a label, that camera; without one, the feature's first -- which is the
 * only one for every feature that has never had a second.
 */
async function pairing(orgId: string, site: string, featureName: string, label?: string) {
  return prisma.siteCamera.findFirst({
    where:  {
      organisationId: orgId, site, featureName: featureName.trim(), disabledAt: null,
      ...(label === undefined ? {} : { label: label.trim() }),
    },
    orderBy: ORDER,
    select:  ROW,
  })
}

/**
 * What one gate's camera is doing right now.
 *
 * VIDEO IS ASKED FOR FIRST, and it is the part that needs no API key. Protect
 * serves each camera on a static RTSP(S) token, so a relay holding that token
 * can carry the picture whether or not this server can speak to the console.
 * The Integration API adds the register, the online state and the stills; it
 * is not a prerequisite for seeing the gate.
 *
 * So a pairing with a stream and a configured relay reads `live` on its own.
 * Only once a console answers does this also say which camera it is, whether
 * Protect thinks it is connected, and whether a still can be fetched.
 */
export async function getSiteCamera(
  orgId: string, site: string, featureName: string,
): Promise<SiteFeatureCameras> {
  const name = featureName.trim()
  await refreshRelayBase()
  const first = await pairing(orgId, site, name)
  // An unpaired gate is simply a gate without a camera -- twenty-seven of the
  // twenty-eight survey points are -- so this never reports a misconfigured
  // server, whatever state the console is in.
  if (!first) return { ...empty(site, name, 'no_camera', null), label: '', cameras: [] }

  // Every camera on the feature, in tile order. Read separately from `first`
  // so a feature's own camera keeps answering from the same query it always
  // has; a second gate camera adds a read, it does not change the first.
  const all = await prisma.siteCamera.findMany({
    where:   { organisationId: orgId, site, featureName: name, disabledAt: null },
    orderBy: ORDER,
    select:  ROW,
  })
  const rows = all?.length ? all : [first]
  // One per camera, side by side. Where a console is configured each asks the
  // register for its own camera, which is four calls for a four-camera gate:
  // still one window's worth, and only on open and on ↻.
  const cameras = await Promise.all(rows.map(async (r) =>
    ({ ...(await viewOf(site, name, r)), label: r.label ?? '' })))
  return { ...cameras[0]!, cameras }
}

/** What one paired camera on a feature is doing right now. See getSiteCamera. */
async function viewOf(site: string, name: string, row: Row): Promise<Unlabelled> {
  const stream = relayStreamUrl(streamFor(site, row))
  const known = { cameraId: row.cameraId || null, cameraName: row.cameraName || null }

  if (!unifiAvailable(site)) {
    // No console, but a relay and a stream: there is a picture to show, and
    // refusing to show it because an API key is missing would be wrong. What
    // is genuinely unavailable is the online state and the still, and the
    // absence of both is what `hasSnapshot: false` says.
    if (stream) {
      return { site, featureName: name, ...known, model: null,
               state: 'live', hasSnapshot: false, streamUrl: stream, message: null }
    }
    return { ...empty(site, name, 'not_configured', NOT_SET_UP), ...known }
  }

  // A stream-only pairing has nothing to look up: asking the register for
  // camera "" is a wasted call that answers 404 and reads as a stale pairing.
  if (!row.cameraId) {
    if (stream) {
      return { site, featureName: name, ...known, model: null,
               state: 'live', hasSnapshot: false, streamUrl: stream, message: null }
    }
    return { ...empty(site, name, 'no_camera', null), ...known }
  }

  let cam: UnifiCamera | null
  try {
    cam = await cameraById(site, row.cameraId)
  } catch (err) {
    logger.warn({ err, site, featureName: name }, 'unifi: camera lookup failed')
    // The console is the thing that failed, not the relay. A stream that can
    // still be played is still worth playing: the picture is the point, and
    // "the console is not answering" is a sentence about the register.
    if (stream) {
      return { site, featureName: name, ...known, model: null,
               state: 'live', hasSnapshot: false, streamUrl: stream, message: failure(err) }
    }
    return { ...empty(site, name, 'unavailable', failure(err)), ...known }
  }

  // Paired with a camera the console no longer has: a stale pairing, which is
  // a different thing from an unreachable console, and the operator needs to
  // be told rather than shown an empty tile.
  if (!cam) {
    return { ...empty(site, name, 'no_camera', 'The paired camera is no longer on this console.'), ...known }
  }

  const base = {
    site, featureName: name,
    cameraId:   cam.id,
    cameraName: cam.name || row.cameraName || null,
    model:      cam.model,
  }
  // Protect says disconnected: no still to fetch, and no stream either -- the
  // relay would be pulling from a camera that is not sending.
  if (!cam.online) {
    return { ...base, state: 'offline', hasSnapshot: false, streamUrl: null, message: DISCONNECT }
  }
  return {
    ...base,
    state:       'live',
    hasSnapshot: true,
    streamUrl:   stream,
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
  await refreshRelayBase()
  const rows = await prisma.siteCamera.findMany({
    where:   { organisationId: orgId, site, disabledAt: null },
    orderBy: [{ featureName: 'asc' }, ...ORDER],
    select:  { featureName: true, ...ROW },
  })
  if (rows.length === 0) {
    return { site, configured: unifiAvailable(site), cameras: [], message: null }
  }
  const labelled = (plan: Omit<SitePlanCameras, 'cameras'> & { cameras: Unlabelled[] }): SitePlanCameras =>
    ({ ...plan, cameras: plan.cameras.map((c, i) => ({ ...c, label: rows[i]?.label ?? '' })) })

  // Same rule as one gate: a stream plus a relay is a picture, with or without
  // a console. See getSiteCamera for why that is the right way round.
  const playable = (r: typeof rows[number]): Unlabelled | null => {
    const stream = relayStreamUrl(streamFor(site, r))
    if (!stream) return null
    return {
      site, featureName: r.featureName,
      cameraId: r.cameraId || null, cameraName: r.cameraName || null, model: null,
      state: 'live', hasSnapshot: false, streamUrl: stream, message: null,
    }
  }

  if (!unifiAvailable(site)) {
    return labelled({
      site, configured: false, message: NOT_SET_UP,
      cameras: rows.map((r) => playable(r) ?? ({
        ...empty(site, r.featureName, 'not_configured', NOT_SET_UP),
        cameraId: r.cameraId || null, cameraName: r.cameraName || null,
      })),
    })
  }

  let register: UnifiCamera[]
  try {
    register = await listCameras(site)
  } catch (err) {
    logger.warn({ err, site }, 'unifi: register read failed')
    const message = failure(err)
    return labelled({
      site, configured: true, message,
      cameras: rows.map((r) => {
        const live = playable(r)
        // The console failed, not the relay: keep the picture, and carry the
        // sentence about the register alongside it.
        if (live) return { ...live, message }
        return {
          ...empty(site, r.featureName, 'unavailable', message),
          cameraId: r.cameraId || null, cameraName: r.cameraName || null,
        }
      }),
    })
  }

  const byId = new Map(register.map((c) => [c.id, c]))
  return labelled({
    site, configured: true, message: null,
    cameras: rows.map((r) => {
      const cam = r.cameraId ? byId.get(r.cameraId) : undefined
      if (!cam) {
        // No register entry. A stream-only pairing is the ordinary case here
        // and is not stale; one that names a camera the console has lost is.
        const live = playable(r)
        if (live) return live
        return { ...empty(site, r.featureName, 'no_camera', 'The paired camera is no longer on this console.'),
                 cameraId: r.cameraId || null, cameraName: r.cameraName || null }
      }
      const base = {
        site, featureName: r.featureName,
        cameraId: cam.id, cameraName: cam.name || r.cameraName || null, model: cam.model,
      }
      return cam.online
        ? { ...base, state: 'live' as const, hasSnapshot: true,
            streamUrl: relayStreamUrl(streamFor(site, r)), message: null }
        : { ...base, state: 'offline' as const, hasSnapshot: false, streamUrl: null, message: DISCONNECT }
    }),
  })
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
  orgId: string, site: string, featureName: string, label?: string,
): Promise<UnifiSnapshot | null> {
  const row = await pairing(orgId, site, featureName, label)
  if (!row || !unifiAvailable(site)) return null
  return snapshot(site, row.cameraId)
}

export interface PairInput {
  /** Protect's id. May be empty when `streamName` is given. */
  cameraId?:   string | undefined
  /** The relay's name for the stream. May be empty when `cameraId` is given. */
  streamName?: string | undefined
  cameraName?: string | undefined
  /** Which of the feature's cameras; '' (the default) for its only one. */
  label?:      string | undefined
  /** Tile order, lowest first. Kept as it was when not given. */
  position?:   number | undefined
  actorId?:    string | undefined
  actorName?:  string | undefined
}

/**
 * Pair a camera with a named feature, or move the pairing to another camera.
 *
 * EITHER identifier will do, and they answer different questions. A Protect
 * camera id buys the register, the online state and the stills, and needs an
 * API key. A relay stream name buys the picture, and needs nothing but a relay
 * -- which is how a gate can be watched today. Both together is the full
 * article. Neither is a BadRequest, raised by the route.
 *
 * Where a console is configured AND a camera id was given, the id is checked
 * against the register first: a typo would otherwise be stored happily and turn
 * up as a broken tile days later, and the same read gets us the name Protect
 * uses, so the operator sees one label in both places.
 *
 * Where a console is NOT configured the id is stored unchecked, deliberately.
 * All twenty-eight pairings can then be prepared before an API key exists --
 * which is the state every site is in today. The first read after a key lands
 * reports a bad id as `no_camera` with "no longer on this console", which is
 * where a typo surfaces.
 */
export async function pairSiteCamera(
  orgId: string, site: string, featureName: string, input: PairInput,
): Promise<SiteCameraView> {
  const name = featureName.trim()
  const cameraId = (input.cameraId ?? '').trim()
  const streamName = (input.streamName ?? '').trim()
  let cameraName = (input.cameraName ?? '').trim()
  const label = (input.label ?? '').trim()

  if (cameraId && unifiAvailable(site)) {
    const cam = await cameraById(site, cameraId)
    if (!cam) {
      throw new UnifiError(`UniFi ${site}: no camera ${cameraId} on this console`, 404, site)
    }
    cameraName = cam.name || cameraName
  }

  await prisma.siteCamera.upsert({
    where:  { organisationId_site_featureName_label: { organisationId: orgId, site, featureName: name, label } },
    create: {
      organisationId: orgId, site, featureName: name, label,
      position: input.position ?? 0,
      cameraId, streamName, cameraName,
      createdById: input.actorId ?? null, createdBy: input.actorName ?? '',
    },
    update: {
      cameraId, streamName, cameraName, disabledAt: null,
      ...(input.position === undefined ? {} : { position: input.position }),
    },
  })
  return getSiteCamera(orgId, site, name)
}

/**
 * Forget a pairing. Idempotent: unpairing nothing is not an error.
 *
 * With a label, that one camera; without one, every camera on the feature --
 * which is what it always did, when a feature could have only one.
 */
export async function unpairSiteCamera(
  orgId: string, site: string, featureName: string, label?: string,
): Promise<void> {
  await prisma.siteCamera.deleteMany({
    where: {
      organisationId: orgId, site, featureName: featureName.trim(),
      ...(label === undefined ? {} : { label: label.trim() }),
    },
  })
}

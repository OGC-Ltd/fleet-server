/**
 * IN or OUT at a gate, from which side of the premises fence a unit is on.
 *
 * ## Why the order of two circles is not enough
 *
 * lib/yard-departure's gate rule reads direction from the order two radii are
 * crossed: inside the gate radius then beyond it is a departure; beyond then
 * inside is an arrival. That cannot tell the yard from the road. A lorry on
 * the public road that slows past the barrier, or a tractor on an internal road
 * that passes within 40 m of it, crosses the same two circles in the same
 * order as a real departure. Sukari gets away with it because the provider's
 * sign-outs carry the paperwork; Nzoia has none (operator, 2026-12-08: "we now
 * need to start picking gate logs for Nzoia ... figure out the direction for in
 * and out").
 *
 * ## The rule
 *
 * The site survey (assets/site-plans/nzoia-site.geojson, the same fence the
 * map draws) says which side is inside. Nzoia's main gate sits 41 m inside its
 * west fence, near the south-west corner, with the factory, the weighbridges
 * and the workshops all north-east of it.
 *
 *   IN   last seen OUTSIDE the fence, then at the gate, then INSIDE
 *   OUT  last seen INSIDE, then at the gate, then OUTSIDE
 *
 * The same side before and after the gate is no crossing at all: a pass-by on
 * the road, or a unit that drove up to the barrier and turned back.
 *
 * "At the gate" is a fix inside the gate radius, or two fixes at most
 * `MAX_PASS_GAP_MS` apart whose straight line runs through it: a lorry at
 * 15 km/h covers 125 m between two 30 s fixes, more than the 80 m circle, and
 * without that it would cross unseen whenever it did not stop.
 *
 * A side counts only past the hysteresis band round the gate (the same band as
 * the departure rule) and at least `SIDE_MARGIN_M` from the fence line, so a
 * parked unit's GPS wander across the fence cannot set the wrong side.
 *
 * ## Times
 *
 *   IN   the first moment at the gate: when it arrived at the barrier
 *   OUT  the first fix past the band after the gate: when it was clear of it
 *
 * Both are kept while the side is still undecided, so a unit that turns along
 * the fence after the gate is decided late but stamped at the gate.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pointInPolygon } from './geofence.js'
import { logger } from './logger.js'

export type Ring = [number, number][]
export type Side = 'in' | 'out'

/** Same band as lib/yard-departure's departure rule. */
export const GATE_BAND_M = 40

/** A fix closer than this to the fence decides nothing: a parked unit's GPS
 *  wanders about 10 m, and the road runs close along parts of the fence. */
export const SIDE_MARGIN_M = 15

/** Two fixes further apart than this say nothing about the road between them.
 *  Three minutes is six fixes at the fleet's 30 s median cadence. */
export const MAX_PASS_GAP_MS = 3 * 60_000

export interface Gate { lat: number; lng: number; radiusM: number }
export interface Fix { lat: number; lng: number; atMs: number }

export interface SideState {
  /** The last side the unit was definitely on; null until one is seen. */
  side: Side | null
  /** First moment at the gate since `side` was last decided. */
  gateAt: number | null
  /** First fix past the band after that. */
  clearAt: number | null
  /** The previous fix, for the straight-line pass test. */
  prev: Fix | null
}

export interface GateCrossing { way: Side; atMs: number }

const M_PER_DEG = 111_320

/** Metres east and north of the gate. Flat is exact enough within a few km. */
function local(gate: Gate, p: { lat: number; lng: number }): [number, number] {
  return [
    (p.lng - gate.lng) * M_PER_DEG * Math.cos((gate.lat * Math.PI) / 180),
    (p.lat - gate.lat) * M_PER_DEG,
  ]
}

function segmentDistance(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2))
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1])
}

/** Metres from the fence line, whichever side. */
export function fenceDistanceM(gate: Gate, ring: Ring, p: { lat: number; lng: number }): number {
  const here = local(gate, p)
  let best = Infinity
  // j trails i round the ring, so an unclosed ring still gets its last side.
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = local(gate, { lng: ring[j]![0], lat: ring[j]![1] })
    const b = local(gate, { lng: ring[i]![0], lat: ring[i]![1] })
    best = Math.min(best, segmentDistance(here, a, b))
  }
  return best
}

/** Inside or outside the fence, or null when too close to it to say. */
export function sideOf(gate: Gate, ring: Ring, p: { lat: number; lng: number }): Side | null {
  if (fenceDistanceM(gate, ring, p) < SIDE_MARGIN_M) return null
  return pointInPolygon(p.lat, p.lng, ring) ? 'in' : 'out'
}

export function gateDistanceM(gate: Gate, p: { lat: number; lng: number }): number {
  const [x, y] = local(gate, p)
  return Math.hypot(x, y)
}

/**
 * When the straight line from `a` to `b` came within the gate radius, as a time
 * between the two fixes; null when it did not.
 */
export function passTime(gate: Gate, a: Fix, b: Fix): number | null {
  const pa = local(gate, a)
  const pb = local(gate, b)
  const dx = pb[0] - pa[0]
  const dy = pb[1] - pa[1]
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return null
  const t = Math.max(0, Math.min(1, -(pa[0] * dx + pa[1] * dy) / len2))
  if (Math.hypot(pa[0] + t * dx, pa[1] + t * dy) > gate.radiusM) return null
  return Math.round(a.atMs + t * (b.atMs - a.atMs))
}

export function newSideState(): SideState {
  return { side: null, gateAt: null, clearAt: null, prev: null }
}

/**
 * Feed one plausible fix; returns the crossing it completes, if any. A new
 * state's first fix only seeds it, so a restart narrates nothing.
 */
export function stepGateSide(st: SideState, fix: Fix, gate: Gate, ring: Ring): GateCrossing | null {
  const fromGate = gateDistanceM(gate, fix)

  let passAt: number | null = null
  if (fromGate <= gate.radiusM) passAt = fix.atMs
  else if (st.prev && fix.atMs > st.prev.atMs && fix.atMs - st.prev.atMs <= MAX_PASS_GAP_MS) {
    passAt = passTime(gate, st.prev, fix)
  }
  st.prev = fix
  if (passAt != null) {
    if (st.gateAt == null) st.gateAt = passAt
    // Back at the barrier: whatever "clear" was seen before does not count.
    st.clearAt = null
  }

  // At the barrier or inside the band: neither side yet.
  if (fromGate <= gate.radiusM + GATE_BAND_M) return null

  if (st.gateAt != null && st.clearAt == null) st.clearAt = fix.atMs

  const side = sideOf(gate, ring, fix)
  if (!side) return null

  const before = st.side
  const gateAt = st.gateAt
  const clearAt = st.clearAt
  st.side = side
  st.gateAt = null
  st.clearAt = null

  if (before == null || gateAt == null || before === side) return null
  return side === 'in'
    ? { way: 'in', atMs: gateAt }
    : { way: 'out', atMs: clearAt ?? fix.atMs }
}

/**
 * The organisations whose gate log reads IN and OUT off a surveyed fence, by
 * organisation code. A new one needs its survey in assets/site-plans with a
 * `category: "perimeter"` polygon round its gate.
 */
export const PREMISES_SURVEYS: Readonly<Record<string, string>> = {
  NZOIA: 'nzoia-site.geojson',
}

const ringCache = new Map<string, Ring | null>()

/** The surveyed fence for an organisation code, or null. Read once. */
export function premisesRing(
  orgCode: string | null | undefined,
  dir = path.resolve(process.cwd(), 'assets', 'site-plans'),
): Ring | null {
  const file = orgCode ? PREMISES_SURVEYS[orgCode] : undefined
  if (!file) return null
  const key = path.join(dir, file)
  if (ringCache.has(key)) return ringCache.get(key)!
  let ring: Ring | null = null
  try {
    const fc = JSON.parse(fs.readFileSync(key, 'utf8')) as {
      features?: { properties?: { category?: unknown }; geometry?: { type?: string; coordinates?: unknown } }[]
    }
    const f = fc.features?.find(x => x.properties?.category === 'perimeter' && x.geometry?.type === 'Polygon')
    const r = (f?.geometry?.coordinates as Ring[] | undefined)?.[0]
    ring = Array.isArray(r) && r.length >= 4 ? r : null
  } catch (err) {
    ring = null
    logger.warn({ orgCode, file, err: (err as Error).message }, 'Gate side: premises survey not read')
  }
  // Without the fence the organisation keeps the two-circle gate rule.
  if (!ring) logger.warn({ orgCode, file }, 'Gate side: no perimeter in the survey')
  ringCache.set(key, ring)
  return ring
}

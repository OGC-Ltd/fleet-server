/**
 * Sign in and sign out at a gate, from the order a unit is seen at the gate
 * and on the road just outside it.
 *
 * ## Why the order of two circles round one point is not enough
 *
 * lib/yard-departure's gate rule reads direction from the order two radii
 * round the gate are crossed. That cannot tell the yard from the road: a lorry
 * passing on the road that comes near the barrier reads as an arrival and then
 * a departure. Sukari gets away with it because the provider's sign-outs carry
 * the paperwork; Nzoia and Kabras have none (operator, 2026-12-08: "we now need
 * to start picking gate logs for Nzoia ... figure out the direction for in and
 * out").
 *
 * ## The rule (operator, 2026-12-08)
 *
 * Each gate is a gate point and a road point, a radius of 40 m round each:
 *
 *   Nzoia   gate 0.5666110, 34.6529440   road 0.5664669, 34.6525565  (46 m)
 *   Kabras  gate 0.3767059, 34.8347611   road 0.3766020, 34.8345865  (23 m)
 *
 *   SIGN IN   at a road point, then at the gate point
 *   SIGN OUT  at the gate point, then at a road point
 *
 * ("if we start with 1 and go to 2 that is a signout, and if we start with 2
 * and go to 1 that is a sign in", with 1 the gate point and 2 the road.)
 *
 * Nzoia has a second road point, 75 m south-south-west of the gate at
 * 0.5659373, 34.6528093 (operator's yes, 2026-12-08). Its tracks for 7 Dec show
 * two roads: one along the west fence past the first road point, and one
 * leaving south from beside the gate. Lorries leaving south cut from the gate
 * straight onto it and never came near the first road point; with the second,
 * sign-outs that day went from 58 to 65 and missed ones from 9 to 5.
 *
 * The points live here (`GATE_SITES`), not in the organisation's gate columns:
 * deploys do not run migrations, and both organisations' gates were still
 * empty on the live database when this was checked. A listed organisation's
 * gate here wins over its columns.
 *
 * A lorry passing on the road is seen at a road point only, and a unit that
 * drives up to the gate from inside and back in at the gate point only: neither
 * logs anything.
 *
 * The circles overlap (Kabras' points are 23 m apart, well inside 40 m), so a
 * fix inside more than one is at the NEARER point. A unit standing between
 * them stays where it was until it is `SWITCH_MARGIN_M` nearer the other, or
 * GPS wander on a lorry waiting at the barrier would sign it in and out over
 * and over.
 *
 * A move counts only when the unit reaches the second point within
 * `MAX_TRANSIT_MS` of last being at the first: a unit last at the gate in the
 * morning that passes on the road in the afternoon has not just signed out.
 *
 * Between two fixes at most `MAX_PASS_GAP_MS` apart the track is taken as a
 * straight line and walked in `SAMPLE_STEP_M` steps. A lorry at 15 km/h covers
 * 125 m between two 30 s fixes, so without this it would often pass both
 * points with no fix at either. The crossing is then stamped at the moment the
 * line moved from one point to the other, between the two fixes.
 */

export interface Point { lat: number; lng: number }
export type Side = 'in' | 'out'
/** Whether a unit is at the gate point or at a road point. */
export type At = 'gate' | 'road'

/** How much nearer the other point a unit standing between the two must be
 *  before it counts as having moved there. */
export const SWITCH_MARGIN_M = 6

/** From the first point to the second within this, or it is not one move. */
export const MAX_TRANSIT_MS = 10 * 60_000

/** Two fixes further apart than this say nothing about the road between them.
 *  Three minutes is six fixes at the fleet's 30 s median cadence. */
export const MAX_PASS_GAP_MS = 3 * 60_000

/** The step a straight line between two fixes is walked in. */
export const SAMPLE_STEP_M = 2
const MAX_SAMPLES = 400

export interface Gate extends Point { radiusM: number }
export interface Fix extends Point { atMs: number }

export interface GateState {
  /** The point the unit was last at; null until it is seen at one. */
  at: At | null
  /** When it was last there. */
  lastAt: number | null
  /** The previous fix, for walking the line between fixes. */
  prev: Fix | null
}

export interface GateCrossing { way: Side; atMs: number }

export interface GateSite {
  gate:  Gate
  /** Points on the road outside the gate, same radius as the gate. */
  roads: readonly Point[]
}

/**
 * Each organisation's gate and road points, by organisation code (operator,
 * 2026-12-08). An organisation listed here signs units in and out by this
 * rule; any other keeps lib/yard-departure's own.
 */
export const GATE_SITES: Readonly<Record<string, GateSite>> = {
  NZOIA: {
    gate:  { lat: 0.566611, lng: 34.652944, radiusM: 40 },
    roads: [
      { lat: 0.5664669, lng: 34.6525565 },   // west road, the operator's point
      { lat: 0.5659373, lng: 34.6528093 },   // south road
    ],
  },
  KABRAS: {
    gate:  { lat: 0.3767059, lng: 34.8347611, radiusM: 40 },   // "1"
    roads: [{ lat: 0.3766020, lng: 34.8345865 }],               // "2"
  },
}

// Flat metres round the gate: exact to well under GPS error at this scale.
const M_PER_DEG = 111_320

/** Metres east and north of `origin`. */
function local(origin: Point, p: Point): [number, number] {
  return [
    (p.lng - origin.lng) * M_PER_DEG * Math.cos((origin.lat * Math.PI) / 180),
    (p.lat - origin.lat) * M_PER_DEG,
  ]
}

export function distanceM(a: Point, b: Point): number {
  const [x, y] = local(a, b)
  return Math.hypot(x, y)
}

/** How close the straight line from `a` to `b` comes to `centre`, in metres. */
export function segmentDistanceM(centre: Point, a: Point, b: Point): number {
  const pa = local(centre, a)
  const pb = local(centre, b)
  const dx = pb[0] - pa[0]
  const dy = pb[1] - pa[1]
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(pa[0] * dx + pa[1] * dy) / len2))
  return Math.hypot(pa[0] + t * dx, pa[1] + t * dy)
}

export function gateSiteFor(orgCode: string | null | undefined): GateSite | null {
  return (orgCode && GATE_SITES[orgCode]) || null
}

export function newGateState(): GateState {
  return { at: null, lastAt: null, prev: null }
}

/** Which point a position is at, given where the unit was; null when at none. */
export function atPoint(site: GateSite, p: Point, current: At | null): At | null {
  const { gate } = site
  const toGate = distanceM(gate, p)
  let toRoad = Infinity
  for (const r of site.roads) toRoad = Math.min(toRoad, distanceM(r, p))
  if (toGate > gate.radiusM && toRoad > gate.radiusM) return null
  const nearer: At = toGate <= toRoad ? 'gate' : 'road'
  if (!current || current === nearer) return nearer
  return Math.abs(toGate - toRoad) >= SWITCH_MARGIN_M ? nearer : current
}

/** The positions to judge for this fix: the line walked from the last fix when
 *  it runs near any point, else the fix alone. */
function positions(prev: Fix | null, fix: Fix, site: GateSite): Fix[] {
  if (!prev || fix.atMs <= prev.atMs || fix.atMs - prev.atMs > MAX_PASS_GAP_MS) return [fix]
  const r = site.gate.radiusM
  const near = [site.gate, ...site.roads].some(c => segmentDistanceM(c, prev, fix) <= r)
  if (!near) return [fix]
  const n = Math.min(MAX_SAMPLES, Math.max(1, Math.ceil(distanceM(prev, fix) / SAMPLE_STEP_M)))
  const out: Fix[] = []
  for (let i = 1; i < n; i++) {
    const t = i / n
    out.push({
      lat:  prev.lat + t * (fix.lat - prev.lat),
      lng:  prev.lng + t * (fix.lng - prev.lng),
      atMs: Math.round(prev.atMs + t * (fix.atMs - prev.atMs)),
    })
  }
  out.push(fix)
  return out
}

/**
 * Feed one plausible fix; returns the sign-ins and sign-outs it completes, in
 * time order (usually none). A new state's first sighting only seeds it, so a
 * restart narrates nothing.
 */
export function stepGate(st: GateState, fix: Fix, site: GateSite): GateCrossing[] {
  const out: GateCrossing[] = []
  for (const p of positions(st.prev, fix, site)) {
    const here = atPoint(site, p, st.at)
    if (!here) continue
    if (st.at && st.at !== here && st.lastAt != null && p.atMs - st.lastAt <= MAX_TRANSIT_MS) {
      out.push({ way: here === 'gate' ? 'in' : 'out', atMs: p.atMs })
    }
    st.at = here
    st.lastAt = p.atMs
  }
  st.prev = fix
  return out
}

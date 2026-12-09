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
 *
 * ## The gate line, where one is drawn (operator, 2026-12-08)
 *
 * At Kabras the operator drew a LINE fence, purpose gate, along the road at
 * the gate mouth, "to act as a proof of work in validating a true sign in and
 * signout". Where an organisation listed here has one, crossing it decides, and
 * the points only say which side is the yard (the gate point's side, seen from
 * the road points):
 *
 *   SIGN OUT  the track crosses the line from the yard side to the road side
 *   SIGN IN   the track crosses it the other way
 *
 * Why it replaces the points there: checked against the Kabras site outline
 * (was the unit in the yard or on the road before and after), the two points
 * read 103 of 144 moves on 7 Dec backwards. They are 23 m apart on a diagonal
 * that runs about as much along the fence as across it, and the road point's
 * 40 m circle reaches some 32 m into the yard, so a lorry coming to the gate
 * from the parking inside the yard was "at the road" first. Crossing the line
 * read 180 of 190 right and none backwards that day.
 *
 * The track is the proof. The straight line between two fixes at most
 * `MAX_PASS_GAP_MS` apart must cross the drawn line, or its extension within
 * `LINE_END_TOLERANCE_M` of an end (a lorry turning onto the road straight
 * after the gate cuts that corner between fixes), and the unit must have been
 * clearly on the side it crossed from: at least `LINE_SIDE_MARGIN_M` from the
 * line, and within `LINE_SIDE_REACH_M` of it. A unit whose side changes with no
 * such crossing (round the end of the line, across a coverage gap) logs
 * nothing.
 *
 * A crossing is logged once the unit is then clearly on the far side, or has
 * gone beyond `LINE_SIDE_REACH_M` (a lorry leaving west at Kabras runs along
 * the line's extension, never clearly on either side of it). One that comes
 * back clearly to the side it started from is dropped: a lorry that pulls onto
 * the line and backs into the yard, or waits on the line, logs nothing. It is
 * stamped at the last time the track crossed that way.
 */

import { categoryOf } from './zone-taxonomy.js'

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

// ─── The gate line ─────────────────────────────────────────────────────────

/** A position this close to the line (or half its drawn width, if wider) is on
 *  it and on neither side. */
export const LINE_SIDE_MARGIN_M = 3

/** Only a position this close to the drawn line says which side a unit is on.
 *  Further out the line's extension no longer follows the fence: at Kabras the
 *  east road is on its yard side some 250 m out. */
export const LINE_SIDE_REACH_M = 60

/** A crossing counts up to this far beyond either end of the drawn line. */
export const LINE_END_TOLERANCE_M = 30

/** How far from the gate point a gate fence may be and still be this gate's. */
export const LINE_MAX_FROM_GATE_M = 100

/** A stretch of line within ~15° of the road-to-gate direction cannot tell the
 *  yard from the road, and is left out. */
const MIN_ACROSS = 0.25

export type LineSide = 'yard' | 'road'
/** Where a position is relative to the gate line: clearly on a side, on the
 *  line itself, or too far from it to say. */
export type LinePlace = LineSide | 'on' | 'away'

interface LineSegment {
  /** Start, in metres east and north of the line's origin. */
  ax: number
  ay: number
  /** Unit vector along the segment. */
  ux: number
  uy: number
  /** Unit normal, pointing to the yard side. */
  nx: number
  ny: number
  len: number
}

export interface GateLine {
  /** The line's first point: the origin of the flat metres below. */
  origin: Point
  segments: readonly LineSegment[]
  /** On the line, and on neither side, within this. */
  marginM: number
}

export interface LineState {
  /** The side the unit was last clearly on, close to the line; null until known. */
  side: LineSide | null
  /** The previous fix, for the straight line between fixes. */
  prev: Fix | null
  /** A crossing waiting to be borne out: from which side, and when. */
  pending: { from: LineSide; atMs: number } | null
}

/** A geofence row, as much of it as the gate line is read from. */
export interface GateFenceRow {
  name:          string
  purpose?:      string | null
  /** `[lng, lat]` pairs: a LINE fence's centre-line. */
  polygonCoords: unknown
  widthM:        number | null
}

function pathOf(coords: unknown): Point[] | null {
  if (!Array.isArray(coords) || coords.length < 2) return null
  const out: Point[] = []
  for (const c of coords) {
    if (!Array.isArray(c) || c.length < 2) return null
    const [lng, lat] = c as unknown[]
    if (typeof lng !== 'number' || typeof lat !== 'number' || !Number.isFinite(lng) || !Number.isFinite(lat)) return null
    out.push({ lat, lng })
  }
  return out
}

/**
 * The gate line from a drawn LINE fence's centre-line and width. The yard is
 * the side the site's gate point lies on as seen from its road points ("if we
 * start with 2 and go to 1 that is a sign in"). Null when the path is not one,
 * or no stretch of it runs across that direction.
 */
export function gateLineFrom(coords: unknown, widthM: number | null | undefined, site: GateSite): GateLine | null {
  const path = pathOf(coords)
  if (!path) return null
  const origin = path[0]!
  // Road to gate, averaged over the road points.
  const [gx, gy] = local(origin, site.gate)
  let dx = 0
  let dy = 0
  for (const r of site.roads) {
    const [rx, ry] = local(origin, r)
    const n = Math.hypot(gx - rx, gy - ry)
    if (n > 0) { dx += (gx - rx) / n; dy += (gy - ry) / n }
  }
  const dn = Math.hypot(dx, dy)
  if (dn === 0) return null
  dx /= dn
  dy /= dn
  const segments: LineSegment[] = []
  for (let k = 0; k + 1 < path.length; k++) {
    const [ax, ay] = local(origin, path[k]!)
    const [bx, by] = local(origin, path[k + 1]!)
    const len = Math.hypot(bx - ax, by - ay)
    if (len < 1) continue
    const ux = (bx - ax) / len
    const uy = (by - ay) / len
    let nx = -uy
    let ny = ux
    const across = nx * dx + ny * dy
    if (Math.abs(across) < MIN_ACROSS) continue
    if (across < 0) { nx = -nx; ny = -ny }
    segments.push({ ax, ay, ux, uy, nx, ny, len })
  }
  if (segments.length === 0) return null
  const width = typeof widthM === 'number' && Number.isFinite(widthM) ? widthM : 0
  return { origin, segments, marginM: Math.max(LINE_SIDE_MARGIN_M, width / 2) }
}

/** Distance from a point, in the line's metres, to a segment clamped at its ends. */
function segmentGap(s: LineSegment, x: number, y: number): number {
  const rx = x - s.ax
  const ry = y - s.ay
  const t = Math.max(0, Math.min(s.len, rx * s.ux + ry * s.uy))
  return Math.hypot(rx - t * s.ux, ry - t * s.uy)
}

/**
 * The organisation's gate line: of its gate fences (LINE fences whose purpose,
 * or failing that name, says gate), the one nearest the gate point, if within
 * LINE_MAX_FROM_GATE_M of it. Null when there is none, and the points decide.
 */
export function gateLineFor(fences: readonly GateFenceRow[], site: GateSite): GateLine | null {
  let best: GateLine | null = null
  let bestGap = Infinity
  for (const f of fences) {
    if (categoryOf(f) !== 'gate') continue
    const line = gateLineFrom(f.polygonCoords, f.widthM, site)
    if (!line) continue
    const [gx, gy] = local(line.origin, site.gate)
    const gap = Math.min(...line.segments.map(s => segmentGap(s, gx, gy)))
    if (gap <= LINE_MAX_FROM_GATE_M && gap < bestGap) { best = line; bestGap = gap }
  }
  return best
}

/** Where a position is relative to the gate line. */
export function linePlace(line: GateLine, p: Point): LinePlace {
  const [x, y] = local(line.origin, p)
  let near: LineSegment | null = null
  let gap = Infinity
  for (const s of line.segments) {
    const g = segmentGap(s, x, y)
    if (g < gap) { gap = g; near = s }
  }
  if (!near || gap > LINE_SIDE_REACH_M) return 'away'
  const d = (x - near.ax) * near.nx + (y - near.ay) * near.ny
  if (Math.abs(d) <= line.marginM) return 'on'
  return d > 0 ? 'yard' : 'road'
}

/** Where the straight line from `a` to `b` crosses the gate line: the side it came from, and when. */
function lineCrossing(line: GateLine, a: Fix, b: Fix): { from: LineSide; atMs: number } | null {
  const [ax, ay] = local(line.origin, a)
  const [bx, by] = local(line.origin, b)
  for (const s of line.segments) {
    const da = (ax - s.ax) * s.nx + (ay - s.ay) * s.ny
    const db = (bx - s.ax) * s.nx + (by - s.ay) * s.ny
    if (da === db || (da > 0 && db > 0) || (da < 0 && db < 0)) continue
    const t = da / (da - db)
    const along = (ax + t * (bx - ax) - s.ax) * s.ux + (ay + t * (by - ay) - s.ay) * s.uy
    if (along < -LINE_END_TOLERANCE_M || along > s.len + LINE_END_TOLERANCE_M) continue
    return { from: da > db ? 'yard' : 'road', atMs: Math.round(a.atMs + t * (b.atMs - a.atMs)) }
  }
  return null
}

export function newLineState(): LineState {
  return { side: null, prev: null, pending: null }
}

/**
 * Feed one plausible fix; returns the sign-in or sign-out it bears out (usually
 * none). A new state's first fixes only learn the side, so a restart narrates
 * nothing. A fix no newer than the last is ignored: a backlog dumped after a
 * coverage gap must not draw a line backwards across the gate.
 */
export function stepLine(st: LineState, fix: Fix, line: GateLine): GateCrossing[] {
  if (st.prev && fix.atMs <= st.prev.atMs) return []
  const c = st.prev && fix.atMs - st.prev.atMs <= MAX_PASS_GAP_MS ? lineCrossing(line, st.prev, fix) : null
  st.prev = fix
  if (c) {
    if (st.pending) {
      // Over again the same way while on the line: the later crossing took it over.
      if (c.from === st.pending.from) st.pending.atMs = c.atMs
    } else if (st.side === c.from) {
      st.pending = { from: c.from, atMs: c.atMs }
    }
  }
  const place = linePlace(line, fix)
  if (st.pending) {
    const to: LineSide = st.pending.from === 'yard' ? 'road' : 'yard'
    if (place === to || place === 'away') {
      const crossing: GateCrossing = { way: st.pending.from === 'yard' ? 'out' : 'in', atMs: st.pending.atMs }
      st.side = to
      st.pending = null
      return [crossing]
    }
    // Clearly back where it started: it never went through.
    if (place === st.pending.from) st.pending = null
    return []
  }
  if (place === 'yard' || place === 'road') st.side = place
  return []
}

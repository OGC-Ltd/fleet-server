import { describe, it, expect } from 'vitest'
import {
  atPoint, distanceM, gateSiteFor, newGateState, stepGate, GATE_SITES,
  MAX_PASS_GAP_MS, MAX_TRANSIT_MS, type GateSite, type Point,
} from '../../src/lib/gate-side.js'

// The operator's points (2026-12-08), 40 m round each.
const NZOIA = GATE_SITES.NZOIA!
const KABRAS = GATE_SITES.KABRAS!
const NZ_GATE = NZOIA.gate
const NZ_WEST_ROAD = NZOIA.roads[0]!
const KB_GATE = KABRAS.gate          // "1"
const KB_ROAD = KABRAS.roads[0]!     // "2"

/** x metres east and y metres north of a point. */
const off = (o: Point, x: number, y: number): Point => ({
  lat: o.lat + y / 111_320,
  lng: o.lng + x / (111_320 * Math.cos((o.lat * Math.PI) / 180)),
})
const between = (a: Point, b: Point, t: number): Point => ({
  lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng),
})

const T0 = Date.parse('2026-12-07T05:00:00.000Z')

/** Feed fixes `stepMs` apart and collect what they complete. */
function run(site: GateSite, points: Point[], stepMs = 60_000) {
  const st = newGateState()
  return points.flatMap((p, i) =>
    stepGate(st, { ...p, atMs: T0 + i * stepMs }, site).map(c => ({ ...c, i })))
}
/** Real Nzoia tracks, as metres east/north of the gate and seconds since the last fix. */
function track(site: GateSite, steps: [x: number, y: number, dtS: number][]) {
  const st = newGateState()
  let t = T0
  return steps.flatMap(([x, y, dt]) => {
    t += dt * 1000
    return stepGate(st, { ...off(site.gate, x, y), atMs: t }, site)
  }).map(c => c.way)
}
const nz = (points: Point[], stepMs?: number) => run(NZOIA, points, stepMs)
const kb = (points: Point[], stepMs?: number) => run(KABRAS, points, stepMs)
const WEST_ONLY: GateSite = { gate: NZ_GATE, roads: [NZ_WEST_ROAD] }

// Nzoia, 7 Dec: the yard is north-east of the gate; a road runs north-south
// along the west fence past the first road point, another leaves south.
const N_YARD = off(NZ_GATE, 150, 150)
const N_ROAD_NORTH = off(NZ_WEST_ROAD, -2, 120)
const N_ROAD_SOUTH = off(NZ_WEST_ROAD, 2, -120)

describe('the points', () => {
  it('are where the operator put them', () => {
    expect(NZ_GATE).toEqual({ lat: 0.566611, lng: 34.652944, radiusM: 40 })
    expect(NZ_WEST_ROAD).toEqual({ lat: 0.5664669, lng: 34.6525565 })
    expect(KB_GATE).toEqual({ lat: 0.3767059, lng: 34.8347611, radiusM: 40 })
    expect(KB_ROAD).toEqual({ lat: 0.3766020, lng: 34.8345865 })
    expect(Math.round(distanceM(NZ_GATE, NZ_WEST_ROAD))).toBe(46)
    expect(Math.round(distanceM(NZ_GATE, NZOIA.roads[1]!))).toBe(76)
    expect(Math.round(distanceM(KB_GATE, KB_ROAD))).toBe(23)
    expect(gateSiteFor('NZOIA')).toBe(NZOIA)
    expect(gateSiteFor('SUKARI')).toBeNull()
    expect(gateSiteFor(null)).toBeNull()
  })

  it('put a position inside more than one circle at the nearer point', () => {
    expect(atPoint(KABRAS, between(KB_GATE, KB_ROAD, 0.2), null)).toBe('gate')
    expect(atPoint(KABRAS, between(KB_GATE, KB_ROAD, 0.8), null)).toBe('road')
    expect(atPoint(KABRAS, off(KB_GATE, 0, 200), null)).toBeNull()
  })

  it('keep a unit standing midway where it was', () => {
    const mid = between(KB_GATE, KB_ROAD, 0.55)   // a little nearer the road
    expect(atPoint(KABRAS, mid, 'gate')).toBe('gate')
    expect(atPoint(KABRAS, mid, null)).toBe('road')
  })
})

describe('Nzoia', () => {
  it('road then gate is a sign in', () => {
    const c = nz([NZ_WEST_ROAD, NZ_GATE])
    expect(c.map(x => x.way)).toEqual(['in'])
    // Stamped where the line between the two fixes moved to the gate.
    expect(c[0]!.atMs).toBeGreaterThan(T0)
    expect(c[0]!.atMs).toBeLessThanOrEqual(T0 + 60_000)
  })

  it('gate then road is a sign out', () => {
    expect(nz([NZ_GATE, NZ_WEST_ROAD]).map(x => x.way)).toEqual(['out'])
  })

  it('logs nothing for a lorry passing on the west road', () => {
    expect(nz([N_ROAD_NORTH, NZ_WEST_ROAD, N_ROAD_SOUTH])).toEqual([])
    expect(nz([N_ROAD_NORTH, N_ROAD_SOUTH], 20_000)).toEqual([])
  })

  it('logs nothing for a unit that drives up to the gate from inside and back', () => {
    expect(nz([N_YARD, NZ_GATE, NZ_GATE, N_YARD])).toEqual([])
  })

  it('logs a round trip both ways', () => {
    const c = nz([N_YARD, NZ_GATE, NZ_WEST_ROAD, N_ROAD_NORTH, NZ_WEST_ROAD, NZ_GATE, N_YARD])
    expect(c.map(x => x.way)).toEqual(['out', 'in'])
  })

  it('narrates nothing on the first sighting after a restart', () => {
    expect(nz([NZ_GATE])).toEqual([])
    expect(nz([NZ_WEST_ROAD])).toEqual([])
  })

  it('does not draw a line across a coverage gap', () => {
    const from = off(NZ_GATE, 60, 25)
    const to = off(NZ_WEST_ROAD, -60, -20)
    expect(nz([from, to], 30_000).map(x => x.way)).toEqual(['out'])
    expect(nz([from, to], MAX_PASS_GAP_MS + 60_000)).toEqual([])
  })

  it('is not one move when the second point comes long after the first', () => {
    const c = nz([NZ_GATE, N_YARD, N_YARD, N_YARD, NZ_WEST_ROAD], (MAX_TRANSIT_MS + 60_000) / 2)
    expect(c).toEqual([])
  })
})

describe('Nzoia, real tracks of 7 Dec', () => {
  // KDW 643X 07:51-07:54: from the yard to the gate, a minute at the barrier,
  // then out on the south road. The first road point alone missed this.
  const LEAVES_SOUTH: [number, number, number][] = [
    [156, 179, 23], [114, 174, 19], [61, 18, 23], [6, -9, 42], [6, -9, 30],
    [-4, -10, 12], [-22, -88, 19], [11, -362, 20],
  ]

  it('signs out a lorry leaving by the south road', () => {
    expect(track(NZOIA, LEAVES_SOUTH)).toEqual(['out'])
  })

  it('which the west road point alone would have missed', () => {
    expect(track(WEST_ONLY, LEAVES_SOUTH)).toEqual([])
  })

  it('signs in a lorry coming up the south road (KDW 643X 07:40)', () => {
    expect(track(NZOIA, [[11, -412, 30], [-34, -59, 25], [17, 1, 30], [80, 149, 28]])).toEqual(['in'])
  })

  it('signs in a lorry coming down the west road (KCR 360A 10:18)', () => {
    expect(track(NZOIA, [[17, 331, 30], [-36, 151, 30], [-36, -17, 30], [5, 0, 30], [80, 149, 30]])).toEqual(['in'])
  })

  it('signs out a lorry leaving up the west road (KBT 059B 06:28)', () => {
    expect(track(NZOIA, [[80, 149, 30], [5, 0, 30], [-43, -13, 30], [-51, 59, 30], [-28, 188, 30]])).toEqual(['out'])
  })

  it('signs in and out a lorry that stopped at the gate and went back (KBT 059B 17:58)', () => {
    expect(track(NZOIA, [[13, -309, 17], [-40, -43, 23], [-6, -9, 16], [-30, -18, 46], [-20, -110, 18], [11, -340, 18]]))
      .toEqual(['in', 'out'])
  })
})

describe('Kabras', () => {
  it('1 then 2 is a sign out', () => {
    expect(kb([KB_GATE, KB_ROAD]).map(x => x.way)).toEqual(['out'])
  })

  it('2 then 1 is a sign in', () => {
    expect(kb([KB_ROAD, KB_GATE]).map(x => x.way)).toEqual(['in'])
  })

  it('a lorry waiting between the two, wandering a few metres, signs nothing', () => {
    const wander = [0.45, 0.55, 0.42, 0.58, 0.5, 0.6, 0.4].map(t => between(KB_GATE, KB_ROAD, t))
    expect(kb([KB_GATE, ...wander], 30_000)).toEqual([])
  })

  it('logs one sign out when it then drives off', () => {
    const wander = [0.45, 0.55, 0.42].map(t => between(KB_GATE, KB_ROAD, t))
    expect(kb([KB_GATE, ...wander, KB_ROAD], 30_000).map(x => x.way)).toEqual(['out'])
  })
})

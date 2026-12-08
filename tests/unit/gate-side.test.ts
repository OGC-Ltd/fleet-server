import { describe, it, expect } from 'vitest'
import {
  atPoint, distanceM, newGateState, roadPointFor, stepGate,
  MAX_PASS_GAP_MS, MAX_TRANSIT_MS, type Gate, type Point,
} from '../../src/lib/gate-side.js'

// The operator's points (2026-12-08), 40 m round each.
const NZOIA_GATE: Gate = { lat: 0.566611, lng: 34.652944, radiusM: 40 }
const NZOIA_ROAD = roadPointFor('NZOIA')!
const KABRAS_GATE: Gate = { lat: 0.3767059, lng: 34.8347611, radiusM: 40 }   // "1"
const KABRAS_ROAD = roadPointFor('KABRAS')!                                    // "2"

/** x metres east and y metres north of a point. */
const off = (o: Point, x: number, y: number): Point => ({
  lat: o.lat + y / 111_320,
  lng: o.lng + x / (111_320 * Math.cos((o.lat * Math.PI) / 180)),
})
const between = (a: Point, b: Point, t: number): Point => ({
  lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng),
})

// Nzoia: the road point is 46 m west-south-west of the gate; the factory is
// north-east. The road runs north-south past the road point.
const N_YARD       = off(NZOIA_GATE, 150, 150)
const N_ROAD_NORTH = off(NZOIA_ROAD, -2, 120)
const N_ROAD_SOUTH = off(NZOIA_ROAD, 2, -120)

const T0 = Date.parse('2026-12-08T05:00:00.000Z')

/** Feed fixes `stepMs` apart and collect what they complete. */
function run(gate: Gate, road: Point, points: Point[], stepMs = 60_000) {
  const st = newGateState()
  return points.flatMap((p, i) =>
    stepGate(st, { ...p, atMs: T0 + i * stepMs }, gate, road).map(c => ({ ...c, i })))
}
const nz = (points: Point[], stepMs?: number) => run(NZOIA_GATE, NZOIA_ROAD, points, stepMs)
const kb = (points: Point[], stepMs?: number) => run(KABRAS_GATE, KABRAS_ROAD, points, stepMs)

describe('the points', () => {
  it('are where the operator put them', () => {
    expect(Math.round(distanceM(NZOIA_GATE, NZOIA_ROAD))).toBe(46)
    expect(Math.round(distanceM(KABRAS_GATE, KABRAS_ROAD))).toBe(23)
    expect(NZOIA_ROAD).toEqual({ lat: 0.5664669, lng: 34.6525565 })
    expect(KABRAS_ROAD).toEqual({ lat: 0.3766020, lng: 34.8345865 })
    expect(roadPointFor('SUKARI')).toBeNull()
    expect(roadPointFor(null)).toBeNull()
  })

  it('put a position inside both circles at the nearer point', () => {
    expect(atPoint(KABRAS_GATE, KABRAS_ROAD, between(KABRAS_GATE, KABRAS_ROAD, 0.2), null)).toBe('gate')
    expect(atPoint(KABRAS_GATE, KABRAS_ROAD, between(KABRAS_GATE, KABRAS_ROAD, 0.8), null)).toBe('road')
    expect(atPoint(KABRAS_GATE, KABRAS_ROAD, off(KABRAS_GATE, 0, 200), null)).toBeNull()
  })

  it('keep a unit standing midway where it was', () => {
    const mid = between(KABRAS_GATE, KABRAS_ROAD, 0.55)   // a little nearer the road
    expect(atPoint(KABRAS_GATE, KABRAS_ROAD, mid, 'gate')).toBe('gate')
    expect(atPoint(KABRAS_GATE, KABRAS_ROAD, mid, null)).toBe('road')
  })
})

describe('Nzoia', () => {
  it('road then gate is a sign in', () => {
    const c = nz([NZOIA_ROAD, NZOIA_GATE])
    expect(c.map(x => x.way)).toEqual(['in'])
    // Stamped where the line between the two fixes moved to the gate.
    expect(c[0]!.atMs).toBeGreaterThan(T0)
    expect(c[0]!.atMs).toBeLessThanOrEqual(T0 + 60_000)
  })

  it('gate then road is a sign out', () => {
    expect(nz([NZOIA_GATE, NZOIA_ROAD]).map(x => x.way)).toEqual(['out'])
  })

  it('logs nothing for a lorry passing on the road', () => {
    expect(nz([N_ROAD_NORTH, NZOIA_ROAD, N_ROAD_SOUTH])).toEqual([])
    expect(nz([N_ROAD_NORTH, N_ROAD_SOUTH], 20_000)).toEqual([])
  })

  it('logs nothing for a unit that drives up to the gate from inside and back', () => {
    expect(nz([N_YARD, NZOIA_GATE, NZOIA_GATE, N_YARD])).toEqual([])
  })

  it('logs a round trip both ways', () => {
    const c = nz([N_YARD, NZOIA_GATE, NZOIA_ROAD, N_ROAD_NORTH, NZOIA_ROAD, NZOIA_GATE, N_YARD])
    expect(c.map(x => x.way)).toEqual(['out', 'in'])
  })

  it('narrates nothing on the first sighting after a restart', () => {
    expect(nz([NZOIA_GATE])).toEqual([])
    expect(nz([NZOIA_ROAD])).toEqual([])
  })

  it('counts a drive straight through with no fix at either point', () => {
    // Out of the yard and onto the road between two fixes 30 s apart.
    const from = off(NZOIA_GATE, 60, 25)
    const to = off(NZOIA_ROAD, -60, -20)
    expect(distanceM(NZOIA_GATE, from)).toBeGreaterThan(40)
    expect(distanceM(NZOIA_ROAD, to)).toBeGreaterThan(40)
    expect(nz([from, to], 30_000).map(x => x.way)).toEqual(['out'])
  })

  it('does not draw a line across a coverage gap', () => {
    const from = off(NZOIA_GATE, 60, 25)
    const to = off(NZOIA_ROAD, -60, -20)
    expect(nz([from, to], MAX_PASS_GAP_MS + 60_000)).toEqual([])
  })

  it('is not one move when the second point comes long after the first', () => {
    // At the gate, then out of sight for longer than any move takes.
    const c = nz([NZOIA_GATE, N_YARD, N_YARD, N_YARD, NZOIA_ROAD], (MAX_TRANSIT_MS + 60_000) / 2)
    expect(c).toEqual([])
  })
})

describe('Kabras', () => {
  it('1 then 2 is a sign out', () => {
    expect(kb([KABRAS_GATE, KABRAS_ROAD]).map(x => x.way)).toEqual(['out'])
  })

  it('2 then 1 is a sign in', () => {
    expect(kb([KABRAS_ROAD, KABRAS_GATE]).map(x => x.way)).toEqual(['in'])
  })

  it('a lorry waiting between the two, wandering a few metres, signs nothing', () => {
    const wander = [0.45, 0.55, 0.42, 0.58, 0.5, 0.6, 0.4].map(t => between(KABRAS_GATE, KABRAS_ROAD, t))
    expect(kb([KABRAS_GATE, ...wander], 30_000)).toEqual([])
  })

  it('logs one sign out when it then drives off', () => {
    const wander = [0.45, 0.55, 0.42].map(t => between(KABRAS_GATE, KABRAS_ROAD, t))
    expect(kb([KABRAS_GATE, ...wander, KABRAS_ROAD], 30_000).map(x => x.way)).toEqual(['out'])
  })
})

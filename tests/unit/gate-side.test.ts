import { describe, it, expect } from 'vitest'
import {
  atPoint, distanceM, gateLineFor, gateLineFrom, gateSiteFor, linePlace, newGateState, newLineState,
  stepGate, stepLine, GATE_SITES, LINE_END_TOLERANCE_M, MAX_PASS_GAP_MS, MAX_TRANSIT_MS,
  type GateLine, type GateSite, type Point,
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

describe('Kabras gate line', () => {
  // The operator's "Gate" fence, drawn 2026-12-08 04:56 EAT: a LINE 3 m wide
  // and 32 m long along the road at the gate mouth. Point 1 is 3 m from it on
  // the yard side, point 2 12.7 m on the road side.
  const COORDS = [[34.834625, 0.3767094], [34.8349044, 0.3766456]]
  const LINE = gateLineFrom(COORDS, 3, KABRAS)!
  const at = (x: number, y: number) => off(KB_GATE, x, y)
  /** Metres east/north of point 1, and seconds since the last fix. */
  type Steps = [x: number, y: number, dtS: number][]
  const drive = (steps: Steps, line: GateLine = LINE) => {
    const st = newLineState()
    let t = T0
    return steps.flatMap(([x, y, dt]) => {
      t += dt * 1000
      return stepLine(st, { ...at(x, y), atMs: t }, line)
    }).map(c => c.way)
  }

  // Real tracks, 8 Dec, rounded to the metre.
  const KDJ_818Z: Steps = [   // 04:43-04:50: from the parking inside the yard, out, and east
    [-112, 43, 30], [-79, 41, 41], [-51, 26, 19], [-14, 6, 60], [-14, 6, 60], [-14, 6, 60],
    [-14, 6, 60], [5, -7, 50], [40, -27, 22], [136, -55, 31],
  ]
  const KTCC_632F: Steps = [  // 04:44-04:48: out, and west along the line's extension
    [-52, 34, 30], [-41, 27, 30], [-16, 13, 21], [-12, 9, 9], [-12, 9, 30], [-12, 9, 30],
    [-12, 9, 30], [-4, -2, 17], [-127, 23, 34], [-233, 52, 20],
  ]
  const KCS_655G: Steps = [   // 05:02-05:06: out after waiting on the line
    [-87, 60, 30], [-101, 51, 20], [-75, 26, 21], [-55, 15, 19], [-55, 15, 60], [-27, 6, 30],
    [-15, 0, 30], [-15, 0, 60], [-5, -7, 60], [38, -33, 16],
  ]
  const KBV_998C: Steps = [   // 7 Dec 18:51-18:55: in off the east road
    [359, -65, 27], [235, -69, 21], [136, -55, 17], [21, -17, 29], [2, -8, 35], [-34, 10, 28],
    [-37, 11, 2], [-46, 17, 30], [-71, 30, 30],
  ]

  it('has the yard on point 1\'s side and the road on point 2\'s', () => {
    expect(linePlace(LINE, at(0, 20))).toBe('yard')
    expect(linePlace(LINE, KB_ROAD)).toBe('road')
    expect(linePlace(LINE, at(0, -3))).toBe('on')
    expect(linePlace(LINE, at(0, 300))).toBe('away')
  })

  it('signs out KDJ 818Z, which the points logged as a sign in', () => {
    expect(drive(KDJ_818Z)).toEqual(['out'])
    expect(track(KABRAS, KDJ_818Z)).toEqual(['in'])
  })

  it('signs out KTCC 632F, though it never comes clear of the line\'s extension', () => {
    expect(drive(KTCC_632F)).toEqual(['out'])
  })

  it('signs out KCS 655G, which the points got wrong', () => {
    expect(drive(KCS_655G)).toEqual(['out'])
    // From these fixes alone the points read a sign in; live, from the state
    // they already held, they logged nothing at all.
    expect(track(KABRAS, KCS_655G)).toEqual(['in'])
  })

  it('signs in KBV 998C off the east road', () => {
    expect(drive(KBV_998C)).toEqual(['in'])
  })

  it('stamps the crossing, not the fix that bore it out', () => {
    const st = newLineState()
    let t = T0
    const out = KDJ_818Z.flatMap(([x, y, dt]) => {
      t += dt * 1000
      return stepLine(st, { ...at(x, y), atMs: t }, LINE).map(c => ({ ...c, seenAt: t }))
    })
    expect(out).toHaveLength(1)
    expect(out[0]!.atMs).toBeLessThan(out[0]!.seenAt)
  })

  it('logs nothing for a lorry passing on the road', () => {
    expect(drive([[197, -60, 20], [80, -34, 20], [21, -20, 20], [-18, -11, 20], [-76, 2, 20], [-125, 13, 20]])).toEqual([])
  })

  it('logs nothing for a unit that comes up to the line from the yard and goes back', () => {
    expect(drive([[-30, 40, 30], [-5, 8, 30], [0, -2, 30], [-5, 8, 30], [-30, 40, 30]])).toEqual([])
  })

  it('logs nothing for a lorry that pulls onto the line and backs into the yard', () => {
    expect(drive([[-20, 20, 30], [-5, 1, 30], [-4, -4, 30], [-5, 0, 30], [-20, 20, 30]])).toEqual([])
  })

  it('logs one sign out for a lorry that creeps about on the line and then leaves', () => {
    expect(drive([[-20, 20, 30], [-5, 1, 30], [-4, -4, 30], [-5, 0, 30], [-3, -5, 30], [-4, -2, 30], [20, -30, 30]]))
      .toEqual(['out'])
  })

  it('does not draw a line across a coverage gap', () => {
    expect(drive([[-30, 40, 30], [-5, 8, 30], [30, -30, MAX_PASS_GAP_MS / 1000 + 60]])).toEqual([])
  })

  it(`counts a crossing up to ${LINE_END_TOLERANCE_M} m past the end of the line, not further`, () => {
    expect(drive([[-32, 15, 30], [-37, -5, 30]])).toEqual(['out'])   // 20 m past the west end
    expect(drive([[-52, 19, 30], [-56, -1, 30]])).toEqual([])        // 40 m past it
  })

  it('narrates nothing on the first sightings after a restart', () => {
    expect(drive([[30, -30, 30], [60, -40, 30]])).toEqual([])
    expect(drive([[-4, -2, 30], [-127, 23, 30]])).toEqual([])
  })

  it('logs a round trip both ways', () => {
    expect(drive([[-20, 30, 30], [-5, 5, 30], [20, -30, 30], [60, -40, 30], [20, -30, 30], [-5, 5, 30], [-20, 30, 30]]))
      .toEqual(['out', 'in'])
  })

  it('ignores a fix older than the last', () => {
    const st = newLineState()
    const fix = (x: number, y: number, s: number) => ({ ...at(x, y), atMs: T0 + s * 1000 })
    expect(stepLine(st, fix(-20, 20, 0), LINE)).toEqual([])
    expect(stepLine(st, fix(-4, -4, 60), LINE)).toEqual([])    // across, onto the line: not borne out yet...
    expect(stepLine(st, fix(-20, 20, 30), LINE)).toEqual([])   // ...and an older fix in the yard does not undo it
    expect(stepLine(st, fix(60, -40, 90), LINE).map(c => c.way)).toEqual(['out'])
  })

  describe('reading it from the fences', () => {
    const gateFence = { name: 'Gate', purpose: 'gate', polygonCoords: COORDS, widthM: 3 }

    it('takes the gate fence nearest the gate point', () => {
      const route = { name: 'Kabras - Selia Route', purpose: null, polygonCoords: COORDS, widthM: 100 }
      const farGate = { name: 'Gate', purpose: 'gate', polygonCoords: [[34.84, 0.38], [34.8403, 0.3799]], widthM: 3 }
      expect(gateLineFor([route, farGate], KABRAS)).toBeNull()
      expect(gateLineFor([route, farGate, gateFence], KABRAS)).toEqual(LINE)
    })

    it('reads a LINE named for a gate when no purpose was chosen', () => {
      expect(gateLineFor([{ ...gateFence, purpose: null, name: 'Main gate' }], KABRAS)).toEqual(LINE)
    })

    it('uses a width wider than the margin as the margin', () => {
      expect(gateLineFrom(COORDS, 3, KABRAS)!.marginM).toBe(3)
      expect(gateLineFrom(COORDS, 10, KABRAS)!.marginM).toBe(5)
    })

    it('refuses a path that is not one', () => {
      for (const bad of [null, 'x', [], [[34.83, 0.37]], [[34.83, 0.37], ['a', 0.37]], [[NaN, 0.37], [34.84, 0.37]]]) {
        expect(gateLineFrom(bad, 3, KABRAS)).toBeNull()
      }
    })

    it('refuses a line drawn along the road-to-gate direction', () => {
      // Through point 2 and point 1: it cannot say which side either is on.
      const along = [[KB_ROAD.lng, KB_ROAD.lat], [KB_GATE.lng, KB_GATE.lat]]
      expect(gateLineFrom(along, 3, KABRAS)).toBeNull()
    })
  })
})

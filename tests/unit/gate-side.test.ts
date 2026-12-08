import { describe, it, expect } from 'vitest'
import {
  newSideState, premisesRing, sideOf, stepGateSide, fenceDistanceM, passTime,
  MAX_PASS_GAP_MS, SIDE_MARGIN_M, type Gate, type Fix,
} from '../../src/lib/gate-side.js'

// Nzoia's main gate as the operator gave it (2026-12-08), and the real fence
// from the site survey. The gate is 41 m inside the west fence, ~90 m from the
// south fence; the factory, weighbridges and workshops lie north-east.
const GATE: Gate = { lat: 0.566611, lng: 34.652944, radiusM: 40 }
const RING = premisesRing('NZOIA')!

/** x metres east and y metres north of the gate. */
const at = (x: number, y: number) => ({
  lat: GATE.lat + y / 111_320,
  lng: GATE.lng + x / (111_320 * Math.cos((GATE.lat * Math.PI) / 180)),
})

const ROAD       = at(-200, 0)    // west of the gate, out on the road
const ROAD_NORTH = at(-200, 150)  // further along the road outside
const YARD       = at(150, 150)   // inside, towards the factory
const AT_GATE    = at(0, 0)
const IN_BAND    = at(0, 60)      // past the barrier, not yet past the 80 m band
const NEAR_FENCE = at(-50, 80)    // a few metres outside the west fence

const T0 = Date.parse('2026-12-08T05:00:00.000Z')

/** Feed fixes 60 s apart (or at the given offsets) and collect the crossings. */
function run(points: { lat: number; lng: number }[], stepMs = 60_000) {
  const st = newSideState()
  const out: { way: string; atMs: number; i: number }[] = []
  points.forEach((p, i) => {
    const fix: Fix = { ...p, atMs: T0 + i * stepMs }
    const c = stepGateSide(st, fix, GATE, RING)
    if (c) out.push({ ...c, i })
  })
  return out
}

describe('the Nzoia survey', () => {
  it('has a perimeter, with the gate inside it 41 m from the fence', () => {
    expect(RING.length).toBeGreaterThan(80)
    expect(Math.round(fenceDistanceM(GATE, RING, AT_GATE))).toBe(41)
  })

  it('puts the road outside and the factory side inside', () => {
    expect(sideOf(GATE, RING, ROAD)).toBe('out')
    expect(sideOf(GATE, RING, ROAD_NORTH)).toBe('out')
    expect(sideOf(GATE, RING, YARD)).toBe('in')
    // The surveyed Factory Entrance pin.
    expect(sideOf(GATE, RING, { lat: 0.5682962, lng: 34.6546295 })).toBe('in')
  })

  it('will not name a side within the margin of the fence', () => {
    expect(fenceDistanceM(GATE, RING, NEAR_FENCE)).toBeLessThan(SIDE_MARGIN_M)
    expect(sideOf(GATE, RING, NEAR_FENCE)).toBeNull()
  })

  it('is only read for an organisation that has one listed', () => {
    expect(premisesRing('KABRAS')).toBeNull()
    expect(premisesRing(null)).toBeNull()
  })
})

describe('stepGateSide', () => {
  it('reads outside → gate → inside as IN, at the moment it reached the gate', () => {
    const c = run([ROAD, AT_GATE, AT_GATE, YARD])
    expect(c).toEqual([{ way: 'in', atMs: T0 + 60_000, i: 3 }])
  })

  it('reads inside → gate → outside as OUT, at the first fix clear of it', () => {
    const c = run([YARD, AT_GATE, IN_BAND, ROAD])
    expect(c).toEqual([{ way: 'out', atMs: T0 + 3 * 60_000, i: 3 }])
  })

  it('says nothing for a pass-by on the road', () => {
    expect(run([ROAD, AT_GATE, ROAD_NORTH])).toEqual([])
  })

  it('says nothing for a unit that drove up to the barrier and turned back', () => {
    expect(run([YARD, IN_BAND, AT_GATE, YARD])).toEqual([])
  })

  it('narrates nothing on the first fixes after a restart at the gate', () => {
    // The side before the gate is unknown, so the crossing is not reported.
    expect(run([AT_GATE, AT_GATE, YARD])).toEqual([])
  })

  it('reports a round trip both ways', () => {
    const c = run([YARD, AT_GATE, ROAD, ROAD_NORTH, ROAD, AT_GATE, YARD])
    expect(c.map(x => x.way)).toEqual(['out', 'in'])
  })

  it('counts a drive straight through the gate with no fix at the barrier', () => {
    // 30 s apart, one fix 150 m out on the road and the next 150 m in: the
    // line between them runs through the gate.
    const c = run([at(-150, 0), at(150, 0), YARD], 30_000)
    expect(c).toHaveLength(1)
    expect(c[0]!.way).toBe('in')
    // Interpolated half-way between the two fixes.
    expect(c[0]!.atMs).toBe(T0 + 15_000)
  })

  it('does not draw a line across a coverage gap', () => {
    const c = run([at(-150, 0), at(150, 0), YARD], MAX_PASS_GAP_MS + 60_000)
    expect(c).toEqual([])
  })

  it('does not take a fix near the fence as the unit having gone out', () => {
    // Without the margin, the wander to NEAR_FENCE would set the side to
    // "out", and the real exit after it would read outside → outside.
    const c = run([YARD, NEAR_FENCE, YARD, AT_GATE, ROAD])
    expect(c.map(x => x.way)).toEqual(['out'])
  })

  it('keeps the gate time while the side is still undecided', () => {
    // Out through the gate, then along the fence before turning away: decided
    // on the last fix, stamped at the first fix clear of the band.
    const c = run([YARD, AT_GATE, NEAR_FENCE, NEAR_FENCE, ROAD])
    expect(c).toEqual([{ way: 'out', atMs: T0 + 2 * 60_000, i: 4 }])
  })

  it('crossing the fence away from the gate is no gate event', () => {
    // From the road north of the site straight into the yard: another way in,
    // not this gate.
    expect(run([at(-200, 400), at(150, 400)])).toEqual([])
  })
})

describe('passTime', () => {
  it('is null when the line misses the gate', () => {
    expect(passTime(GATE, { ...at(-150, 100), atMs: 0 }, { ...at(150, 100), atMs: 30_000 })).toBeNull()
  })
})

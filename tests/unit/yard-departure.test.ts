import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/notifications/notification.store.js', () => ({
  publishNotification: vi.fn(async () => undefined),
}))

import { prismaMock } from '../helpers/prisma.mock.js'
import { publishNotification } from '../../src/lib/notifications/notification.store.js'
import { trackYardDeparture, trackYardArrival, invalidateYardCache, resetYardPresence } from '../../src/lib/yard-departure.js'
import { resetFixPlausibility } from '../../src/lib/fix-plausibility.js'

// SUKARI's real geometry: the hub sits 17 m from the gate, which is exactly why
// the old 800 m hub radius announced departures ~867 m past the barrier.
const HUB  = { lat: -0.8217694077015398, lng: 34.381997088730536 }
const GATE = { lat: -0.821842, lng: 34.381860 }
const GATE_RADIUS_M = 60

// Offsets due north of the gate — 1 degree of latitude is ~111,320 m here.
const north = (m: number) => ({ lat: GATE.lat + m / 111_320, lng: GATE.lng })
const AT_GATE = north(0)      // at the barrier
const IN_BAND = north(80)     // past the radius, inside the 40 m hysteresis band
const CLEAR   = north(150)    // through the band — departed, still well inside 800 m of the hub
const FAR     = north(1400)   // beyond the hub radius too

// Fixes 60 s apart, so every step below is physically plausible (150 m in 60 s
// is 9 km/h; 1,400 m in 60 s is 84 km/h, under the 120 km/h ceiling).
const T0 = Date.parse('2026-08-04T02:50:00.000Z')
let clock = T0

const input = (pos: { lat: number; lng: number }, stepMs = 60_000) => {
  clock += stepMs
  return {
    orgId: 'org_1', vehicleId: 'veh_1', plate: 'KTCC 870B',
    driverName: 'AUGUSTINE OWINO NYAMWOK',
    lat: pos.lat, lng: pos.lng, capturedAt: new Date(clock).toISOString(),
  }
}

const published = () =>
  (publishNotification as unknown as { mock: { calls: [Record<string, unknown>][] } }).mock.calls

const org = (over: Record<string, unknown> = {}) => ({
  hubLat: HUB.lat, hubLng: HUB.lng,
  gateLat: GATE.lat, gateLng: GATE.lng, gateRadiusM: GATE_RADIUS_M,
  ...over,
})

beforeEach(() => {
  invalidateYardCache()
  resetYardPresence()
  resetFixPlausibility()
  clock = T0
  vi.mocked(publishNotification).mockClear()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.organisation.findUnique as any).mockResolvedValue(org())
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.dispatch.findFirst as any).mockResolvedValue({
    id: 'dsp_1', destination: 'kwoyo u k', dispatchedAt: new Date('2026-08-04T02:25:14.410Z'),
  })
})

describe('trackYardDeparture', () => {
  it('says nothing on the first frame, wherever the vehicle is', async () => {
    // A restart must not announce a departure for every vehicle already out.
    await trackYardDeparture(input(FAR))
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('publishes once when the vehicle clears the gate', async () => {
    await trackYardDeparture(input(AT_GATE))   // seed: at the barrier
    await trackYardDeparture(input(CLEAR))     // through it

    expect(published()).toHaveLength(1)
    const item = published()[0]![0]
    expect(item['text']).toBe(
      'KTCC 870B · AUGUSTINE OWINO NYAMWOK cleared the gate to kwoyo u k, 27 minutes after signing out.',
    )
    expect(item['alertType']).toBe('MOVEMENT_EXIT')
    expect(item['source']).toBe('telemetry')
  })

  it('fires 150 m out, not 800 m out — the whole point of the change', async () => {
    // CLEAR is 150 m from the gate and still ~140 m from the hub, so the old
    // hub-radius rule would not have said a word yet.
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))
    expect(published()).toHaveLength(1)
  })

  it('stays silent inside the hysteresis band', async () => {
    // 80 m out: past the gate radius but not committed to leaving. A truck
    // shunting at the barrier must not narrate a departure.
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(IN_BAND))
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(IN_BAND))
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('announces a dispatch once, however often the vehicle re-crosses', async () => {
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))

    expect(published()).toHaveLength(1)
    expect(published()[0]![0]['id']).toBe('yd-dsp_1')
  })

  it('ignores a fix the vehicle could not physically have reached', async () => {
    // 1,400 m in two seconds is 2,520 km/h. Measured on the live account, 5.15%
    // of fixes in departure windows are like this, and three of them announced
    // departures that had not happened.
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(FAR, 2_000))
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('bounds the claim when the vehicle was never seen at the gate', async () => {
    // 9 of 54 replayed departures had no fix at the gate at all, behind
    // coverage gaps. We know it left — the sign-out said so — but we do not
    // know when it crossed, and the sentence must not imply a measured time.
    await trackYardDeparture(input(CLEAR))   // seed: already past the gate
    await trackYardDeparture(input(FAR))     // crosses the hub radius

    expect(published()).toHaveLength(1)
    expect(published()[0]![0]['text']).toBe(
      'KTCC 870B · AUGUSTINE OWINO NYAMWOK is clear of the yard bound for kwoyo u k. The departure time was not observed, because there was no fix at the gate.',
    )
  })

  it('falls back to the yard radius for an organisation with no gate', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue(
      org({ gateLat: null, gateLng: null, gateRadiusM: null }),
    )
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))
    expect(publishNotification).not.toHaveBeenCalled()   // 150 m is still "at the yard"

    await trackYardDeparture(input(FAR))
    expect(published()).toHaveLength(1)
    expect(published()[0]![0]['text']).toContain('cleared the yard')
  })

  it('does not call a vehicle with no open dispatch a departure', async () => {
    // Moving is not the same as going somewhere.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.findFirst as any).mockResolvedValue(null)
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('says nothing when the organisation has neither gate nor yard recorded', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue(
      org({ hubLat: null, hubLng: null, gateLat: null, gateLng: null }),
    )
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(FAR))
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('ignores a frame with no fix', async () => {
    await trackYardDeparture({ ...input(AT_GATE), lat: null, lng: null })
    await trackYardDeparture(input(CLEAR))
    // The null frame was not a seed, so the first real frame only seeds.
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('omits the wait when the vehicle leaves promptly', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.findFirst as any).mockResolvedValue({
      id: 'dsp_2', destination: 'OPAPO', dispatchedAt: new Date('2026-08-04T02:51:30.000Z'),
    })
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))
    expect(published()[0]![0]['text']).toBe('KTCC 870B · AUGUSTINE OWINO NYAMWOK cleared the gate to OPAPO.')
  })

  it('does not quote the gap to a sign-out from an earlier, never-closed trip', async () => {
    // KDL 713E, 2026-10-16: its newest open dispatch was signed out on 8 Oct
    // and never closed, and the feed said "cleared the gate to OPAPO, 10261
    // minutes after signing out". That record is not this trip's paperwork.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.findFirst as any).mockResolvedValue({
      id: 'dsp_stale', destination: 'OPAPO',
      dispatchedAt: new Date(T0 - 10_259 * 60_000),
    })
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))

    expect(published()).toHaveLength(1)
    expect(published()[0]![0]['text']).toBe('KTCC 870B · AUGUSTINE OWINO NYAMWOK cleared the gate.')
  })

  it('still quotes a long but real wait in the yard', async () => {
    // 638 minutes was the longest real wait in 60 days of published lines.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.findFirst as any).mockResolvedValue({
      id: 'dsp_3', destination: 'OPAPO', dispatchedAt: new Date(T0 - 638 * 60_000),
    })
    await trackYardDeparture(input(AT_GATE))
    await trackYardDeparture(input(CLEAR))
    expect(published()[0]![0]['text']).toBe(
      'KTCC 870B · AUGUSTINE OWINO NYAMWOK cleared the gate to OPAPO, 640 minutes after signing out.',
    )
  })
})

/**
 * Arrivals. The mirror of the departure band — away, then back inside the gate
 * radius — and the half the provider cannot cover on its own.
 *
 * Both trackers run on the same frame from telemetry.worker, departure first,
 * because that pass is what seeds the shared per-vehicle state. The tests call
 * them in that order for the same reason.
 */
const frame = async (pos: { lat: number; lng: number }) => {
  const p = input(pos)
  await trackYardDeparture(p)
  await trackYardArrival(p)
}

describe('trackYardArrival', () => {
  // The trip's departure is already on record unless a test says otherwise.
  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.notification.findUnique as any).mockResolvedValue({ id: 'n_yd' })
  })

  it('does not call the way out a return: signed out, not yet seen leaving (KDL 249X, 21 Dec)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.notification.findUnique as any).mockResolvedValue(null)
    await frame(FAR)         // seed: deep in the yard, or on the road, after the sign-out
    await frame(AT_GATE)     // at the gate on the way out
    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')).toHaveLength(0)
    expect(prismaMock.notification.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { feedId: 'yd-dsp_1' } }))

    await frame(CLEAR)       // clears the band: now the departure is announced
    const exits = published().filter(c => c[0]!['alertType'] === 'MOVEMENT_EXIT')
    expect(exits).toHaveLength(1)
    expect(exits[0]![0]['text']).toContain('cleared the gate to kwoyo u k')
  })

  it('counts the return once the departure is on record', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.notification.findUnique as any).mockResolvedValue(null)
    await frame(FAR)
    await frame(AT_GATE)     // way out
    await frame(FAR)         // departure announced on the way past
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.notification.findUnique as any).mockResolvedValue({ id: 'n_yd' })
    await frame(AT_GATE)     // back from the trip
    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')).toHaveLength(1)
  })

  it('does not re-announce a departure already on record after a restart', async () => {
    await frame(FAR)
    await frame(AT_GATE)     // the return
    await frame(CLEAR)       // into the yard past the band: not "cleared the gate" again
    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_EXIT')).toHaveLength(0)
  })

  it('keeps the old rule when the record cannot be read', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.notification.findUnique as any).mockRejectedValue(new Error('db down'))
    await frame(FAR)
    await frame(AT_GATE)
    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')).toHaveLength(1)
  })

  it('says nothing on the first frame, even sitting at the gate', async () => {
    // A restart must not narrate an arrival for every unit already parked up.
    await frame(AT_GATE)
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('publishes when a unit that was away comes back inside the gate radius', async () => {
    await frame(FAR)        // seed: out on the road
    await frame(AT_GATE)    // home

    const arrivals = published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')
    expect(arrivals).toHaveLength(1)
    const item = arrivals[0]![0]
    expect(item['source']).toBe('telemetry')
    expect(item['severity']).toBe('success')
    expect(item['text']).toContain('arrived at the gate')
    expect(item['text']).toContain('from kwoyo u k')
  })

  it('does not narrate a unit that never left', async () => {
    // Parked at the barrier all shift: it crosses no threshold, so there is
    // nothing to report. This is the case the hysteresis band exists for.
    await frame(AT_GATE)
    await frame(AT_GATE)
    await frame(AT_GATE)
    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')).toHaveLength(0)
  })

  it('does not re-arm inside the hysteresis band', async () => {
    // Nosing out to 80 m and back is GPS jitter plus a barrier queue, not a
    // round trip. Re-arming on it would narrate a convoy of arrivals.
    await frame(AT_GATE)
    await frame(IN_BAND)
    await frame(AT_GATE)
    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')).toHaveLength(0)
  })

  it('arms again after a genuine departure, so a second trip is reported', async () => {
    await frame(FAR)
    await frame(AT_GATE)     // arrival 1
    await frame(FAR)         // out again, past the band
    await frame(AT_GATE)     // arrival 2

    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')).toHaveLength(2)
  })

  it('narrates a unit with no dispatch at all', async () => {
    // KTCC 505D's case: bound to a Wialon device, reporting, and unknown to
    // FactorySuite — zero dispatch rows. Requiring a dispatch here would
    // exclude precisely the units this exists to cover.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.findFirst as any).mockResolvedValue(null)

    await frame(FAR)
    await frame(AT_GATE)

    const arrivals = published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')
    expect(arrivals).toHaveLength(1)
    expect(arrivals[0]![0]['text']).toBe(
      'KTCC 870B · AUGUSTINE OWINO NYAMWOK arrived at the gate.',
    )
  })

  it('does not say where from, or for how long, against a never-closed dispatch', async () => {
    // KDL 713E again: "arrived at the gate from OPAPO, having been out for
    // 170.9 h" — measured from the same week-old open dispatch.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.findFirst as any).mockResolvedValue({
      id: 'dsp_stale', destination: 'OPAPO', dispatchedAt: new Date(T0 - 170 * 3_600_000),
    })

    await frame(FAR)
    await frame(AT_GATE)

    const arrivals = published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')
    expect(arrivals[0]![0]['text']).toBe('KTCC 870B · AUGUSTINE OWINO NYAMWOK arrived at the gate.')
  })

  it('stays silent for an org with no gate recorded', async () => {
    // Kasulu today. There is deliberately no hub fallback: "came within 800 m
    // of the yard" is not an arrival, it is the coarse rule the gate replaced.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue(org({ gateLat: null, gateLng: null }))
    invalidateYardCache()

    await frame(FAR)
    await frame(AT_GATE)

    expect(published().filter(c => c[0]!['alertType'] === 'MOVEMENT_ENTRY')).toHaveLength(0)
  })
})

/**
 * Nzoia and Kabras: a gate point and a road point, 40 m round each
 * (lib/gate-side). Road then gate is a sign in, gate then road a sign out, so a
 * lorry passing on the road is no longer an arrival and a departure.
 */
describe('a gate with a road point (Nzoia, Kabras)', () => {
  const NZ = { lat: 0.566611, lng: 34.652944 }
  const NZ_ROAD = { lat: 0.5664669, lng: 34.6525565 }
  const off = (o: { lat: number; lng: number }, x: number, y: number) => ({
    lat: o.lat + y / 111_320,
    lng: o.lng + x / (111_320 * Math.cos((o.lat * Math.PI) / 180)),
  })
  const YARD = off(NZ, 150, 150)
  const ROAD_NORTH = off(NZ_ROAD, -2, 120)
  const ROAD_SOUTH = off(NZ_ROAD, 2, -120)

  // As on the live database when this was checked: no gate recorded. The
  // points in lib/gate-side GATE_SITES are what the rule reads.
  const orgRow = (code: string) => ({
    code, hubLat: null, hubLng: null, gateLat: null, gateLng: null, gateRadiusM: null,
  })

  beforeEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue(orgRow('NZOIA'))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.count as any).mockResolvedValue(0)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.dispatch.findFirst as any).mockResolvedValue(null)
    // No gate line drawn: the points decide.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.geofence.findMany as any).mockResolvedValue([])
    invalidateYardCache()
  })

  const types = () => published().map(c => c[0]!['alertType'])

  it('logs road then gate as one MOVEMENT_ENTRY sign-in', async () => {
    await frame(NZ_ROAD)
    const atRoad = clock
    await frame(NZ)
    await frame(YARD)

    expect(types()).toEqual(['MOVEMENT_ENTRY'])
    const item = published()[0]![0]
    expect(item['text']).toBe('KTCC 870B · AUGUSTINE OWINO NYAMWOK signed in at the gate.')
    const at = (item['at'] as Date).getTime()
    expect(at).toBeGreaterThan(atRoad)
    expect(at).toBeLessThanOrEqual(atRoad + 60_000)
    expect(item['source']).toBe('telemetry')
  })

  it('logs gate then road as one GATE_EXIT sign-out', async () => {
    await frame(YARD)
    await frame(NZ)
    await frame(NZ_ROAD)
    await frame(ROAD_NORTH)

    expect(types()).toEqual(['GATE_EXIT'])
    expect(published()[0]![0]['text']).toBe('KTCC 870B · AUGUSTINE OWINO NYAMWOK signed out at the gate.')
  })

  it('logs nothing for a lorry that passes on the road', async () => {
    await frame(ROAD_NORTH)
    await frame(NZ_ROAD)
    await frame(ROAD_SOUTH)
    expect(publishNotification).not.toHaveBeenCalled()
  })

  it('signs out a lorry leaving by the south road', async () => {
    // KDW 643X, 7 Dec 07:53: from the gate straight onto the south road.
    await frame(YARD)
    await frame(NZ)
    await frame(off(NZ, -22, -88))
    expect(types()).toEqual(['GATE_EXIT'])
  })

  it('applies to Kabras too', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue(orgRow('KABRAS'))
    invalidateYardCache()
    await frame({ lat: 0.3767059, lng: 34.8347611 })   // 1
    await frame({ lat: 0.3766020, lng: 34.8345865 })   // 2
    expect(types()).toEqual(['GATE_EXIT'])
  })

  describe('where a gate line is drawn (Kabras, 8 Dec)', () => {
    const KB = { lat: 0.3767059, lng: 34.8347611 }
    // The operator's "Gate" fence: 3 m wide along the road at the gate mouth.
    const GATE_FENCE = {
      name: 'Gate', purpose: 'gate', widthM: 3,
      polygonCoords: [[34.834625, 0.3767094], [34.8349044, 0.3766456]],
    }
    // KDJ 818Z 04:43-04:50: from the parking inside the yard, out, and east.
    // Metres east/north of the gate point, seconds since the last fix.
    const KDJ_818Z: [number, number, number][] = [
      [-112, 43, 30], [-79, 41, 41], [-51, 26, 19], [-14, 6, 60], [-14, 6, 60], [-14, 6, 60],
      [-14, 6, 60], [5, -7, 50], [40, -27, 22], [136, -55, 31],
    ]
    const drive = async (steps: [number, number, number][]) => {
      for (const [x, y, dt] of steps) {
        const p = input(off(KB, x, y), dt * 1000)
        await trackYardDeparture(p)
        await trackYardArrival(p)
      }
    }

    beforeEach(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(prismaMock.organisation.findUnique as any).mockResolvedValue(orgRow('KABRAS'))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(prismaMock.geofence.findMany as any).mockResolvedValue([GATE_FENCE])
      invalidateYardCache()
    })

    it('signs a unit out by the line where the points said in', async () => {
      await drive(KDJ_818Z)
      expect(types()).toEqual(['GATE_EXIT'])
      expect(published()[0]![0]['text']).toBe('KTCC 870B · AUGUSTINE OWINO NYAMWOK signed out at the gate.')
    })

    it('reads only the organisation\'s LINE fences still in use', async () => {
      await drive(KDJ_818Z.slice(0, 1))
      expect(prismaMock.geofence.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { organisationId: 'org_1', type: 'LINE', archivedAt: null },
      }))
    })

    it('leaves it to the points when no gate line is drawn', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(prismaMock.geofence.findMany as any).mockResolvedValue([])
      invalidateYardCache()
      await drive(KDJ_818Z)
      expect(types()).toEqual(['MOVEMENT_ENTRY'])   // the points, backwards here
    })

    it('leaves it to the points when the fences cannot be read', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(prismaMock.geofence.findMany as any).mockRejectedValue(new Error('connection reset'))
      invalidateYardCache()
      await drive(KDJ_818Z)
      expect(types()).toEqual(['MOVEMENT_ENTRY'])
    })

    it('is not read for an organisation without gate points', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(prismaMock.organisation.findUnique as any).mockResolvedValue({
        ...orgRow('WESTSUGAR'), gateLat: KB.lat, gateLng: KB.lng, gateRadiusM: 40,
      })
      invalidateYardCache()
      await drive(KDJ_818Z.slice(0, 2))
      expect(prismaMock.geofence.findMany).not.toHaveBeenCalled()
    })
  })

  it('keeps the two-circle rule for an organisation with no road point', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue({
      ...orgRow('WESTSUGAR'), gateLat: NZ.lat, gateLng: NZ.lng, gateRadiusM: 40,
    })
    invalidateYardCache()
    await frame(off(NZ, -200, 0))
    await frame(NZ)
    await frame(ROAD_NORTH)
    // Any visit to the gate, read by the order of two circles: an arrival AND
    // a departure, whichever side it came from.
    expect(types()).toEqual(['MOVEMENT_ENTRY', 'GATE_EXIT'])
  })
})

/**
 * A unit's distance, time and fuel inside windows of its day, for the Night
 * driving and Vehicle utilization reports' held days.
 *
 * COPIED from new-ui (src/lib/vehicleDay.js decodeColumns, fuelFromLevel,
 * summariseDay's sums; src/lib/fleetReports.js summariseWindows) so a held day
 * gives exactly what the page works out when it runs the report itself.
 * Change both together: tests/unit/report-days-unit-day.test.ts pins the
 * figures the page gives for the same readings.
 */

export interface Ping {
  t: number
  lat: number | null
  lng: number | null
  speedKmh: number | null
  engineOn: boolean | null
  fuelLevelMl: number | null
  fuelUsedMl?: number | null
}

/** A day's columns as GET …/telemetry/day answers them, as readings. */
export function decodeColumns(d: { from: number; t?: number[]; lat?: (number | null)[]; lng?: (number | null)[]; spd?: (number | null)[]; eng?: (number | null)[]; fuelMl?: (number | null)[] } | null): Ping[] {
  const out: Ping[] = []
  const n = d?.t?.length ?? 0
  for (let i = 0; i < n; i++) {
    const eng = d!.eng?.[i]
    out.push({
      t: d!.from + d!.t![i]! * 1000,
      lat: d!.lat?.[i] ?? null,
      lng: d!.lng?.[i] ?? null,
      speedKmh: d!.spd?.[i] ?? null,
      engineOn: eng == null ? null : eng === 1,
      fuelLevelMl: d!.fuelMl?.[i] ?? null,
    })
  }
  return out
}

const IDLE_SPEED_KMH = 3
export const MOVING_KMH = 3
const MAX_GAP_MS = 10 * 60_000
const MAX_KMH = 200
const REFILL_WINDOW_MS = 20 * 60_000

function metresBetween(a: Ping, b: Ping): number {
  const R = 6_371_000
  const toRad = Math.PI / 180
  const dLat = (b.lat! - a.lat!) * toRad
  const dLng = (b.lng! - a.lng!) * toRad * Math.cos(((a.lat! + b.lat!) / 2) * toRad)
  return R * Math.sqrt(dLat * dLat + dLng * dLng)
}

function median(xs: number[]): number | null {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)]! : null
}

export function fuelFromLevel(pings: Ping[], tankL: number | null): { usedL: number | null; refilledL: number | null } {
  const lv = pings.filter((p) => Number.isFinite(p.fuelLevelMl)).map((p) => ({ t: p.t, l: p.fuelLevelMl! / 1000 }))
  if (lv.length < 10) return { usedL: null, refilledL: null }
  const minRefillL = Math.max(10, (tankL ?? 0) * 0.05)
  const smooth = lv.map((_, i) => ({ t: lv[i]!.t, l: median(lv.slice(Math.max(0, i - 2), i + 3).map((x) => x.l))! }))
  let refilledL = 0
  let i = 0
  while (i < smooth.length) {
    let j = i
    let k = i + 1
    while (k < smooth.length && smooth[k]!.t - smooth[i]!.t <= REFILL_WINDOW_MS) {
      if (smooth[k]!.l > smooth[j]!.l) j = k
      k++
    }
    const rise = smooth[j]!.l - smooth[i]!.l
    if (rise >= minRefillL) { refilledL += rise; i = j + 1 } else { i++ }
  }
  const startL = median(lv.slice(0, 5).map((x) => x.l))!
  const endL = median(lv.slice(-5).map((x) => x.l))!
  const usedL = startL - endL + refilledL
  return { usedL: usedL >= 0 ? usedL : null, refilledL }
}

/** summariseDay's sums (new-ui lib/vehicleDay): null where the readings cannot support a figure. */
export function daySums(pings: Ping[]) {
  if (!pings.length) return { usedL: null, idleMin: null, movingMin: null, engineOnMin: null, distanceKm: null }
  const counter = pings.filter((p) => Number.isFinite(p.fuelUsedMl))
  let usedL: number | null = null
  if (counter.length >= 2 && counter[counter.length - 1]!.fuelUsedMl! >= counter[0]!.fuelUsedMl!) {
    usedL = (counter[counter.length - 1]!.fuelUsedMl! - counter[0]!.fuelUsedMl!) / 1000
  }
  const lvl = fuelFromLevel(pings, null)
  if (usedL == null && lvl.usedL != null) usedL = lvl.usedL

  let idleMs = 0, movingMs = 0, onMs = 0, metres = 0
  let sawEngine = false, sawPosition = false
  for (let i = 1; i < pings.length; i++) {
    const p = pings[i]!
    const prev = pings[i - 1]!
    if (prev.engineOn != null) sawEngine = true
    const gap = p.t - prev.t
    if (gap <= 0 || gap > MAX_GAP_MS) continue
    const moving = (prev.speedKmh ?? 0) >= MOVING_KMH || (p.speedKmh ?? 0) >= MOVING_KMH
    if (prev.engineOn) onMs += gap
    if (prev.engineOn && (prev.speedKmh ?? 0) < IDLE_SPEED_KMH) idleMs += gap
    if ((prev.speedKmh ?? 0) >= MOVING_KMH) movingMs += gap
    if (moving && Number.isFinite(prev.lat) && Number.isFinite(p.lat)) {
      sawPosition = true
      const m = metresBetween(prev, p)
      if (m / (gap / 3_600_000) / 1000 <= MAX_KMH) metres += m
    }
  }
  const anySpeed = pings.some((p) => Number.isFinite(p.speedKmh))
  return {
    usedL,
    idleMin: sawEngine ? idleMs / 60_000 : null,
    movingMin: anySpeed ? movingMs / 60_000 : null,
    engineOnMin: sawEngine ? onMs / 60_000 : null,
    distanceKm: sawPosition || anySpeed ? metres / 1000 : null,
  }
}

export interface WindowSum {
  km: number; movingMin: number; engineOnMin: number; idleMin: number; usedL: number
  fuelSeen: boolean; fuelSensor: boolean; readings: number
  firstMovingAt: number | null; latestMovingAt: number | null; nights: number; movingNights: number
}

/** new-ui lib/fleetReports summariseWindows: each window summed on its own, then added up. */
export function summariseWindows(pings: Ping[], windows: [number, number][]): WindowSum {
  const out: WindowSum = {
    km: 0, movingMin: 0, engineOnMin: 0, idleMin: 0, usedL: 0, fuelSeen: false, fuelSensor: false, readings: 0,
    firstMovingAt: null, latestMovingAt: null, nights: windows.length, movingNights: 0,
  }
  for (const [a, b] of windows) {
    const sub = pings.filter((p) => p.t >= a && p.t < b)
    out.readings += sub.length
    if (!out.fuelSensor && sub.some((p) => Number.isFinite(p.fuelLevelMl) || Number.isFinite(p.fuelUsedMl))) out.fuelSensor = true
    if (sub.length < 2) continue
    const moving = sub.filter((p) => (p.speedKmh ?? 0) >= MOVING_KMH)
    if (moving.length) {
      out.movingNights += 1
      const first = moving[0]!.t
      const last = moving[moving.length - 1]!.t
      if (out.firstMovingAt == null || first < out.firstMovingAt) out.firstMovingAt = first
      if (out.latestMovingAt == null || last > out.latestMovingAt) out.latestMovingAt = last
    }
    const s = daySums(sub)
    out.km += s.distanceKm ?? 0
    out.movingMin += s.movingMin ?? 0
    out.engineOnMin += s.engineOnMin ?? 0
    out.idleMin += s.idleMin ?? 0
    if (s.usedL != null) { out.usedL += Math.max(0, s.usedL); out.fuelSeen = true }
  }
  return out
}

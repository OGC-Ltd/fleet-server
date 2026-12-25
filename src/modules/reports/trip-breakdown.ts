/**
 * Trip breakdown (operator, 24 Dec 2026): one unit's day cut into 20 km of
 * distance travelled, with the fuel that left the tank over each. Pure: the
 * service reads Wialon, this shapes the day, trip-breakdown.pdf draws it.
 *
 * The rules are the hand-made reports' (Rai/reports/tools/build_20km.py, spec
 * FUEL-BY-20KM-SPEC.md), so the site's PDF reads the same as KCN 913F's and
 * KCC 386Z's of 23-24 Dec:
 *   • litres through each tank's own calibration table (piecewise a·x + b); a
 *     unit whose fuel-level sensor adds two tanks by name reads each and adds them;
 *   • a raw value above the table's last row is a fault code, and a lone raw 0
 *     between readings over 50 is a probe dropout: both are dropped;
 *   • distance TRAVELLED off the odometer (io_87, else io_16), a reading that
 *     goes backwards adds nothing;
 *   • the working day runs from the reading before the first move to the last
 *     move; the parked stretches either side are reported on their own;
 *   • the reading that crosses a 20 km line closes one section and opens the
 *     next, so sections join with no gap in distance, time or fuel.
 * A unit with no calibrated fuel probe gets the same sections with no litres.
 * Harsh acceleration, harsh braking and overspeeding are counted for the day
 * and placed in their sections (see "events that burn fuel" below).
 */

export const SECTION_KM = 20
/** A reading at or below this is standing still. */
export const STILL_KMH = 2
/** A section this much under the day's km/L (percent) is shaded and called heavier. */
export const HEAVY_PCT = -20
export const LIGHT_PCT = 20

/** Wialon's own sensor, as `core/search_items` gives it with flag 0x1000. */
export interface WialonSensor { n: string; t: string; p: string; tbl?: Array<{ x: number; a: number; b: number }> | null }
/** A Wialon message: `t` in seconds, `p` its raw parameters. */
export interface WialonMsg { t: number; pos?: { x?: number; y?: number; s?: number } | null; p?: Record<string, unknown> | null }

export interface Tank { name: string; param: string; capacity: number; litres: (raw: number) => number | null }

/** Each tank's raw value turned to litres; above the table's last row is a fault (null). */
function tankOf(s: WialonSensor): Tank {
  const tbl = [...(s.tbl ?? [])].sort((a, b) => a.x - b.x)
  const max = tbl[tbl.length - 1]!.x
  const litres = (raw: number): number | null => {
    if (!Number.isFinite(raw) || raw > max) return null
    let row = tbl[0]!
    for (const r of tbl) if (raw >= r.x) row = r
    return Math.max(0, row.a * raw + row.b)
  }
  const named = /\((\d+)\s*L\)/i.exec(s.n)
  return { name: s.n, param: s.p, capacity: named ? Number(named[1]) : litres(max) ?? 0, litres }
}

const calibrated = (s: WialonSensor | undefined) => Boolean(s?.tbl && s.tbl.length > 1)

/**
 * The tanks a unit's sensors read, or [] for a unit with no calibrated probe.
 * A fuel-level sensor that adds others by name ("[Main…]+[Reserve…]") comes
 * first, so a two-tank unit is read tank by tank. Given the parameters the
 * tracker sent (paramsSent), a probe it never sent is passed over.
 */
export function tanksOf(sensors: WialonSensor[], sent?: Set<string>): Tank[] {
  // Only a probe the tracker sends (KCF 185A, 25 Dec 2026: a stale 400 L sensor on
  // io_89, never sent, stood ahead of the real io_270 one and every reading was
  // dropped). With no readings to go by, every calibrated probe counts.
  const ok = (s: WialonSensor | undefined) => calibrated(s) && (!sent?.size || sent.has(s!.p))
  const byName = new Map(sensors.map(s => [s.n, s]))
  const fuel = sensors.filter(s => s.t === 'fuel level')
  for (const s of fuel) {
    const refs = [...(s.p ?? '').matchAll(/\[([^\]]+)\]/g)].map(m => m[1]!)
    if (refs.length && refs.every(r => ok(byName.get(r)))) return refs.map(r => tankOf(byName.get(r)!))
  }
  const one = fuel.find(ok)
  return one ? [tankOf(one)] : []
}

/** Every parameter that carries a value in at least one of the readings. */
export function paramsSent(msgs: WialonMsg[]): Set<string> {
  const out = new Set<string>()
  for (const m of msgs) for (const [k, v] of Object.entries(m.p ?? {})) if (v != null && v !== '') out.add(k)
  return out
}

/** The tank name as the cover reads it: "2.Main Tank Fuel Level Qty (392L)" -> "Main Tank". */
export const tankLabel = (t: Tank) => t.name.replace(/^\d+\.\s*/, '').split(' Fuel')[0]!.trim()

export interface Point { t: number; km: number; cum: number; l: number | null; kmh: number; lat: number | null; lng: number | null }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null)

/** The day's readings: odometer and (when there are tanks) litres, the dropouts and faults left out. */
export function pointsOf(msgs: WialonMsg[], tanks: Tank[]): Point[] {
  const sorted = [...msgs].filter(m => typeof m.t === 'number').sort((a, b) => a.t - b.t)
  const odoKey = sorted.some(m => num(m.p?.['io_87']) != null) ? 'io_87' : 'io_16'
  const drop = new Set<number>()
  for (const tk of tanks) {
    const vals = sorted.map(m => num(m.p?.[tk.param]))
    vals.forEach((v, i) => {
      if (v === 0 && i > 0 && i < vals.length - 1 && (vals[i - 1] ?? 0) > 50 && (vals[i + 1] ?? 0) > 50) drop.add(i)
    })
  }
  const pts: Point[] = []
  sorted.forEach((m, i) => {
    if (drop.has(i)) return
    const odo = num(m.p?.[odoKey])
    if (odo == null) return
    let l: number | null = null
    if (tanks.length) {
      const each = tanks.map(tk => { const raw = num(m.p?.[tk.param]); return raw == null ? null : tk.litres(raw) })
      if (each.some(x => x == null)) return
      l = (each as number[]).reduce((a, b) => a + b, 0)
    }
    pts.push({ t: m.t, km: odo / 1000, cum: 0, l, kmh: m.pos?.s ?? 0, lat: m.pos?.y ?? null, lng: m.pos?.x ?? null })
  })
  let cum = 0
  pts.forEach((p, i) => { if (i) cum += Math.max(0, p.km - pts[i - 1]!.km); p.cum = cum })
  return pts
}

export interface Section {
  points: Point[]
  start: Point
  end: Point
  km: number
  /** Litres that left the tank; negative when the level rose; null with no probe. */
  used: number | null
  minutes: number
  stillMinutes: number
  maxKmh: number
}

export interface Stretch { from: Point; to: Point }

export interface TripDay {
  points: Point[]
  /** Null: the unit did not move. */
  work: Point[] | null
  before: Stretch | null
  after: Stretch | null
  sections: Section[]
  km: number
  used: number | null
}

/** One day's readings as the report's day: working day, parked stretches, sections. */
export function tripDay(points: Point[]): TripDay {
  const firstMove = points.findIndex((p, i) => i > 0 && p.cum > 0)
  if (firstMove < 0) return { points, work: null, before: null, after: null, sections: [], km: 0, used: null }
  let lastMove = points.length - 1
  while (lastMove > 0 && points[lastMove]!.cum === points[lastMove - 1]!.cum) lastMove -= 1
  const startIdx = Math.max(0, firstMove - 1)
  const work = points.slice(startIdx, lastMove + 1)
  const base = work[0]!.cum
  const groups: Array<{ idx: number; points: Point[] }> = []
  for (const p of work) {
    const idx = Math.floor((p.cum - base) / SECTION_KM)
    const cur = groups[groups.length - 1]
    if (!cur || cur.idx !== idx) {
      // The crossing reading closes the section it ends and opens the next.
      if (cur) cur.points.push(p)
      groups.push({ idx, points: [p] })
    } else cur.points.push(p)
  }
  // A day that ends exactly on a 20 km line leaves its last reading alone in a section of 0 km.
  if (groups.length > 1 && groups[groups.length - 1]!.points.length === 1) groups.pop()
  const sections = groups.map(({ points: P }): Section => {
    const a = P[0]!, b = P[P.length - 1]!
    let still = 0
    for (let i = 1; i < P.length; i++) if (P[i]!.kmh <= STILL_KMH) still += (P[i]!.t - P[i - 1]!.t) / 60
    return {
      points: P, start: a, end: b, km: b.cum - a.cum,
      used: a.l == null || b.l == null ? null : a.l - b.l,
      minutes: (b.t - a.t) / 60, stillMinutes: still, maxKmh: Math.max(...P.map(p => p.kmh)),
    }
  })
  const first = work[0]!, last = work[work.length - 1]!
  return {
    points, work,
    before: { from: points[0]!, to: points[startIdx]! },
    after: { from: points[lastMove]!, to: points[points.length - 1]! },
    sections,
    km: last.cum - first.cum,
    used: first.l == null || last.l == null ? null : first.l - last.l,
  }
}

/** km per litre, or null when no fuel left the tank (or there is no probe). */
export const kmPerL = (km: number, used: number | null) => (used != null && used > 0 ? km / used : null)
/** Litres per 100 km, or null. */
export const lPer100 = (km: number, used: number | null) => (used != null && used > 0 && km > 0 ? used / km * 100 : null)

/** A section's km/L against the day's, in percent; null when either has none. */
export function againstDay(s: Section, dayRate: number | null): number | null {
  const r = kmPerL(s.km, s.used)
  return r == null || !dayRate ? null : (r / dayRate - 1) * 100
}

/** "Heavier than the day's average of 1.94 km/L (-41%)", or the level-rose and no-burn wording. */
export function againstWords(s: Section, dayRate: number | null): string {
  if (s.used == null) return ''
  const p = againstDay(s, dayRate)
  if (p == null) {
    if (s.used < 0) return `The tank read ${f1(-s.used)} L higher at the end of this section than at the start`
    if (s.used === 0) return 'No fuel left the tank over this section by the probe'
    return ''
  }
  const word = p < HEAVY_PCT ? 'Heavier than' : p > LIGHT_PCT ? 'Lighter than' : 'In line with'
  const whole = Math.round(p)
  return `${word} the day’s average of ${dayRate!.toFixed(2)} km/L (${whole === 0 ? 0 : whole}%)`
}

export const isHeavy = (s: Section, dayRate: number | null) => { const p = againstDay(s, dayRate); return p != null && p < HEAVY_PCT }

/** "Heaviest: section 18 at 1.14 km/L, …. Lightest: …." — 3 each from 6 rated sections up, else 1; none under 2. */
export function rankWords(sections: Section[]): string {
  const rated = sections.map((s, i) => ({ i: i + 1, r: kmPerL(s.km, s.used) })).filter((x): x is { i: number; r: number } => x.r != null)
  if (rated.length < 2) return ''
  const k = rated.length >= 6 ? 3 : 1
  const asc = [...rated].sort((a, b) => a.r - b.r)
  const list = (xs: typeof rated) => xs.map(x => `section ${x.i} at ${x.r.toFixed(2)} km/L`).join(', ')
  return ` Heaviest: ${list(asc.slice(0, k))}. Lightest: ${list([...asc].reverse().slice(0, k))}.`
}

/** 1,234.5 */
export const f1 = (v: number) => v.toLocaleString('en-GB', { minimumFractionDigits: 1, maximumFractionDigits: 1 })

/** "36 min", "3 h 41 min". */
export function durationWords(minutes: number): string {
  const m = Math.round(minutes)
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`
}

// ── events that burn fuel (operator, 25 Dec 2026) ───────────────────────────
// Harsh acceleration, harsh braking and overspeeding, on the cover as the day's
// totals and in each section that had any: "incidents that could result in high
// fuel consumption". Read from our own records, the ones the Trip report, the
// Speed report and the driver scores read; times in seconds like the readings.

/** A harsh acceleration or braking the tracker reported. */
export interface HarshEvent { t: number; kind: 'accel' | 'brake'; kmh: number | null }
/** An overspeeding case: first to last over-limit fix. */
export interface SpeedingEvent { t: number; endT: number; sec: number; peakKmh: number; limitKmh: number }
export interface DayEvents { harsh: HarshEvent[]; speeding: SpeedingEvent[] }

/**
 * The section an event at `t` falls in, or -1 outside the working day (parked
 * before or after; still in the day's totals). Sections join, so a time on a
 * boundary belongs to the section it opens; the last section keeps its end. An
 * overspeeding case counts where it began.
 */
export function sectionAt(sections: Section[], t: number): number {
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!
    if (t >= s.start.t && (t < s.end.t || (i === sections.length - 1 && t <= s.end.t))) return i
  }
  return -1
}

/** The day's events, section by section. */
export function eventsBySection(sections: Section[], ev: DayEvents): DayEvents[] {
  const out: DayEvents[] = sections.map(() => ({ harsh: [], speeding: [] }))
  for (const h of ev.harsh) { const i = sectionAt(sections, h.t); if (i >= 0) out[i]!.harsh.push(h) }
  for (const s of ev.speeding) { const i = sectionAt(sections, s.t); if (i >= 0) out[i]!.speeding.push(s) }
  return out
}

/** "40 s" under a minute, else as durationWords. */
export const secondsWords = (sec: number) => (sec < 60 ? `${Math.round(sec)} s` : durationWords(sec / 60))

/** "2 · 6 min in all · highest 94 km/h (limit 80 km/h)", or "None". */
export function speedingSummary(list: SpeedingEvent[]): string {
  if (!list.length) return 'None'
  const total = list.reduce((a, s) => a + s.sec, 0)
  const top = list.reduce((a, b) => (b.peakKmh > a.peakKmh ? b : a))
  return `${list.length} · ${secondsWords(total)} in all · highest ${Math.round(top.peakKmh)} km/h (limit ${Math.round(top.limitKmh)} km/h)`
}

/** A count, or "None". */
export const countWords = (n: number) => (n ? String(n) : 'None')

/** A place label shortened for the tables: no road in front, no country behind. */
export function shortPlace(full: string | null): string | null {
  if (!full) return full
  let parts = full.split(', ')
  if (parts.length > 1 && /^(Kenya|Tanzania|Uganda|Rwanda|Burundi|South Sudan|Ethiopia|Zambia|Malawi|Mozambique|DR Congo|Democratic Republic of the Congo)$/i.test(parts[parts.length - 1]!)) {
    parts = parts.slice(0, -1)
  } else if (parts.length === 3) parts = parts.slice(1)   // "Road, Place, County"
  return parts.join(', ')
}

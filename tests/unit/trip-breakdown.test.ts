/**
 * The Trip breakdown (operator, 24 Dec 2026): the hand-made "fuel by 20 km
 * section" reports' rules, and the PDF itself read back.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import zlib from 'node:zlib'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/modules/repairs/workshop-presence.js', async (orig) => ({
  ...(await orig<typeof import('../../src/modules/repairs/workshop-presence.js')>()),
  workshopSpans: vi.fn(async () => new Map()),
}))

import { prismaMock } from '../helpers/prisma.mock.js'
import { workshopSpans } from '../../src/modules/repairs/workshop-presence.js'
import {
  pointsOf, tanksOf, tripDay, againstWords, rankWords, shortPlace, kmPerL, durationWords, isHeavy,
  sectionAt, eventsBySection, speedingSummary, secondsWords, paramsSent,
  type DayEvents, type WialonMsg, type WialonSensor,
} from '../../src/modules/reports/trip-breakdown.js'
import { MAX_LISTED, renderTripBreakdownPdf, tripBreakdownFileName } from '../../src/modules/reports/trip-breakdown.pdf.js'
import { daysBetween, eventsIn, namedPoints, pickUnit, readEvents, type TripBreakdown } from '../../src/modules/reports/trip-breakdown.service.js'
import { tripBreakdownQuerySchema } from '../../src/modules/reports/report.schema.js'

// A straight-line table: raw 0..4000 is 0..400 L.
const LINE = [{ x: 0, a: 0.1, b: 0 }, { x: 4000, a: 0, b: 400 }]
const ONE: WialonSensor[] = [{ n: '2.Main Tank Fuel Level Qty (400L)', t: 'fuel level', p: 'io_270', tbl: LINE }]
const TWO: WialonSensor[] = [
  { n: '2.Main Tank Fuel Level Qty (392L)', t: 'custom', p: 'io_270', tbl: LINE },
  { n: '25.Reserve Tank Fuel Level Qty (230L)', t: 'custom', p: 'io_273', tbl: [{ x: 0, a: 0.05, b: 0 }, { x: 4600, a: 0, b: 230 }] },
  { n: '29.Virtual Tank', t: 'fuel level', p: '([2.Main Tank Fuel Level Qty (392L)]+[25.Reserve Tank Fuel Level Qty (230L)])', tbl: [] },
]
const T0 = Date.parse('2026-12-23T21:00:00Z') / 1000   // 00:00 Nairobi, 24 Dec

/** Parked an hour, then `km` at 60 km/h burning `lPerKm`, then parked an hour. One reading a minute. */
function day(km: number, lPerKm: number, startRaw = 3000, extra: (m: WialonMsg, i: number) => void = () => {}): WialonMsg[] {
  const out: WialonMsg[] = []
  let t = T0, odo = 500_000_000, raw = startRaw, i = 0
  const push = (s: number) => { const m: WialonMsg = { t, pos: { x: 39.6 + odo * 1e-9, y: -4 + odo * 1e-9, s }, p: { io_16: odo, io_270: Math.round(raw) } }; extra(m, i++); out.push(m) }
  for (let k = 0; k < 60; k++) { push(0); t += 60 }
  for (let d = 0; d < km; d++) { odo += 1000; raw -= lPerKm * 10; push(60); t += 60 }
  for (let k = 0; k < 60; k++) { push(0); t += 60 }
  return out
}

describe('Trip breakdown: litres', () => {
  it('reads one tank through its own table, a raw value past the table being a fault', () => {
    const [tk] = tanksOf(ONE)
    expect(tk!.litres(2500)).toBe(250)
    expect(tk!.litres(4001)).toBeNull()
    expect(tk!.capacity).toBe(400)
  })
  it('reads a two-tank unit tank by tank and adds them, capacity from the sensor name', () => {
    const tanks = tanksOf(TWO)
    expect(tanks.map(t => t.param)).toEqual(['io_270', 'io_273'])
    expect(tanks.map(t => t.capacity)).toEqual([392, 230])
    const [p] = pointsOf([{ t: 1, pos: { s: 0 }, p: { io_16: 1000, io_270: 1000, io_273: 2000 } }], tanks)
    expect(p!.l).toBe(100 + 100)
  })
  it('a move from reserve to main costs nothing', () => {
    const tanks = tanksOf(TWO)
    const pts = pointsOf([
      { t: 1, pos: { s: 0 }, p: { io_16: 1000, io_270: 1000, io_273: 2000 } },
      { t: 2, pos: { s: 0 }, p: { io_16: 1000, io_270: 1500, io_273: 1000 } },
    ], tanks)
    expect(pts[0]!.l).toBe(pts[1]!.l)
  })
  it('drops a lone raw 0 between real readings (a probe dropout)', () => {
    const msgs = day(30, 0.5, 3000, (m, i) => { if (i === 70) m.p!['io_270'] = 0 })
    const pts = pointsOf(msgs, tanksOf(ONE))
    expect(pts).toHaveLength(msgs.length - 1)
    expect(Math.min(...pts.map(p => p.l!))).toBeGreaterThan(200)
  })
  it('has no tanks for a unit with no calibrated probe, and still measures distance', () => {
    const tanks = tanksOf([{ n: 'Fuel', t: 'fuel level', p: 'io_270', tbl: [] }])
    expect(tanks).toEqual([])
    const t = tripDay(pointsOf(day(45, 0.5), tanks))
    expect(t.km).toBe(45)
    expect(t.used).toBeNull()
    expect(t.sections.map(s => s.km)).toEqual([20, 20, 5])
  })
})

describe('Trip breakdown: the day', () => {
  it('cuts the working day into 20 km sections that join, with the parked hour either side apart', () => {
    const t = tripDay(pointsOf(day(45, 0.5), tanksOf(ONE)))
    expect(t.sections.map(s => s.km)).toEqual([20, 20, 5])
    expect(t.sections[0]!.end).toBe(t.sections[1]!.start)   // the crossing reading closes one and opens the next
    expect(t.km).toBe(45)
    expect(t.used).toBeCloseTo(22.5, 6)
    expect(t.before!.to.t - t.before!.from.t).toBe(59 * 60)
    expect(t.sections.map(s => s.used!.toFixed(1))).toEqual(['10.0', '10.0', '2.5'])
  })
  it('a day ending exactly on a 20 km line has no empty last section', () => {
    const t = tripDay(pointsOf(day(40, 0.5), tanksOf(ONE)))
    expect(t.sections.map(s => s.km)).toEqual([20, 20])
  })
  it('never counts an odometer that goes backwards', () => {
    const msgs = day(10, 0.5)
    msgs[msgs.length - 1]!.p!['io_16'] = 400_000_000
    expect(tripDay(pointsOf(msgs, tanksOf(ONE))).km).toBe(10)
  })
  it('a unit that never moved has no working day', () => {
    const msgs = day(0, 0)
    const t = tripDay(pointsOf(msgs, tanksOf(ONE)))
    expect(t.work).toBeNull()
    expect(t.sections).toEqual([])
  })
  it('words each section against the day as the hand-made reports do', () => {
    const t = tripDay(pointsOf(day(45, 0.5), tanksOf(ONE)))
    const rate = kmPerL(t.km, t.used)
    expect(againstWords(t.sections[0]!, rate)).toBe('In line with the day’s average of 2.00 km/L (0%)')
    const heavy = { ...t.sections[0]!, used: 15 }
    expect(againstWords(heavy, rate)).toBe('Heavier than the day’s average of 2.00 km/L (-33%)')
    expect(isHeavy(heavy, rate)).toBe(true)
    expect(againstWords({ ...heavy, used: 5 }, rate)).toBe('Lighter than the day’s average of 2.00 km/L (100%)')
    expect(againstWords({ ...heavy, used: -2.1 }, rate)).toBe('The tank read 2.1 L higher at the end of this section than at the start')
    expect(againstWords({ ...heavy, used: 0 }, rate)).toBe('No fuel left the tank over this section by the probe')
  })
  it('names 3 heaviest and lightest from 6 rated sections, else 1, none under 2', () => {
    const s = (km: number, used: number) => ({ km, used } as never)
    expect(rankWords([s(20, 10), s(20, 5)])).toBe(' Heaviest: section 1 at 2.00 km/L. Lightest: section 2 at 4.00 km/L.')
    expect(rankWords([s(20, 10)])).toBe('')
    expect(rankWords([1, 2, 3, 4, 5, 6].map(n => s(20, n)))).toContain('Heaviest: section 6 at 3.33 km/L, section 5 at 4.00 km/L, section 4 at 5.00 km/L.')
  })
  it('shortens a place: no road in front, no country behind', () => {
    expect(shortPlace('Mombasa Road, Maji ya Chumvi, Kinango')).toBe('Maji ya Chumvi, Kinango')
    expect(shortPlace('Mazeras, Rabai, Kenya')).toBe('Mazeras, Rabai')
    expect(shortPlace('Viwandani ward, Nairobi')).toBe('Viwandani ward, Nairobi')
    expect(shortPlace(null)).toBeNull()
  })
  it('writes durations as the reports do', () => {
    expect(durationWords(36.4)).toBe('36 min')
    expect(durationWords(221)).toBe('3 h 41 min')
  })
})

describe('Trip breakdown: the request', () => {
  const q = (from: string, to: string) => tripBreakdownQuerySchema.safeParse({ vehicleId: 'v1', from, to })
  it('takes a day, or up to 7, and refuses 8 or a backwards range', () => {
    expect(q('2026-12-24', '2026-12-24').success).toBe(true)
    expect(q('2026-12-18', '2026-12-24').success).toBe(true)
    expect(q('2026-12-17', '2026-12-24').success).toBe(false)
    expect(q('2026-12-24', '2026-12-23').success).toBe(false)
    expect(q('2026-02-30', '2026-03-01').success).toBe(false)
  })
  it('lists the days of a range', () => {
    expect(daysBetween('2026-12-30', '2027-01-02')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'])
  })
  it('names the file by unit and day or range', () => {
    expect(tripBreakdownFileName('KCN 913F', '2026-12-24', '2026-12-24')).toBe('Trip-breakdown-KCN-913F-24-Dec-2026.pdf')
    expect(tripBreakdownFileName('KCN 913F', '2026-12-20', '2026-12-24')).toBe('Trip-breakdown-KCN-913F-20-Dec-2026-to-24-Dec-2026.pdf')
  })
})

describe('Trip breakdown: which Wialon unit', () => {
  const client = (units: Array<{ id: number; nm: string; sens: Record<string, WialonSensor> }>) => ({
    call: vi.fn(async (_svc: string, params: { spec: { propName: string; propValueMask: string } }) => {
      const { propName, propValueMask } = params.spec
      if (propName === 'sys_id') return { items: units.filter(u => String(u.id) === propValueMask) }
      const re = new RegExp(`^${propValueMask.replace(/\*/g, '.*')}$`)
      return { items: units.filter(u => re.test(u.nm)) }
    }),
  }) as never
  const probe = { 1: ONE[0]! }
  it('reads the linked unit when it carries the probe', async () => {
    const r = await pickUnit(client([{ id: 1, nm: 'CPO - Menengai - KCN 913F', sens: probe }]), 1, 'KCN 913F')
    expect(r.unit.id).toBe(1)
    expect(r.tanks).toHaveLength(1)
  })
  it('reads a same-plate unit that carries the probes when the linked one has none (KCC 386Z)', async () => {
    const r = await pickUnit(client([
      { id: 26111152, nm: 'CPO - Menengai - KCC 386Z - FMB140', sens: {} },
      { id: 27192061, nm: 'CPO - Menengai - KCC 386Z', sens: probe },
    ]), 26111152, 'KCC 386Z')
    expect(r.unit.id).toBe(27192061)
  })
  it('keeps the linked unit, with no litres, when no unit has a probe', async () => {
    const r = await pickUnit(client([{ id: 5, nm: 'KDA 001A', sens: {} }]), 5, 'KDA 001A')
    expect(r.unit.id).toBe(5)
    expect(r.tanks).toEqual([])
  })
})

// ── the PDF, read back ───────────────────────────────────────────────────────
const pages = (buf: Buffer) => (buf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length
/** The words drawn: each content stream inflated, its <hex> strings decoded. */
function words(buf: Buffer): string {
  const s = buf.toString('latin1')
  let out = ''
  for (const m of s.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let body: string
    try { body = zlib.inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1') } catch { continue }
    for (const t of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      out += [...t[1]!.matchAll(/<([0-9a-fA-F]+)>/g)].map(h => Buffer.from(h[1]!, 'hex').toString('latin1')).join('') + ' '
    }
    out += '\n'
  }
  return out
}

const NONE: DayEvents = { harsh: [], speeding: [] }

function report(msgs: WialonMsg[][], sensors: WialonSensor[], o: Partial<TripBreakdown> = {}, events: DayEvents[] = []): TripBreakdown {
  const tanks = tanksOf(sensors)
  const days = msgs.map((m, i) => {
    const d = new Date((T0 + i * 86400) * 1000 + 3 * 3600_000).toISOString().slice(0, 10)
    return { day: d, from: (T0 + i * 86400) * 1000, to: (T0 + (i + 1) * 86400) * 1000, running: false, trip: tripDay(pointsOf(m, tanks)), events: events[i] ?? NONE }
  })
  const places: Record<number, string | null> = {}
  for (const p of namedPoints(days)) places[p.t] = 'Mombasa Road, Mazeras, Rabai'
  return { plate: 'KCN 913F', type: 'CPO', orgName: 'Menengai Oil Refineries Ltd', tanks: tanks.map(t => ({ label: 'Main Tank', capacity: t.capacity })), days, places, generatedAt: 0, ...o }
}

describe('Trip breakdown: the PDF', () => {
  it('draws a cover and a page a section, with the day’s figures in the hand-made reports’ words', async () => {
    const buf = await renderTripBreakdownPdf(report([day(45, 0.5)], ONE))
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(pages(buf)).toBe(1 + 3)
    const w = words(buf)
    expect(w).toContain('Trip breakdown')
    expect(w).toContain('45.0 km')
    expect(w).toContain('22.5 L')
    expect(w).toContain('2.00 km/L')
    expect(w).toContain('Section 1 of 3')
    expect(w).toContain('Whole day')
    expect(w).toContain('prepared for Menengai Oil Refineries Ltd')
    expect(w).toContain('Mazeras, Rabai')
  })
  it('carries a long day’s table onto a continued page instead of cutting it', async () => {
    const buf = await renderTripBreakdownPdf(report([day(700, 0.3)], ONE))
    const w = words(buf)
    expect(w).toContain('The sections at a glance (continued)')
    expect(w).toContain('Continued on the next page.')
    expect(pages(buf)).toBe(2 + 35)
  })
  it('puts one report a day in a range, and a short page for a day the unit did not move', async () => {
    const buf = await renderTripBreakdownPdf(report([day(45, 0.5), day(0, 0)], ONE))
    expect(pages(buf)).toBe(4 + 1)
    expect(words(buf)).toContain('KCN 913F did not move on 25 December 2026.')
  })
  it('says two tanks are read together', async () => {
    const msgs = day(25, 0.5).map(m => ({ ...m, p: { ...m.p, io_273: 2000 } }))
    const w = words(await renderTripBreakdownPdf(report([msgs], TWO, { tanks: [{ label: 'Main Tank', capacity: 392 }, { label: 'Reserve Tank', capacity: 230 }] })))
    expect(w).toContain('2 tanks read together: Main Tank 392 L, Reserve Tank 230 L.')
  })
  it('a unit with no probe gets distance and time only', async () => {
    const buf = await renderTripBreakdownPdf(report([day(45, 0.5)], []))
    const w = words(buf)
    expect(w).toContain('This unit has no fuel probe, so this report shows distance and time only.')
    expect(w).not.toContain('Fuel used')
    expect(w).not.toContain('Litres in tank')
    expect(pages(buf)).toBe(1 + 3)
  })
  it('marks a day still running', async () => {
    const r = report([day(25, 0.5)], ONE)
    r.days[0]!.running = true
    r.days[0]!.to = (T0 + 17 * 3600 + 20 * 60) * 1000
    const w = words(await renderTripBreakdownPdf(r))
    expect(w).toContain('to 17:20, day still running')
    expect(w).toContain('Standing since')
  })
})

// ── harsh driving and overspeeding (operator, 25 Dec 2026) ───────────────────
// day(45, …): working day from T0+3540; sections end at T0+4740, T0+5940, T0+6240.
const EV: DayEvents = {
  harsh: [
    { t: T0 + 100, kind: 'accel', kmh: null },        // parked before the run: the day's, no section's
    { t: T0 + 3600, kind: 'accel', kmh: 38 },          // section 1
    { t: T0 + 4740, kind: 'brake', kmh: 52 },          // on the line: opens section 2
  ],
  speeding: [
    { t: T0 + 3700, endT: T0 + 3820, sec: 120, peakKmh: 85, limitKmh: 80 },   // section 1
    { t: T0 + 6000, endT: T0 + 6240, sec: 240, peakKmh: 94.4, limitKmh: 80 }, // section 3
  ],
}

describe('Trip breakdown: harsh driving and overspeeding', () => {
  const t = tripDay(pointsOf(day(45, 0.5), tanksOf(ONE)))
  it('places an event in the section its time falls in; a boundary opens the next; outside the run is none', () => {
    expect(sectionAt(t.sections, T0 + 3540)).toBe(0)
    expect(sectionAt(t.sections, T0 + 4739)).toBe(0)
    expect(sectionAt(t.sections, T0 + 4740)).toBe(1)
    expect(sectionAt(t.sections, T0 + 6240)).toBe(2)   // the last section keeps its end
    expect(sectionAt(t.sections, T0 + 6300)).toBe(-1)
    expect(sectionAt(t.sections, T0 + 100)).toBe(-1)
  })
  it('shares the day’s events out by section', () => {
    const by = eventsBySection(t.sections, EV)
    expect(by.map(e => e.harsh.length)).toEqual([1, 1, 0])
    expect(by.map(e => e.speeding.length)).toEqual([1, 0, 1])
  })
  it('words the overspeeding summary', () => {
    expect(speedingSummary(EV.speeding)).toBe('2 · 6 min in all · highest 94 km/h (limit 80 km/h)')
    expect(speedingSummary([])).toBe('None')
    expect(secondsWords(40)).toBe('40 s')
    expect(secondsWords(240)).toBe('4 min')
  })
  it('a range’s events are shared out to each day', () => {
    const two = { harsh: [{ t: T0 + 10, kind: 'accel' as const, kmh: null }, { t: T0 + 86400 + 10, kind: 'brake' as const, kmh: null }], speeding: [] }
    expect(eventsIn(two, T0 * 1000, (T0 + 86400) * 1000).harsh.map(h => h.kind)).toEqual(['accel'])
    expect(eventsIn(two, (T0 + 86400) * 1000, (T0 + 2 * 86400) * 1000).harsh.map(h => h.kind)).toEqual(['brake'])
  })
})

describe('Trip breakdown: reading the events', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p = prismaMock as any
  beforeEach(() => { vi.mocked(workshopSpans).mockResolvedValue(new Map()) })
  it('reads harsh acceleration and braking with the tracker’s speed, and overspeeding cases', async () => {
    p.providerAlert.findMany.mockResolvedValue([
      { type: 'HARSH_ACCELERATION', createdAt: new Date((T0 + 3600) * 1000), raw: { speedKmh: 38.4 } },
      { type: 'HARSH_BRAKING', createdAt: new Date((T0 + 4740) * 1000), raw: { speedKmh: 0 } },
    ])
    p.speedingIncident.findMany.mockResolvedValue([
      { startedAt: new Date((T0 + 3700) * 1000), endedAt: new Date((T0 + 3820) * 1000), durationSec: 120, peakKmh: 85, limitKmh: 80 },
    ])
    const ev = await readEvents('v1', T0 * 1000, (T0 + 86400) * 1000)
    expect(ev.harsh).toEqual([{ t: T0 + 3600, kind: 'accel', kmh: 38.4 }, { t: T0 + 4740, kind: 'brake', kmh: null }])
    expect(ev.speeding).toEqual([{ t: T0 + 3700, endT: T0 + 3820, sec: 120, peakKmh: 85, limitKmh: 80 }])
    expect(p.providerAlert.findMany.mock.calls[0][0].where).toMatchObject({ vehicleId: 'v1', type: { in: ['HARSH_ACCELERATION', 'HARSH_BRAKING'] } })
  })
  it('leaves out a harsh acceleration in the workshop, keeps the braking', async () => {
    p.providerAlert.findMany.mockResolvedValue([
      { type: 'HARSH_ACCELERATION', createdAt: new Date((T0 + 3600) * 1000), raw: null },
      { type: 'HARSH_BRAKING', createdAt: new Date((T0 + 3660) * 1000), raw: null },
    ])
    p.speedingIncident.findMany.mockResolvedValue([])
    vi.mocked(workshopSpans).mockResolvedValue(new Map([['v1', [{ from: T0 * 1000, to: (T0 + 7200) * 1000 }]]]) as never)
    const ev = await readEvents('v1', T0 * 1000, (T0 + 86400) * 1000)
    expect(ev.harsh.map(h => h.kind)).toEqual(['brake'])
  })
})

describe('Trip breakdown: the PDF with events', () => {
  it('puts the day’s totals on the cover, a count a section in its table, and each event on its page', async () => {
    const buf = await renderTripBreakdownPdf(report([day(45, 0.5)], ONE, {}, [EV]))
    expect(pages(buf)).toBe(1 + 3)
    const w = words(buf)
    expect(w).toContain('Harsh acceleration')
    expect(w).toContain('Harsh braking')
    expect(w).toContain('2 · 6 min in all · highest 94 km/h (limit 80 km/h)')
    expect(w).toContain('HARSH')
    expect(w).toMatch(/OVER-\s*\n?\s*SPEED/)
    expect(w).toContain('EVENTS IN THIS SECTION')
    expect(w).toContain('38 km/h')
    expect(w).toContain('2 min · peak 85 km/h, limit 80 km/h')
    expect(w).toContain('4 min · peak 94 km/h, limit 80 km/h')
    expect((w.match(/EVENTS IN THIS SECTION/g) ?? []).length).toBe(3)
  })
  it('says None on a day with no events, and lists none', async () => {
    const w = words(await renderTripBreakdownPdf(report([day(45, 0.5)], ONE)))
    expect(w).toContain('None')
    expect(w).not.toContain('EVENTS IN THIS SECTION')
  })
  it('a section crowded with events still fits its page, the rest counted', async () => {
    const harsh = Array.from({ length: 25 }, (_, k) => ({ t: T0 + 3600 + k * 10, kind: 'brake' as const, kmh: 40 }))
    for (const probe of [ONE, []]) {
      const buf = await renderTripBreakdownPdf(report([day(45, 0.5)], probe, {}, [{ harsh, speeding: [] }]))
      expect(pages(buf)).toBe(1 + 3)
      expect(words(buf)).toContain(`And ${25 - MAX_LISTED} more in this section.`)
    }
  })
  it('a long day with events still carries its table on, no page lost', async () => {
    const harsh = Array.from({ length: 35 }, (_, k) => ({ t: T0 + 3600 + k * 1200, kind: 'accel' as const, kmh: 40 }))
    const buf = await renderTripBreakdownPdf(report([day(700, 0.3)], ONE, {}, [{ harsh, speeding: [] }]))
    expect(pages(buf)).toBe(2 + 35)
  })
})

// ── the summary, and a table that never splits a word (operator, 25 Dec 2026) ─
describe('Trip breakdown: summary without the section pages', () => {
  const q = (o: Record<string, string>) => tripBreakdownQuerySchema.parse({ vehicleId: 'v1', from: '2026-12-24', to: '2026-12-24', ...o })
  it('asks for the full report unless sections=false', () => {
    expect(q({}).sections).toBe(true)
    expect(q({ sections: 'true' }).sections).toBe(true)
    expect(q({ sections: 'false' }).sections).toBe(false)
    expect(tripBreakdownQuerySchema.safeParse({ vehicleId: 'v1', from: '2026-12-24', to: '2026-12-24', sections: 'no' }).success).toBe(false)
  })
  it('names the summary as such', () => {
    expect(tripBreakdownFileName('KCN 913F', '2026-12-25', '2026-12-25', true)).toBe('Trip-breakdown-KCN-913F-25-Dec-2026-summary.pdf')
    expect(tripBreakdownFileName('KCN 913F', '2026-12-20', '2026-12-24', true)).toBe('Trip-breakdown-KCN-913F-20-Dec-2026-to-24-Dec-2026-summary.pdf')
  })
  it('ends each day after its table: cover pages only, events and table kept', async () => {
    const full = await renderTripBreakdownPdf(report([day(45, 0.5)], ONE, {}, [EV]))
    const sum = await renderTripBreakdownPdf(report([day(45, 0.5)], ONE, {}, [EV]), { sections: false })
    expect(pages(full)).toBe(1 + 3)
    expect(pages(sum)).toBe(1)
    const w = words(sum)
    expect(w).toContain('2 · 6 min in all · highest 94 km/h (limit 80 km/h)')
    expect(w).toContain('Whole day')
    expect(w).not.toContain('EVENTS IN THIS SECTION')
  })
  it('a long day’s summary keeps its continued table, a range keeps every day', async () => {
    expect(pages(await renderTripBreakdownPdf(report([day(700, 0.3)], ONE), { sections: false }))).toBe(2)
    expect(pages(await renderTripBreakdownPdf(report([day(45, 0.5), day(45, 0.5)], ONE), { sections: false }))).toBe(2)
  })
})

describe('Trip breakdown: the sections table splits no word or figure', () => {
  for (const [name, probe] of [['with a probe', ONE], ['without', []]] as Array<[string, WialonSensor[]]>) {
    it(`headers and two-digit section numbers stay whole, ${name}`, async () => {
      const tokens = words(await renderTripBreakdownPdf(report([day(700, 0.3)], probe), { sections: false })).split(/\s+/)
      for (const h of probe.length ? ['LITRES', 'KM/L', 'HARSH', 'L/100', 'FROM', 'TO', 'STILL'] : ['STILL', 'TOP', 'KM/H', 'HARSH']) expect(tokens).toContain(h)
      for (const broken of ['LITRE', 'FRO', 'STIL', 'HARS']) expect(tokens).not.toContain(broken)
      for (let i = 10; i <= 35; i++) expect(tokens).toContain(String(i))
    })
  }
})

// ── a probe the tracker never sends (KCF 185A, 25 Dec 2026) ──────────────────
// Wialon lists a 400 L sensor on io_89 ahead of the 600 L main tank on io_270;
// the tracker sends only io_270, and every reading used to be dropped ("did not move").
describe('Trip breakdown: a fuel sensor the tracker never sends', () => {
  const KCF: WialonSensor[] = [
    { n: 'Fuel Level Qty (400L Tank)', t: 'fuel level', p: 'io_89', tbl: [{ x: 0, a: 0.1, b: 0 }, { x: 4000, a: 0, b: 400 }] },
    { n: 'Main Tank Fuel (600 QTy)', t: 'fuel level', p: 'io_270', tbl: LINE },
  ]
  const msgs = day(45, 0.5)
  it('passes over the probe never sent and reads the one that is', () => {
    expect(tanksOf(KCF).map(t => t.param)).toEqual(['io_89'])                     // as before: the first calibrated
    expect(tanksOf(KCF, paramsSent(msgs)).map(t => t.param)).toEqual(['io_270'])
  })
  it('so the day has its readings, its sections and its litres', () => {
    const t = tripDay(pointsOf(msgs, tanksOf(KCF, paramsSent(msgs))))
    expect(t.points).toHaveLength(msgs.length)
    expect(t.work).not.toBeNull()
    expect(t.km).toBeCloseTo(45, 5)
    expect(t.used).toBeCloseTo(22.5, 5)
    expect(tripDay(pointsOf(msgs, tanksOf(KCF))).work).toBeNull()                // the fault, kept for the record
  })
  it('a unit sending no probe at all gets the distance-only report; no readings at all, the probes as set', () => {
    const noFuel = msgs.map(m => ({ ...m, p: { io_16: m.p!['io_16'] } }))
    expect(tanksOf(KCF, paramsSent(noFuel))).toEqual([])
    expect(tripDay(pointsOf(noFuel, [])).km).toBeCloseTo(45, 5)
    expect(tanksOf(KCF, paramsSent([])).map(t => t.param)).toEqual(['io_89'])
  })
  it('a two-tank sum is kept when both tanks are sent, and the single units unchanged', () => {
    const both = day(45, 0.5, 3000, m => { m.p!['io_273'] = 2000 })
    expect(tanksOf(TWO, paramsSent(both)).map(t => t.param)).toEqual(['io_270', 'io_273'])
    expect(tanksOf(ONE, paramsSent(msgs)).map(t => t.param)).toEqual(['io_270'])
  })
  it('counts a parameter only when a reading carries a value for it', () => {
    expect([...paramsSent([{ t: 1, p: { io_16: 5, io_89: null, io_9: '' } }, { t: 2, p: null }])]).toEqual(['io_16'])
  })
})

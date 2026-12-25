/**
 * The Trip breakdown as a PDF: the hand-made "fuel by 20 km section" reports
 * (Rai/reports, 23-24 Dec 2026) drawn with pdfkit on the house letterhead.
 *
 * Per day: a cover (the day's figures, the parked stretches either side, the
 * sections at a glance, continued on as many pages as it needs), then a page
 * a section (five figures, the tank level across it, where it began and ended).
 * Harsh acceleration, harsh braking and overspeeding: the day's totals on the
 * cover, a count a section in its table, and each event on its section's page.
 * A day the unit did not move is one short page. A unit with no fuel probe
 * gets the same pages with every litre figure and the tank chart left out.
 * Helvetica's WinAnsi has no "→", so the arrows are drawn.
 */
import PDFDocument from 'pdfkit'
import { C, F, MM, PAGE_W, PAGE_H, SIDE, BODY_W, drawLetterhead } from '../../lib/pdf/letterhead.js'
import {
  SECTION_KM, STILL_KMH, againstWords, countWords, durationWords, eventsBySection, f1, isHeavy, kmPerL, lPer100, rankWords,
  secondsWords, shortPlace, speedingSummary,
  type DayEvents, type Point, type Section,
} from './trip-breakdown.js'
import type { BreakdownDay, TripBreakdown } from './trip-breakdown.service.js'

type Doc = InstanceType<typeof PDFDocument>

const HOT = '#fdf0ec'
const STILL = '#eef2f7'
const LINE = '#b91c1c'
const FOOT_Y = PAGE_H - 9 * MM
const BOTTOM = FOOT_Y - 4 * MM
const PAD = 2 * MM
const DASH = '–'

// ── words ──────────────────────────────────────────────────────────────────
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const MON3 = MONTHS.map(m => m.slice(0, 3))
const eat = (sec: number) => new Date(sec * 1000 + 3 * 3_600_000)
const hm = (sec: number) => eat(sec).toISOString().slice(11, 16)
const hms = (sec: number) => eat(sec).toISOString().slice(11, 19)
export const dayLong = (day: string) => { const [y, m, d] = day.split('-').map(Number); return `${d} ${MONTHS[m! - 1]} ${y}` }
const dayRef = (d: BreakdownDay) => dayLong(d.day) + (d.running ? ` (to ${hm(d.to / 1000)}, day still running)` : '')
const r2 = (v: number | null) => (v == null ? '' : v.toFixed(2))
const coords = (p: Point) => (p.lat == null || p.lng == null ? '' : `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`)

/** "Trip-breakdown-KCN-913F-24-Dec-2026.pdf", or "…-20-Dec-2026-to-24-Dec-2026.pdf". */
export function tripBreakdownFileName(plate: string, from: string, to: string, summary = false): string {
  const d = (day: string) => { const [y, m, dd] = day.split('-').map(Number); return `${dd}-${MON3[m! - 1]}-${y}` }
  const p = plate.trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9-]/g, '')
  return `Trip-breakdown-${p}-${d(from)}${from === to ? '' : `-to-${d(to)}`}${summary ? '-summary' : ''}.pdf`
}

// ── drawing ────────────────────────────────────────────────────────────────
interface TextOpt { font?: string; size?: number; color?: string; align?: 'left' | 'right' | 'center' }

function text(doc: Doc, s: string, x: number, y: number, width: number, o: TextOpt = {}): number {
  doc.font(o.font ?? F.reg).fontSize(o.size ?? 9).fillColor(o.color ?? C.ink)
  const h = doc.heightOfString(s || ' ', { width })
  doc.text(s, x, y, { width, align: o.align ?? 'left', lineGap: 0 })
  return h
}

function rule(doc: Doc, y: number, weight: number, color = C.ink, x1 = SIDE, x2 = SIDE + BODY_W) {
  doc.save().moveTo(x1, y).lineTo(x2, y).lineWidth(weight).strokeColor(color).stroke().restore()
}

/** A small drawn "→", centred on y. */
function arrow(doc: Doc, x: number, y: number, size: number, color: string) {
  const w = size * 0.95, hd = size * 0.32
  doc.save().lineWidth(Math.max(0.5, size * 0.07)).strokeColor(color)
    .moveTo(x, y).lineTo(x + w, y).stroke()
    .moveTo(x + w - hd, y - hd).lineTo(x + w, y).lineTo(x + w - hd, y + hd).stroke().restore()
}
const ARROW_GAP = (size: number) => size * 0.5
const arrowW = (size: number) => size * 0.95 + 2 * ARROW_GAP(size)

/** "A → B" on one line when it fits, else B (with its arrow) on the next. Returns the height. */
function pair(doc: Doc, a: string, b: string, x: number, y: number, width: number, o: TextOpt & { draw?: boolean } = {}): number {
  const size = o.size ?? 9, font = o.font ?? F.reg, color = o.color ?? C.ink
  doc.font(font).fontSize(size)
  const wa = doc.widthOfString(a), wb = doc.widthOfString(b), aw = arrowW(size)
  const lh = doc.currentLineHeight()
  if (wa + aw + wb <= width) {
    if (o.draw !== false) {
      doc.fillColor(color).text(a, x, y, { lineBreak: false })
      arrow(doc, x + wa + ARROW_GAP(size), y + lh * 0.52, size, color)
      doc.font(font).fontSize(size).fillColor(color).text(b, x + wa + aw, y, { lineBreak: false })
    }
    return lh
  }
  const ha = doc.heightOfString(a, { width })
  const hb = doc.heightOfString(b, { width: width - aw })
  if (o.draw !== false) {
    doc.fillColor(color).text(a, x, y, { width })
    arrow(doc, x + ARROW_GAP(size) * 0.2, y + ha + lh * 0.52, size, color)
    doc.font(font).fontSize(size).fillColor(color).text(b, x + aw, y + ha, { width: width - aw })
  }
  return ha + hb
}

interface GCell { text?: string; pair?: [string, string]; th?: boolean; span?: number; align?: 'left' | 'right' | 'center'; bold?: boolean; color?: string; size?: number; muted?: string }
interface GRow { cells: GCell[]; fill?: string; strong?: boolean }

/** A bordered table row by row, as the hand-made reports' `.info` and `.lst` tables. */
class Grid {
  constructor(private doc: Doc, private widths: number[], private size = 8.6, private padY = 1.2 * MM) {}

  private spanWidth(i: number, span: number) { return this.widths.slice(i, i + span).reduce((a, b) => a + b, 0) }

  private cellText(c: GCell) { return c.text ?? '' }

  height(row: GRow): number {
    let h = 0, i = 0
    for (const c of row.cells) {
      const w = this.spanWidth(i, c.span ?? 1) - 2 * PAD
      const size = c.size ?? this.size
      const font = c.th || c.bold || row.strong ? F.bold : F.reg
      this.doc.font(font).fontSize(size)
      let ch = c.pair ? pair(this.doc, c.pair[0], c.pair[1], 0, 0, w, { size, font, draw: false }) : this.doc.heightOfString(this.cellText(c) || ' ', { width: w })
      if (c.muted) { this.doc.font(F.reg).fontSize(size * 0.86); ch = Math.max(ch, this.doc.heightOfString(c.muted, { width: w })) }
      h = Math.max(h, ch)
      i += c.span ?? 1
    }
    return h + 2 * this.padY
  }

  draw(row: GRow, y: number, x0 = SIDE): number {
    const h = this.height(row)
    let x = x0, i = 0
    for (const c of row.cells) {
      const w = this.spanWidth(i, c.span ?? 1)
      const fill = c.th ? C.shade : row.fill
      if (fill) this.doc.save().rect(x, y, w, h).fill(fill).restore()
      this.doc.save().rect(x, y, w, h).lineWidth(0.5).strokeColor(C.rule).stroke().restore()
      const size = c.size ?? this.size
      const font = c.th || c.bold || row.strong ? F.bold : F.reg
      const tw = w - 2 * PAD
      if (c.pair) pair(this.doc, c.pair[0], c.pair[1], x + PAD, y + this.padY, tw, { size, font, color: c.color })
      else if (c.muted) {
        this.doc.font(font).fontSize(size)
        const tl = this.doc.widthOfString(this.cellText(c))
        this.doc.fillColor(c.color ?? C.ink).text(this.cellText(c), x + PAD, y + this.padY, { lineBreak: false })
        this.doc.font(F.reg).fontSize(size * 0.86).fillColor(C.mut).text(c.muted, x + PAD + tl + 3 * MM, y + this.padY + size * 0.1, { lineBreak: false })
      } else text(this.doc, this.cellText(c), x + PAD, y + this.padY, tw, { font, size, color: c.color, align: c.align })
      x += w
      i += c.span ?? 1
    }
    if (row.strong) rule(this.doc, y, 1, C.ink, x0, x)
    return y + h
  }
}

// ── page furniture ─────────────────────────────────────────────────────────
interface Ctx { doc: Doc; r: TripBreakdown; pageNo: number; fuel: boolean }

function footer(c: Ctx) {
  const { doc } = c
  rule(doc, FOOT_Y, 0.5, C.rule)
  text(doc, `OGC Monitoring · prepared for ${c.r.orgName}`, SIDE, FOOT_Y + 2 * MM, BODY_W * 0.75, { size: 7.4, color: C.mut })
  text(doc, `Page ${c.pageNo}`, SIDE + BODY_W * 0.75, FOOT_Y + 2 * MM, BODY_W * 0.25, { size: 7.4, color: C.mut, align: 'right' })
}

function newPage(c: Ctx) {
  if (c.pageNo > 0) c.doc.addPage({ size: 'A4', margin: 0 })
  c.pageNo += 1
}

/** The running head of every page after a day's cover. Returns where the body starts. */
function runningHead(c: Ctx, d: BreakdownDay): number {
  const { doc } = c
  const y = 10 * MM
  text(doc, `Trip breakdown — ${c.r.plate}`, SIDE, y, BODY_W * 0.6, { font: F.bold, size: 10 })
  text(doc, `${c.r.orgName} · ${dayRef(d)}`, SIDE + BODY_W * 0.4, y + 1.5, BODY_W * 0.6, { size: 8, color: C.mut, align: 'right' })
  rule(doc, y + 13, 1.2)
  return y + 13 + 6 * MM
}

function heading(c: Ctx, title: string, right: string | null, y: number): number {
  const { doc } = c
  text(doc, title, SIDE, y, BODY_W * 0.6, { font: F.bold, size: 12 })
  if (right) text(doc, right, SIDE + BODY_W * 0.4, y + 3, BODY_W * 0.6, { size: 9, color: C.mut, align: 'right' })
  rule(doc, y + 16, 1.2)
  return y + 16
}

function h2(c: Ctx, s: string, y: number): number {
  c.doc.font(F.bold).fontSize(8.6).fillColor(C.ink).text(s.toUpperCase(), SIDE, y + 5 * MM, { characterSpacing: 0.5, lineBreak: false })
  return y + 5 * MM + 12 + 1.5 * MM
}

// ── the day's cover ────────────────────────────────────────────────────────
/**
 * The table's column widths, measured: each column as wide as its widest
 * figure or its header's longest word ("Over-speed" breaks after its hyphen,
 * "L/100 km" at its space), so no word or figure is ever split; the place
 * column (the last) takes the rest. Fixed widths split "15" and "LITRES".
 */
export function fitColumns(doc: Doc, rows: GRow[], width = BODY_W): number[] {
  const n = rows[0]!.cells.length
  const need = new Array<number>(n - 1).fill(0)
  for (const row of rows) {
    let i = 0
    for (const c of row.cells) {
      if (i < n - 1 && (c.span ?? 1) === 1 && !c.pair) {
        doc.font(c.th || c.bold || row.strong ? F.bold : F.reg).fontSize(c.size ?? 8.2)
        const pieces = c.th ? (c.text ?? '').split(/\s+|(?<=-)/) : [c.text ?? '']
        for (const s of pieces) need[i] = Math.max(need[i]!, doc.widthOfString(s) + 2 * PAD + 1)
      }
      i += c.span ?? 1
    }
  }
  return [...need, width - need.reduce((a, b) => a + b, 0)]
}
const TABLE_HEAD = (fuel: boolean) => (fuel
  ? ['#', 'Time', 'km', 'Litres', 'km/L', 'Harsh', 'Over-speed', 'L/100 km', 'From', 'To', 'Still', 'From → to']
  : ['#', 'Time', 'km', 'Still', 'Top km/h', 'Harsh', 'Over-speed', 'From → to'])
const NUMERIC = (fuel: boolean) => new Set(fuel ? [2, 3, 4, 5, 6, 7, 8, 9, 10] : [2, 3, 4, 5, 6])
/** A section's (or the day's) counts for the table: harsh acceleration and braking together, then overspeeding. */
const countCells = (ev: DayEvents): GCell[] => [
  { text: ev.harsh.length ? String(ev.harsh.length) : DASH, align: 'right' },
  { text: ev.speeding.length ? String(ev.speeding.length) : DASH, align: 'right' },
]

function headRow(fuel: boolean): GRow {
  const num = NUMERIC(fuel)
  return { cells: TABLE_HEAD(fuel).map((h, i) => (h === 'From → to' ? { th: true, pair: ['From', 'to'], size: 7.4 } : { th: true, text: h.toUpperCase(), size: 7.4, align: num.has(i) ? 'right' : 'left' })) }
}

function sectionRow(c: Ctx, s: Section, i: number, rate: number | null, ev: DayEvents): GRow {
  const place = (p: Point) => shortPlace(c.r.places[p.t] ?? null) ?? coords(p)
  const still = s.stillMinutes >= 1 ? String(Math.round(s.stillMinutes)) : ''
  const time = `${hm(s.start.t)}–${hm(s.end.t)}`
  if (!c.fuel) {
    return { cells: [{ text: String(i) }, { text: time }, { text: f1(s.km), align: 'right' }, { text: still, align: 'right' }, { text: String(Math.round(s.maxKmh)), align: 'right' }, ...countCells(ev), { pair: [place(s.start), place(s.end)], size: 7.8 }] }
  }
  return {
    fill: isHeavy(s, rate) ? HOT : undefined,
    cells: [
      { text: String(i) }, { text: time }, { text: f1(s.km), align: 'right' },
      { text: s.used == null ? '' : f1(s.used), align: 'right' }, { text: r2(kmPerL(s.km, s.used)), align: 'right' },
      ...countCells(ev),
      { text: lPer100(s.km, s.used) == null ? '' : f1(lPer100(s.km, s.used)!), align: 'right' },
      { text: s.start.l == null ? '' : f1(s.start.l), align: 'right' }, { text: s.end.l == null ? '' : f1(s.end.l), align: 'right' },
      { text: still, align: 'right' }, { pair: [place(s.start), place(s.end)], size: 7.8 },
    ],
  }
}

function dayCover(c: Ctx, d: BreakdownDay) {
  const { doc, r } = c
  const t = d.trip, w = t.work!
  const first = w[0]!, last = w[w.length - 1]!
  const rate = c.fuel ? kmPerL(t.km, t.used) : null
  const full = (p: Point) => r.places[p.t] ?? coords(p)
  const short = (p: Point) => shortPlace(r.places[p.t] ?? null) ?? coords(p)

  newPage(c)
  let y = drawLetterhead(doc) + 1 * MM
  text(doc, 'Trip breakdown', SIDE, y, BODY_W * 0.5, { font: F.bold, size: 15 })
  doc.font(F.reg).fontSize(8.5)
  const ref = `Unit ${r.plate}  ·  Day ${dayRef(d)}`
  doc.fillColor(C.mut).text(ref, SIDE + BODY_W * 0.3, y + 5, { width: BODY_W * 0.7, align: 'right' })
  y += 20
  rule(doc, y, 1.2)
  y += 3 * MM

  const info = new Grid(doc, [BODY_W * 0.16, BODY_W * 0.34, BODY_W * 0.16, BODY_W * 0.34], 8.8)
  const rows: GRow[] = [
    { cells: [{ th: true, text: 'Vehicle' }, { text: [r.plate, r.type].filter(Boolean).join(' · ') }, { th: true, text: 'Working day' }, { text: `${hm(first.t)} – ${hm(last.t)} (Nairobi)` }] },
  ]
  if (c.fuel) {
    rows.push({ cells: [{ th: true, text: 'Distance' }, { text: `${f1(t.km)} km` }, { th: true, text: 'Fuel used' }, { text: `${f1(t.used!)} L` }] })
    const startL = t.points[0]!.l!, endPoint = t.points[t.points.length - 1]!
    rows.push({ cells: [
      { th: true, text: 'Average' }, { text: rate != null ? `${rate.toFixed(2)} km/L · ${f1(lPer100(t.km, t.used)!)} L/100 km` : DASH },
      { th: true, text: 'Tank' }, { text: `${f1(startL)} L at the start of the day, ${f1(endPoint.l!)} L ${d.running ? `at ${hm(endPoint.t)}` : 'at the end'}` },
    ] })
  } else {
    rows.push({ cells: [{ th: true, text: 'Distance' }, { text: `${f1(t.km)} km`, span: 3 }] })
  }
  const ev = d.events
  rows.push({ cells: [
    { th: true, text: 'Harsh acceleration' }, { text: countWords(ev.harsh.filter(h => h.kind === 'accel').length) },
    { th: true, text: 'Harsh braking' }, { text: countWords(ev.harsh.filter(h => h.kind === 'brake').length) },
  ] })
  rows.push({ cells: [{ th: true, text: 'Overspeeding' }, { text: speedingSummary(ev.speeding), span: 3 }] })
  rows.push({ cells: [{ th: true, text: 'Route' }, { pair: [full(first), full(last)], span: 3 }] })
  if (r.tanks.length > 1) {
    const list = r.tanks.map(tk => `${tk.label} ${Math.round(tk.capacity)} L`).join(', ')
    rows.push({ cells: [{ th: true, text: 'Tanks' }, { text: `${r.tanks.length} tanks read together: ${list}. Every litre figure in this report is the two added up.`, span: 3 }] })
  }
  const source = c.fuel
    ? `Wialon, ${t.points.length} readings of the tank ${r.tanks.length > 1 ? 'probes' : 'probe'}; place names from OpenStreetMap`
    : `Wialon, ${t.points.length} readings from the tracker; place names from OpenStreetMap`
  rows.push({ cells: [{ th: true, text: 'Sections' }, { text: `${t.sections.length}, each of ${SECTION_KM} km travelled` }, { th: true, text: 'Source' }, { text: source }] })
  for (const row of rows) y = info.draw(row, y)
  if (!c.fuel) {
    y += 2.5 * MM
    y += text(doc, 'This unit has no fuel probe, so this report shows distance and time only.', SIDE, y, BODY_W, { size: 8, color: C.mut })
  }

  y = h2(c, 'What this report is', y)
  y += text(doc, c.fuel
    ? `The day’s run is cut into ${SECTION_KM} km lengths of distance actually travelled. Each section has its own page: the clock, the distance, the litres that left the tank, and the tank level drawn across the section. The point of cutting it this way is that a steady rate of burn looks the same in every section, while fuel leaving the tank for any other reason does not.`
    : `The day’s run is cut into ${SECTION_KM} km lengths of distance actually travelled. Each section has its own page: the clock, the distance, the time moving and standing, and where it began and ended.`,
  SIDE, y, BODY_W, { size: 9 })

  y = h2(c, 'Before and after the run', y)
  const lst = new Grid(doc, [BODY_W * 0.2, BODY_W * 0.2, BODY_W * 0.25, BODY_W * 0.35], 8.6)
  const stretch = (name: string, a: Point, b: Point): GRow => {
    if (!c.fuel) return { cells: [{ th: true, text: name }, { text: `${hm(a.t)} – ${hm(b.t)}` }, { text: durationWords((b.t - a.t) / 60), span: 2 }] }
    const lost = a.l! - b.l!
    return { cells: [
      { th: true, text: name }, { text: `${hm(a.t)} – ${hm(b.t)}` }, { pair: [`${f1(a.l!)} L`, `${f1(b.l!)} L`] },
      { text: lost >= 0 ? `${f1(lost)} L lost while parked` : `+${f1(-lost)} L gained while parked` },
    ] }
  }
  y = lst.draw(stretch('Standing before', t.before!.from, t.before!.to), y)
  y = lst.draw(stretch(d.running ? 'Standing since' : 'Standing after', t.after!.from, t.after!.to), y)

  y = h2(c, 'The sections at a glance', y)
  const bySection = eventsBySection(t.sections, ev)
  const body: GRow[] = t.sections.map((s, i) => sectionRow(c, s, i + 1, rate, bySection[i]!))
  // The day's counts: every event of the day, parked stretches included, as the summary above.
  body.push(c.fuel
    ? { strong: true, cells: [
      { text: '' }, { text: 'Whole day' }, { text: f1(t.km), align: 'right' }, { text: f1(t.used!), align: 'right' }, { text: r2(rate), align: 'right' },
      ...countCells(ev),
      { text: lPer100(t.km, t.used) == null ? '' : f1(lPer100(t.km, t.used)!), align: 'right' },
      { text: f1(first.l!), align: 'right' }, { text: f1(last.l!), align: 'right' }, { text: '' }, { pair: [short(first), short(last)], size: 7.8 },
    ] }
    : { strong: true, cells: [{ text: '' }, { text: 'Whole day' }, { text: f1(t.km), align: 'right' }, { text: '' }, { text: '' }, ...countCells(ev), { pair: [short(first), short(last)], size: 7.8 }] })
  const note = c.fuel ? `Shaded rows are sections where the burn was at least a fifth heavier than the day’s average.${rankWords(t.sections)}` : ''
  const noteH = (s: string) => { doc.font(F.reg).fontSize(8); return doc.heightOfString(s, { width: BODY_W }) + 3 * MM }

  const head = headRow(c.fuel)
  const grid = new Grid(doc, fitColumns(doc, [head, ...body]), 8.2, 0.9 * MM)
  y = grid.draw(head, y)
  let k = 0
  while (k < body.length) {
    const h = grid.height(body[k]!)
    const isLast = k === body.length - 1
    // Room for the row, and for the note under the last one; else carry on overleaf.
    if (y + h + (isLast && note ? noteH(note) : noteH('Continued on the next page.')) > BOTTOM) {
      text(doc, 'Continued on the next page.', SIDE, y + 2.5 * MM, BODY_W, { size: 8, color: C.mut })
      footer(c)
      newPage(c)
      y = runningHead(c, d)
      y = heading(c, 'The sections at a glance (continued)', null, y) + 4 * MM
      y = grid.draw(head, y)
    }
    y = grid.draw(body[k]!, y)
    k += 1
  }
  if (note) text(doc, note, SIDE, y + 2.5 * MM, BODY_W, { size: 8, color: C.mut })
  footer(c)
}

// ── a section's page ───────────────────────────────────────────────────────
function chart(c: Ctx, s: Section, y: number): number {
  const { doc } = c
  const W = 980, H = 300, L = 54, R = 18, T = 16, B = 42
  const k = BODY_W / W
  const X0 = SIDE, Y0 = y
  const w = W - L - R, h = H - T - B
  const P = s.points
  const k0 = P[0]!.cum, span = Math.max(P[P.length - 1]!.cum - k0, 1e-6)
  const ls = P.map(p => p.l!)
  let lo = Math.min(...ls), hi = Math.max(...ls)
  const pad = Math.max(2, (hi - lo) * 0.2)
  lo = Math.max(0, lo - pad); hi += pad
  const X = (p: Point) => X0 + (L + (p.cum - k0) / span * w) * k
  const Y = (v: number) => Y0 + (T + h - (v - lo) / (hi - lo) * h) * k
  const px = (v: number) => X0 + v * k, py = (v: number) => Y0 + v * k

  doc.save().rect(px(L), py(T), w * k, h * k).fill('#ffffff').restore()
  for (let i = 1; i < P.length; i++) {
    if (P[i]!.kmh > STILL_KMH) continue
    const x0 = X(P[i - 1]!), x1 = X(P[i]!)
    doc.save().rect(x0, py(T), Math.max(1.5 * k, x1 - x0), h * k).fill(STILL).restore()
  }
  doc.font(F.reg).fontSize(11 * k * 1.25)
  for (let i = 0; i < 5; i++) {
    const v = lo + (hi - lo) * i / 4, yy = Y(v)
    doc.save().moveTo(px(L), yy).lineTo(px(W - R), yy).lineWidth(0.6).strokeColor(C.soft).stroke().restore()
    doc.fillColor(C.mut).text(String(Math.round(v)), px(0), yy - 4, { width: (L - 7) * k, align: 'right', lineBreak: false })
  }
  for (let i = 0; i < 5; i++) {
    const km = k0 + span * i / 4, x = px(L + w * i / 4)
    const near = P.reduce((a, b) => (Math.abs(b.cum - km) < Math.abs(a.cum - km) ? b : a))
    doc.save().moveTo(x, py(T)).lineTo(x, py(T + h)).lineWidth(0.6).strokeColor(C.soft).stroke().restore()
    doc.fillColor(C.mut).text(`${f1(km - k0)} km`, x - 30, py(T + h + 5), { width: 60, align: 'center', lineBreak: false })
    doc.fillColor('#8b8b8b').text(hm(near.t), x - 30, py(T + h + 18), { width: 60, align: 'center', lineBreak: false })
  }
  doc.save().rect(px(L), py(T), w * k, h * k).lineWidth(0.6).strokeColor(C.rule).stroke().restore()
  // The level: a light area under a firm line, a dot at each end.
  doc.save()
  doc.moveTo(X(P[0]!), Y(P[0]!.l!))
  for (const p of P.slice(1)) doc.lineTo(X(p), Y(p.l!))
  doc.lineTo(X(P[P.length - 1]!), py(T + h)).lineTo(X(P[0]!), py(T + h)).closePath().fillOpacity(0.07).fill(LINE)
  doc.restore()
  doc.save().moveTo(X(P[0]!), Y(P[0]!.l!))
  for (const p of P.slice(1)) doc.lineTo(X(p), Y(p.l!))
  doc.lineWidth(2.2 * k * 1.4).lineJoin('round').strokeColor(LINE).stroke().restore()
  for (const p of [P[0]!, P[P.length - 1]!]) doc.save().circle(X(p), Y(p.l!), 4 * k * 1.3).fill(LINE).restore()
  doc.save().rotate(-90, { origin: [px(12), py(T + h / 2)] })
  doc.font(F.reg).fontSize(11 * k * 1.25).fillColor(C.mut).text('Litres in tank', px(12) - 40, py(T + h / 2) - 4, { width: 80, align: 'center', lineBreak: false })
  doc.restore()
  return y + H * k
}

/** At most this many events listed on a section's page; the rest are counted under the list. */
export const MAX_LISTED = 16

/** "Events in this section": each harsh event and overspeeding case, in time order. Returns where it ends. */
function eventList(c: Ctx, ev: DayEvents, y: number): number {
  const rows: Array<{ t: number; row: GRow }> = [
    ...ev.harsh.map(h => ({ t: h.t, row: { cells: [
      { text: h.kind === 'brake' ? 'Harsh braking' : 'Harsh acceleration' }, { text: hms(h.t) },
      { text: h.kmh == null ? DASH : `${Math.round(h.kmh)} km/h` },
    ] } })),
    ...ev.speeding.map(s => ({ t: s.t, row: { cells: [
      { text: 'Overspeeding' }, { text: `${hm(s.t)} – ${hm(s.endT)}` },
      { text: `${secondsWords(s.sec)} · peak ${Math.round(s.peakKmh)} km/h, limit ${Math.round(s.limitKmh)} km/h` },
    ] } })),
  ].sort((a, b) => a.t - b.t)
  if (!rows.length) return y
  y = h2(c, 'Events in this section', y - 4 * MM)
  const g = new Grid(c.doc, [BODY_W * 0.24, BODY_W * 0.2, BODY_W * 0.56], 8.6)
  for (const { row } of rows.slice(0, MAX_LISTED)) y = g.draw(row, y)
  if (rows.length > MAX_LISTED) y += 1.5 * MM + text(c.doc, `And ${rows.length - MAX_LISTED} more in this section.`, SIDE, y + 1.5 * MM, BODY_W, { size: 8, color: C.mut })
  return y + 4 * MM
}

function sectionPage(c: Ctx, d: BreakdownDay, s: Section, i: number, rate: number | null, ev: DayEvents) {
  const { doc, r } = c
  const N = d.trip.sections.length
  newPage(c)
  let y = runningHead(c, d)
  y = heading(c, `Section ${i} of ${N}`, `${hms(s.start.t)} – ${hms(s.end.t)} · ${durationWords(s.minutes)}`, y)
  const short = (p: Point) => shortPlace(r.places[p.t] ?? null) ?? coords(p)
  const full = (p: Point) => r.places[p.t] ?? coords(p)
  y += 2 * MM
  y += pair(doc, short(s.start), short(s.end), SIDE, y, BODY_W, { font: F.bold, size: 10 })
  y += 4 * MM

  const boxes: Array<[string, string]> = c.fuel
    ? [
      [`${f1(s.km)} km`, 'Distance'], [`${f1(s.used!)} L`, 'Fuel used'], [r2(kmPerL(s.km, s.used)) || DASH, 'km per litre'],
      [lPer100(s.km, s.used) == null ? DASH : f1(lPer100(s.km, s.used)!), 'Litres per 100 km'], [`${f1(s.start.l!)} – ${f1(s.end.l!)} L`, 'Tank level'],
    ]
    : [[`${f1(s.km)} km`, 'Distance'], [durationWords(s.minutes - s.stillMinutes), 'Moving'], [durationWords(s.stillMinutes), 'Standing'], [`${Math.round(s.maxKmh)} km/h`, 'Top speed']]
  const bw = BODY_W / boxes.length, bh = 14 * MM
  boxes.forEach(([v, label], n) => {
    const x = SIDE + n * bw
    doc.save().rect(x, y, bw, bh).lineWidth(0.5).strokeColor(C.rule).stroke().restore()
    if (c.fuel && n === 4) {
      // "a → b L": the arrow drawn, as everywhere else
      doc.font(F.bold).fontSize(12)
      const a = f1(s.start.l!), b = `${f1(s.end.l!)} L`
      const tw = doc.widthOfString(a) + arrowW(12) + doc.widthOfString(b)
      pair(doc, a, b, x + (bw - tw) / 2, y + 2.4 * MM, tw + 1, { font: F.bold, size: 12 })
    } else text(doc, v, x, y + 2.4 * MM, bw, { font: F.bold, size: 12, align: 'center' })
    doc.font(F.reg).fontSize(7.4).fillColor(C.mut).text(label.toUpperCase(), x, y + 8.6 * MM, { width: bw, align: 'center', characterSpacing: 0.35, lineBreak: false })
  })
  y += bh + 3 * MM
  y = eventList(c, ev, y)
  if (c.fuel) y = chart(c, s, y) + 4 * MM
  else y += 2 * MM

  const lst = new Grid(doc, [BODY_W * 0.16, BODY_W * 0.34, BODY_W * 0.16, BODY_W * 0.34], 8.6)
  const base = d.trip.work![0]!.cum
  const moving = durationWords(s.minutes - s.stillMinutes) + (s.stillMinutes >= 1 ? `, standing ${durationWords(s.stillMinutes)}` : '')
  const rows: GRow[] = [
    { cells: [{ th: true, text: 'Odometer' }, { text: `${f1(s.start.cum - base)} – ${f1(s.end.cum - base)} km into the day` }, { th: true, text: 'Moving' }, { text: moving }] },
    { cells: [{ th: true, text: 'Top speed' }, { text: `${Math.round(s.maxKmh)} km/h` }, { th: true, text: 'Readings' }, { text: `${s.points.length} from the tracker` }] },
    { cells: [{ th: true, text: 'From' }, { text: full(s.start), muted: coords(s.start), span: 3 }] },
    { cells: [{ th: true, text: 'To' }, { text: full(s.end), muted: coords(s.end), span: 3 }] },
  ]
  if (c.fuel) rows.push({ cells: [{ th: true, text: 'Against the day' }, { text: againstWords(s, rate), span: 3 }] })
  for (const row of rows) y = lst.draw(row, y)
  if (c.fuel && s.stillMinutes >= 1) {
    text(doc, 'The shaded band marks where the vehicle stood still. The tank level over a standstill is the figure to read closely: fuel leaving a stationary tank is the shape a siphon makes.',
      SIDE, y + 2.5 * MM, BODY_W, { size: 8, color: C.mut })
  }
  footer(c)
}

function stillDay(c: Ctx, d: BreakdownDay) {
  const { doc, r } = c
  newPage(c)
  let y = drawLetterhead(doc) + 1 * MM
  text(doc, 'Trip breakdown', SIDE, y, BODY_W * 0.5, { font: F.bold, size: 15 })
  doc.font(F.reg).fontSize(8.5).fillColor(C.mut).text(`Unit ${r.plate}  ·  Day ${dayRef(d)}`, SIDE + BODY_W * 0.3, y + 5, { width: BODY_W * 0.7, align: 'right' })
  y += 20
  rule(doc, y, 1.2)
  y += 6 * MM
  y += text(doc, `${r.plate} did not move on ${dayLong(d.day)}.`, SIDE, y, BODY_W, { font: F.bold, size: 11 })
  const pts = d.trip.points
  if (c.fuel && pts.length) {
    const a = pts[0]!, b = pts[pts.length - 1]!
    y += 3 * MM
    const g = new Grid(doc, [BODY_W * 0.25, BODY_W * 0.75], 8.8)
    y = g.draw({ cells: [{ th: true, text: 'First tank reading' }, { text: `${f1(a.l!)} L at ${hm(a.t)}` }] }, y)
    g.draw({ cells: [{ th: true, text: 'Last tank reading' }, { text: `${f1(b.l!)} L at ${hm(b.t)}` }] }, y)
  } else if (!pts.length) {
    y += 2 * MM
    text(doc, 'The tracker sent no readings that day.', SIDE, y, BODY_W, { size: 9, color: C.mut })
  }
  footer(c)
}

/**
 * The PDF. `sections: false` (operator, 25 Dec 2026): each day ends after its
 * cover and "sections at a glance" table, with no page per section.
 */
export async function renderTripBreakdownPdf(r: TripBreakdown, o: { sections?: boolean } = {}): Promise<Buffer> {
  const withSections = o.sections ?? true
  const doc = new PDFDocument({ size: [PAGE_W, PAGE_H], margin: 0, autoFirstPage: true, info: { Title: `Trip breakdown · ${r.plate}`, Author: 'OGC Monitoring' } })
  const chunks: Buffer[] = []
  doc.on('data', (b: Buffer) => chunks.push(b))
  const done = new Promise<Buffer>(res => doc.on('end', () => res(Buffer.concat(chunks))))
  const c: Ctx = { doc, r, pageNo: 0, fuel: r.tanks.length > 0 }
  for (const d of r.days) {
    if (!d.trip.work) { stillDay(c, d); continue }
    dayCover(c, d)
    const rate = c.fuel ? kmPerL(d.trip.km, d.trip.used) : null
    const bySection = eventsBySection(d.trip.sections, d.events)
    if (withSections) d.trip.sections.forEach((s, i) => sectionPage(c, d, s, i + 1, rate, bySection[i]!))
  }
  doc.end()
  return done
}

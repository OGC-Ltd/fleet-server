/**
 * The weighbridge day, as the page reads it.
 *
 * The grid shows one centre at a time, but three of the things on it are
 * statements about the DAY and would be wrong if computed from the visible
 * rows: the stats strip says "across all bridges", the tab counts have to be
 * right for tabs you are not looking at, and a lorry's ticket sequence belongs
 * to the lorry rather than to the bridge. So the whole day is read once and
 * narrowed last — see the repository.
 */

import { BadRequestError } from '../../core/errors/errors.js'
import { fleetDayBounds, fleetDayKey } from '../../lib/provider-time.js'
import * as repo from './weighment.repository.js'
import type { WeighmentRow } from './weighment.repository.js'
import type { WeighmentQuery } from './weighment.schema.js'
import { TRACTOR_PLATE } from '../route-ahead/unit-class.js'

/** One ticket, with the two things the row cannot know about itself. */
export interface WeighmentDto {
  id:            string
  /** OTHER_WEIGHMENT is anything that is not cane — sugar, molasses, diesel —
   *  listed with the tickets and left out of every figure (`productName`
   *  says what it was). */
  category:      'CANE_DELIVERY' | 'CANE_TRANSFER' | 'OTHER_WEIGHMENT'
  /** The scale's ticket number, as a STRING: token numbers are ten digits and
   *  climbing, and JSON numbers stop being exact well before a database
   *  bigint does. The page treats it as an identifier, never as a number. */
  token:         string
  tokenAt:       string
  vehicleNo:     string
  vehiclePlate:  string
  /** Our vehicle, when the plate is one we track. Null for the contractors'
   *  lorries and farmers' tractors that make up most of this traffic. */
  vehicleId:     string | null
  driverName:    string
  centerCode:    number
  centerName:    string

  grossWeightKg: number | null
  grossAt:       string | null
  grossOperator: string | null
  grossBridgeNo: number | null
  tareWeightKg:  number | null
  tareAt:        string | null
  tareOperator:  string | null
  tareBridgeNo:  number | null
  netWeightKg:   number | null

  factoryGrossWeightKg: number | null
  factoryGrossAt:       string | null
  factoryGrossOperator: string | null
  factoryGrossBridgeNo: number | null
  factoryTareWeightKg:  number | null
  factoryTareAt:        string | null
  factoryTareOperator:  string | null
  factoryTareBridgeNo:  number | null
  factoryNetWeightKg:   number | null
  productName:          string | null

  /** How long the lorry was on the ground between its tare and its gross —
   *  the loading time, when both stamps exist. */
  turnaroundMs:  number | null
  /** Where this ticket sits in that lorry's day: 1 for its first, 2 for its
   *  second. Counted ACROSS bridges, because the lorry does not start its day
   *  again when it drives to another one. */
  seq:           number
  /** Tickets that lorry did in the whole day — the same number on each of its
   *  rows, so the grid can say "3rd of 4" without a second query. */
  vehicleTickets: number
  /** Since that lorry's PREVIOUS ticket. Null on its first — which is the
   *  honest answer, not zero: there is no earlier ticket to measure from. */
  sincePreviousMs: number | null
}

/**
 * Token, plate or driver — the three things somebody standing at a bridge has
 * in their hand. Matched on the normalised plate as well as the written one so
 * a search typed without the space still finds the lorry.
 */
export function matchesSearch(row: Pick<WeighmentRow, 'tokenNumber' | 'vehicleNo' | 'vehiclePlate' | 'driverName'>, q: string): boolean {
  const needle = q.trim().toUpperCase()
  if (!needle) return true
  const plateNeedle = needle.replace(/[^A-Z0-9]/g, '')
  return row.tokenNumber.toString().includes(needle) ||
    row.vehicleNo.toUpperCase().includes(needle) ||
    (plateNeedle.length > 0 && row.vehiclePlate.includes(plateNeedle)) ||
    row.driverName.toUpperCase().includes(needle)
}

/**
 * The figures above the grid. They follow the search (operator, 2026-11-25:
 * filtering by unit or driver should update the stats), so a search for one
 * lorry or one driver reads as that unit's day; they never follow the bridge
 * picked, so picking a bridge leaves them on every bridge.
 */
export interface WeighmentDayStats {
  /** Tickets raised in the day, every bridge. A ticket is the unit here, not a
   *  trip over a scale: a delivery is weighed twice and a transfer four times,
   *  and nobody at a bridge counts those separately. */
  weighments:     number
  /** Distinct lorries, matched on the normalised plate so "KTCC 849B" and
   *  "KTCC849B" are one machine rather than two. */
  uniqueVehicles: number
  /** The largest net load recorded anywhere that day, and which ticket it was
   *  — a number with no ticket behind it cannot be checked. */
  heaviestNetKg:  number | null
  heaviest:       StatTicket | null
  /** The smallest net load that day (operator, 2026-11-02), with its ticket.
   *  A ticket weighing nothing yet (one crossing only, net 0) is not a load. */
  lightestNetKg:  number | null
  lightest:       StatTicket | null
  /** Everything weighed in, for the strip's tooltip. */
  totalNetKg:     number
  /** The day split by kind of unit, every bridge: trucks (cane coming in) and tractors (going out). */
  trucks:         KindTotal
  tractors:       KindTotal
}

/** The ticket behind a figure on the strip, and the whole row for its side panel. */
export interface StatTicket { token: string; vehicleNo: string; centerName: string; netWeightKg: number; at: string; row: WeighmentDto }

/** Tickets and net weight of one kind of unit. */
export interface KindTotal { tickets: number; netKg: number }

/**
 * Trucks bring the cane in; tractors go out (operator, 2026-11-02). A Kenyan
 * tractor is registered KT… ("KTCC 870B"), so the plate decides, as on the
 * map (route-ahead/unit-class); any other plate is a truck.
 */
export const isTractorTicket = (row: { vehicleNo: string; vehiclePlate: string }) =>
  TRACTOR_PLATE.test(row.vehicleNo) || TRACTOR_PLATE.test(row.vehiclePlate)

export interface WeighmentDayResult {
  day:      string
  centres:  { code: number; name: string; count: number; netKg: number; trucks: KindTotal; tractors: KindTotal; fromCentres: KindTotal }[]
  stats:    WeighmentDayStats
  rows:     WeighmentDto[]
  /** Rows in the day before the centre and search filters — so the page can
   *  say "nothing matched" rather than "nothing happened". */
  matched:  number
  total:    number
  /** The span we actually hold tickets for, so the date picker can bound
   *  itself to it instead of offering a calendar that is mostly empty. */
  captured: { first: string; last: string } | null
}

const iso = (d: Date | null) => (d ? d.toISOString() : null)

/**
 * Loading time for one ticket.
 *
 * The order is not assumed. Most of this fleet weighs empty first and comes
 * back loaded (715 of 729 tickets on 2026-09-09), but 14 did the opposite, and
 * a subtraction written the wrong way round would report those as negative
 * hours rather than as what they are.
 */
function turnaround(row: WeighmentRow): number | null {
  if (!row.grossAt || !row.tareAt) return null
  return Math.abs(row.grossAt.getTime() - row.tareAt.getTime())
}

function toDto(row: WeighmentRow, seq: number, vehicleTickets: number, sincePreviousMs: number | null): WeighmentDto {
  return {
    id:            row.id,
    category:      row.category,
    token:         row.tokenNumber.toString(),
    tokenAt:       row.tokenAt.toISOString(),
    vehicleNo:     row.vehicleNo,
    vehiclePlate:  row.vehiclePlate,
    vehicleId:     row.vehicleId,
    driverName:    row.driverName,
    centerCode:    row.centerCode,
    centerName:    row.centerName,
    grossWeightKg: row.grossWeightKg,
    grossAt:       iso(row.grossAt),
    grossOperator: row.grossOperator,
    grossBridgeNo: row.grossBridgeNo,
    tareWeightKg:  row.tareWeightKg,
    tareAt:        iso(row.tareAt),
    tareOperator:  row.tareOperator,
    tareBridgeNo:  row.tareBridgeNo,
    netWeightKg:   row.netWeightKg,
    factoryGrossWeightKg: row.factoryGrossWeightKg,
    factoryGrossAt:       iso(row.factoryGrossAt),
    factoryGrossOperator: row.factoryGrossOperator,
    factoryGrossBridgeNo: row.factoryGrossBridgeNo,
    factoryTareWeightKg:  row.factoryTareWeightKg,
    factoryTareAt:        iso(row.factoryTareAt),
    factoryTareOperator:  row.factoryTareOperator,
    factoryTareBridgeNo:  row.factoryTareBridgeNo,
    factoryNetWeightKg:   row.factoryNetWeightKg,
    productName:          row.productName,
    turnaroundMs:   turnaround(row),
    seq,
    vehicleTickets,
    sincePreviousMs,
  }
}

/**
 * One fleet day of weighbridge tickets.
 *
 * `day` is a fleet day in Africa/Nairobi, not a UTC one: the bridges start
 * before dawn — the earliest ticket on the day measured was 00:02 — so a UTC
 * day boundary would file the first three hours of every shift under
 * yesterday.
 */
export async function getWeighmentDay(organisationId: string, q: WeighmentQuery): Promise<WeighmentDayResult> {
  const day    = q.day ?? fleetDayKey().toISOString().slice(0, 10)
  const bounds = fleetDayBounds(day)
  if (!bounds) throw new BadRequestError('`day` must be YYYY-MM-DD')

  const all = await repo.findDay(organisationId, bounds.from, bounds.to)

  // ── the lorry's day, computed before any filter narrows it ────────────────
  // Keyed on the NORMALISED plate: the scale operators type the same lorry
  // both ways, and a sequence split across two spellings would report every
  // ticket as a first one with no gap behind it.
  //
  // Cane and other weighments are sequenced apart, so a cane ticket's
  // "2 of 3" and its gap read exactly as they did before other weighments
  // were stored (operator, 21 Dec 2026: keep them out of the cane figures).
  const byVehicle = new Map<string, WeighmentRow[]>()
  for (const row of all) {
    const key = `${row.category === 'OTHER_WEIGHMENT' ? 'other' : 'cane'}|${row.vehiclePlate}`
    const list = byVehicle.get(key)
    if (list) list.push(row)
    else byVehicle.set(key, [row])
  }

  const seqOf     = new Map<string, number>()
  const gapOf     = new Map<string, number | null>()
  const ticketsOf = new Map<string, number>()
  for (const [, list] of byVehicle) {
    // `findDay` returns the day in ticket order already, so this is the order
    // the lorry actually worked in.
    list.forEach((row, i) => {
      seqOf.set(row.id, i + 1)
      ticketsOf.set(row.id, list.length)
      gapOf.set(row.id, i === 0 ? null : row.tokenAt.getTime() - list[i - 1]!.tokenAt.getTime())
    })
  }

  // ── the search, before the figures ────────────────────────────────────────
  // The stats and the bridge cards describe what was searched for, every
  // bridge; the sequence above stays the lorry's whole day.
  const searchedAll = q.q ? all.filter(r => matchesSearch(r, q.q!)) : all
  // The figures and the bridge cards are cane only; the grid lists both.
  const searched = searchedAll.filter(r => r.category !== 'OTHER_WEIGHMENT')

  // ── the day's stats, every bridge ─────────────────────────────────────────
  let heaviest: WeighmentRow | null = null
  let lightest: WeighmentRow | null = null
  let totalNetKg = 0
  const trucks: KindTotal = { tickets: 0, netKg: 0 }
  const tractors: KindTotal = { tickets: 0, netKg: 0 }
  for (const row of searched) {
    const kind = isTractorTicket(row) ? tractors : trucks
    kind.tickets += 1
    const net = row.netWeightKg
    if (net == null) continue
    kind.netKg += net
    totalNetKg += net
    if (!heaviest || net > (heaviest.netWeightKg ?? -Infinity)) heaviest = row
    if (net > 0 && (!lightest || net < (lightest.netWeightKg ?? Infinity))) lightest = row
  }
  // With the whole ticket, so a click on the figure opens its side panel
  // whichever bridge it was weighed on (operator, 2026-11-03)
  const ticket = (row: WeighmentRow | null) => (row && row.netWeightKg != null
    ? { token: row.tokenNumber.toString(), vehicleNo: row.vehicleNo, centerName: row.centerName, netWeightKg: row.netWeightKg, at: row.tokenAt.toISOString(),
        row: toDto(row, seqOf.get(row.id) ?? 1, ticketsOf.get(row.id) ?? 1, gapOf.get(row.id) ?? null) }
    : null)

  const stats: WeighmentDayStats = {
    weighments:     searched.length,
    uniqueVehicles: new Set(searched.map(r => r.vehiclePlate)).size,
    heaviestNetKg:  heaviest?.netWeightKg ?? null,
    heaviest:       ticket(heaviest),
    lightestNetKg:  lightest?.netWeightKg ?? null,
    lightest:       ticket(lightest),
    totalNetKg,
    trucks,
    tractors,
  }

  // Has this organisation EVER had a ticket, and at which bridges? Both are
  // read before the tabs are built rather than after.
  const [captured, orgCentres] = await Promise.all([
    repo.findCapturedRange(organisationId),
    repo.findOrgCentres(organisationId),
  ])

  // The tab strip is THIS organisation's own bridges, taken from its own
  // tickets — never from a list in the code.
  //
  // It used to be seeded from `knownCentres()`, the four Sukari sites. Two
  // things were wrong with that, one of them visible in production: the tab
  // exists on every fleet in the platform, so a company that has never owned a
  // weighbridge got FACTORY · OPAPO · OYANI · NYAONDO each reading 0 — which
  // says "your bridges have stopped reporting" about bridges that were never
  // theirs. And the moment a SECOND fleet weighs anything, it would inherit
  // Sukari's four names, which is a claim about someone else's yard.
  //
  // Seeding from the org's whole history (not the day's rows) keeps the
  // property the hardcoded list was there for: a bridge that is closed today
  // still has a tab, because "quiet today" and "not ours" are different news
  // and a tab that vanishes on a quiet day cannot tell them apart.
  // Each centre's own tonnage, and its trucks and tractors (operator,
  // 2026-11-02: "compute the total tonnage of these individually")
  const blank = () => ({ count: 0, netKg: 0, trucks: { tickets: 0, netKg: 0 }, tractors: { tickets: 0, netKg: 0 }, fromCentres: { tickets: 0, netKg: 0 } })
  const counts = new Map<number, ReturnType<typeof blank>>()
  const names  = new Map<number, string>()
  for (const c of orgCentres) { counts.set(c.code, blank()); names.set(c.code, c.name) }
  for (const row of searched) {
    const c = counts.get(row.centerCode) ?? blank()
    const kind = isTractorTicket(row) ? c.tractors : c.trucks
    c.count += 1
    kind.tickets += 1
    if (row.netWeightKg != null) { c.netKg += row.netWeightKg; kind.netKg += row.netWeightKg }
    counts.set(row.centerCode, c)
    names.set(row.centerCode, row.centerName)
  }
  // The cane the centres send on to the mill is weighed again at the Factory
  // (a CANE_TRANSFER's factory pair). Those trucks are the Factory's cane in
  // too (operator, 2026-11-03), at the Factory's weight; the ticket stays its
  // centre's, so `count` and the grid are unchanged and the day's totals
  // never count it twice.
  const factoryCode = [...names.entries()].find(([, n]) => /FACTORY/i.test(n))?.[0]
  const factory = factoryCode != null ? counts.get(factoryCode) : undefined
  if (factory) {
    for (const row of searched) {
      if (row.category !== 'CANE_TRANSFER' || row.centerCode === factoryCode || row.factoryNetWeightKg == null) continue
      const kind = isTractorTicket(row) ? factory.tractors : factory.trucks
      kind.tickets += 1
      kind.netKg += row.factoryNetWeightKg
      factory.netKg += row.factoryNetWeightKg
      factory.fromCentres.tickets += 1
      factory.fromCentres.netKg += row.factoryNetWeightKg
    }
  }
  const centres = [...counts.entries()]
    .map(([code, c]) => ({ code, name: names.get(code) ?? `Centre ${code}`, ...c }))
    .sort((a, b) => a.code - b.code)

  // ── narrow to what the grid is showing ────────────────────────────────────
  let rows = searchedAll
  if (q.centre != null) rows = rows.filter(r => r.centerCode === q.centre)

  // Newest first for the grid — the reverse of the order the sequence needed.
  const dto = rows
    .map(r => toDto(r, seqOf.get(r.id) ?? 1, ticketsOf.get(r.id) ?? 1, gapOf.get(r.id) ?? null))
    .reverse()


  return {
    day,
    centres,
    stats,
    rows:    dto,
    matched: dto.length,
    total:   all.length,
    captured: captured
      ? { first: captured.first.toISOString(), last: captured.last.toISOString() }
      : null,
  }
}

/**
 * What kind of vehicle a unit is, as the reports head it (Trucks, Lorries, …),
 * and whether it is a truck. Pure, with no imports, so the probe-health build
 * (modules/fuel) can use it without loading the report services.
 *
 * Moved here from movement-report, tat-fuel-report and probe-disconnection
 * (7 Nov 2026), which re-export it unchanged.
 */

const TYPE_HEADING: Record<string, string> = {
  TRUCK: 'Trucks', LORRY: 'Lorries', TRACTOR: 'Tractors', TRAILER: 'Trailers', PLANT: 'Plant',
  SALOON: 'Saloons', BUS: 'Buses', COMPANY_VEHICLE: 'Company vehicles', UNSPECIFIED: 'Other',
}
export function typeHeading(type: string | null | undefined): string {
  const t = String(type ?? 'UNSPECIFIED').toUpperCase()
  return TYPE_HEADING[t] ?? t.charAt(0) + t.slice(1).toLowerCase().replace(/_/g, ' ')
}

/** A road registration; KTC.. is a tractor, KHMA a machine, KM.. a motorcycle. */
export const ROAD_PLATE = /^K(?!TC|HM|M)[A-Z]{2}\s*\d{3}[A-Z]$/i
/** Named for what it is, on a road plate like any truck's. */
const NOT_A_TRUCK = /land\s*cruiser|hilux|prado|pick\s*-?\s*up|double\s*cab/i
/** The kind of vehicle: its type, and an untyped unit on a road plate is a truck. Pure. */
export function vehicleHeading(v: { type: string; plate: string; name: string }): string {
  return v.type === 'UNSPECIFIED' && ROAD_PLATE.test(v.plate) && !NOT_A_TRUCK.test(v.name) ? 'Trucks' : typeHeading(v.type)
}

/** A prime mover, by its name on the register: every one is on the report (operator, 4 Nov 2026). */
const PRIME_MOVER = /prime[\s-]*mover/i
export const isPrimeMover = (name: string) => PRIME_MOVER.test(name)
export const PRIME_MOVERS = 'Prime Movers'

/**
 * Organisations whose prime movers are the list they gave, by plate, not their names (operator,
 * 30 Nov 2026: "prime mover reports should only include the units i shared"). Sukari's 47: 15
 * SINO ZZ4257 units not named "prime mover" are on it; 7 units named so are not (KBT 892Z,
 * KBU 789J, KBV 726C, KCB 806N, KCR 713F, KCW 863K, KCX 796S). Other organisations keep the name.
 */
export const PRIME_MOVER_LISTS: Readonly<Record<string, readonly string[]>> = {
  SUKARI: [
    'KBU715P', 'KBU723P', 'KCB805N', 'KCR710F', 'KCR714F', 'KCW861K', 'KCW862K', 'KCW864K',
    'KCW865K', 'KCX788S', 'KCX789S', 'KCX790S', 'KCX792S', 'KCX793S', 'KCX794S', 'KCX795S',
    'KCX797S', 'KCX798S', 'KCX799S', 'KCX801S', 'KCX802S', 'KCX803S', 'KDL182X', 'KDL201X',
    'KDL206X', 'KDL207X', 'KDL208X', 'KDL214X', 'KDL224X', 'KDL230X', 'KDL231X', 'KDL237X',
    'KDL240X', 'KDL241X', 'KDL244X', 'KDL248X', 'KDL249X', 'KDL705E', 'KDL706E', 'KDL708E',
    'KDL709E', 'KDL710E', 'KDL712E', 'KDL713E', 'KDL714E', 'KDL715E', 'KDL716E',
  ],
}

const plateKey = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
/** A road plate written in a unit's name ("Faw Prime Mover CA4181 KCX 788S" → KCX788S). */
const PLATE_IN_NAME = /\bK[A-Z]{2}\s*\d{3}\s*[A-Z]\b/i

/**
 * The organisation's prime mover test: on its list by plate where it has one; by name everywhere
 * else. A unit with a registration is judged by it alone: Sukari's trailers carry their prime
 * mover's plate in their names ("SUKARI-TRAILER 60m-ZH1581-KDL 244X", operator 30 Nov 2026), and
 * are not prime movers. The plate in the name only stands in for a missing registration. Pure.
 */
export function primeMoverTest(orgCode: string | null | undefined): (v: { plate: string | null; name: string }) => boolean {
  const list = PRIME_MOVER_LISTS[String(orgCode ?? '').toUpperCase()]
  if (!list) return (v) => isPrimeMover(v.name)
  const keys = new Set(list.map(plateKey))
  return (v) => {
    const own = plateKey(v.plate)
    return own ? keys.has(own) : keys.has(plateKey(v.name.match(PLATE_IN_NAME)?.[0]))
  }
}

/** Named a light vehicle, whatever its plate or type says. */
const LIGHT_VEHICLE = /(?:^|[\s-])LV(?:[\s-]|$)/i
/** A truck: the reports' own heading for one, or a prime mover by its name. Pure. */
export function isTruck(v: { type: string; plate: string; name: string }): boolean {
  return !LIGHT_VEHICLE.test(v.name) && (['Trucks', 'Lorries'].includes(vehicleHeading(v)) || isPrimeMover(v.name))
}

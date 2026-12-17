import type { FuelTarget } from './fuel-target-rates.js'

/**
 * Menengai's APPROVED OPERATIONAL RATES (operator, 17 Dec 2026).
 *
 * "The target fuel consumption rates indicated in the report are not
 * standardized to the rates currently applied during our fuelling operations."
 * These are the rates he sent, and for Menengai they are the ONLY source of a
 * target: not the per-unit standard typed against a vehicle, not the older
 * FUEL_RATES_FOR_FLEET_2 sheets. A unit whose class has no approved rate shows
 * no target at all rather than a figure nobody has agreed (his decision).
 *
 * ## Where a unit's class comes from
 *
 * `MORL FLEET.xlsx`, which he sent on 17 December: one row per unit with a TYPE
 * column. The platform records no model for any of Menengai's 239 active units
 * and their names carry none of these words, so the sheet is the only thing
 * that knows a HINO from a TATA. 217 of the 239 match it by plate; the 22 that
 * do not are gensets, excavators, JCBs, the logger and four road plates.
 *
 * The table below is the TYPE column for the classes that HAVE a rate - 251
 * plates. It is a snapshot, as `VEHICLE_RATES` already is: when the fleet
 * changes, this is regenerated from the sheet.
 *
 * ## The ACTROS families
 *
 * His list names two by plate rather than by class: ACTROS 3350 (the KBTs) at
 * 1.6 and ACTROS 3340 (the KCAs) at 1.8. Asked which wins where they disagree
 * with the TYPE - KCA 918P is a tanker, so 2.5 by class and 1.8 by family - he
 * chose the family. They are applied only to the HAULAGE classes, FG and
 * TANKER: KBT 049B and KBT 069B are pick-ups in the same sheet, and an ACTROS
 * rate on a pick-up would be nonsense.
 */

/** km/L by the fleet sheet's TYPE. */
export const MORL_TYPE_RATES: Record<string, number> = {
  TANKER: 2.5,      // "All CPOs = 2.5"
  FG: 1.8,          // "MAN F.G = 1.8"
  HINO: 5.5,
  HYUNDAI: 7.5,
  MANCLA: 3.5,      // "MAN CLA = 3.5"
  FN: 3.6,
  TATA: 3.8,
  FH: 5.5,
  'PICK UP': 8,     // "PICK = 8"
  PROBOX: 10,
}

/** The classes a plate family may override: the haulage fleet, not the light vehicles. */
const HAULAGE = new Set(['FG', 'TANKER'])

/** ACTROS 3350 and 3340, named by plate in his list. Applied within HAULAGE only. */
export const MORL_FAMILY_RATES: Record<string, number> = {
  KBT: 1.6,   // ACTROS 3350
  KCA: 1.8,   // ACTROS 3340
}

/** MORL FLEET.xlsx, the TYPE column, by plate with the spaces taken out. */
export const MORL_TYPE_BY_PLATE: Record<string, string> = {
  'KAX536U': 'FH', 'KBB161G': 'FH', 'KBB880A': 'FN', 'KBE726E': 'FH', 'KBG388E': 'FN', 'KBG389E': 'FN',
  'KBT049B': 'PICK UP', 'KBT069B': 'PICK UP', 'KBT112R': 'FG', 'KBT113R': 'FG', 'KBT114R': 'FG',
  'KBT116R': 'FG', 'KBT117R': 'FG', 'KBT119R': 'FG', 'KBT255D': 'TATA', 'KBT678G': 'PICK UP',
  'KBT789H': 'PICK UP', 'KBV493A': 'TATA', 'KBV493K': 'TATA', 'KBV678M': 'PICK UP', 'KBX667R': 'PICK UP',
  'KBX668R': 'PICK UP', 'KBY003A': 'FG', 'KBY006A': 'FG', 'KBY009A': 'FG', 'KBY010A': 'FG', 'KBY011A': 'FG',
  'KBY012A': 'FG', 'KBY345B': 'PICK UP', 'KBY594Q': 'FG', 'KBY710G': 'TATA', 'KBY769G': 'TATA',
  'KBZ911V': 'FN', 'KCA223M': 'FG', 'KCA224M': 'FG', 'KCA225M': 'FG', 'KCA226M': 'FG', 'KCA227M': 'FG',
  'KCA456U': 'FG', 'KCA915P': 'FG', 'KCA917P': 'FG', 'KCA918P': 'TANKER', 'KCA919P': 'FG', 'KCB100Y': 'TATA',
  'KCB101Y': 'TATA', 'KCB123P': 'HYUNDAI', 'KCB234J': 'HYUNDAI', 'KCB303Z': 'FG', 'KCB345K': 'HYUNDAI',
  'KCC345A': 'PICK UP', 'KCC348A': 'PICK UP', 'KCC385Z': 'FG', 'KCC386Z': 'TANKER', 'KCC428K': 'PICK UP',
  'KCC431K': 'PICK UP', 'KCD456X': 'PROBOX', 'KCE046Q': 'PROBOX', 'KCE780B': 'PROBOX', 'KCF028Q': 'PROBOX',
  'KCF073Q': 'PROBOX', 'KCF180A': 'TANKER', 'KCF181A': 'TANKER', 'KCF182A': 'TANKER', 'KCF183A': 'TANKER',
  'KCF184A': 'FG', 'KCF185A': 'TANKER', 'KCF186A': 'TANKER', 'KCF186W': 'PROBOX', 'KCF187A': 'TANKER',
  'KCF235C': 'PROBOX', 'KCF483V': 'PICK UP', 'KCF567J': 'PROBOX', 'KCF740D': 'PROBOX', 'KCF750B': 'PROBOX',
  'KCF851C': 'PROBOX', 'KCF906D': 'PROBOX', 'KCF931D': 'PROBOX', 'KCG223A': 'PROBOX', 'KCG271A': 'PROBOX',
  'KCG527E': 'PROBOX', 'KCG549E': 'PROBOX', 'KCG625N': 'PROBOX', 'KCG638N': 'PROBOX', 'KCH012A': 'TANKER',
  'KCH045A': 'TANKER', 'KCH123B': 'TANKER', 'KCH137K': 'MANCLA', 'KCH297K': 'MANCLA', 'KCH463T': 'HINO',
  'KCH467T': 'HINO', 'KCH470T': 'HINO', 'KCH473T': 'HINO', 'KCH474T': 'HINO', 'KCH502T': 'HINO',
  'KCK234F': 'TANKER', 'KCK345G': 'TANKER', 'KCK456G': 'TANKER', 'KCL016Z': 'PROBOX', 'KCL234M': 'PROBOX',
  'KCL610D': 'PROBOX', 'KCL968R': 'PROBOX', 'KCM123T': 'TANKER', 'KCM234S': 'TANKER', 'KCM234W': 'TANKER',
  'KCM810H': 'FG', 'KCN345B': 'TANKER', 'KCN901F': 'TANKER', 'KCN902F': 'TANKER', 'KCN903F': 'TANKER',
  'KCN904F': 'TANKER', 'KCN906F': 'TANKER', 'KCN907F': 'TANKER', 'KCN908F': 'TANKER', 'KCN909F': 'TANKER',
  'KCN910F': 'TANKER', 'KCN911F': 'TANKER', 'KCN912F': 'TANKER', 'KCN913F': 'TANKER', 'KCN914F': 'TANKER',
  'KCN916F': 'TANKER', 'KCP042S': 'FG', 'KCP043S': 'FG', 'KCP044S': 'FG', 'KCP065V': 'FG', 'KCP070P': 'FG',
  'KCP071P': 'FG', 'KCP073P': 'FG', 'KCP075P': 'FG', 'KCP077P': 'FG', 'KCP086P': 'FG', 'KCP104P': 'FG',
  'KCP129P': 'FG', 'KCP131P': 'FG', 'KCP132P': 'FG', 'KCP133P': 'FG', 'KCP134P': 'FG', 'KCP135P': 'FG',
  'KCP136P': 'FG', 'KCP145P': 'FG', 'KCS071M': 'HINO', 'KCS072M': 'HINO', 'KCS074M': 'HINO', 'KCS075M': 'HINO',
  'KCS076M': 'HINO', 'KCS077M': 'HINO', 'KCS078M': 'HINO', 'KCS081M': 'HINO', 'KCS082M': 'HINO',
  'KCS088M': 'HINO', 'KCS840R': 'PROBOX', 'KCS842R': 'PROBOX', 'KCS843R': 'PROBOX', 'KCT346W': 'MANCLA',
  'KCT347W': 'MANCLA', 'KCT348W': 'MANCLA', 'KCT358W': 'MANCLA', 'KCT507W': 'TANKER', 'KCT508W': 'TANKER',
  'KCT509W': 'TANKER', 'KCT510W': 'TANKER', 'KCT511W': 'TANKER', 'KCT512W': 'TANKER', 'KCU258L': 'MANCLA',
  'KCU259L': 'MANCLA', 'KCV029A': 'TANKER', 'KCV033A': 'TANKER', 'KCV036A': 'TANKER', 'KCV039A': 'TANKER',
  'KCV041A': 'TANKER', 'KCV042A': 'TANKER', 'KCV044A': 'TANKER', 'KCV051A': 'TANKER', 'KCV052A': 'TANKER',
  'KCV053A': 'TANKER', 'KCV056A': 'TANKER', 'KCV070A': 'TANKER', 'KCV071A': 'TANKER', 'KCV901D': 'TANKER',
  'KCW193E': 'MANCLA', 'KCW475E': 'MANCLA', 'KCX740D': 'PROBOX', 'KCX749D': 'PROBOX', 'KCX943E': 'PROBOX',
  'KCY074M': 'PROBOX', 'KCY082M': 'PROBOX', 'KCY403S': 'PROBOX', 'KCY599Z': 'PROBOX', 'KCZ288C': 'PROBOX',
  'KCZ290C': 'PROBOX', 'KCZ673E': 'PROBOX', 'KDE017U': 'HINO', 'KDE018U': 'HINO', 'KDE021U': 'HINO',
  'KDE023U': 'HINO', 'KDE120E': 'HYUNDAI', 'KDE121E': 'HYUNDAI', 'KDE122E': 'HYUNDAI', 'KDE123E': 'HYUNDAI',
  'KDE125E': 'HYUNDAI', 'KDE126E': 'HYUNDAI', 'KDE127E': 'HYUNDAI', 'KDE128E': 'HYUNDAI', 'KDE129E': 'HYUNDAI',
  'KDE130E': 'HYUNDAI', 'KDE131E': 'HYUNDAI', 'KDE132E': 'HYUNDAI', 'KDE133E': 'HYUNDAI', 'KDE134E': 'HYUNDAI',
  'KDE135E': 'HYUNDAI', 'KDE136E': 'HYUNDAI', 'KDE137E': 'HYUNDAI', 'KDE138E': 'HYUNDAI', 'KDE139E': 'HYUNDAI',
  'KDE140E': 'HYUNDAI', 'KDE141E': 'HYUNDAI', 'KDE142E': 'HYUNDAI', 'KDE143E': 'HYUNDAI', 'KDE144E': 'HYUNDAI',
  'KDE145E': 'HYUNDAI', 'KDE228P': 'HINO', 'KDE229P': 'HINO', 'KDE230P': 'HINO', 'KDE231P': 'HINO',
  'KDE240P': 'HINO', 'KDE254P': 'HINO', 'KDE264S': 'HINO', 'KDE265S': 'HINO', 'KDE267P': 'HINO',
  'KDE268P': 'HINO', 'KDE275S': 'HINO', 'KDJ083J': 'HINO', 'KDJ099J': 'HINO', 'KDJ105J': 'HINO',
  'KDJ106J': 'HINO', 'KDJ107J': 'HINO', 'KDJ108J': 'HINO', 'KDM098L': 'HINO', 'KDM119L': 'HINO',
  'KDM124L': 'HINO', 'KDM125L': 'HINO', 'KDM127L': 'HINO', 'KDM128L': 'HINO', 'KDM129L': 'HINO',
  'KDM130L': 'HINO', 'KDM135L': 'HINO', 'KDM138L': 'HINO', 'KDM139L': 'HINO', 'KDM140L': 'HINO',
  'KDM144L': 'HINO', 'KDM148L': 'HINO', 'KDM154L': 'HINO',
}

const key = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '')

/**
 * The approved rate for one unit, or null when the sheet does not class it or
 * its class has no agreed rate.
 */
export function morlTarget(plate: string | null | undefined): FuelTarget | null {
  const type = MORL_TYPE_BY_PLATE[key(plate)]
  if (!type) return null
  const family = HAULAGE.has(type) ? MORL_FAMILY_RATES[key(plate).slice(0, 3)] : undefined
  const kmPerL = family ?? MORL_TYPE_RATES[type]
  if (kmPerL == null) return null
  return { kmPerL, words: kmPerL.toFixed(2), type, source: 'approved' }
}

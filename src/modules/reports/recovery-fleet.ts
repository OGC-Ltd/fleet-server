/**
 * The recovery fleet, by registration — the one list.
 *
 * It lived in the service while the query schema kept its own copy of the same
 * four plates as a `z.enum`, so adding a vehicle to the report without adding
 * it to the enum would have left the page's picker rejecting it (16 Dec 2026).
 * Both now read this.
 *
 * `recoveryType` is typed in here, not read off the vehicle: nothing on a
 * vehicle's record says whether it is sent out to a breakdown or to a puncture.
 *
 * The page keeps the same list for its picker (new-ui RecoveryReport); a plate
 * added here is added there too.
 */
export const RECOVERY_VEHICLES = [
  { plate: 'KDX 130Y', recoveryType: 'mechanical' },
  { plate: 'KCS 969P', recoveryType: 'mechanical' },
  { plate: 'KDC 099U', recoveryType: 'mechanical' },
  // Added 16 Dec 2026 on the operator's word. Mechanical until they say
  // otherwise ("can we define it later?"): three of the four others are, and
  // the kind is this one line.
  { plate: 'KDM 337M', recoveryType: 'mechanical' },
  { plate: 'KDX 131Y', recoveryType: 'puncture' },
] as const

export type RecoveryVehiclePlate = (typeof RECOVERY_VEHICLES)[number]['plate']

/** The plates, for the query schema's enum. Never empty, so zod is happy. */
export const RECOVERY_PLATES = RECOVERY_VEHICLES.map(v => v.plate) as unknown as [RecoveryVehiclePlate, ...RecoveryVehiclePlate[]]

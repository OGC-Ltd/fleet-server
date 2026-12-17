export type FuelLogRow = { day: string; plateKey: string; litres: number }
export type FuelLogUnit = { id: string; plateKey: string }

export const normalisePlateKey = (plate: string) => plate.toUpperCase().replace(/[^A-Z0-9]/g, '')

/** Sum the selected master sheet's fills by unit for an inclusive fleet-day range. */
export function sumActualFills(
  rows: FuelLogRow[],
  fromDay: string,
  toDay: string,
  units: FuelLogUnit[],
): Map<string, number> {
  const vehiclesByPlate = new Map<string, string[]>()
  for (const unit of units) {
    vehiclesByPlate.set(unit.plateKey, [...(vehiclesByPlate.get(unit.plateKey) ?? []), unit.id])
  }
  const byVehicle = new Map<string, number>()
  for (const row of rows) {
    if (row.day < fromDay || row.day > toDay || !Number.isFinite(row.litres) || row.litres < 0) continue
    for (const vehicleId of vehiclesByPlate.get(row.plateKey) ?? []) {
      byVehicle.set(vehicleId, (byVehicle.get(vehicleId) ?? 0) + row.litres)
    }
  }
  return byVehicle
}

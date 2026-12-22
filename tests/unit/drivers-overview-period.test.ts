import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { driversOverview } from '../../src/modules/analytics/analytics.repository.js'
import { driversOverviewQuerySchema } from '../../src/modules/analytics/analytics.schema.js'

const trip = (beganAt: string, km: number, kg: number) => ({
  driverId: 'd1', vehicleId: 'v1', beganAt: new Date(beganAt), endedAt: new Date(beganAt),
  mileageKm: km, durationSeconds: 3600, finalLocation: null,
  vehicle: { registrationPlate: 'KDL 249X', name: null, vehicleType: 'TRUCK' },
  route: null, cargoManifest: { arrivalWeightKg: kg, declaredWeightKg: kg },
})

beforeEach(() => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  ;(prismaMock.user.findMany as any).mockResolvedValue([
    { id: 'd1', fullName: 'David Okoth', status: 'ACTIVE', driverRatingScore: null, licenceNumber: null, employeeId: null },
  ])
  ;(prismaMock.trip.findMany as any).mockResolvedValue([
    trip('2026-11-20T08:00:00+03:00', 100, 10_000),
    trip('2026-12-01T08:00:00+03:00', 50, 20_000),
    trip('2026-12-10T23:30:00+03:00', 30, 5_000),
    trip('2026-12-11T00:30:00+03:00', 70, 7_000),
  ])
  ;(prismaMock.fuelTheft.findMany as any).mockResolvedValue([])
  ;(prismaMock.speedingIncident.findMany as any).mockResolvedValue([])
  ;(prismaMock.vehicleAssignment.findMany as any).mockResolvedValue([])
  ;(prismaMock.providerAlert.findMany as any).mockResolvedValue([])
  /* eslint-enable @typescript-eslint/no-explicit-any */
})

describe('driversOverview with a period', () => {
  it('counts the roster row and the detail over the period only, EAT days', async () => {
    const out = await driversOverview('org_1', 0, { from: '2026-12-01', to: '2026-12-10' })
    expect(out.period).toEqual({ from: '2026-12-01', to: '2026-12-10' })
    expect(out.windowDays).toBe(10)
    const row = out.drivers[0]!
    expect(row.trips).toBe(2)
    expect(row.mileageKm).toBe(80)
    expect(row.tonnes).toBe(25)
    expect(out.details['d1']!.totals.trips).toBe(2)
    expect(out.details['d1']!.totals.windowDays).toBe(10)
  })

  it('dates each day in EAT, so a trip just after midnight stays in the period', async () => {
    const out = await driversOverview('org_1', 0, { from: '2026-12-01', to: '2026-12-11' })
    const days = out.details['d1']!.byDay.map(d => d.day)
    expect(days).toEqual(['2026-12-01', '2026-12-10', '2026-12-11'])
  })

  it('keeps the whole record without one', async () => {
    const out = await driversOverview('org_1', 90)
    expect(out.period).toBeUndefined()
    expect(out.drivers[0]!.trips).toBe(4)
  })
})

describe('driversOverviewQuerySchema', () => {
  it('takes both ends or neither, in order, within a year', () => {
    expect(driversOverviewQuerySchema.safeParse({ from: '2026-12-01', to: '2026-12-10' }).success).toBe(true)
    expect(driversOverviewQuerySchema.safeParse({ days: '90' }).success).toBe(true)
    expect(driversOverviewQuerySchema.safeParse({ from: '2026-12-01' }).success).toBe(false)
    expect(driversOverviewQuerySchema.safeParse({ from: '2026-12-10', to: '2026-12-01' }).success).toBe(false)
    expect(driversOverviewQuerySchema.safeParse({ from: '2025-01-01', to: '2026-12-10' }).success).toBe(false)
  })
})

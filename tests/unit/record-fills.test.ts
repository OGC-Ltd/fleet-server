/**
 * Filing an organisation's own fuel records off a reconciliation sheet, and
 * taking a filing back. The rows are Aquamist's, from the sheet the operator
 * reconciles (Sigona and Msa, 1 Dec 2026).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { resetPrismaMock } from '../../src/lib/__mocks__/prisma.js'
import { coveredPairs, daysBetween, plateKeyOf, prepare, spanOf } from '../../src/modules/fuel/record-fills.js'
import { fileRecords, removeUpload } from '../../src/modules/fuel/record-fills.service.js'
import { recordFillsSchema } from '../../src/modules/fuel/fuel.schema.js'

const SHEET = {
  name: 'Sigona',
  rows: [
    { row: 1, plate: 'KCJ 100X', day: '2025-11-03', litres: 40 },
    { row: 2, plate: 'KBY 767G', day: '2025-12-20', litres: 178.02 },
    { row: 3, plate: 'KBY 767G', day: '2026-01-22', litres: 236.86 },
  ],
}
const actor = { id: 'u1', name: 'Reuben' }
const file = { fileName: 'Fuel Recon-Aqmst (Sigona).xlsx', fileSha256: 'a'.repeat(64) }

const vehicles = [
  { id: 'v-kcj', registrationPlate: 'KCJ 100X', isActive: true },
  { id: 'v-kby', registrationPlate: 'KBY-767G', isActive: true },
]

beforeEach(() => {
  resetPrismaMock()
  prismaMock.vehicle.findMany.mockResolvedValue(vehicles as never)
  prismaMock.fuelRecordUpload.create.mockResolvedValue({ id: 'up1' } as never)
  prismaMock.fuelRecordFill.deleteMany.mockResolvedValue({ count: 0 } as never)
  prismaMock.fuelRecordFill.createMany.mockResolvedValue({ count: 0 } as never)
})

describe('reading a sheet', () => {
  it('drops the rows that are not a fuelling, and keeps litres to the hundredth', () => {
    const got = prepare([{ name: 'Sigona', rows: [
      { row: 1, plate: 'KCJ 100X', day: '2025-11-03', litres: 40.005 },
      { row: 2, plate: '   ', day: '2025-11-03', litres: 10 },        // a blank Reg No
      { row: 3, plate: 'KCJ 100X', day: '2025-11-03', litres: 0 },    // nothing put in
      { row: 4, plate: 'KCJ 100X', day: '03/11/2025', litres: 10 },   // not a day we can read
    ] }])
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({ plate: 'KCJ 100X', plateKey: 'KCJ100X', day: '2025-11-03', litres: 40.01, sheetRow: 1 })
  })

  it('folds a plate the way the probe side folds it, so the two always agree', () => {
    expect(plateKeyOf('KBY-767G')).toBe(plateKeyOf('kby 767g'))
  })

  it('reports the span it covers, and the unit-days it owns', () => {
    const fills = prepare([SHEET, { name: 'Msa', rows: [{ row: 1, plate: 'KCJ 100X', day: '2025-11-03', litres: 12 }] }])
    expect(spanOf(fills)).toEqual({ from: '2025-11-03', to: '2026-01-22' })
    // KCJ 100X on 3 Nov is named by both sheets and is one pair, not two
    expect(coveredPairs(fills)).toHaveLength(3)
    expect(spanOf([])).toEqual({ from: null, to: null })
    expect(daysBetween('2026-11-29', '2026-12-01')).toEqual(['2026-11-29', '2026-11-30', '2026-12-01'])
  })

  it('refuses a body that is not a sheet of rows', () => {
    expect(recordFillsSchema.safeParse({ ...file, sheets: [SHEET] }).success).toBe(true)
    expect(recordFillsSchema.safeParse({ ...file, fileSha256: 'nope', sheets: [SHEET] }).success).toBe(false)
    expect(recordFillsSchema.safeParse({ ...file, sheets: [] }).success).toBe(false)
    expect(recordFillsSchema.safeParse({ ...file, sheets: [{ name: 'S', rows: [{ row: 1, plate: 'X', day: '3/11/2025', litres: 1 }] }] }).success).toBe(false)
  })
})

describe('filing records', () => {
  it('matches each row to its unit and stores the rest unmatched', async () => {
    const out = await fileRecords('org1', { ...file, sheets: [SHEET, { name: 'Msa', rows: [
      { row: 1, plate: 'KDM 148L', day: '2026-01-10', litres: 69.03 },   // no unit of ours
    ] }] }, actor, null)

    expect(out).toMatchObject({ uploadId: 'up1', rows: 4, units: 3, unmatched: 1, from: '2025-11-03', to: '2026-01-22' })
    const written = prismaMock.fuelRecordFill.createMany.mock.calls[0]![0]!.data as Array<Record<string, unknown>>
    expect(written.map(r => r.vehicleId)).toEqual(['v-kcj', 'v-kby', 'v-kby', null])
    expect(written[3]).toMatchObject({ plate: 'KDM 148L', sheetName: 'Msa', uploadId: 'up1' })
  })

  it('replaces the unit-days it names, and only those', async () => {
    await fileRecords('org1', { ...file, sheets: [SHEET] }, actor, null)
    const where = prismaMock.fuelRecordFill.deleteMany.mock.calls[0]![0]!.where as { organisationId: string; OR: unknown[] }
    expect(where.organisationId).toBe('org1')
    // three unit-days on the sheet — never a date range, so a day it is silent
    // about keeps whatever filed it
    expect(where.OR).toEqual([
      { plateKey: 'KCJ100X', day: '2025-11-03' },
      { plateKey: 'KBY767G', day: '2025-12-20' },
      { plateKey: 'KBY767G', day: '2026-01-22' },
    ])
  })

  it('records who filed it, the file, and the sheets it came from', async () => {
    await fileRecords('org1', { ...file, sheets: [SHEET] }, actor, null)
    expect(prismaMock.fuelRecordUpload.create.mock.calls[0]![0]!.data).toMatchObject({
      organisationId: 'org1', fileName: file.fileName, sheetNames: ['Sigona'],
      rowCount: 3, fromDay: '2025-11-03', toDay: '2026-01-22', unmatchedCount: 0,
      uploadedById: 'u1', uploadedBy: 'Reuben',
    })
  })

  it('leaves a unit outside the caller\'s scope unmatched rather than filing for it', async () => {
    const out = await fileRecords('org1', { ...file, sheets: [SHEET] }, actor, new Set(['v-kcj']))
    expect(out.unmatched).toBe(2)
    const written = prismaMock.fuelRecordFill.createMany.mock.calls[0]![0]!.data as Array<Record<string, unknown>>
    expect(written.map(r => r.vehicleId)).toEqual(['v-kcj', null, null])
  })

  it('refuses a sheet with nothing on it to file', async () => {
    await expect(fileRecords('org1', { ...file, sheets: [{ name: 'Sigona', rows: [] }] }, actor, null))
      .rejects.toThrow(/no rows/)
    expect(prismaMock.fuelRecordUpload.create).not.toHaveBeenCalled()
  })

  it('refuses a span no reconciliation sheet should carry', async () => {
    const rows = [
      { row: 1, plate: 'KCJ 100X', day: '2024-01-01', litres: 10 },
      { row: 2, plate: 'KCJ 100X', day: '2026-01-01', litres: 10 },
    ]
    await expect(fileRecords('org1', { ...file, sheets: [{ name: 'S', rows }] }, actor, null))
      .rejects.toThrow(/at most 400 days/)
  })
})

describe('taking a filing back', () => {
  it('removes that upload\'s rows and marks the upload removed, keeping it on the record', async () => {
    prismaMock.fuelRecordUpload.findFirst.mockResolvedValue({ id: 'up1', removedAt: null } as never)
    prismaMock.fuelRecordFill.deleteMany.mockResolvedValue({ count: 3 } as never)
    prismaMock.fuelRecordUpload.update.mockResolvedValue({} as never)

    expect(await removeUpload('org1', 'up1', 'u1')).toEqual({ uploadId: 'up1', removed: 3 })
    expect(prismaMock.fuelRecordFill.deleteMany).toHaveBeenCalledWith({ where: { uploadId: 'up1', organisationId: 'org1' } })
    expect(prismaMock.fuelRecordUpload.update.mock.calls[0]![0]!.data).toMatchObject({ removedById: 'u1' })
  })

  it('will not touch an upload of another organisation', async () => {
    prismaMock.fuelRecordUpload.findFirst.mockResolvedValue(null as never)
    await expect(removeUpload('org1', 'up-elsewhere', 'u1')).rejects.toThrow(/No such upload/)
    expect(prismaMock.fuelRecordFill.deleteMany).not.toHaveBeenCalled()
  })
})

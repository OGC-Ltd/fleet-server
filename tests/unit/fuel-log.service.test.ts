import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/modules/report-days/report-days.store.js', () => ({ dropWeek: vi.fn(async () => {}) }))
vi.mock('../../src/lib/uploads.js', async (orig) => {
  const real = await orig<typeof import('../../src/lib/uploads.js')>()
  return {
    ...real,
    putFile: vi.fn(async (key: string, body: Buffer, type: string) => ({ key, size: body.length, type, sha256: 'abc' })),
    removeFile: vi.fn(async () => {}),
    fileUrl: vi.fn(async () => ({ url: 'https://bucket.s3/presigned', expiresIn: 300 })),
  }
})

import { prismaMock } from '../helpers/prisma.mock.js'
import { current, save, fileLink } from '../../src/modules/fuel-log/fuel-log.service.js'
import { saveFuelLogSchema } from '../../src/modules/fuel-log/fuel-log.schema.js'
import * as uploads from '../../src/lib/uploads.js'
import { dropWeek } from '../../src/modules/report-days/report-days.store.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const u = uploads as any
const rows = [
  { day: '2026-12-10', plateKey: 'KCM123T', litres: 12.5 },
  { day: '2026-12-17', plateKey: 'KZZ999Z', litres: 8 },
]
const xlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('workbook bytes')]).toString('base64')
const body = saveFuelLogSchema.parse({
  fileName: 'fuel-log.xlsx',
  file: xlsx,
  rows,
  read: rows.length,
  skipped: { noDate: 1, outOfRange: 2, noLitres: 3, noUnit: 4, sheets: 9 },
  sheets: [
    { name: 'Sheet1', status: 'read', read: rows.length, skipped: 10 },
    { name: '2023', status: 'skipped', read: 0, skipped: 3875, reason: 'Master sheet only' },
  ],
})
const saved = {
  id: 'fl1', fileName: body.fileName, readCount: body.read, skipped: body.skipped, sheets: body.sheets,
  unmatchedPlateCount: 1, createdAt: new Date('2026-12-17T14:00:00Z'), uploadedByName: 'Ann',
  fileKey: 'fuel-logs/org1/2026/12/17/140000-aa-fuel-log.xlsx',
}

describe('Menengai fuel-log uploads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    p.organisation.findUnique.mockResolvedValue({ code: 'MENENGAI' })
    p.vehicle.findMany.mockResolvedValue([{ registrationPlate: 'KCM 123T' }])
    p.fuelLogVersion.findMany.mockResolvedValue([saved])
    p.fuelLogVersion.create.mockResolvedValue({})
  })

  it('keeps parsed rows and the workbook as a new organisation-scoped history entry', async () => {
    const got = await save('org1', { id: 'u1', name: 'Ann' }, body)
    const data = p.fuelLogVersion.create.mock.calls[0][0].data

    expect(data).toMatchObject({
      organisationId: 'org1', fileName: 'fuel-log.xlsx', rows, readCount: 2,
      skipped: body.skipped, sheets: body.sheets, unmatchedPlateCount: 1,
      uploadedById: 'u1', uploadedByName: 'Ann',
    })
    expect(u.putFile.mock.calls[0][0]).toMatch(/^fuel-logs\/org1\//)
    expect(data.fileKey).toBe(u.putFile.mock.calls[0][0])
    expect(got.current).toMatchObject({ fileName: 'fuel-log.xlsx', count: 2, unmatchedPlateCount: 1, file: true })
    expect(dropWeek).toHaveBeenCalledWith('fuelConsumption', 'org1')
  })

  it('refuses other organisations and non-xlsx uploads before storing anything', async () => {
    p.organisation.findUnique.mockResolvedValueOnce({ code: 'SUKARI' })
    await expect(current('other-org')).rejects.toThrow(/not found/)
    expect(p.fuelLogVersion.findMany).not.toHaveBeenCalled()

    await expect(save('org1', { id: 'u1', name: 'Ann' }, { ...body, file: Buffer.from('not xlsx').toString('base64') }))
      .rejects.toThrow(/not an Excel workbook/)
    expect(u.putFile).not.toHaveBeenCalled()
    expect(p.fuelLogVersion.create).not.toHaveBeenCalled()
  })

  it('removes the stored workbook if the history row cannot be written', async () => {
    p.fuelLogVersion.create.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(save('org1', { id: 'u1', name: 'Ann' }, body)).rejects.toThrow('database unavailable')
    expect(u.removeFile).toHaveBeenCalledWith(u.putFile.mock.calls[0][0])
  })

  it('generates a download link only for the organisation’s own file', async () => {
    p.fuelLogVersion.findFirst.mockResolvedValueOnce({ fileKey: saved.fileKey, fileName: saved.fileName })
    expect(await fileLink('org1', 'fl1')).toEqual({
      fileName: saved.fileName, url: 'https://bucket.s3/presigned', expiresIn: 300,
    })
    expect(p.fuelLogVersion.findFirst.mock.calls[0][0].where).toEqual({ id: 'fl1', organisationId: 'org1' })
  })

  it('validates sheet rows and exact read counts before an upload is accepted', () => {
    expect(saveFuelLogSchema.parse(body).rows).toEqual(rows)
    expect(saveFuelLogSchema.safeParse({ ...body, read: 3 }).success).toBe(false)
    expect(saveFuelLogSchema.safeParse({ ...body, rows: [{ ...rows[0], day: '2026-13-40' }] }).success).toBe(false)
  })
})

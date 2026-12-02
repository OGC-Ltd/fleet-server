/**
 * Filed reports: the finished PDF kept in S3 under {prefix}/reports/{folder}/{org}/{month}/, a row
 * written only once S3 has it, and opened only within its organisation.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
const s3 = vi.hoisted(() => ({ putFile: vi.fn(), removeFile: vi.fn(), fileUrl: vi.fn() }))
vi.mock('../../src/lib/uploads.js', async (orig) => ({ ...(await orig<typeof import('../../src/lib/uploads.js')>()), ...s3 }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { createReportFile, isPdf, listReportFiles, pdfName, reportFileDownload, reportFileKey } from '../../src/modules/reports/report-files.service.js'
import { createReportFileQuerySchema, listReportFilesQuerySchema, REPORT_FILE_MAX_BYTES } from '../../src/modules/reports/report-files.schema.js'

const by = { id: 'u1', name: 'Reuben' }
const pdf = Buffer.from('%PDF-1.7\nrest of the file')
const q = { kind: 'monthly2' as const, period: '2026-11', title: 'November 2026', fileName: 'Monthly report November 2026.pdf' }

beforeEach(() => {
  s3.putFile.mockReset().mockImplementation(async (key: string, body: Buffer) => ({ key, size: body.length, type: 'application/pdf', sha256: 'abc' }))
  s3.removeFile.mockReset().mockResolvedValue(undefined)
  s3.fileUrl.mockReset().mockResolvedValue({ url: 'https://signed', expiresIn: 300 })
})

describe('filed reports', () => {
  it('keys sit under {prefix}/reports/, the report\'s folder, the organisation and the month', () => {
    const at = new Date('2026-12-01T14:15:03Z')
    expect(reportFileKey('monthly2', 'org1', '2026-11', 'Monthly report.pdf', at, 'ndoo'))
      .toMatch(/^ndoo\/reports\/monthly\/org1\/2026-11\/20261201-141503-[0-9a-f]{12}-Monthly_report\.pdf$/)
    expect(reportFileKey('monthly2', 'org1', '2026-11', 'a.pdf', at, '/ndoo/')).toMatch(/^ndoo\/reports\//)
    expect(reportFileKey('monthly2', 'org1', '2026-11', 'a.pdf', at, '')).toMatch(/^reports\/monthly\//)
    expect(reportFileKey('monthly2', 'org1', '2026-11', 'a.pdf', at, 'ndoo')).not.toBe(reportFileKey('monthly2', 'org1', '2026-11', 'a.pdf', at, 'ndoo'))
  })

  it('keeps the Operations performance report under reports/operations/, beside the monthly ones', () => {
    const at = new Date('2026-12-02T09:00:00Z')
    expect(reportFileKey('opsperf', 'org1', '2026-11', 'Operations-Performance-Report-KASULU-2026-11.pdf', at, 'ndoo'))
      .toMatch(/^ndoo\/reports\/operations\/org1\/2026-11\/20261202-090000-[0-9a-f]{12}-[\w.-]+\.pdf$/)
    expect(createReportFileQuerySchema.safeParse({ ...q, kind: 'opsperf' }).success).toBe(true)
    expect(listReportFilesQuerySchema.safeParse({ kind: 'opsperf', period: '2026-11' }).success).toBe(true)
  })

  it('names end .pdf and are safe; only a PDF is a PDF', () => {
    expect(pdfName('../x/Report (Nov)')).toBe('Report_Nov_.pdf')
    expect(pdfName('Report.PDF')).toBe('Report.PDF')
    expect(isPdf(pdf)).toBe(true)
    expect(isPdf(Buffer.from('PK\x03\x04', 'binary'))).toBe(false)
    expect(isPdf(Buffer.from('<html>'))).toBe(false)
  })

  it('keeps the PDF in S3 first, then writes the row as the signed-in user', async () => {
    prismaMock.reportFile.create.mockResolvedValue({ id: 'f1' } as never)
    await createReportFile('org1', { ...q, draftId: 'd1' }, pdf, by)
    const [key, body, type] = s3.putFile.mock.calls[0]!
    expect(key).toMatch(/reports\/monthly\/org1\/2026-11\/\d{8}-\d{6}-[0-9a-f]{12}-Monthly_report_November_2026\.pdf$/)
    expect(body).toBe(pdf)
    expect(type).toBe('application/pdf')
    expect(prismaMock.reportFile.create.mock.calls[0]![0]!.data).toMatchObject({
      organisationId: 'org1', kind: 'monthly2', period: '2026-11', fileKey: key, fileSize: pdf.length,
      fileName: 'Monthly_report_November_2026.pdf', draftId: 'd1', savedById: 'u1', savedBy: 'Reuben',
    })
  })

  it('refuses no file, a file that is not a PDF, and one too big, before anything is kept', async () => {
    await expect(createReportFile('org1', q, {}, by)).rejects.toThrow('No PDF was sent.')
    await expect(createReportFile('org1', q, Buffer.from('<html>'), by)).rejects.toThrow('That file is not a PDF.')
    const big = Buffer.concat([pdf, Buffer.alloc(REPORT_FILE_MAX_BYTES)])
    await expect(createReportFile('org1', q, big, by)).rejects.toThrow(/over 20 MB/)
    expect(s3.putFile).not.toHaveBeenCalled()
  })

  it('takes the file back out of S3 when its row cannot be written', async () => {
    prismaMock.reportFile.create.mockRejectedValue(new Error('db down'))
    await expect(createReportFile('org1', q, pdf, by)).rejects.toThrow('db down')
    expect(s3.removeFile).toHaveBeenCalledWith(s3.putFile.mock.calls[0]![0])
  })

  it('lists and downloads only within the organisation', async () => {
    prismaMock.reportFile.findMany.mockResolvedValue([] as never)
    await listReportFiles('org1', { kind: 'monthly2', period: '2026-11' })
    const arg = prismaMock.reportFile.findMany.mock.calls[0]![0]!
    expect(arg.where).toEqual({ organisationId: 'org1', kind: 'monthly2', period: '2026-11' })
    expect((arg.select as Record<string, unknown>).fileKey).toBeUndefined()

    prismaMock.reportFile.findFirst.mockResolvedValue(null as never)
    await expect(reportFileDownload('org2', 'f1')).rejects.toThrow('That report was not found')
    expect(prismaMock.reportFile.findFirst.mock.calls[0]![0]!.where).toEqual({ id: 'f1', organisationId: 'org2' })

    prismaMock.reportFile.findFirst.mockResolvedValue({ fileKey: 'ndoo/reports/monthly/org1/2026-11/x.pdf', fileName: 'x.pdf' } as never)
    await expect(reportFileDownload('org1', 'f1')).resolves.toEqual({ fileName: 'x.pdf', url: 'https://signed', expiresIn: 300 })
  })

  it('checks what the page sends: a known report, a real month, a file name', () => {
    expect(createReportFileQuerySchema.safeParse(q).success).toBe(true)
    expect(createReportFileQuerySchema.safeParse({ ...q, kind: 'other' }).success).toBe(false)
    expect(createReportFileQuerySchema.safeParse({ ...q, period: '2026-13' }).success).toBe(false)
    expect(createReportFileQuerySchema.safeParse({ ...q, fileName: '' }).success).toBe(false)
    expect(listReportFilesQuerySchema.safeParse({ kind: 'monthly2' }).success).toBe(true)
  })
})

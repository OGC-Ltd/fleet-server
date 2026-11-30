/**
 * Filed reports (operator, 1 Dec 2026: "ensure we can save the report in an s3 bucket
 * s3://ndoo-522505217087-af-south-1-an/ndoo/reports/"). The Monthly report's PDF is drawn in the
 * browser; Save to reports sends that same file here, it is kept in S3 as sent and a row says
 * whose it is, which month, and where. A filed report is a record: never saved over, and not
 * deleted from the page.
 *
 * Keys: {UPLOADS_S3_PREFIX}/reports/{folder}/{orgId}/{period}/{yyyymmdd-hhmmss}-{random}-{name}.pdf
 * (prod: ndoo/reports/monthly/<org>/2026-11/…). Organisation then month, so one organisation's
 * reports, or one month of them, can be listed or exported by prefix.
 */
import { randomBytes } from 'node:crypto'
import { prisma } from '../../lib/prisma.js'
import { BadRequestError, NotFoundError } from '../../core/errors/errors.js'
import { env } from '../../config/env.js'
import { fileUrl, putFile, removeFile, safeName } from '../../lib/uploads.js'
import { REPORT_FILE_FOLDERS, REPORT_FILE_MAX_BYTES, type CreateReportFileQuery, type ListReportFilesQuery } from './report-files.schema.js'

export const PDF_TYPE = 'application/pdf'

/** A filed report as listed: everything but where it sits in the bucket. */
const LISTED = { id: true, kind: true, period: true, title: true, fileName: true, fileSize: true, draftId: true, savedBy: true, createdAt: true } as const

/** A PDF starts "%PDF-". Anything else is refused before it is kept. */
export function isPdf(buf: Buffer): boolean {
  return buf.length > 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-'
}

/** The file name a filed report keeps: made safe, and always ending .pdf. */
export function pdfName(name: string): string {
  const safe = safeName(name)
  return /\.pdf$/i.test(safe) ? safe : `${safe}.pdf`
}

/** Where a filed report lives in the bucket. */
export function reportFileKey(kind: keyof typeof REPORT_FILE_FOLDERS, organisationId: string, period: string, fileName: string, at = new Date(), prefix = env.UPLOADS_S3_PREFIX): string {
  const d = at.toISOString()
  const stamp = `${d.slice(0, 10).replace(/-/g, '')}-${d.slice(11, 19).replace(/:/g, '')}`
  const folder = String(prefix ?? '').replace(/^\/+|\/+$/g, '')
  return `${folder ? `${folder}/` : ''}reports/${REPORT_FILE_FOLDERS[kind]}/${organisationId}/${period}/${stamp}-${randomBytes(6).toString('hex')}-${pdfName(fileName)}`
}

export function listReportFiles(orgId: string, q: ListReportFilesQuery) {
  return prisma.reportFile.findMany({
    where: { organisationId: orgId, kind: q.kind, ...(q.period ? { period: q.period } : {}) },
    select: LISTED,
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
}

/** Keep a finished report's PDF and say so. A row is written only once S3 has the file. */
export async function createReportFile(orgId: string, q: CreateReportFileQuery, body: unknown, by: { id: string | null; name: string }) {
  if (!Buffer.isBuffer(body) || !body.length) throw new BadRequestError('No PDF was sent.')
  if (body.length > REPORT_FILE_MAX_BYTES) throw new BadRequestError(`The PDF is over ${REPORT_FILE_MAX_BYTES / 1024 / 1024} MB.`)
  if (!isPdf(body)) throw new BadRequestError('That file is not a PDF.')

  const fileName = pdfName(q.fileName)
  const stored = await putFile(reportFileKey(q.kind, orgId, q.period, fileName), body, PDF_TYPE, {
    organisation: orgId, kind: q.kind, period: q.period, 'saved-by': by.id ?? '',
  })
  try {
    return await prisma.reportFile.create({
      data: {
        organisationId: orgId, kind: q.kind, period: q.period, title: q.title, fileName,
        fileKey: stored.key, fileSize: stored.size, fileSha256: stored.sha256,
        draftId: q.draftId ?? null, savedById: by.id, savedBy: by.name,
      },
      select: LISTED,
    })
  } catch (err) {
    await removeFile(stored.key)
    throw err
  }
}

/** A link that downloads a filed report, for UPLOADS_PRESIGN_SECONDS. Only within its organisation. */
export async function reportFileDownload(orgId: string, id: string) {
  const row = await prisma.reportFile.findFirst({ where: { id, organisationId: orgId }, select: { fileKey: true, fileName: true } })
  if (!row) throw new NotFoundError('That report was not found')
  return { fileName: row.fileName, ...(await fileUrl(row.fileKey, row.fileName)) }
}

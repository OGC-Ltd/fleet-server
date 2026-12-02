/**
 * Filed reports: what the page sends with a finished report's PDF. The PDF itself is the request
 * body (application/pdf, raw); who filed it, which report and which month come in the query.
 */
import { z } from 'zod'

/** The reports that can be filed, and the folder each is kept under in {prefix}/reports/: the Monthly
 *  report, and Mufindi's Operations performance report (2 Dec 2026). */
export const REPORT_FILE_FOLDERS = { monthly2: 'monthly', opsperf: 'operations' } as const
export const REPORT_FILE_KINDS = Object.keys(REPORT_FILE_FOLDERS) as [keyof typeof REPORT_FILE_FOLDERS, ...(keyof typeof REPORT_FILE_FOLDERS)[]]

/** The most a filed PDF may weigh. A month's executive report on the letterhead is a few MB. */
export const REPORT_FILE_MAX_BYTES = 20 * 1024 * 1024

const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'A month, as 2026-11')

export const listReportFilesQuerySchema = z.object({
  kind: z.enum(REPORT_FILE_KINDS),
  period: period.optional(),
})

export const createReportFileQuerySchema = z.object({
  kind: z.enum(REPORT_FILE_KINDS),
  period,
  title: z.string().trim().max(120).default(''),
  fileName: z.string().trim().min(1).max(200),
  draftId: z.string().trim().min(1).max(64).optional(),
})

export type ListReportFilesQuery = z.infer<typeof listReportFilesQuerySchema>
export type CreateReportFileQuery = z.infer<typeof createReportFileQuerySchema>

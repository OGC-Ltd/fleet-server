import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import * as service from './report-files.service.js'
import type { CreateReportFileQuery, ListReportFilesQuery } from './report-files.schema.js'

const p = (req: Parameters<RequestHandler>[0], key: string) => req.params[key] as string
/** Who filed it: the signed-in user, never what the page says. */
const who = (req: Parameters<RequestHandler>[0]) => ({ id: req.user?.id ?? null, name: req.user?.fullName || req.user?.email || 'Unknown user' })

/** GET /organisations/:orgId/report-files?kind&period — the filed reports, newest first. */
export const listReportFiles: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.listReportFiles(p(req, 'orgId'), req.query as unknown as ListReportFilesQuery)) } catch (err) { next(err) }
}

/** POST …/report-files?kind&period&title&fileName[&draftId] — body: the PDF (application/pdf). */
export const createReportFile: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.createReportFile(p(req, 'orgId'), req.query as unknown as CreateReportFileQuery, req.body, who(req)), 201) } catch (err) { next(err) }
}

/** GET …/report-files/:fileId/download — a short-lived link to the PDF. */
export const downloadReportFile: RequestHandler = async (req, res, next) => {
  try { sendSuccess(res, await service.reportFileDownload(p(req, 'orgId'), p(req, 'fileId'))) } catch (err) { next(err) }
}

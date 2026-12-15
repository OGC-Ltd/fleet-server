import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import { getConductDashboard } from './conduct-dashboard.service.js'
import type { ConductDashboardQuery } from './conduct-dashboard.schema.js'

/**
 * GET /organisations/:orgId/reports/driver-conduct-dashboard?days=7
 *   (or ?from=YYYY-MM-DD&to=YYYY-MM-DD, or ?dates=YYYY-MM-DD,YYYY-MM-DD)
 *   &full=1 lists every flagged case rather than the most recent 50
 *
 * Every figure on the Driver Conduct dashboard, already filtered to the five
 * reportable breach types and to this organisation's own vehicles. The page
 * draws what it is given and works nothing out for itself, so the figures
 * cannot drift from the definitions.
 */
export const getDashboard: RequestHandler = async (req, res, next) => {
  try {
    const { days, from, to, dates, full } = req.query as unknown as ConductDashboardQuery
    sendSuccess(res, await getConductDashboard(req.params.orgId as string, { days, from, to, dates }, { full }))
  } catch (err) { next(err) }
}

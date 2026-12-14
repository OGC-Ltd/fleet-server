import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import { getConductDashboard } from './conduct-dashboard.service.js'
import type { ConductDashboardQuery } from './conduct-dashboard.schema.js'

/**
 * GET /organisations/:orgId/reports/driver-conduct-dashboard?days=7
 *
 * Every figure on the Driver Conduct dashboard, already filtered to the five
 * reportable breach types and to this organisation's own vehicles. The page
 * draws what it is given and works nothing out for itself, so the figures
 * cannot drift from the definitions.
 */
export const getDashboard: RequestHandler = async (req, res, next) => {
  try {
    const { days } = req.query as unknown as ConductDashboardQuery
    sendSuccess(res, await getConductDashboard(req.params.orgId as string, days))
  } catch (err) { next(err) }
}

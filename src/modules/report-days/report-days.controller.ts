/**
 * GET /organisations/:orgId/report-days/:report?from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * The days held for a report (report-days.store), both ends included, each
 * narrowed to the caller's vehicles. A day not held is left out: the page
 * reads that day live.
 */
import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import { BadRequestError, NotFoundError } from '../../core/errors/errors.js'
import { dayWindow, daysBetween } from '../dashcam/fleet-day.js'
import { readDays, KEEP_DAYS } from './report-days.store.js'
import { dayBuilder } from './report-days.js'
import './builders.js'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export const listReportDays: RequestHandler = async (req, res, next) => {
  try {
    const report = String(req.params['report'] ?? '')
    const b = dayBuilder(report)
    if (!b) throw new NotFoundError('No days are kept for that report')
    const from = String(req.query['from'] ?? ''), to = String(req.query['to'] ?? '')
    if (!DAY_RE.test(from) || !DAY_RE.test(to) || to < from) throw new BadRequestError('from and to must be fleet days, YYYY-MM-DD, from first')
    const days = daysBetween(dayWindow(from).from, dayWindow(to).to)
    if (days.length > KEEP_DAYS + 1) throw new BadRequestError(`At most ${KEEP_DAYS + 1} days are kept`)
    const held = await readDays(report, String(req.params['orgId']), days)
    const scope = req.authz?.vehicleIds ?? null
    sendSuccess(res, { days: scope ? held.map((d) => ({ ...d, data: b.scope(d.data, scope) })) : held })
  } catch (err) { next(err) }
}

import type { RequestHandler } from 'express'
import { sendSuccess } from '../../core/response/response.js'
import { BadRequestError } from '../../core/errors/errors.js'
import * as service from './report.service.js'
import { generateReportPdf, PDF_REPORT_KINDS, type PdfReportKind } from './report-pdf.service.js'
import { loadEndOfShift, orgHeading } from './end-of-shift.data.js'
import { endOfShiftDoc, reportNumber, endOfShiftFileName, type ShiftDoc } from './end-of-shift.pdf.js'
import type { CreatePeriodDto, CreateEngineSessionDto, ListPeriodQuery, ListEngineSessionQuery, ListSummaryQuery, MovementReportQuery, MovementEventsQuery, MovementPdfBody, EndOfShiftQuery, EndOfShiftBody, ShiftDocBody, TankersReportBody, TatFuelReportQuery, ProbeReportQuery, RecoveryReportQuery, TripBreakdownQuery } from './report.schema.js'
import { getMovementReport, editedMovementReport, type MovementReport } from './movement-report.service.js'
import { getMovementEvents } from './movement-events.service.js'
import { getTankersReport } from './tankers-report.service.js'
import { getTatFuelReport } from './tat-fuel-report.service.js'
import { getSpeedReport } from './speed-report.service.js'
import { getProbeReport, getUnitProbeReport } from './probe-disconnection.service.js'
import { movementFileName, movementReportsFileName } from './movement-report.pdf.js'
import { getRecoveryVehicleReport } from './recovery-report.service.js'
import { reportPool, sendReport, type ReportFile } from '../../lib/offload/report-jobs.js'
import type { PostedReport } from '../../lib/offload/cpu-tasks.js'
import { recoveryReportFileName, renderRecoveryReportPdf } from './recovery-report.pdf.js'
import { getTripBreakdown } from './trip-breakdown.service.js'
import { renderTripBreakdownPdf, tripBreakdownFileName } from './trip-breakdown.pdf.js'
import { getDashcamHealthReport as fetchDashcamHealth } from '../dashcam/dashcam-health.service.js'
import { renderDashcamHealthPdf, dashcamHealthFileName } from '../dashcam/dashcam-health.pdf.js'
import { getFleetRegister } from './fleet-register.service.js'

const p = (req: Parameters<RequestHandler>[0], key: string) => req.params[key] as string

// ── Periods ───────────────────────────────────────────────────────────────────

export const listPeriods: RequestHandler = async (req, res, next) => {
  try {
    const { data, total } = await service.listPeriods(p(req, 'orgId'), req.query as unknown as ListPeriodQuery)
    sendSuccess(res, data, 200, { total })
  } catch (err) { next(err) }
}

export const getPeriod: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await service.getPeriod(p(req, 'orgId'), p(req, 'periodId')))
  } catch (err) { next(err) }
}

export const createPeriod: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await service.createPeriod(p(req, 'orgId'), req.body as CreatePeriodDto), 201)
  } catch (err) { next(err) }
}

// ── Engine Sessions ───────────────────────────────────────────────────────────

export const listEngineSessions: RequestHandler = async (req, res, next) => {
  try {
    const { data, cursor, hasNextPage } = await service.listEngineSessions(p(req, 'orgId'), req.query as unknown as ListEngineSessionQuery)
    sendSuccess(res, data, 200, { cursor, hasNextPage })
  } catch (err) { next(err) }
}

export const createEngineSession: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await service.createEngineSession(req.body as CreateEngineSessionDto), 201)
  } catch (err) { next(err) }
}

// ── Summaries ─────────────────────────────────────────────────────────────────

export const listSummaries: RequestHandler = async (req, res, next) => {
  try {
    const { data, total } = await service.listSummaries(p(req, 'orgId'), req.query as unknown as ListSummaryQuery)
    sendSuccess(res, data, 200, { total })
  } catch (err) { next(err) }
}

export const refreshSummaries: RequestHandler = async (req, res, next) => {
  try {
    const result = await service.refreshSummaries(p(req, 'orgId'), p(req, 'periodId'))
    sendSuccess(res, result)
  } catch (err) { next(err) }
}

// ── Branded PDF reports ───────────────────────────────────────────────────────

export const downloadPdfReport: RequestHandler = async (req, res, next) => {
  const kind = p(req, 'kind') as PdfReportKind
  if (!PDF_REPORT_KINDS.includes(kind)) {
    return next(new BadRequestError(`Unknown report kind '${kind}' — expected one of: ${PDF_REPORT_KINDS.join(', ')}`))
  }
  // Trailing window; clamped to the same 366-day ceiling the history API uses.
  const days = Math.min(366, Math.max(1, Number(req.query.days) || 30))
  await sendReport(req, res, next, async (run) => {
    const { buffer, filename } = await generateReportPdf(p(req, 'orgId'), kind, days, req.authz?.vehicleIds ?? null,
      async (data) => asBuffer(await reportPool().run('pdf.branded', { data }, run)))
    return pdfFile(buffer, filename)
  })
}

/** Bytes back from a worker thread, as a Buffer over the same memory. */
const asBuffer = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength)
const pdfFile = (bytes: Buffer, name: string): ReportFile => ({ bytes, name, type: 'application/pdf' })

// ── End-of-shift report ───────────────────────────────────────────────────────

/** The report for the period asked (today up to now by default), made for this caller. */
async function endOfShiftFor(req: Parameters<RequestHandler>[0], now: number, q: EndOfShiftQuery | EndOfShiftBody = req.query as unknown as EndOfShiftQuery) {
  const orgId = p(req, 'orgId')
  const period = q.from != null && q.to != null ? { from: q.from, to: q.to } : undefined
  // One category: its units, and never past the caller's own scope
  const scope = req.authz?.vehicleIds ?? null
  const only = 'vehicleIds' in q && q.vehicleIds ? new Set(q.vehicleIds.filter((id) => !scope || scope.has(id))) : null
  const [org, { report }] = await Promise.all([
    orgHeading(orgId),
    loadEndOfShift({ orgId, vehicleIds: only ?? scope, userId: req.authz?.userId ?? null, now, period }),
  ])
  return { org, report }
}

/** Today from midnight Nairobi up to now, or the period asked for, for this organisation, as a PDF. */
export const downloadEndOfShift: RequestHandler = (req, res, next) => sendReport(req, res, next, async (run) => {
  const now = Date.now()
  const { org, report } = await endOfShiftFor(req, now)
  const pdf = await reportPool().run('pdf.endOfShift', { report, orgName: org.name, reportNo: reportNumber(org.short, now), generatedAt: now }, run)
  return pdfFile(asBuffer(pdf), endOfShiftFileName(org.name, now))
})

/** GET /organisations/:orgId/reports/end-of-shift?from&to — the report as the document the PDF is drawn from. */
export const getEndOfShiftDoc: RequestHandler = async (req, res, next) => {
  try {
    const now = Date.now()
    const { org, report } = await endOfShiftFor(req, now)
    sendSuccess(res, endOfShiftDoc(report, { orgName: org.name, reportNo: reportNumber(org.short, now), generatedAt: now }))
  } catch (err) { next(err) }
}

/** POST /organisations/:orgId/reports/end-of-shift {from, to, vehicleIds, category} — the document for one category of the fleet. */
export const getEndOfShiftDocFor: RequestHandler = async (req, res, next) => {
  try {
    const now = Date.now()
    const body = req.body as EndOfShiftBody
    const { org, report } = await endOfShiftFor(req, now, body)
    sendSuccess(res, endOfShiftDoc(report, { orgName: org.name, reportNo: reportNumber(org.short, now), generatedAt: now, category: body.category }))
  } catch (err) { next(err) }
}

/**
 * POST /organisations/:orgId/reports/end-of-shift.pdf — the document as the
 * operator edited it on the Reports page, drawn as the PDF. The report number
 * and the footer's "made" time are the server's, from now.
 */
export const downloadEditedEndOfShift: RequestHandler = (req, res, next) => sendReport(req, res, next, async (run) => {
  const now = Date.now()
  const org = await orgHeading(p(req, 'orgId'))
  const body = req.body as ShiftDocBody
  const made = endOfShiftDoc.made(org.name, body.date, now)
  const doc: ShiftDoc = { ...body, reportNo: reportNumber(org.short, now), footer: made }
  // A category's report is named for it: "… Menengai Tankers 2026-11-02 …"
  const category = body.meta.find((m) => m.label === 'Category')?.value
  const pdf = await reportPool().run('pdf.shiftDoc', { doc, landscape: turned(req) }, run)
  return pdfFile(asBuffer(pdf), endOfShiftFileName(category ? `${org.name} ${category}` : org.name, now))
})

/** `?landscape=1`: the pages turned on their side (the JPEG's Landscape, 4 Nov 2026). */
const turned = (req: Parameters<RequestHandler>[0]) => req.query.landscape === '1'

/** The window a movement-report query asks for: from–to, or the last `hours` up to now. */
const movementWindow = (q: MovementReportQuery) => (q.from != null && q.to != null ? { from: q.from, to: q.to } : q.hours)

/**
 * GET /organisations/:orgId/reports/movements.pdf?hours=N | ?from&to — where
 * every unit was when the window ended, and whether it was heading to MORL or
 * away from it over the window. A permission-scoped caller gets only the
 * units they may see.
 */
export const downloadMovementReport: RequestHandler = (req, res, next) => sendReport(req, res, next, async (run) => {
  const q = req.query as unknown as MovementReportQuery
  const report = await getMovementReport(p(req, 'orgId'), movementWindow(q), req.authz?.vehicleIds ?? null)
  return movementPdf([report], false, run)
})

/**
 * GET /organisations/:orgId/reports/movements?hours=N | ?from&to — the same
 * report as data, for the Reports page to show as a table and let the
 * operator edit.
 */
export const getMovementReportData: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as MovementReportQuery
    sendSuccess(res, await getMovementReport(p(req, 'orgId'), movementWindow(q), req.authz?.vehicleIds ?? null, Date.now(), { offline: q.offline === '1' }))
  } catch (err) { next(err) }
}

/** GET /organisations/:orgId/reports/movements/events?from&to&kinds=stop,braking — the events picked onto the report. */
export const getMovementEventsData: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as MovementEventsQuery
    sendSuccess(res, await getMovementEvents(p(req, 'orgId'), q, req.authz?.vehicleIds ?? null))
  } catch (err) { next(err) }
}

/**
 * POST /organisations/:orgId/reports/tankers — the Tankers Report as data:
 * each tanker the page sends that is on a trip from the Mombasa depot, when it
 * left, how far it went in the 4 hours up to the report time and since it
 * left, and its status. A permission-scoped caller gets only the units they may see.
 */
export const getTankersReportData: RequestHandler = async (req, res, next) => {
  try {
    const body = req.body as TankersReportBody
    sendSuccess(res, await getTankersReport(p(req, 'orgId'), body.units, body.to ?? Date.now(), req.authz?.vehicleIds ?? null))
  } catch (err) { next(err) }
}

/**
 * GET /organisations/:orgId/reports/tat-fuel?day=YYYY-MM-DD — each trip signed
 * back in that fleet day, with its fuel and distance, and why any other unit has none.
 */
export const getTatFuelReportData: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as TatFuelReportQuery
    sendSuccess(res, await getTatFuelReport(p(req, 'orgId'), q.day, req.authz?.vehicleIds ?? null))
  } catch (err) { next(err) }
}

/**
 * GET /organisations/:orgId/reports/speed?day=YYYY-MM-DD — each unit that went
 * over its limit that fleet day: mileage, peak, limit, distance and occurrences.
 */
export const getSpeedReportData: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as TatFuelReportQuery
    sendSuccess(res, await getSpeedReport(p(req, 'orgId'), q.day, req.authz?.vehicleIds ?? null))
  } catch (err) { next(err) }
}

/**
 * POST /organisations/:orgId/reports/movements.pdf — the report as edited on
 * the Reports page, drawn as the PDF. The organisation's name comes from the
 * database, the overview is counted from the rows sent, and the PDF names the
 * signed-in user as its editor.
 */
export const downloadEditedMovementReport: RequestHandler = (req, res, next) => sendReport(req, res, next, async (run) => {
  const by = req.user?.fullName || req.user?.email || 'Unknown user'
  const body = req.body as MovementPdfBody
  const asked = 'reports' in body ? body.reports : [body]
  const reports = await Promise.all(asked.map(r => editedMovementReport(p(req, 'orgId'), r, by)))
  return movementPdf(reports, turned(req), run)
})

/** A PDF, under its name, as the browser should save it. */
function sendPdf(res: Parameters<RequestHandler>[1], buffer: Buffer, name: string) {
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition',
    `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
  res.setHeader('Content-Length', String(buffer.length))
  res.send(buffer)
}

/**
 * POST /organisations/:orgId/reports/{document,dormant-assets,geofences,tat-fuel,speed,deliveries}.pdf —
 * the rows the page made (any report as edited on its page, for document.pdf),
 * drawn on the letterhead. The body arrives as raw bytes (app.ts): the JSON
 * parse, the schema check and the drawing all happen on a worker thread
 * (lib/offload/cpu-tasks), and a body the schema refuses is a 400 as before.
 * TAT and Fuel is landscape unless upright is asked for (`?landscape=0`): its
 * 14 columns were made for a wide page; the others are upright unless `?landscape=1`.
 */
const postedPdf = (report: PostedReport): RequestHandler => (req, res, next) => sendReport(req, res, next, async (run) => {
  const body = rawBody(req)
  const orgCode = report === 'document' ? '' : (await orgHeading(p(req, 'orgId'))).short
  const landscape = report === 'tat-fuel' ? req.query.landscape !== '0' : turned(req)
  const out = await reportPool().run('pdf.posted', { report, body, orgCode, landscape }, run)
  return pdfFile(asBuffer(out.pdf), out.name)
})

/** The request's bytes, in memory the worker thread may own. */
function rawBody(req: Parameters<RequestHandler>[0]): Uint8Array {
  const b: unknown = req.body
  if (Buffer.isBuffer(b)) {
    // A small Buffer shares Node's pool with others: moving that memory would detach them.
    return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? new Uint8Array(b.buffer, 0, b.byteLength) : new Uint8Array(b)
  }
  if (b && typeof b === 'object') return new TextEncoder().encode(JSON.stringify(b))
  throw new BadRequestError('Send the report as a JSON body (Content-Type: application/json)')
}

export const downloadReportDoc = postedPdf('document')
export const downloadDormantPdf = postedPdf('dormant-assets')
export const downloadGeofencePdf = postedPdf('geofences')
export const downloadTatFuelPdf = postedPdf('tat-fuel')
export const downloadSpeedPdf = postedPdf('speed')
export const downloadDeliveriesPdf = postedPdf('deliveries')

/** GET /organisations/:orgId/reports/probe-disconnections?from&to[&vehicleId] — each time a unit's fuel probe was disconnected. */
export const getProbeReportData: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as ProbeReportQuery
    const scope = req.authz?.vehicleIds ?? null
    if (q.vehicleId) {
      // A unit outside the caller's scope reads as no unit at all, never as an error that confirms it exists.
      const one = !scope || scope.has(q.vehicleId) ? q.vehicleId : null
      sendSuccess(res, await getUnitProbeReport(p(req, 'orgId'), q.from, q.to, one))
      return
    }
    sendSuccess(res, await getProbeReport(p(req, 'orgId'), q.from, q.to, scope))
  } catch (err) { next(err) }
}

/** GET /organisations/:orgId/reports/recovery?day=YYYY-MM-DD — the recovery fleet's daily measurements. */
export const getRecoveryReport: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as RecoveryReportQuery
    sendSuccess(res, await getRecoveryVehicleReport(p(req, 'orgId'), q.day, req.authz?.vehicleIds ?? null, q.vehicle))
  } catch (err) { next(err) }
}

/** The same daily recovery report as a printable PDF. */
export const downloadRecoveryReport: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as RecoveryReportQuery
    const report = await getRecoveryVehicleReport(p(req, 'orgId'), q.day, req.authz?.vehicleIds ?? null, q.vehicle)
    sendPdf(res, await renderRecoveryReportPdf(report, q.landscape === '1'), recoveryReportFileName(q.day, q.vehicle))
  } catch (err) { next(err) }
}

/**
 * GET /organisations/:orgId/reports/trip-breakdown.pdf?vehicleId&from&to[&sections=false] — one
 * unit's days cut into 20 km sections, read from Wialon (operator, 24 Dec 2026).
 */
export const downloadTripBreakdown: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as TripBreakdownQuery
    const report = await getTripBreakdown(p(req, 'orgId'), q.vehicleId, q.from, q.to, req.authz?.vehicleIds ?? null)
    sendPdf(res, await renderTripBreakdownPdf(report, { sections: q.sections }), tripBreakdownFileName(report.plate, q.from, q.to, !q.sections))
  } catch (err) { next(err) }
}

/** GET /organisations/:orgId/reports/dashcam-health — which dashcam-fitted units are silent or offline. */
export const getDashcamHealthReport: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await fetchDashcamHealth(p(req, 'orgId')))
  } catch (err) { next(err) }
}

/** GET /organisations/:orgId/reports/dashcam-health/pdf — same report as a PDF. */
export const downloadDashcamHealthPdf: RequestHandler = async (req, res, next) => {
  try {
    const report = await fetchDashcamHealth(p(req, 'orgId'))
    sendPdf(res, await renderDashcamHealthPdf(report), dashcamHealthFileName(report.generatedAt))
  } catch (err) { next(err) }
}

/** GET /organisations/:orgId/reports/fleet-register — every active unit: GPS and dashcam fitted, and their state. */
export const getFleetRegisterReport: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await getFleetRegister(p(req, 'orgId'), req.authz?.vehicleIds ?? null))
  } catch (err) { next(err) }
}

/** One report, or a window a day over a range of days, as one PDF, drawn on a worker thread. */
async function movementPdf(reports: MovementReport[], landscape: boolean, run: { signal: AbortSignal; onStart: () => void }): Promise<ReportFile> {
  const pdf = await reportPool().run('pdf.movements', { reports, landscape }, run)
  const name = reports.length === 1 ? movementFileName(reports[0]!) : movementReportsFileName(reports)
  return pdfFile(asBuffer(pdf), name)
}

import { Router } from 'express'
import { authenticate, requireOrgAccess } from '../../middleware/auth.js'
import { requirePermission, requireVehicleInScope } from '../../middleware/authorize.js'
import { validateQuery } from '../../middleware/validate.js'
import { telemetryListQuerySchema, trackQuerySchema, playbackQuerySchema, daySeriesQuerySchema } from './telemetry.schema.js'
import * as ctrl from './telemetry.controller.js'
import { activeVehiclesQuerySchema, getActiveVehiclesHandler } from './active-vehicles.js'
import { dayRunQuerySchema, getVehicleDayRunHandler } from './day-runs.js'
import { getTripReportHandler, getTripReportPdfHandler, getDayTripsHandler, getDayReportPdfHandler } from '../trips/trip-report.controller.js'

const router = Router({ mergeParams: true })

router.use(authenticate, requireOrgAccess)

// Must be declared before /:vehicleId routes to avoid 'snapshot' being treated as a vehicleId
router.get('/vehicles/snapshot', requirePermission('telemetry:read'), ctrl.getFleetSnapshotHandler)
router.get('/alerts/active', requirePermission('notification:read'),  ctrl.getActiveAlertsHandler)
router.get('/alerts/history', requirePermission('notification:read'), ctrl.getAlertHistoryHandler)
router.get('/maintenance/history', requirePermission('vehicle:read'), ctrl.getMaintenanceHistoryHandler)
// Which units sent any reading in a window: the Monthly report leaves the silent ones out.
router.get('/telemetry/active-vehicles', requirePermission('telemetry:read'), validateQuery(activeVehiclesQuerySchema), getActiveVehiclesHandler)

router.get('/vehicles/:vehicleId/telemetry', requirePermission('telemetry:read'), requireVehicleInScope, validateQuery(telemetryListQuerySchema), ctrl.getTelemetryHistory)
// The vehicle panel's fuel & overspeed chart: one fleet day, chart columns only.
router.get('/vehicles/:vehicleId/telemetry/day', requirePermission('telemetry:read'), requireVehicleInScope, validateQuery(daySeriesQuerySchema), ctrl.getVehicleDaySeriesHandler)
// A run of fleet days (at most 31) in one response, each as the day route answers it: the Monthly report's reads.
router.get('/vehicles/:vehicleId/telemetry/days', requirePermission('telemetry:read'), requireVehicleInScope, validateQuery(dayRunQuerySchema), getVehicleDayRunHandler)
router.get('/vehicles/:vehicleId/telemetry/latest', requirePermission('telemetry:read'), requireVehicleInScope, ctrl.getLatestTelemetry)
// Breadcrumb polyline for the map: 3 columns over a window, thinned server-side.
router.get('/vehicles/:vehicleId/track', requirePermission('telemetry:read'), requireVehicleInScope, validateQuery(trackQuerySchema), ctrl.getVehicleTrackHandler)
router.get('/vehicles/:vehicleId/playback', requirePermission('map:playback'), requireVehicleInScope, validateQuery(playbackQuerySchema), ctrl.getVehiclePlaybackHandler)
// One dispatch's printable trip report: track, fuel, breaches, zones, weighbridge.
router.get('/vehicles/:vehicleId/trip-report', requirePermission('telemetry:read'), requireVehicleInScope, getTripReportHandler)
// The same report as a finished PDF, made here; the dashboard only downloads it.
router.get('/vehicles/:vehicleId/trip-report.pdf', requirePermission('telemetry:read'), requireVehicleInScope, getTripReportPdfHandler)
// A fleet day cut into trips, for the report picker; and the report for the day or one of its trips.
router.get('/vehicles/:vehicleId/day-trips', requirePermission('telemetry:read'), requireVehicleInScope, getDayTripsHandler)
router.get('/vehicles/:vehicleId/day-report.pdf', requirePermission('telemetry:read'), requireVehicleInScope, getDayReportPdfHandler)
router.get('/vehicles/:vehicleId/live', requirePermission('telemetry:read'), requireVehicleInScope, ctrl.liveVehicleFeed)
router.get('/vehicles/:vehicleId/maintenance/services', requirePermission('vehicle:read'), requireVehicleInScope, ctrl.getVehicleServiceHistoryHandler)
router.get('/vehicles/:vehicleId/maintenance/garage-visits', requirePermission('vehicle:read'), requireVehicleInScope, ctrl.getVehicleGarageVisitsHandler)

export default router

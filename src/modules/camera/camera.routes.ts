import { Router, type RequestHandler } from 'express'
import { authenticate, requireOrgAccess } from '../../middleware/auth.js'
import { requirePermission, requireVehicleInScope } from '../../middleware/authorize.js'
import { sendSuccess } from '../../core/response/response.js'
import { getVehicleCamera, getVehicleDashcam } from './camera.service.js'

const camera: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await getVehicleCamera(req.params['orgId'] as string, req.params['vehicleId'] as string))
  } catch (err) { next(err) }
}

const dashcam: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await getVehicleDashcam(req.params['orgId'] as string, req.params['vehicleId'] as string))
  } catch (err) { next(err) }
}

const router = Router({ mergeParams: true })

// The unit's dashcam: device, channels, online state and the media server the
// dashboard's player streams from (camera.service). Not cached: the online
// state is read from VSS on every open.
router.get('/vehicles/:vehicleId/camera',
  authenticate, requireOrgAccess, requirePermission('vehicle:read'), requireVehicleInScope,
  (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() },
  camera)

// The unit's dashcam health for its Faults tab: fitted or not, device, cameras,
// when VSS last saw it and when it last sent an alarm. The tab asks for this
// only when it is opened, so VSS sees one read per click. Not cached, for the
// same reason as above: the connection state is only worth showing if it is now.
router.get('/vehicles/:vehicleId/dashcam-status',
  authenticate, requireOrgAccess, requirePermission('vehicle:read'), requireVehicleInScope,
  (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() },
  dashcam)

export default router

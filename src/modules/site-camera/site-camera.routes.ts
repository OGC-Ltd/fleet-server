import { Router, type RequestHandler } from 'express'
import { z } from 'zod'
import { authenticate, requireOrgAccess } from '../../middleware/auth.js'
import { requirePermission } from '../../middleware/authorize.js'
import { validateBody } from '../../middleware/validate.js'
import { sendSuccess } from '../../core/response/response.js'
import { NotFoundError, ServiceUnavailableError } from '../../core/errors/errors.js'
import { UnifiError } from '../../providers/unifi/index.js'
import {
  getSiteCamera, getSitePlanCameras, getSiteCameraSnapshot,
  pairSiteCamera, unpairSiteCamera,
} from './site-camera.service.js'
import { requireCctvViewer } from './cctv-access.js'

/**
 * The cameras on a site plan's gates, weighbridges and fuel pumps.
 *
 * ## Which rights these ask for, and why not a new one
 *
 * Reading is `map:layers`. The site plan IS a map layer, and a person who may
 * switch it on and see a gate drawn may see what watches that gate; inventing
 * `site:cameras` would mean a migration granting it to every role row in the
 * database (the house pattern — see FULL_ACCESS_RIGHTS and migration
 * 20261114090000_iam_hidden_rules), and that is a production write for a
 * feature that is off. A right of its own is the better long-term answer and
 * should come with the relay, when the feature is actually visible.
 *
 * Pairing is `organisation:update`: it is tenant configuration, not map use.
 *
 * ## And over both, directors and the Offgrid group only
 *
 * Since 15 Dec 2026 every route here also asks `requireCctvViewer`
 * (cctv-access): the right alone no longer opens the cameras. Anyone else is
 * refused with a 403, and the map, which reads a refused list as "no camera",
 * opens each pin's ordinary card.
 */

// Read the same way the rest of the modules read their path parameters.
type Params = { params: Record<string, unknown> }
const site = (req: Params) => String(req.params['site'] ?? '')
const feat = (req: Params) => String(req.params['featureName'] ?? '')
/** `?label=` picks one of a feature's cameras; absent means its first (or, to unpair, all). */
const label = (req: { query: Record<string, unknown> }) =>
  typeof req.query['label'] === 'string' ? req.query['label'] : undefined

const planCameras: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await getSitePlanCameras(req.params['orgId'] as string, site(req)))
  } catch (err) { next(err) }
}

const oneCamera: RequestHandler = async (req, res, next) => {
  try {
    sendSuccess(res, await getSiteCamera(req.params['orgId'] as string, site(req), feat(req)))
  } catch (err) { next(err) }
}

/**
 * The still itself, as image bytes.
 *
 * Protect answers 503 when a camera has no frame to give — it is booting, or
 * busy — which is an ordinary state and not our failure, so it is passed on as
 * 503 with a sentence an operator can read rather than logged as an error.
 */
const snapshotImage: RequestHandler = async (req, res, next) => {
  try {
    const shot = await getSiteCameraSnapshot(req.params['orgId'] as string, site(req), feat(req), label(req))
    if (!shot) throw new NotFoundError('No camera is paired with this place')
    res.set('Content-Type', shot.contentType)
    res.set('Content-Length', String(shot.image.length))
    res.send(shot.image)
  } catch (err) {
    if (err instanceof UnifiError && err.status === 503) {
      next(new ServiceUnavailableError('The camera has no picture to give right now. Try again in a moment.'))
      return
    }
    next(err)
  }
}

// Either identifier will do; neither is a BadRequest. A Protect camera id
// needs an API key and buys the register, the state and the stills; a relay
// stream name needs only a relay and buys the picture. See the service.
const pairBody = z.object({
  cameraId:   z.string().max(200).optional(),
  streamName: z.string().max(200).optional(),
  cameraName: z.string().max(200).optional(),
  /** Which of the feature's cameras, for a feature with more than one. */
  label:      z.string().max(60).optional(),
  /** Tile order in the window, lowest first. */
  position:   z.number().int().min(0).max(31).optional(),
}).refine(
  (b) => !!(b.cameraId?.trim() || b.streamName?.trim()),
  { message: 'Give a cameraId, a streamName, or both' },
)

const pair: RequestHandler = async (req, res, next) => {
  try {
    const body = req.body as z.infer<typeof pairBody>
    sendSuccess(res, await pairSiteCamera(
      req.params['orgId'] as string, site(req), feat(req),
      {
        cameraId:   body.cameraId,
        streamName: body.streamName,
        cameraName: body.cameraName,
        label:      body.label,
        position:   body.position,
        actorId:    req.user?.id,
        actorName:  req.user?.fullName,
      },
    ))
  } catch (err) {
    // A camera id the console does not have is the operator's mistake, not an
    // outage: 404 with the console named, so they can see which one was asked.
    if (err instanceof UnifiError && err.status === 404) {
      next(new NotFoundError(err.message))
      return
    }
    next(err)
  }
}

const unpair: RequestHandler = async (req, res, next) => {
  try {
    await unpairSiteCamera(req.params['orgId'] as string, site(req), feat(req), label(req))
    sendSuccess(res, { site: site(req), featureName: feat(req), paired: false })
  } catch (err) { next(err) }
}

const router = Router({ mergeParams: true })

// Not cached, for the same reason the unit dashcam is not: an online state is
// only worth showing if it is now. The register read behind this is one call
// per open, not one per pin.
const fresh: RequestHandler = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next() }

// Every pairing on one plan — what the card asks for when the plan is drawn,
// so it knows which pins have a camera before any of them is pressed.
router.get('/site-plans/:site/cameras',
  authenticate, requireOrgAccess, requirePermission('map:layers'), requireCctvViewer, fresh, planCameras)

router.get('/site-plans/:site/cameras/:featureName',
  authenticate, requireOrgAccess, requirePermission('map:layers'), requireCctvViewer, fresh, oneCamera)

// The one route that carries picture bytes through this server. The card asks
// on open and on a press, never on a timer — see the service's header for what
// that costs.
router.get('/site-plans/:site/cameras/:featureName/snapshot',
  authenticate, requireOrgAccess, requirePermission('map:layers'), requireCctvViewer, fresh, snapshotImage)

router.put('/site-plans/:site/cameras/:featureName',
  authenticate, requireOrgAccess, requirePermission('organisation:update'), requireCctvViewer,
  validateBody(pairBody), pair)

router.delete('/site-plans/:site/cameras/:featureName',
  authenticate, requireOrgAccess, requirePermission('organisation:update'), requireCctvViewer, unpair)

export default router

import { Router } from 'express'
import { authenticate, requireOrgAccess } from '../../middleware/auth.js'
import { requirePermission } from '../../middleware/authorize.js'
import { validateQuery, validateBody } from '../../middleware/validate.js'
import { weighmentQuerySchema, weighmentAnalyticsQuerySchema, yardQuerySchema, yardOpeningSchema } from './weighment.schema.js'
import * as ctrl from './weighment.controller.js'
import { recentWeighings } from './weighment.recent.js'

const router = Router({ mergeParams: true })

router.use(authenticate, requireOrgAccess)

// `weighbridge:read` already existed in the permission table — the page it was
// written for is this one.
router.get('/', requirePermission('weighbridge:read'), validateQuery(weighmentQuerySchema), ctrl.listDay)

// The scales and their latest ticket, for the map's weighbridge layer. Same
// permission: it is the same data, read a different way round, and an account
// that may not see the grid must not see it one marker at a time either.
//
// Declared BEFORE any '/:something' route would be, so 'bridges' is never
// swallowed as a parameter. There is no such route today; this is where one
// would go, and the ordering is the cheap half of not being bitten by it.
router.get('/bridges', requirePermission('weighbridge:read'), ctrl.listBridges)

// Today's weighings, one line each, for the Ops Room Operator's pop-ups (2026-11-25).
router.get('/recent', requirePermission('weighbridge:read'), recentWeighings)

// The window view, for the analytics screen's weighbridge card. Same
// permission as the grid — it is the grid's own tickets, summed, and an
// account that may not read one ticket must not read a month of them either.
//
// Declared beside '/bridges' and for the same reason: a literal segment ahead
// of any parameterised route this file might one day grow.
router.get(
  '/analytics',
  requirePermission('weighbridge:read'),
  validateQuery(weighmentAnalyticsQuerySchema),
  ctrl.listAnalytics,
)

// The units dispatched to these bridges and still out, for the board. Same
// permission: it is the same board, and the runs are the lorries the tickets
// will weigh.
router.get('/dispatched', requirePermission('weighbridge:read'), ctrl.listDispatched)

// Each centre's cane yard at every midnight (operator, 18 Dec 2026). Reading
// it is reading the tickets; counting an opening amends the record, so it
// takes the right that amends a weighbridge entry.
router.get('/yard', requirePermission('weighbridge:read'), validateQuery(yardQuerySchema), ctrl.listYard)
router.put('/yard', requirePermission('weighbridge:update'), validateBody(yardOpeningSchema), ctrl.putYardOpening)
router.delete('/yard/:centre/:day', requirePermission('weighbridge:update'), ctrl.removeYardOpening)

export default router

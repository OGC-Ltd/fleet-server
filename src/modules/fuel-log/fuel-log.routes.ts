import { Router } from 'express'
import { authenticate, requireOrgAccess } from '../../middleware/auth.js'
import { requirePermission } from '../../middleware/authorize.js'
import { validateBody } from '../../middleware/validate.js'
import { saveFuelLogSchema } from './fuel-log.schema.js'
import * as controller from './fuel-log.controller.js'

const router = Router({ mergeParams: true })

router.use(authenticate, requireOrgAccess)
router.get('/', requirePermission('telemetry:read'), controller.get)
router.post('/', requirePermission('vehicle:update'), validateBody(saveFuelLogSchema), controller.save)
router.get('/:id/file', requirePermission('vehicle:update'), controller.file)

export default router

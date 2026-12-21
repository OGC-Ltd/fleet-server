import { Router } from 'express'
import { authenticate } from '../../middleware/auth.js'
import { requirePermission } from '../../middleware/authorize.js'
import { authLimiter, loginAccountLimiter, ingestLimiter, sensitiveLimiter } from '../../middleware/rateLimiter.js'
import { apiKeyAuth, developerSession, requireApproved } from './developer.auth.js'
import * as portal from './developer.controller.js'
import * as api from './developer.api.js'
import * as admin from './developer.admin.js'

/** The developer portal: /api/v1/developers */
export const developerPortalRoutes = Router()
developerPortalRoutes.post('/signup', authLimiter, portal.signup)
developerPortalRoutes.post('/login', authLimiter, loginAccountLimiter, portal.login)
developerPortalRoutes.use(developerSession)
developerPortalRoutes.get('/me', portal.me)
developerPortalRoutes.patch('/me', portal.updateMe)
developerPortalRoutes.post('/me/password', sensitiveLimiter, portal.changePassword)
developerPortalRoutes.get('/deliveries', portal.deliveries)
developerPortalRoutes.get('/requests', portal.requests)
developerPortalRoutes.use(requireApproved)
developerPortalRoutes.post('/keys', portal.createKey)
developerPortalRoutes.delete('/keys/:id', portal.revokeKey)
developerPortalRoutes.post('/hooks', portal.createHook)
developerPortalRoutes.patch('/hooks/:id', portal.updateHook)
developerPortalRoutes.delete('/hooks/:id', portal.deleteHook)
developerPortalRoutes.post('/hooks/:id/test', sensitiveLimiter, portal.testHook)
developerPortalRoutes.post('/deliveries/:id/retry', sensitiveLimiter, portal.retry)

/** The data API, with an API key: /api/v1/integrations */
export const integrationApiRoutes = Router()
integrationApiRoutes.use(ingestLimiter, apiKeyAuth)
integrationApiRoutes.get('/me', api.whoami)
integrationApiRoutes.get('/events', api.events)
integrationApiRoutes.post('/acknowledgements', api.acknowledge)
integrationApiRoutes.get('/vehicles', api.vehicles)
integrationApiRoutes.get('/user-groups', api.userGroups)

/** Approving accounts, for the platform administrator: /api/v1/developer-accounts */
export const developerAdminRoutes = Router()
developerAdminRoutes.use(authenticate)
developerAdminRoutes.get('/', requirePermission('organisation:create'), admin.list)
developerAdminRoutes.post('/:id/approve', requirePermission('organisation:create'), admin.approve)
developerAdminRoutes.post('/:id/suspend', requirePermission('organisation:create'), admin.suspend)
developerAdminRoutes.delete('/:id', requirePermission('organisation:create'), admin.remove)

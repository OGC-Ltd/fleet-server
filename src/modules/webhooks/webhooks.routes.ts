import { Router } from 'express'
import { webhookAuth } from '../../middleware/webhookAuth.js'
import { ingestLimiter } from '../../middleware/rateLimiter.js'
import { validateBody } from '../../middleware/validate.js'
import { webhookEnvelopeSchema } from './webhooks.schema.js'
import { providerWebhook } from './webhooks.controller.js'
import { eventFeed } from '../integration-events/integration-events.feed.js'
import {
  createSubscription, deleteSubscription, listSubscriptions, updateSubscription,
} from '../integration-events/subscriptions.js'

const router = Router()

// Provider push endpoint — replaces polling /alerts. Rate-limited with the
// ingest budget (webhooks burst like device traffic, not user traffic).
//
// Mounted at the ROOT as POST /webhook/rai (not under /api/v1) — this is the
// callback URL registered with RaiFactorySuite.
router.post(
  '/rai',
  ingestLimiter,
  webhookAuth,
  // Deliberately permissive: the controller sorts the event types out. A 400
  // here would make the provider retry and then drop the event.
  validateBody(webhookEnvelopeSchema),
  providerWebhook,
)

// The events WE publish (integration-events), for a partner that pulls them:
// GET /webhook/events?after=<seq>. Under /webhook so the port-80 exception in
// nginx reaches it like the push endpoint; the same secrets authenticate it.
router.get('/events', ingestLimiter, webhookAuth, eventFeed)

// A partner's own push subscriptions: it registers the URL our events go to
// and receives the secret they are signed with (integration-events/subscriptions).
router.post('/subscriptions', ingestLimiter, webhookAuth, createSubscription)
router.get('/subscriptions', ingestLimiter, webhookAuth, listSubscriptions)
router.patch('/subscriptions/:id', ingestLimiter, webhookAuth, updateSubscription)
router.delete('/subscriptions/:id', ingestLimiter, webhookAuth, deleteSubscription)

export default router

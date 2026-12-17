import express from 'express'
import helmet from 'helmet'
import cors from 'cors'
import compression from 'compression'
import cookieParser from 'cookie-parser'
import { env } from './config/env.js'
import { logger } from './lib/logger.js'
import { globalLimiter } from './middleware/rateLimiter.js'
import { errorHandler } from './middleware/errorHandler.js'
import { requirePermission, requirePermissionStrict } from './middleware/authorize.js'
import { resolveSubject, canReachOrg } from './lib/authz/subject.js'
import { sendError, sendSuccess } from './core/response/response.js'

import authRoutes from './modules/auth/auth.routes.js'
import accountRoutes from './modules/account/account.routes.js'
import orgRoutes from './modules/organisations/organisation.routes.js'
import userRoutes from './modules/users/user.routes.js'
import userGroupRoutes from './modules/users/user-groups.routes.js'
import roleRoutes from './modules/roles/role.routes.js'
import iamRoutes from './modules/iam/iam.routes.js'
import vehicleRoutes from './modules/vehicles/vehicle.routes.js'
import routeAheadRoutes from './modules/route-ahead/route-ahead.routes.js'
import cameraRoutes from './modules/camera/camera.routes.js'
import siteCameraRoutes from './modules/site-camera/site-camera.routes.js'
import relayAddressRoutes from './modules/site-camera/relay-address.routes.js'
import dashcamRoutes from './modules/dashcam/dashcam.routes.js'
import { lookup as vehicleLookup } from './modules/vehicles/vehicle-lookup.js'
import tripRoutes from './modules/trips/trip.routes.js'
import fuelRoutes from './modules/fuel/fuel.routes.js'
import reportRoutes from './modules/reports/report.routes.js'
import ingestRoutes from './modules/ingest/ingest.routes.js'
import webhookRoutes from './modules/webhooks/webhooks.routes.js'
import { developerPortalRoutes, integrationApiRoutes, developerAdminRoutes } from './modules/developers/developer.routes.js'
import telemetryRoutes from './modules/telemetry/telemetry.routes.js'
import usageReviewRoutes from './modules/usage-review/usage-review.routes.js'
import routeRoutes from './modules/routes/route.routes.js'
import geofenceRoutes from './modules/geofences/geofence.routes.js'
import cargoRoutes from './modules/cargo/cargo.routes.js'
import dispatchRoutes from './modules/dispatches/dispatch.routes.js'
import weighmentRoutes from './modules/weighments/weighment.routes.js'
import apiKeyRoutes from './modules/api-keys/api-key.routes.js'
import analyticsRoutes from './modules/analytics/analytics.routes.js'
import incidentsRoutes     from './modules/incidents/incidents.routes.js'
import repairRoutes       from './modules/repairs/repairs.routes.js'
import workStateRoutes    from './modules/work-state/work-state.routes.js'
import dashboardRoutes from './modules/dashboard/dashboard.routes.js'
import plannerRoutes from './modules/planner/planner.routes.js'
import fleetListRoutes from './modules/fleet-list/fleet-list.routes.js'
import fuelLogRoutes from './modules/fuel-log/fuel-log.routes.js'
import deliveriesRoutes from './modules/deliveries/deliveries.routes.js'
import * as dashboard from './modules/dashboard/dashboard.service.js'
import { notificationsOrgRouter } from './modules/notifications/notifications.router.js'
import * as notificationsCtrl from './modules/notifications/notifications.controller.js'
import * as gateLogCtrl from './modules/gate-log/gate-log.controller.js'
import { authenticate, requireOrgAccess } from './middleware/auth.js'
import { simNow, SIM_SCALE } from './providers/raifactorysuite/raifactorysuite.simulator.js'
import { getRoadPathAsync } from './lib/road-routes.js'
import { reverseGeocode } from './lib/geocode.js'
import { prisma } from './lib/prisma.js'
import * as roleCtrl from './modules/roles/role.controller.js'
import { listQuerySchema } from './modules/roles/role.schema.js'
import { cspReportHandler, CSP_REPORT_TYPES } from './modules/csp/csp-report.js'
import { validateQuery, validateBody } from './middleware/validate.js'
import * as userCtrl from './modules/users/user.controller.js'
import { provisionUserSchema } from './modules/users/user.schema.js'
import { trustProxy, parseProxyList } from './lib/trust-proxy.js'
import { requestLog } from './middleware/request-log.js'
import * as alertsCtrl from './modules/alerts/alerts.controller.js'
import * as stopWatchCtrl from './modules/stop-watch/stop-watch.service.js'
import * as idleWatchCtrl from './modules/idle-watch/idle-watch.service.js'
import { listAlertsQuery, markReadSchema } from './modules/alerts/alerts.schema.js'

/** A query value as a number, or NaN when absent or blank (`Number('')` is 0). */
const coord = (v: unknown): number =>
  typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
const isLat = (n: number) => Number.isFinite(n) && Math.abs(n) <= 90
const isLng = (n: number) => Number.isFinite(n) && Math.abs(n) <= 180

export function createApp() {
  const app = express()

  // Say out loud, on every boot, when the doors are open. Both of these are
  // transitional states of the authorisation rollout, and the failure mode for
  // each is silence: nothing misbehaves, requests simply are not being judged.
  if (env.AUTH_BYPASS) {
    logger.warn('AUTH_BYPASS=true — every request is authenticated as a fixed account, with no token')
  }
  if (env.CORS_ORIGIN === '*' && env.NODE_ENV === 'production') {
    logger.warn('CORS_ORIGIN=* in production — set it to the dashboard origin(s); credentialed browser requests are refused under a wildcard')
  }
  if (!env.AUTHZ_ENFORCE) {
    logger.warn('AUTHZ_ENFORCE=false — permission checks run and log, but nothing is denied')
  }

  // BigInt values (VehicleTelemetry.id) are not JSON-serializable by default
  // nginx, plus the LiteSpeed proxy in front of it on one of the two domains —
  // see lib/trust-proxy for why one hop was not enough.
  app.set("trust proxy", trustProxy(parseProxyList(env.TRUSTED_PROXY_IPS)));
  // First, so every request is logged with its client address, refused ones too.
  app.use(requestLog)
  app.set('json replacer', (_key: string, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  )

  app.use(helmet())
  app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }))
  app.use(compression())
  // The auth tokens are httpOnly cookies (see modules/auth/auth.cookies).
  app.use(cookieParser())
  // Keep the raw bytes alongside the parsed body: webhook HMAC signatures are
  // computed over exactly what was sent, and re-serialising the parsed object
  // would change key order/whitespace and invalidate the signature.
  // Reports the page makes and the server draws: a week of a family's geofence
  // visits runs past the usual limit. The parser below skips a body already read.
  // Kept as raw bytes: the JSON parse and the schema check of up to 8 MB run on
  // the worker thread that draws the PDF (lib/offload), not on the event loop.
  app.use(/^\/api\/v1\/organisations\/[^/]+\/reports\/(?:dormant-assets|geofences|tat-fuel|speed|deliveries|document)\.pdf$/, express.raw({ type: 'application/json', limit: '8mb' }))
  // A delivery sheet, base64 (Planner): up to 2 MB of workbook.
  // The edited Movements report, posted back to be drawn (operator, 15 Dec
  // 2026: a range of up to a month, where the page allowed a week). A month of
  // a large fleet is several MB of rows and does not fit the default 1 MB.
  // Parsed here rather than kept raw like the reports above: this one is drawn
  // from a parsed body (report.controller downloadEditedMovementReport), not
  // on the worker's posted-PDF path.
  app.use(/^\/api\/v1\/organisations\/[^/]+\/reports\/movements\.pdf$/, express.json({ limit: '8mb' }))
  app.use(/^\/api\/v1\/organisations\/[^/]+\/planner\/sheets(?:\/preview)?$/, express.json({ limit: '3mb' }))
  // A fleet list Excel, base64, kept in S3 as uploaded (fleet-list): up to 5 MB of file.
  app.use(/^\/api\/v1\/organisations\/[^/]+\/fleet-list$/, express.json({ limit: '8mb' }))
  // A fuel log Excel and parsed rows, both retained for the organisation.
  app.use(/^\/api\/v1\/organisations\/[^/]+\/fuel-log$/, express.json({ limit: '30mb' }))
  // A saved report draft (Monthly report 2): a month's figures, up to 3 MB of JSON (report-drafts.schema).
  app.use(/^\/api\/v1\/organisations\/[^/]+\/report-drafts(?:\/[^/]+)?$/, express.json({ limit: '4mb' }))
  // Work in progress (modules/work-state): a page's unsaved work, a built report among it, up to 4 MB of JSON.
  app.use(/^\/api\/v1\/organisations\/[^/]+\/work-state\/[^/]+$/, express.json({ limit: '5mb' }))
  // A filed report (Monthly report: Save to reports): the PDF itself, raw, up to 20 MB (report-files.schema).
  app.use(/^\/api\/v1\/organisations\/[^/]+\/report-files$/, express.raw({ type: 'application/pdf', limit: '21mb' }))
  app.use(express.json({
    limit: '1mb',
    verify: (req, _res, buf) => { (req as { rawBody?: Buffer }).rawBody = buf },
  }))
  app.use(express.urlencoded({ extended: true }))

  app.use(globalLimiter)

  app.get('/health', (_req, res) => {
    res.json({ statusCode: 200, status: 'success', data: { uptime: process.uptime(), timestamp: new Date() } })
  })


  const v1 = '/api/v1'

  // The site's Content-Security-Policy reports (report-only for now; see
  // modules/csp/csp-report). No auth: browsers send these on their own.
  app.post(`${v1}/csp-report`, express.json({ type: CSP_REPORT_TYPES, limit: '16kb' }), cspReportHandler)

  // Simulation clock — lets the dashboard extrapolate sim time client-side
  // without polling on every tick. Returns the current sim timestamp and the
  // real-world sample time so the client can advance locally at `scale`×.
  // No auth: this is display-only metadata, not user or org data.
  app.get(`${v1}/sim-clock`, (_req, res) => {
    sendSuccess(res, { simMs: simNow(), realMs: Date.now(), scale: SIM_SCALE })
  })

  // Road polyline between two points — powers the map's dashed A→B route
  // line so it hugs the actual roads the vehicle drives (same cache the
  // simulator moves vehicles along; see lib/road-routes). Public
  // OpenStreetMap-derived geometry, but signed-in only: every new pair costs a
  // paced call to a shared upstream, and an anonymous caller could fill that
  // queue and the on-disk cache with points nobody will ever look at.
  app.get(`${v1}/road-path`, authenticate, async (req, res) => {
    const [aLat, aLng, bLat, bLng] = ['fromLat', 'fromLng', 'toLat', 'toLng'].map(k => coord(req.query[k]))
    if (!isLat(aLat) || !isLng(aLng) || !isLat(bLat) || !isLng(bLng)) {
      return sendError(res, 400, 'fromLat/fromLng/toLat/toLng required, as valid coordinates')
    }
    const path = await getRoadPathAsync(aLat, aLng, bLat, bLng)
    sendSuccess(res, { coords: path?.coords ?? null, totalKm: path?.totalKm ?? null })
  })

  // Nearest named place for a coordinate — powers the dashboard's human
  // location labels (e.g. the driver card's 📍 line). Cached server-side per
  // ~1.1 km grid cell — see lib/geocode. Signed-in only for the same reason as
  // road-path: lookups are serialised at ~1/s, so anonymous traffic would
  // starve the dashboard's own labels.
  app.get(`${v1}/reverse-geocode`, authenticate, async (req, res) => {
    const lat = coord(req.query.lat)
    const lng = coord(req.query.lng)
    if (!isLat(lat) || !isLng(lng)) return sendError(res, 400, 'lat/lng required, as valid coordinates')
    const place = await reverseGeocode(lat, lng)
    sendSuccess(res, { place })
  })

  // The platform's live pulse — total units and how many are moving, for the
  // sign-in screen, which renders before there is a session and so can only
  // read something public.
  //
  // NO AUTH, and the shape is the justification: two integers, a percentage and
  // a timestamp. No organisation, no vehicle, no position, nothing attributable
  // to a customer. It sits beside sim-clock, which is public for the same
  // reason — and deliberately NOT beside /bootstrap, which was open once,
  // returned every tenant's id and code, and is authenticated now. This must
  // never grow a breakdown.
  //
  // The service caches it for 30s and collapses concurrent recomputes into one,
  // so polling this cannot reach the database more than twice a minute however
  // hard anybody tries.
  app.get(`${v1}/fleet-pulse`, async (_req, res) => {
    try {
      sendSuccess(res, await dashboard.getFleetPulse())
    } catch {
      // A number nobody can see is not worth a 500 on the sign-in path — the
      // client already treats an absent pulse as "show the static card".
      sendError(res, 503, 'Fleet pulse unavailable')
    }
  })

  // Bootstrap — returns the full organisation roster (for the dashboard's
  // org switcher) plus a default selection, in auth-bypass mode. Ordered by
  // creation so the first-seeded org (Sukari) stays the default.
  // The roster effectively never changes at runtime, and every client blocks
  // its first data fetch on this call — cache it in memory (60s TTL) so it
  // doesn't pay a remote-DB round trip per request.
  //
  // NOW AUTHENTICATED, and filtered to what the caller may reach. It used to be
  // open, and returned every tenant's id, name and code to anyone who asked —
  // which is also how a client learned the :orgId it then used to read that
  // tenant's data. The roster cache stays shared (it is the same rows for
  // everyone); the FILTER is per request.
  let bootstrapCache: { orgs: { id: string; name: string; code: string }[]; fetchedAt: number } | null = null
  app.get(`${v1}/bootstrap`, authenticate, async (req, res) => {
    try {
      if (!bootstrapCache || Date.now() - bootstrapCache.fetchedAt >= 60_000) {
        bootstrapCache = {
          orgs: await prisma.organisation.findMany({
            select:  { id: true, name: true, code: true },
            orderBy: { createdAt: 'asc' },
          }),
          fetchedAt: Date.now(),
        }
      }

      let orgs = bootstrapCache.orgs
      const userId = req.user?.id
      if (userId) {
        const subject = await resolveSubject(userId)
        const mine = orgs.filter((o) => canReachOrg(subject, o.id))
        // Shadow mode returns the full roster and says so, because narrowing it
        // is what would blank the dashboard's org switcher — the most visible
        // possible failure, and one worth seeing in a log first.
        if (mine.length !== orgs.length && !env.AUTHZ_ENFORCE) {
          logger.warn(
            { userId, visible: mine.length, total: orgs.length },
            'authz: WOULD NARROW bootstrap roster (shadow mode) — returning all',
          )
        } else {
          orgs = mine
        }
      }

      const first = orgs[0]
      if (!first) return sendError(res, 503, 'No organisation configured')
      sendSuccess(res, { orgId: first.id, orgName: first.name, orgs })
    } catch { sendError(res, 500, 'Bootstrap failed') }
  })

  app.use(`${v1}/auth`, authRoutes)
  // Self-service: change your own name or password, and the public
  // forgot-password / set-password pair. NOT under /auth — see the note in
  // account.routes.ts about the dashboard's refresh-and-replay.
  app.use(`${v1}/account`, accountRoutes)
  app.use(`${v1}/organisations`, orgRoutes)
  // The global routes are for super admins; org admins use the org-scoped
  // routes mounted below.
  app.use(`${v1}/user-groups`, userGroupRoutes)
  // Access rights per person. The System Administrator only (iam.routes).
  app.use(`${v1}/iam`, iamRoutes)
  app.get(`${v1}/permissions`, authenticate, validateQuery(listQuerySchema), roleCtrl.listPermissions)

  // Platform user provisioning — one person, several organisations, a different
  // role in each. No :orgId, so requirePermission admits only a platform role:
  // an org admin creating users goes through
  // POST /organisations/:orgId/users/provision, which is pinned to that tenant.
  app.post(
    `${v1}/users`,
    authenticate,
    requirePermissionStrict('user:create'),
    validateBody(provisionUserSchema),
    userCtrl.provisionAcrossOrgs,
  )

  // Cross-organisation unit lookup. NOT under :orgId, deliberately: it exists
  // precisely for the case where the operator is in the wrong organisation and
  // does not know it yet. It spans the caller's memberships and returns
  // identity only — see vehicle-lookup.ts.
  app.get(`${v1}/vehicle-lookup`, authenticate, vehicleLookup)

  // The Alerts page: fuel and overspeeding alerts across every organisation
  // the caller holds. Not under :orgId for the same reason as the lookup; it
  // authorises per organisation itself (alerts.scope). Deciding an alert is
  // still an org-scoped route.
  app.get(`${v1}/alerts`, authenticate, validateQuery(listAlertsQuery), alertsCtrl.list)
  // The sidebar badge: open alerts over the page's default week, held a minute.
  app.get(`${v1}/alerts/summary`, authenticate, alertsCtrl.summary)
  app.get(`${v1}/alerts/history`, authenticate, alertsCtrl.history)
  // Read marks are the caller's own: no organisation to authorise.
  app.post(`${v1}/alerts/read`, authenticate, validateBody(markReadSchema), alertsCtrl.markRead)
  app.post(`${v1}/alerts/read-all`, authenticate, alertsCtrl.markAllRead)

  // Web Push public key — no auth; called by Service Workers before subscribe
  app.get(`${v1}/notifications/vapid-key`, notificationsCtrl.getVapidKey)

  const orgBase = `${v1}/organisations/:orgId`

  app.use(`${v1}/ingest`, ingestRoutes)

  // Provider callbacks (RaiFactorySuite alerts) — push replaces polling.
  // Deliberately mounted at the ROOT, not under /api/v1: the URL registered
  // with RaiFactorySuite is http://<host>/webhook/rai (nginx proxies /webhook/ to
  // this process). Authenticated by HMAC signature or shared secret; see
  // middleware/webhookAuth. Both FactorySuite webhooks (alerts and the work
  // plan one, WORK_PLANNER_HOOK) post here.
  app.use('/webhook', webhookRoutes)
  // The developer portal (its own accounts, not fleet users), the API those
  // developers call with a key, and approving them (platform admin).
  app.use(`${v1}/developers`, developerPortalRoutes)
  app.use(`${v1}/integrations`, integrationApiRoutes)
  app.use(`${v1}/developer-accounts`, developerAdminRoutes)
  // The camera relay reporting its new address (token, no user session).
  app.use(`${v1}/site-camera-relay`, relayAddressRoutes)

  app.use(`${orgBase}/users`, userRoutes)
  app.use(`${orgBase}/user-groups`, userGroupRoutes)
  app.use(`${orgBase}/roles`, roleRoutes)
  // Telemetry MUST mount before vehicleRoutes: its literal `/vehicles/snapshot`
  // and `/vehicles/:vehicleId/telemetry` paths would otherwise be shadowed by
  // vehicleRoutes' `/vehicles/:vehicleId`, 404-ing the fleet snapshot the map
  // depends on. Non-matching paths fall through to vehicleRoutes as before.
  app.use(orgBase, telemetryRoutes)
  app.use(orgBase, usageReviewRoutes)
  app.use(orgBase, routeAheadRoutes)
  app.use(orgBase, cameraRoutes)
  // The cameras on a site plan's gates, weighbridges and pumps. Mounted beside
  // the unit dashcam because they answer the same question about a different
  // subject; the paths do not overlap (/site-plans/... vs /vehicles/...).
  app.use(orgBase, siteCameraRoutes)
  // Dashcam alarms (Control Tech VSS) for the dashboard's Alarms tab. The
  // organisation travels as ?org= (the dashboard's contract); the routes put it
  // where the access checks look — see modules/dashcam/dashcam.routes.
  app.use(`${v1}/vss`, dashcamRoutes)
  app.use(orgBase, vehicleRoutes)
  app.use(`${orgBase}/trips`, tripRoutes)
  app.use(`${orgBase}/trips`, cargoRoutes)
  app.use(`${orgBase}/fuel`, fuelRoutes)
  app.use(orgBase, reportRoutes)
  app.use(`${orgBase}/routes`, routeRoutes)
  app.use(`${orgBase}/geofences`, geofenceRoutes)
  app.use(`${orgBase}/dispatches`, dispatchRoutes)
  app.use(`${orgBase}/weighments`, weighmentRoutes)
  app.use(`${orgBase}/api-keys`, apiKeyRoutes)
  app.use(`${orgBase}/analytics`, analyticsRoutes)
  app.use(`${orgBase}/incidents`, incidentsRoutes)
  app.use(`${orgBase}/repairs`, repairRoutes)
  app.use(`${orgBase}/work-state`, workStateRoutes)
  app.use(`${orgBase}/dashboard`, dashboardRoutes)
  app.use(`${orgBase}/planner`, plannerRoutes)
  // The client's fleet list, one per organisation for every user (operator, 2026-11-13)
  app.use(`${orgBase}/fleet-list`, fleetListRoutes)
  app.use(`${orgBase}/fuel-log`, fuelLogRoutes)
  app.use(`${orgBase}/deliveries`, deliveriesRoutes)

  // Org-wide dashboard SSE stream + push subscription management
  app.get(`${orgBase}/live`, authenticate, requireOrgAccess, requirePermission('notification:read'), notificationsCtrl.dashboardStream)
  app.use(`${orgBase}/notifications`, notificationsOrgRouter)
  // The Gate log: sign-outs and returns only, on its own right (Ops Room Operator, 2026-11-25)
  app.get(`${orgBase}/gate-log`, authenticate, requireOrgAccess, requirePermission('gate_log:read'), gateLogCtrl.gateLog)
  app.post(`${orgBase}/gate-log/:eventId/acknowledgement`, authenticate, requireOrgAccess, requirePermission('gate_log:acknowledge'), gateLogCtrl.acknowledge)
  // Menengai's units flagged now by the server's stop watch (Alerts page)
  app.get(`${orgBase}/stop-watch`, authenticate, requireOrgAccess, requirePermission('notification:read'), stopWatchCtrl.current)
  // Menengai's listed units idle 1 h 30 min of working time, yard and depots included (Alerts page, corner badge)
  app.get(`${orgBase}/idle-watch`, authenticate, requireOrgAccess, requirePermission('notification:read'), idleWatchCtrl.current)
  // The idle alerts kept, for the Alerts page's history (operator, 2026-11-13).
  app.get(`${orgBase}/idle-watch/history`, authenticate, requireOrgAccess, requirePermission('notification:read'), idleWatchCtrl.history)

  app.use((_req, res) => {
    sendError(res, 404, 'Route not found')
  })
  app.use(errorHandler)

  return app
}

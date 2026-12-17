import { env } from './config/env.js'
import { createApp } from './app.js'
import { connectDB, disconnectDB } from './lib/prisma.js'
import { acquireLeaderLock, type LeaderLock } from './lib/leader-lock.js'
import { logger } from './lib/logger.js'
import { flushTelemetry } from './lib/tracing.js'
import { startPoller } from './lib/poller.js'
import { GpsiotAdapter } from './providers/gpsiot/gpsiot.adapter.js'
import { gpsiotAvailable } from './providers/gpsiot/gpsiot.client.js'
import { startDbFollower } from './lib/db-follower.js'
import { startTelemetryWorker }     from './lib/workers/telemetry.worker.js'
import { startNotificationWorker }  from './lib/workers/notification.worker.js'
import { startAlertsWorker }        from './lib/workers/alerts.worker.js'
import { startSpeedingWorker }      from './lib/workers/speeding.worker.js'
import { startSensorFaultsWorker }  from './lib/workers/sensor-faults.worker.js'
import { startFuelWatchWorker }     from './lib/workers/fuel-watch.worker.js'
import { startSimEventsWorker }     from './lib/workers/sim-events.worker.js'
import { startHarshDrivingWorker }  from './lib/workers/harsh-driving.worker.js'
import { stopPushDispatcher }       from './lib/push-dispatcher.js'
import { startCacheWarmer } from './lib/warm-cache.js'
import { warmRoadRoutes } from './lib/road-routes.js'
import { startAiInsightWarmer } from './modules/dashboard/ai-insight.js'
import { startVehicleInsightSweep } from './modules/vehicles/vehicle-insight.js'
import { startStopWatch } from './modules/stop-watch/stop-watch.service.js'
import { startIdleWatch } from './modules/idle-watch/idle-watch.service.js'
import { WialonLiveAdapter } from './providers/wialon/wialon.adapter.js'
import { startRaiFactorySuiteReconciler } from './providers/raifactorysuite/raifactorysuite.reconciler.js'
import { startRetentionSweep } from './lib/queues/retention.js'
import { startFuelSync, startFuelAdjudication } from './lib/queues/fuel-events.js'
import { startParkedFallVerdicts } from './lib/queues/parked-falls.js'
import { startFuelRateDigest } from './lib/queues/fuel-rate-digest.js'
import { startTripBuild } from './lib/queues/trips.js'
import { startWialonRegistrySync } from './lib/queues/wialon-registry.js'
import { startOutboundWorker } from './lib/queues/outbound.js'
import { startIntegrationEventPush } from './modules/integration-events/integration-events.push.js'
import { startDeveloperPurge } from './modules/developers/developer.admin.js'
import { disconnectRedis } from './lib/redis.js'
import { closeReportPool } from './lib/offload/report-jobs.js'
import { flushAllMovementWindows } from './lib/notifications/movement-window.js'
import { staticRoutePairs } from './providers/raifactorysuite/raifactorysuite.simulator.js'
import { ensureAllOrganisationsHaveCatalogueRoles } from './modules/roles/role.catalogue.js'

async function main() {
  await connectDB()

  // Before ANYTHING starts: only one server may poll and run the background
  // jobs, whether pm2 or a container started it (lib/leader-lock.ts). A second
  // one exits here, having started nothing. Instances with the poller off (the
  // read-only shadow, the preview, CI's boot test) skip the lock.
  let leader: LeaderLock | null = null
  if (env.POLL_ENABLED && env.LEADER_LOCK_ENABLED) {
    try {
      leader = await acquireLeaderLock({
        connectionString: env.DATABASE_URL,
        waitMs: env.LEADER_LOCK_WAIT_S * 1000,
        log: logger,
        // SIGTERM runs the normal shutdown below; pm2 or Docker restarts the
        // process, and the restart takes the lock again.
        onLost: () => { process.kill(process.pid, 'SIGTERM') },
      })
    } catch (err) {
      logger.fatal({ err }, 'Not starting: another fleet-server is already running the poller (pm2 and containers at once?)')
      await disconnectDB().catch(() => {})
      process.exit(1)
    }
  } else if (env.POLL_ENABLED) {
    logger.warn('LEADER_LOCK_ENABLED=false: nothing stops a second server polling beside this one')
  }

  // Every organisation holds the standard roles; ones created since the last
  // seed run had none (modules/roles/role.catalogue). Additive, off the
  // critical path, and it never fails the boot.
  void ensureAllOrganisationsHaveCatalogueRoles()

  // A second server beside the one that runs the jobs (fleet-parallel) starts
  // none of them, and leaves their schedules in Redis alone — see config/env.
  const jobs = env.SCHEDULED_JOBS_ENABLED
  const notStarted = { stop: async () => {} }
  if (!jobs) logger.warn('SCHEDULED_JOBS_ENABLED=false — no scheduled job started here; their schedules in Redis are left to the server that runs them')

  const app = createApp()

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'Fleet Server started')
  })

  // Start event-bus workers before the poller so no events are missed
  const stopTelemetryWorker    = startTelemetryWorker()
  const stopNotificationWorker = startNotificationWorker()
  const stopAlertsWorker       = startAlertsWorker()
  const stopSpeedingWorker     = startSpeedingWorker()
  const stopSensorFaultsWorker = startSensorFaultsWorker()
  // The fast half of fuel detection: a tank that drops while the machine stands
  // still reaches the feed in minutes, provisionally, instead of waiting on the
  // provider's report — see lib/fuel-drop-watch.
  const stopFuelWatchWorker    = startFuelWatchWorker()
  const stopSimEventsWorker    = startSimEventsWorker()
  // Harsh acceleration and braking the trackers report, as warnings — see
  // lib/workers/harsh-driving.worker.
  const stopHarshDrivingWorker = startHarshDrivingWorker()
  // Keep the analytics/maintenance read caches hot so those pages never wait
  // on the remote database (each pooler round trip costs ~1s) — see
  // lib/warm-cache.ts.
  const stopCacheWarmer = startCacheWarmer()
  // Pre-resolve the fleet's road polylines (one-time per pair, disk-cached) so
  // vehicles follow real roads from the first tick — see lib/road-routes.ts.
  void warmRoadRoutes(staticRoutePairs())
  // Hourly AI operations brief per org (dashboard/ai-insight.ts) — generated
  // in the background so the endpoint always answers from memory.
  const stopAiInsightWarmer = jobs ? startAiInsightWarmer() : () => {}
  // Each unit's insight, rewritten in the background when its signals change,
  // so a click on the map reads it instantly (vehicles/vehicle-insight.ts).
  const stopVehicleInsightSweep = jobs ? startVehicleInsightSweep() : () => {}
  // Menengai's unauthorised stops, checked here once a minute and toasted to
  // whoever may see the unit (modules/stop-watch).
  const stopStopWatch = startStopWatch()
  // Menengai's listed units idle 1 h 30 min of working time, yard and depots included (modules/idle-watch).
  const stopIdleWatch = startIdleWatch()
  // (The live feed used to be seeded here into a shared in-memory ring. Each
  // SSE client now replays its OWN org's history from the durable store on
  // connect — see lib/sse.ts's replayDashboardFeed — so there is nothing to
  // pre-warm, and a restart no longer blanks anyone's Operations panel.)
  // ── provider ingestion ──────────────────────────────────────────────────
  // Two INDEPENDENT loops, each with its own guard, watchdog and cadence (see
  // lib/poll-loop.ts). Neither can skip the other's tick, and a stall in one
  // provider is visible in the logs as that provider's loop, not the other's.
  //
  // API-only mode (POLL_ENABLED=false): serve reads off the DB without running
  // the telemetry poller — see config/env.ts.
  //
  // Live positions for KASULU come from Wialon. Sukari's provider
  // (RaiFactorySuite) exposes no coordinates, so Wialon is currently the
  // platform's only source of real GPS — see docs/LIVE_INTEGRATION.md.
  const poller = env.POLL_ENABLED
    ? startPoller(new WialonLiveAdapter())
    : { stop: () => {}, flush: async () => {} }
  if (!env.POLL_ENABLED) logger.warn('POLL_ENABLED=false — telemetry poller/sim NOT started (API-only instance)')

  // MENENGAI's NTSA speed limiters and light-vehicle trackers, from gpsiot.net
  // (operator, 2026-12-02). A SECOND, independent poller: its own loop, its own
  // cadence, its own failures. It cannot disturb the Wialon loop above, and its
  // vehicles are keyed `gpsiot:` so neither provider can write the other's rows.
  //
  // OFF unless GPSIOT_SYNC=apply, so deploying this changes nothing until it is
  // switched on; unsetting it and restarting stops it with no data loss.
  const gpsiotPoller = env.POLL_ENABLED && env.GPSIOT_SYNC === 'apply' && gpsiotAvailable()
    ? startPoller(new GpsiotAdapter(), { intervalMs: env.GPSIOT_POLL_MS, startDelayMs: 30_000 })
    : { stop: () => {}, flush: async () => {} }
  if (env.GPSIOT_SYNC === 'apply' && !gpsiotAvailable()) {
    logger.warn('GPSIOT_SYNC=apply but gpsiot is not configured — poller NOT started')
  } else if (env.GPSIOT_SYNC === 'apply' && env.POLL_ENABLED) {
    logger.info({ everyMs: env.GPSIOT_POLL_MS }, 'gpsiot poller started')
  }

  // RaiFactorySuite's alerts and dispatches arrive by WEBHOOK; this loop is the
  // reconcile safety net for the deliveries their sender retries a few times
  // and then drops. Independent of POLL_ENABLED: an API-only instance still
  // wants its operations feed to be complete, and the writes are idempotent.
  const raiFactorySuite = jobs ? startRaiFactorySuiteReconciler() : { stop: () => {} }

  // Notification retention — a BullMQ repeatable job that deletes items past
  // NOTIFICATION_RETENTION_DAYS. No-op without REDIS_URL, which is the current
  // production state: the t3.micro is already swapping, so Redis only arrives
  // after the instance is resized. Until then notifications persist to
  // Postgres and accumulate — see lib/queues/retention.ts.
  const retention = jobs ? await startRetentionSweep() : notStarted

  // Fuel fillings and drains from Wialon's reports onto the Live Feed. This
  // one has to run IN-PROCESS: the notification read path serves its first
  // page from the Redis cache, and the equivalent CLI (`npm run sync:fuel`)
  // cannot write that cache, so its items were durable but invisible.
  // Also no-op without REDIS_URL — see lib/queues/fuel-events.ts.
  const fuelSync = jobs ? await startFuelSync() : notStarted
  // Verdicts on their OWN clock, every minute. This used to ride on the fuel
  // sync's quarter-hourly cadence, which is set by what Wialon costs to ask —
  // a cost this pass does not incur, since it reads rows we already hold. That
  // put up to fifteen minutes of dead wait between a drain ripening and
  // anything looking at it. See lib/queues/fuel-events.ts.
  const fuelAdjudication = jobs ? await startFuelAdjudication() : notStarted
  // Stage two of the parked-fall rule: what each fall the live watch raised
  // turned out to be, once the machine next started — see lib/queues/parked-falls.
  const parkedFalls = jobs ? await startParkedFallVerdicts() : notStarted
  // FUEL RATE and FUEL DOWN as one summary a day instead of one alert per
  // drop (FUEL_RATE_ALERTS) — see lib/queues/fuel-rate-digest.
  const fuelRateDigest = jobs ? await startFuelRateDigest() : notStarted
  // Completed dispatches → measured trips. Nothing else writes that table
  // since the simulator was retired — see lib/queues/trips.
  const tripBuild = jobs ? await startTripBuild() : notStarted
  // Units added, renamed or deleted in Wialon → vehicles rows, every 30 minutes.
  // Replaces running `npm run sync:<fleet> -- --apply` by hand — see lib/queues/wialon-registry.
  const wialonRegistry = jobs ? await startWialonRegistrySync() : notStarted
  // Dashcam alarms from VSS (every 5 minutes, and the nightly re-capture) run in
  // their own process, the vss-worker (src/vss-worker.ts), not here: VSS allows
  // one search every 10 s for the whole account, paced inside one process.
  // Mail and durable notifications, off the request thread. Unlike the three
  // above this one is NOT conditional on Redis in its effect: with no
  // REDIS_URL the publishers send inline exactly as they did before, so a
  // password reset still leaves the building. See lib/queues/outbound.
  const outbound = await startOutboundWorker()
  // Events we publish to partners (event.probe.accepted), pushed to each
  // partner's own subscription with retries; the pull feed serves them regardless.
  const stopIntegrationPush = jobs ? startIntegrationEventPush() : () => {}
  // Developer accounts deleted 30+ days ago are removed for good, daily.
  const stopDeveloperPurge = jobs ? startDeveloperPurge() : () => {}
  // API-only instances re-emit live positions + feed off the shared DB
  // (read-only) so a dev dashboard still gets a live map — see lib/db-follower.
  const stopDbFollower = !env.POLL_ENABLED && env.FOLLOW_DB ? startDbFollower() : () => {}

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutdown signal received')
    poller.stop()
    gpsiotPoller.stop()
    raiFactorySuite.stop()
    await retention.stop().catch((err) => logger.warn({ err }, 'Retention sweep shutdown failed'))
    await fuelSync.stop().catch((err) => logger.warn({ err }, 'Fuel sync shutdown failed'))
    await fuelAdjudication.stop().catch((err) => logger.warn({ err }, 'Fuel adjudication shutdown failed'))
    await parkedFalls.stop().catch((err) => logger.warn({ err }, 'Parked fall verdicts shutdown failed'))
    await fuelRateDigest.stop().catch((err) => logger.warn({ err }, 'Fuel rate digest shutdown failed'))
    await tripBuild.stop().catch((err) => logger.warn({ err }, 'Trip build shutdown failed'))
    await wialonRegistry.stop().catch((err) => logger.warn({ err }, 'Wialon registry sync shutdown failed'))
    await closeReportPool().catch((err) => logger.warn({ err }, 'Report pool shutdown failed'))
    // Before disconnectRedis below, so in-flight mail is finished rather than
    // having its connection pulled out from under it.
    await outbound.stop().catch((err) => logger.warn({ err }, 'Outbound worker shutdown failed'))
    // Freeze the simulation exactly where it is so the next start resumes it.
    await poller.flush().catch((err) => logger.warn({ err }, 'Simulation flush failed on shutdown'))
    stopIntegrationPush()
    stopDeveloperPurge()
    stopDbFollower()
    stopTelemetryWorker()
    stopNotificationWorker()
    stopAlertsWorker()
    stopSpeedingWorker()
    stopSensorFaultsWorker()
    stopFuelWatchWorker()
    stopHarshDrivingWorker()
    stopSimEventsWorker()
    stopCacheWarmer()
    stopAiInsightWarmer()
    stopVehicleInsightSweep()
    stopStopWatch()
    stopIdleWatch()
    // Release movement lines still waiting in their five-minute window.
    flushAllMovementWindows()
    await stopPushDispatcher().catch((err) => logger.warn({ err }, 'Push worker thread shutdown failed'))
    await disconnectRedis().catch((err) => logger.warn({ err }, 'Redis disconnect failed'))
    server.close(async () => {
      await disconnectDB()
      // Last, once every writer above has stopped. (On the 10 s exit below the
      // process's death releases it just the same.)
      await leader?.release()
      logger.info('Graceful shutdown complete')
      // Last of all, so the shutdown's own log lines and spans go out too.
      await flushTelemetry()
      process.exit(0)
    })

    setTimeout(() => process.exit(1), 10_000)
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception — shutting down')
    void shutdown('uncaughtException')
  })

  process.on('unhandledRejection', (reason) => {
    logger.fatal({ reason }, 'Unhandled promise rejection — shutting down')
    void shutdown('unhandledRejection')
  })
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start server')
  process.exit(1)
})

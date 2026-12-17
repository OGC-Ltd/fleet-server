import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'
import { z } from 'zod'

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3000),

  DATABASE_URL: z.string().min(1),
  DIRECT_URL: z.string().min(1),

  // HS256 signing secret for the app's own access/refresh JWTs (auth.service.ts)
  JWT_SECRET: z.string().min(32),

  // Skips TOKEN verification only, never authorisation: a bypassed request is
  // still resolved to a real user and still checked against that user's roles.
  // Refuses to boot under NODE_ENV=production (see the guard below).
  AUTH_BYPASS: z.string().optional().default('false').transform(v => v === 'true'),

  // WHICH user AUTH_BYPASS attaches. Without it the middleware took whatever
  // `findFirst` returned - no orderBy, so an arbitrary row, and in practice a
  // driver belonging to one organisation. That made local behaviour depend on
  // physical row order.
  AUTH_BYPASS_EMAIL: z.string().optional(),

  // Staged rollout switch. FALSE = shadow mode: permission checks run and every
  // denial is logged, but the request proceeds. It exists so a mis-mapped route
  // is found by reading a log rather than by locking an operator out, and it
  // MUST become true - the boot warning in app.ts says so on every start.
  AUTHZ_ENFORCE: z.string().optional().default('false').transform(v => v === 'true'),

  // The same staged rollout, for USER GROUPS (modules/users/user-group.scope).
  // `Secure` on the auth cookies. False only because the box serves plain HTTP
  // today; every credential is sniffable on the wire until TLS terminates in
  // front of it, at which point this becomes true.
  COOKIE_SECURE: z.string().optional().default('false').transform(v => v === 'true'),

  // Access-token lifetime. Short, because a revoked account keeps working until
  // its current access token expires.
  ACCESS_TTL_S: z.coerce.number().int().positive().optional().default(900),
  // How long a REMEMBERED session lasts: the person ticked "keep me signed in"
  // at the password form, and the refresh cookie is written to disk with this
  // expiry so closing the browser does not end it.
  REFRESH_TTL_S: z.coerce.number().int().positive().optional().default(60 * 60 * 24 * 30),
  // And how long one that was NOT remembered lasts. Its cookie has no expiry
  // at all, so it dies when the browser does; this is the ceiling for the
  // other case — a browser left open for days, and a copy of the token taken
  // off a shared machine. Twelve hours covers the longest shift without
  // covering the night after it.
  SESSION_TTL_S: z.coerce.number().int().positive().optional().default(60 * 60 * 12),

  // Set to 'false' to run this instance API-only (no telemetry poller / sim).
  // Use for a local dev server reading a DB that another deployment is already
  // simulating into — two concurrent sims write conflicting positions and
  // duplicate trips.
  POLL_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  // API-only instances only (POLL_ENABLED=false): tail the shared DB's latest
  // telemetry (written by the deployment that DOES run the sim) and re-emit
  // dashboard SSE (positions + live feed) locally, read-only — otherwise the
  // local /live stream is silent and the dev dashboard shows a frozen map and
  // an empty feed. Set 'false' for a truly passive API instance.
  FOLLOW_DB: z.string().optional().default('true').transform(v => v === 'true'),

  // POLL_ENABLED instances take a Postgres advisory lock at boot, so only ONE
  // server runs the poller and background jobs, whether pm2 or a container
  // started it (lib/leader-lock.ts). A second one waits LEADER_LOCK_WAIT_S for
  // it, then exits. 'false' only when something else guarantees one writer.
  LEADER_LOCK_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),
  LEADER_LOCK_WAIT_S: z.coerce.number().int().min(0).optional().default(90),

  // 'false' starts none of the scheduled jobs: the RaiFactorySuite reconciler,
  // retention and nightly rollups, fuel sync, adjudication, parked-fall
  // verdicts, the FUEL RATE digest, trip build, the Wialon registry sync, the
  // unit insight sweep and the AI brief sweep. For a second server sharing the
  // database and Redis with the one that runs them (fleet-parallel). Unlike
  // turning each one off by its own setting, this never TOUCHES their schedules
  // in Redis: several of those, switched off, remove the shared schedule at
  // boot (FUEL_RATE_ALERTS other than 'digest' removes the live digest's), and
  // would silently stop it for the server that does run them.
  SCHEDULED_JOBS_ENABLED: z.enum(['true', 'false']).default('true').transform(v => v === 'true'),

  // Comma-separated org codes this instance simulates (e.g.
  // "MENENGAI,TIMSALES,KABRAS"). Unset = all orgs in SIM_FLEET_COMPOSITION.
  // Lets two deployments split the sim fleet org-wise over one shared DB.
  SIM_ORGS: z.string().optional(),

  // RaiFactorySuite — the live vehicle/driver/alert provider (factorysuite).
  // There is no on-prem GPS hardware: vehicles and their operational data are
  // provisioned entirely by this API. Used by sync:vehicles, sync:drivers,
  // sync:alerts and the reconcile poller.
  //
  // RAIFACTORYSUITE_* are canonical; the CONTROLTECH_* names are kept as
  // fallbacks so the deployed .env on the EC2 box keeps working through the
  // rename (see `raiFactorySuiteApi` below for the resolution order).
  RAIFACTORYSUITE_API_URL: z.string().optional().default(''),
  RAIFACTORYSUITE_API_KEY: z.string().optional().default(''),
  CONTROLTECH_API_URL: z.string().optional().default(''),
  CONTROLTECH_API_KEY: z.string().optional().default(''),

  // Cadence for the RaiFactorySuite reconcile poller (providers/raifactorysuite).
  // Alerts normally arrive by webhook; this loop is the safety net for the
  // deliveries their sender gives up on, so minutes — not seconds — is right.
  RAIFACTORYSUITE_POLL_MS: z.coerce.number().optional().default(5 * 60_000),
  // Set 'false' to run webhook-only (e.g. a second instance that must not
  // duplicate the reconcile traffic against the provider's API).
  RAIFACTORYSUITE_POLL_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  // Wialon Hosting — the GPS/telemetry provider for KASULU (Tanzania).
  // Sukari's data comes from RaiFactorySuite instead; the two do not overlap.
  WIALON_API_URL: z.string().optional().default('https://hst-api.wialon.com'),
  WIALON_TOKEN:   z.string().optional().default(''),

  // Telemetry poll cadence. Wialon's avl_evts is designed to be called every
  // couple of seconds — that both delivers updates and keeps the session
  // alive (it lapses after ~5 min idle). Lower = finer tracks; the adapter
  // only emits genuinely new fixes, so the write load follows the devices,
  // not this interval.
  POLL_INTERVAL_MS: z.coerce.number().optional().default(30_000),

  // Shared signing secret for the inbound alert webhook (POST /webhook/rai).
  // FACTORY_SUITE_HOOK is the canonical name (it is what the provider calls
  // it); CONTROLTECH_WEBHOOK_SECRET is accepted as a legacy alias. From
  // 2026-11-19 that webhook carries alert.created, dispatch.created,
  // dispatch.updated and movement.created only. With neither secret set the
  // receiver rejects every delivery, so alerts can't be spoofed into the
  // operations feed.
  FACTORY_SUITE_HOOK:         z.string().optional().default(''),
  CONTROLTECH_WEBHOOK_SECRET: z.string().optional().default(''),
  // The second FactorySuite webhook, WORK_PLANNER_HOOK (2026-11-14), signed
  // with its own secret. The default from 2026-11-19: every other event,
  // weighments included. Either secret is accepted on /webhook/rai.
  WORK_PLANNER_HOOK:          z.string().optional().default(''),

  // Events WE publish to partners (modules/integration-events), starting with
  // event.probe.accepted. Nothing to configure per partner: FactorySuite
  // registers its own URL (POST /webhook/subscriptions) and gets the signing
  // secret back, or pulls GET /webhook/events. This only paces the push loop.
  INTEGRATION_EVENTS_PUSH_MS: z.coerce.number().optional().default(30_000),

  // Fleet AI Insight (dashboard/ai-insight.ts). Unset key = the endpoint
  // reports { configured: false } and clients fall back to the local summary.
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL:   z.string().default('gpt-5-nano'),
  // The per-unit brief (vehicles/vehicle-brief.ts), its own model so a click
  // is fast: measured on the box 2026-10-20 over 14 units, gpt-5.4-nano at low
  // reasoning passed every reply in ~2 s; gpt-5-nano needed 5–12 s at low and
  // failed 12 of 14 at minimal. The project's key offers only these two.
  VEHICLE_BRIEF_MODEL:  z.string().default('gpt-5.4-nano'),
  VEHICLE_BRIEF_EFFORT: z.string().default('low'),
  // The per-unit insight sweep (vehicles/vehicle-insight.ts): written in the
  // background, read instantly on a click. 'false' stops the sweep; a click
  // still writes that one unit.
  VEHICLE_INSIGHT_ENABLED: z.enum(['true', 'false']).default('true').transform(v => v === 'true'),
  // DeepSeek, asked when OpenAI cannot answer (no key, no credit, a timeout):
  // the Logbook's place activities (usage-review.activity-ai). Its API speaks
  // OpenAI's chat-completions. Unset = no fallback.
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_MODEL:   z.string().default('deepseek-chat'),

  // ── Transactional mail (Mailtrap) ────────────────────────────────────────
  // Every one of these is optional with a default, so an unconfigured
  // deployment BOOTS and simply does not send — the same treatment
  // OPENAI_API_KEY and WIALON_TOKEN get. A mailer that refused to start would
  // take the whole API down over a feature most requests never touch.
  //
  // APP_BASE_URL counts toward "configured" on purpose: every mail this system
  // sends carries a link, and a mail with a broken link is worse than no mail.
  //
  // The real token belongs in .env (git-ignored), never in .env.example,
  // which is a committed template.
  // SMTP rather than the HTTP send API: the HTTP route needs the sending
  // domain verified, and SMTP works against the demo domain today. The token
  // is the SMTP PASSWORD — Mailtrap uses one credential for both.
  MAILTRAP_API_TOKEN: z.string().optional().default(''),
  MAILTRAP_SMTP_HOST: z.string().optional().default('live.smtp.mailtrap.io'),
  // 587 (STARTTLS) is Mailtrap's recommendation. 465 is implicit TLS and the
  // client switches mode on that number alone, so changing it is enough.
  MAILTRAP_SMTP_PORT: z.coerce.number().int().positive().optional().default(587),
  // `api`, verified against live.smtp.mailtrap.io. The docs also circulate
  // `apismtp@mailtrap.io`, which this account rejects with 535.
  MAILTRAP_SMTP_USER: z.string().optional().default('api'),
  MAIL_FROM_EMAIL:    z.string().optional().default(''),
  MAIL_FROM_NAME:     z.string().optional().default('Rai Group Fleet'),
  /** Dashboard origin, used to build the links in invite and reset mails. */
  APP_BASE_URL:       z.string().optional().default(''),

  /**
   * Who is told when a technician files a repair report. Comma-separated.
   *
   * ONE list for every organisation, deliberately. The people who order probe
   * spares are one team across every tenant, and a per-org table would be a
   * second place to keep a value that has one answer. Revisit when a second
   * team actually appears, not before.
   *
   * Empty is a working state, not a broken one: the report is still filed and
   * still reaches the live feed, it simply mails nobody — and the API says so
   * in `email.status` rather than reporting a send that did not happen.
   */
  REPAIR_NOTIFY_EMAILS: z.string().optional().default(''),

  /**
   * Escalation — the walkthrough's last step, which has no number in it.
   *
   * "Escalate if unresolved after X days" cannot be implemented until X is a
   * number AND the clock it runs on is named, and there are two clocks worth
   * running (see docs/tech-resolution-process.md §2.6). Both are here, both
   * default to the values proposed to the business, and neither is a policy
   * this code should decide on its own — they are env so the answer can change
   * without a deploy the day the business gives one.
   *
   *   STALE    days with no movement at all. Catches the job nobody is
   *            working, which is the failure the process exists to prevent.
   *   OVERDUE  days past the technician's own expected date. Catches the
   *            estimate that was wrong or the order that never came.
   *   REPEAT   how long an escalated job stays quiet before it comes back one
   *            level higher. Without it the sweep re-reports every open
   *            escalation every morning, and a feed that repeats itself is a
   *            feed people filter.
   */
  REPAIR_ESCALATE_STALE_DAYS:   z.coerce.number().int().positive().optional().default(3),
  REPAIR_ESCALATE_OVERDUE_DAYS: z.coerce.number().int().nonnegative().optional().default(2),
  REPAIR_ESCALATE_REPEAT_DAYS:  z.coerce.number().int().positive().optional().default(3),
  /**
   * Who an escalation goes to, beyond the people who handle the repairs.
   *
   * Empty falls back to REPAIR_NOTIFY_EMAILS rather than to nobody: an unset
   * list must not be a silent way to turn escalation off. Until the MAILTRAP
   * keys are on the box neither list receives anything, and the durable feed
   * is the only channel that actually reaches production.
   */
  REPAIR_ESCALATION_EMAILS: z.string().optional().default(''),
  /**
   * Repair Workflow: suspected malicious damage goes to every live holder of
   * `head_of_security` in the organisation (operator, 2026-10-20). This list
   * is ONLY the fallback for an organisation where nobody holds the role, and
   * using it also writes a feed warning so the gap gets fixed in the role editor.
   */
  REPAIR_SECURITY_EMAILS: z.string().optional().default(''),
  /** A completed repair nobody in the Control Room has verified after this
   *  many hours is chased by the daily sweep. */
  REPAIR_VERIFY_STALE_HOURS: z.coerce.number().int().positive().optional().default(24),
  /**
   * When the sweep runs. 05:05 UTC is 08:05 in Nairobi — the escalations and
   * the day's open-job digest are on the feed as the operations room opens,
   * and clear of the 04:11/04:23 probe and sensor sweeps that share the box.
   */
  REPAIR_ESCALATION_CRON: z.string().optional().default('5 5 * * *'),

  // How long an emailed link stays good. An invite is generous because it may
  // wait for someone's Monday; a reset is short because it is a live
  // credential for an account that already exists.
  INVITE_TTL_S:         z.coerce.number().int().positive().optional().default(604_800), // 7 days
  PASSWORD_RESET_TTL_S: z.coerce.number().int().positive().optional().default(3_600),   // 1 hour

  /**
   * Reverse proxies IN FRONT of nginx whose X-Forwarded-For is believed, comma
   * separated. Default: the LiteSpeed host serving fleettracking.ogc-monitoring.com
   * — without it every user of that domain shares one rate-limit bucket. See
   * lib/trust-proxy. Set to an empty string to trust nginx alone.
   */
  TRUSTED_PROXY_IPS: z.string().optional().default('198.38.90.19'),

  /**
   * Password-reset requests per 15 minutes, per MACHINE — `ip|device`, not the
   * IP alone. A company sits behind one NAT, so the old per-IP reading made
   * this five requests for the whole building.
   */
  PASSWORD_RESET_RATE_LIMIT_MAX: z.coerce.number().int().positive().optional().default(5),

  /**
   * The per-IP ceiling over the top of it, which an id-rotating caller cannot
   * escape. Sized for an office, not for one person: thirty reset mails from a
   * single address in fifteen minutes is already far more than onboarding a
   * department costs, and the per-ACCOUNT cooldown in tokens.service.ts is what
   * actually stops one inbox being bombed from many addresses.
   */
  PASSWORD_RESET_IP_RATE_LIMIT_MAX: z.coerce.number().int().positive().optional().default(30),

  /**
   * Requests to the two /account/setup routes per 15 minutes, per machine.
   *
   * Generous, and NOT the reset number, because these two routes are nothing
   * like the one above: they send no mail, and the caller already holds a
   * single-use 32-byte token. Sharing one five-request budget across all three
   * is the defect this split exists to fix — a setup costs two requests, so an
   * IP got two and a half password setups per fifteen minutes and an office got
   * two and a half between everyone.
   */
  SETUP_RATE_LIMIT_MAX: z.coerce.number().int().positive().optional().default(30),

  /** The per-IP ceiling over the setup routes. Pure DoS bound; see above. */
  SETUP_IP_RATE_LIMIT_MAX: z.coerce.number().int().positive().optional().default(300),

  // Browser origins allowed to call the API, comma-separated
  // (e.g. `https://logistics.raioperations.com,http://localhost:5173`).
  // `*` is accepted for development only: browsers refuse credentialed
  // requests under a wildcard anyway, and app.ts warns when production uses it.
  CORS_ORIGIN: z.string().default('*').transform((v) => {
    const list = v.split(',').map((o) => o.trim()).filter(Boolean)
    return list.length === 0 || list.includes('*') ? '*' as const : list
  }),
  // 100 requests per SECOND, per client IP.
  //
  // These two were 100 per 60_000 ms — 1.7 a second — which is less than one
  // dashboard load costs: a single page fans out across the snapshot, the feed,
  // the geofences, the summary and a dozen analytics endpoints, so a few views
  // inside a minute spent the whole budget and the platform 429'd its own
  // users. Per-client rather than per-nginx because app.ts trusts one proxy
  // hop; see middleware/rateLimiter.
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(1_000),
  RATE_LIMIT_MAX: z.coerce.number().default(100),

  // Sign-in attempts per 15 minutes. NOT scaled with the global limit — this
  // one is brute-force defence, not capacity, and is meant to be tight.
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().default(20),

  // FAILED sign-ins per ACCOUNT per 15 minutes, from any number of addresses.
  // The per-IP limit above does nothing against guesses spread across many IPs.
  LOGIN_ACCOUNT_RATE_LIMIT_MAX: z.coerce.number().default(10),

  // Token refreshes per 15 minutes. Separate from LOGIN because a refresh is
  // not a credential guess: a browser refreshes on load and again on expiry, so
  // several open tabs would otherwise spend the sign-in budget and report "too
  // many attempts" to somebody who never typed a password.
  REFRESH_RATE_LIMIT_MAX: z.coerce.number().default(120),

  // The per-IP ceiling over REFRESH_RATE_LIMIT_MAX. The per-machine number
  // above is what an office needs; this is what stops one address refreshing
  // without bound by minting device ids.
  REFRESH_IP_RATE_LIMIT_MAX: z.coerce.number().default(600),

  // Device telemetry per MINUTE — its window is fixed in rateLimiter rather
  // than shared, so the global knob above cannot redefine this one's meaning.
  INGEST_RATE_LIMIT_MAX: z.coerce.number().default(500),

  // OpenWeather — powers the route weather card (server-side proxy; key never ships to the client)
  OPENWEATHER_API_KEY: z.string().optional().default(''),

  // Google Routes + Isochrones — the route ahead and the 15/30/60-minute reach
  // of a tracked unit, both from its Wialon fix (modules/route-ahead). OFF
  // unless set, and the key is a SERVER key: the browser's
  // VITE_GOOGLE_MAPS_API_KEY is referrer-restricted and would be refused here.
  // Both APIs must be enabled on the key's Cloud project; Isochrones is pre-GA.
  GOOGLE_ROUTING_ENABLED: z.string().optional().default('false').transform(v => v === 'true'),
  GOOGLE_ROUTING_API_KEY: z.string().optional().default(''),

  // ── uploaded files (lib/uploads) ────────────────────────────────────────
  // Files people upload (the client's fleet list Excel) are kept in S3, never
  // on the box's disk. Credentials come from the default AWS chain: the EC2
  // instance role on the box. Never put AWS keys in .env.example (dev loads
  // it and it is committed). Empty bucket: an upload that must keep its file
  // is refused with a 503, rather than saved without it.
  UPLOADS_S3_BUCKET: z.string().optional().default(''),
  UPLOADS_S3_REGION: z.string().optional().default('af-south-1'),
  // The folder inside the bucket every key starts with. Prod: bucket
  // ndoo-522505217087-af-south-1-an, folder "ndoo" (operator, 2026-11-14).
  UPLOADS_S3_PREFIX: z.string().optional().default(''),
  // Only for an S3-compatible store in development (MinIO and the like); path-style addressing. Empty on the box.
  UPLOADS_S3_ENDPOINT: z.string().optional().default(''),
  // How long a download link to a kept file works.
  UPLOADS_PRESIGN_SECONDS: z.coerce.number().int().min(30).max(3600).optional().default(300),

  // ── notification cache + retention (lib/redis, lib/queues) ───────────────
  // UNSET is a supported production state: the notification cache degrades to
  // Postgres and the BullMQ retention sweep does not run. The box is a
  // t3.micro that is already swapping, so Redis only appears after a resize.
  // e.g. redis://127.0.0.1:6379
  REDIS_URL: z.string().optional().default(''),

  // How long a notification is kept before the retention sweep deletes it.
  NOTIFICATION_RETENTION_DAYS: z.coerce.number().optional().default(90),

  // How long the RAW provider envelope behind each telemetry row is kept.
  //
  // Separate from the parsed row, and much shorter, because the two are read
  // completely differently. `vehicle_telemetries` is scanned across weeks by
  // trips, analytics and playback; `vehicle_telemetry_raws` is read for a
  // vehicle's LATEST row (the dashboard, the map ping, tank state, the probe
  // report) or for the hours around a fuel drain — never across a long window.
  //
  // Seven days, and the payload is why. Measured 2026-08-31 over 200,000 rows,
  // it averages 716 bytes of which 21 carry anything not already held as a
  // column — `odometer_km`, whose absence from `vehicle_telemetries` the schema
  // notes itself. The rest is envelope:
  //
  //   flags   214 B   ten booleans; only fuelProbeFault is read
  //   pos     141 B   duplicates lat / lng / speed_kmh / heading_deg
  //   name     35 B   duplicates vehicles.name
  //   …plus `ignition_known` and `engine_hours`, both promoted to columns by
  //   backfill-telemetry-ignition; `doorStatus`, which has ONE distinct value
  //   ("UNKNOWN") across the sample; and `panicButtonPressed`, never once true.
  //
  // Every consumer of the payload — db-follower, probe-report, tank state, the
  // map's ping lateral — reads a vehicle's LATEST row, and the sweep spares
  // that unconditionally at any age. The only window-sensitive reader is fuel
  // adjudication's drain evidence, spanning -30 min to +3 h. Seven days is
  // about fifty times the longest real need.
  TELEMETRY_RAW_RETENTION_DAYS: z.coerce.number().optional().default(7),

  // How long a parsed telemetry fix is kept.
  //
  // 30 days because that is the longest window anything reads, and the API
  // already says so: `/track` REFUSES a request longer than
  // TRACK_MAX_WINDOW_DAYS rather than clamping it. Every other consumer is
  // shorter — probe health 30, fuel adjudication's repeat window 30 and its
  // profile 21, tank-state trend 14, fuel rates 7, machine operations and the
  // dozer area one fleet day, fleet-state 24 h, the snapshot a single row.
  //
  // What this DOES change: five endpoints take a client-chosen from/to with no
  // maximum span — /analytics/fuel-efficiency, /analytics/speeding, the
  // /telemetry ping list, the zone timeline and sampled fixes. Beyond the
  // window they return nothing instead of data. The dashboard calls none of
  // them, but they are public API.
  //
  // And the replay scripts — build:trips, readjudicate-fuel, fuel-cause-replay
  // — reconstruct history from raw fixes. Trips already built are unaffected
  // (they are derived rows); re-running those over older dispatches would find
  // nothing rather than erroring, which is the sharp edge here.
  TELEMETRY_RETENTION_DAYS: z.coerce.number().optional().default(30),

  // How many notifications per org the Redis cache holds. The read endpoint
  // serves from cache up to this depth and falls through to Postgres beyond
  // it, so this is a latency knob, not a data-loss one.
  NOTIFICATION_CACHE_MAX: z.coerce.number().optional().default(200),

  // The retention sweep, which DELETES: old telemetry fixes and raw messages,
  // notifications, resolved alerts and incidents (lib/queues/retention).
  // Off unless set to 'true' (operator, 2026-10-12: "do not enable cleanup, we
  // need that data there"), so a new box or instance that leaves it unset
  // keeps everything. The nightly rollups are NIGHTLY_ROLLUPS_ENABLED, not this.
  RETENTION_SWEEP_ENABLED: z.string().optional().default('false').transform(v => v === 'true'),
  /**
   * The nightly rollups, separately from the sweep that deletes.
   *
   * They shared a flag until 2026-09-06, and the sharing was the bug: five of
   * the six schedulers on the maintenance queue COMPUTE things
   * (vehicle_daily_stats, fuel_daily_trends, burn rates, the probe and sensor
   * reports) and exactly one deletes. Turning the sweep off on an instance —
   * which is the right call for a box you do not want pruning shared data, and
   * what af-south-1 was set to during the migration — silently stopped every
   * rollup with it, and the analytics that read those tables went quietly
   * empty.
   *
   * Defaults ON, like the flags it sits beside: an instance that says nothing
   * should keep its own analytics current.
   */
  NIGHTLY_ROLLUPS_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  // Fuel fillings and drains from Wialon's own reports onto the Live Feed.
  // Like the retention sweep this needs Redis and is inert without it; unlike
  // it, this one MUST run in-process, because the notification read path
  // serves its first page from the Redis cache and an external CLI cannot
  // write that cache — see lib/queues/fuel-events.ts.
  // Set 'false' on additional instances so only ONE runs it.
  FUEL_SYNC_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  /**
   * The live fuel-drop watcher (lib/fuel-drop-watch).
   *
   * Raises a PROVISIONAL warning within a few minutes of a tank dropping on a
   * machine that is standing still with its engine measured off — the fast path
   * beside `fuel-adjudication`, which is authoritative but takes a mean of 8.9
   * hours because it waits for the provider's own report.
   *
   * It never uses the word theft and never writes to the ledger. Turning it off
   * loses the early warning and changes no verdict.
   */
  LIVE_FUEL_WATCH_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  /**
   * The speed above which a unit is overspeeding, km/h.
   *
   * 80 is not a new number: `analytics.repository` has applied it to the
   * Speeding screen and to the driver-suspension policy since long before the
   * live feed could report it. Stated here so both read one value.
   *
   * It is CONFIGURATION, not an inference from the payload — which is the
   * distinction the Wialon adapter's flag block was drawing when it refused to
   * raise this flag on a guess. An operator sets a limit; we apply it.
   */
  OVERSPEED_LIMIT_KMH: z.coerce.number().optional().default(80),

  /**
   * Per-vehicle-type overrides, `TYPE:kmh` comma-separated —
   * e.g. `TRACTOR:50,PLANT:40`.
   *
   * Empty by default, deliberately. One limit across a fleet mixing cane
   * tractors, haulage trucks and saloons is crude, but the right number per
   * class is an operator's judgement about their own roads and machines, not
   * something to infer from telemetry. The mechanism ships ready; the values
   * are set by whoever owns the policy, without a deploy.
   */
  OVERSPEED_LIMIT_BY_TYPE: z.string().optional().default(''),

  /**
   * Consecutive frames over the limit before the flag rises.
   *
   * A single fix at 95 km/h is as likely to be a GPS artefact as a speeding
   * driver, and raising an alert on one is exactly the fabrication the adapter
   * was guarding against. At a 2-second cadence three frames is a few seconds
   * of sustained speed — cheap to satisfy when real, impossible to satisfy by
   * accident. Measured on 24 h of live telemetry, nothing reported above
   * 140 km/h on any fleet, so the channel itself is clean.
   */
  OVERSPEED_MIN_FRAMES: z.coerce.number().optional().default(3),

  /** Master switch for incident capture (speeding episodes, sensor faults).
   *  Off by default so the schema can ship a deploy ahead of the writes. */
  INCIDENT_CAPTURE_ENABLED: z.coerce.boolean().optional().default(false),
  /** How long the detail ledgers keep an incident. Matches alerts at 90 d. */
  INCIDENT_RETENTION_DAYS: z.coerce.number().optional().default(90),
  /** The rollup outlives the detail: 400 d = thirteen months plus slack, so
   *  "vs last month" has an answer at any point in the year. */
  INCIDENT_ROLLUP_RETENTION_DAYS: z.coerce.number().optional().default(400),
  /** A speeding episode with no new over-limit frame for this long is closed
   *  by the end-of-cycle sweep — the unit went silent mid-episode and will
   *  never produce a falling edge. */
  EPISODE_MAX_GAP_MS: z.coerce.number().optional().default(10 * 60_000),
  /** Frames a sensor fault must persist for before it opens or closes, so one
   *  noisy fix neither raises nor clears an episode. */
  SENSOR_FAULT_MIN_FRAMES: z.coerce.number().optional().default(2),

  /** Tank percentage at or below which `lowFuel` rises. Needs a known tank. */
  LOW_FUEL_PCT: z.coerce.number().optional().default(10),

  // Every 15 minutes. The job executes a Wialon report only for vehicles whose
  // own fuel readings actually moved, so a quiet cycle costs nothing.
  FUEL_SYNC_CRON: z.string().optional().default('*/15 * * * *'),

  /**
   * How often verdicts are written, as opposed to how often Wialon is asked.
   *
   * Every minute. The adjudication pass used to ride on FUEL_SYNC_CRON, which
   * is quarter-hourly because executing reports for 460 vehicles is expensive —
   * a cost this pass does not incur, since it reads rows we already hold and
   * asks the provider nothing.
   *
   * Sharing that cadence put up to fifteen minutes of dead wait between a drain
   * becoming ripe and anything looking at it, on top of SETTLE_MINUTES. A drain
   * detected at 14:48 ripened at 15:08 and was judged at 15:15.
   *
   * A tick with nothing ripe is two indexed queries and exits, so the floor is
   * cheap. See lib/queues/fuel-events.ts's runAdjudication.
   */
  FUEL_ADJUDICATION_CRON: z.string().optional().default('* * * * *'),

  // The settle pass — see lib/queues/fuel-events.ts. Each cycle re-reads a
  // rotating slice of vehicles over a window that has finished maturing and
  // makes the ledger EQUAL the provider's answer for it, deleting events
  // Wialon has since retracted. Without it the ledger only ever grows, and
  // retracted candidates inflated the fuel-loss figure permanently.
  FUEL_SETTLE_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  // Vehicles per cycle. At the default cadence and ~460 instrumented vehicles
  // this brings every one round in under six hours, for roughly a minute of
  // extra Wialon time per cycle. Raise it to converge faster on a box that can
  // afford it; 0 is the same as disabling the pass.
  FUEL_SETTLE_BATCH: z.coerce.number().int().nonnegative().optional().default(20),

  // Adjudicate the provider's drain claims against our own tank readings
  // before they count as a loss or reach the feed. Measured over the 250 most
  // recent drains per org, 40% (KASULU) and 50% (SUKARI) of decidable loss
  // volume came back with no filling to explain it — fuel that moved off the
  // probe on a slope and returned. Off means the ledger records Wialon's claim
  // verbatim, as it did before; nothing is deleted either way.
  FUEL_ADJUDICATION_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  // Stage two of the parked-fall rule (lib/queues/parked-falls): follow each
  // fall the live watch raised to the machine's next start and give it a
  // verdict. Off leaves the sightings on the feed with no verdict after them.
  PARKED_FALL_VERDICTS_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),
  // Every five minutes: a verdict waits on the machine starting, not on this.
  PARKED_FALL_CRON: z.string().optional().default('*/5 * * * *'),

  // FUEL RATE and FUEL DOWN: the adjudicator's drops beyond a machine's
  // measured burn or distance. Over the 30 days to 2026-09-27 they were 800
  // feed items, 499 of them critical, and none was ever marked a theft.
  //   digest  one summary per organisation a day, never critical (the
  //           operator's choice, 2026-09-27) — see lib/queues/fuel-rate-digest
  //   live    one alert per drop, as before
  //   off     neither
  // A SIPHON's POSSIBLE THEFT is posted as it happens under all three.
  FUEL_RATE_ALERTS: z.enum(['digest', 'live', 'off']).optional().default('digest'),
  // 04:00 UTC = 07:00 EAT. The fleet day it covers closed seven hours earlier,
  // which the drains ledger's usual lag behind Wialon fits inside.
  FUEL_RATE_DIGEST_CRON: z.string().optional().default('0 4 * * *'),

  // Completed dispatches → measured Trip rows (lib/queues/trips.ts). The trips
  // table had no writer once the simulator was retired, so every surface
  // reading it — the delivery half of Analytics, the Drivers roster, the org
  // reports — reported zero against a fleet running thousands of dispatches.
  // Set 'false' on additional instances so only ONE runs it.
  TRIP_BUILD_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),

  // Every 10 minutes. A cycle only looks at dispatches closed in a short
  // trailing window and does nothing when none have closed.
  TRIP_BUILD_CRON: z.string().optional().default('*/10 * * * *'),

  // Wialon units → vehicles rows for every fleet whose registry is Wialon
  // (lib/queues/wialon-registry.ts): new units created, renamed/regrouped ones
  // updated, units deleted in Wialon deactivated. 'dry' logs what it would do
  // and writes nothing. Set 'off' on additional instances so only ONE runs it.
  WIALON_REGISTRY_SYNC: z.enum(['apply', 'dry', 'off']).optional().default('apply'),

  // Every 30 minutes, off the quarter-hour the fuel sync uses. A quiet cycle
  // is a handful of Wialon reads and writes nothing.
  WIALON_REGISTRY_SYNC_CRON: z.string().optional().default('5,35 * * * *'),

  // Dashcam alarms saved from VSS each night (lib/queues/dashcam-capture.ts):
  // VSS keeps about two weeks, these keep the numbers (no media) for good.
  // 'off' on additional instances so only ONE runs it.
  DASHCAM_CAPTURE: z.enum(['apply', 'off']).optional().default('apply'),
  // 22:30 UTC = 01:30 EAT, when the Alarms page is quiet; VSS searches are 10 s apart.
  DASHCAM_CAPTURE_CRON: z.string().optional().default('30 22 * * *'),
  // How many past fleet days each night captures again (late uploads, alarms typed late).
  DASHCAM_CAPTURE_DAYS: z.coerce.number().int().min(1).max(13).optional().default(3),

  // When each dashcam last connected to VSS (lib/queues/vss-last-seen). VSS
  // has no bulk call for it, so a full sweep is one request per offline
  // device through the 2 s paced queue — measured 690 s for 344 on 9 Dec 2026.
  VSS_LAST_SEEN: z.enum(['apply', 'off']).optional().default('apply'),
  // 00:00 UTC = 03:00 EAT, behind the 01:30 EAT alarm capture: both are
  // VSS-heavy and the capture matters more.
  VSS_LAST_SEEN_CRON: z.string().optional().default('0 0 * * *'),
  // A cycle stops cleanly at this and leaves the rest for the next night,
  // oldest reading first, so it can never run into the morning.
  VSS_LAST_SEEN_BUDGET_MS: z.coerce.number().int().min(60_000).max(3_600_000).optional().default(1_200_000),

  // The vss-worker (src/vss-worker.ts, lib/queues/vss-sync.ts): every
  // organisation's dashcam day from VSS, one organisation at a time, into
  // dashcam_alarms and the Redis day cache the Alarms page and reports read.
  // It also runs the nightly capture above. 'off' stops both in that process.
  VSS_SYNC: z.enum(['apply', 'off']).optional().default('apply'),
  VSS_SYNC_CRON: z.string().optional().default('*/5 * * * *'),
  // How long a captured day stays in the Redis cache after its last capture.
  VSS_CACHE_DAYS: z.coerce.number().int().min(1).max(60).optional().default(30),
  // The vss-worker's back-fill (lib/queues/vss-backfill.ts): past fleet days
  // never captured (worker down, VSS busy) or captured partially, captured
  // again while VSS still holds them. Runs at start, then on this cron.
  VSS_BACKFILL_CRON: z.string().optional().default('15 * * * *'),
  // How far back it looks: VSS keeps about two weeks, so 13 days at most.
  VSS_BACKFILL_DAYS: z.coerce.number().int().min(1).max(13).optional().default(13),
  // Organisations the sync and back-fill work on at once. Their VSS searches
  // still take turns (one every 10 s per account); lookups and writes overlap.
  VSS_ORG_CONCURRENCY: z.coerce.number().int().min(1).max(16).optional().default(7),
  // Gap between two VSS alarm searches (§3.24), for the whole account. Seen
  // 2026-11-26: 10 s holds for a while, then VSS answers "too frequent" when
  // searches run back to back for minutes; widen it here if refusals persist.
  VSS_SEARCH_GAP_MS: z.coerce.number().int().min(2_000).max(120_000).optional().default(10_000),

  // ── gpsiot.net ("NTSA"), the Menengai NTSA-approved tracker platform ──────
  // A SECOND telemetry source beside Wialon. Keys are namespaced
  // (device_id / external_id both "gpsiot:…") so sync-wialon, whose
  // deactivation is scoped to "wialon:", can never touch these vehicles.
  // Our client allowlists read-only paths: the same credential can otherwise
  // send GPRS commands to trackers and delete assets.
  GPSIOT_BASE_URL: z.string().optional().default('https://api.gpsiot.net'),
  GPSIOT_KEY: z.string().optional().default(''),
  GPSIOT_SECRET: z.string().optional().default(''),
  GPSIOT_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(120_000).optional().default(60_000),
  // GPSDateTime on the live feed is this zone, measured 2026-12-02 (the docs
  // never say). Windows' own name for it is what the Trip endpoints want.
  GPSIOT_TIMEZONE: z.string().optional().default('Africa/Nairobi'),
  GPSIOT_WINDOWS_TZ: z.string().optional().default('E. Africa Standard Time'),
  // Ingest switch. OFF by default: deploying changes nothing until it is set.
  GPSIOT_SYNC: z.enum(['apply', 'off']).optional().default('off'),
  // Its own cadence, independent of POLL_INTERVAL_MS. The live feed is one
  // call; only units that moved cost a history call, capped per cycle. Five
  // minutes keeps that well inside the endpoint's 30/min.
  GPSIOT_POLL_MS: z.coerce.number().int().min(60_000).max(3_600_000).optional().default(300_000),

  // Pump price for costing the fuel ledger (analytics/fuel-cost). NOTHING in
  // the schema records what fuel cost — a filling stores litres, not money —
  // so cost is always litres × a price supplied here, and the endpoint echoes
  // the price it used. The default is EPRA's Nairobi pump price as the
  // operator gave it on 28 Sep 2026 (petrol, 214.03; it was the 179.36 diesel
  // rate), the same the vehicle panel costs a day at. Set this on the box when
  // the rate moves. A caller can still override per request.
  FUEL_PRICE_PER_LITRE: z.coerce.number().positive().optional().default(214.03),
  FUEL_CURRENCY:        z.string().optional().default('KES'),

  // ── reports at scale (2026-10-10: "300+ users generating reports") ────────
  // Logbook builds and their PDF / workbook run in a separate process,
  // `report-worker` (src/report-worker.ts), fed by a BullMQ queue, so a busy
  // hour of reports never stalls the live map. 'false' builds in the API
  // process as before; so does a missing Redis, or a worker that has stopped
  // answering (lib/queues/usage-review).
  REPORT_WORKER_ENABLED: z.string().optional().default('true').transform(v => v === 'true'),
  // Report days (modules/report-days): the report worker builds each report's
  // last 7 fleet days and today ahead, so a report opens on what is held.
  // 'apply' builds; 'off' builds nothing and the pages run every report live.
  REPORT_DAYS: z.enum(['apply', 'off']).optional().default('apply'),
  // How often today is built again, in minutes.
  REPORT_DAYS_EVERY_MIN: z.coerce.number().int().min(5).max(120).optional().default(15),
  // Builds the worker runs side by side. Mostly waiting on Wialon, which allows
  // 100 sessions per user per IP and 15 M messages loaded across them; a
  // two-month build loads ~90 k in its own session.
  REPORT_BUILD_CONCURRENCY: z.coerce.number().int().min(1).max(20).optional().default(6),
  // Finished reports on disk (usage-review.saved), and their cap. A past
  // period never changes, so a report built once is served to everyone.
  REPORT_STORE_DIR: z.string().optional().default(''),
  REPORT_STORE_MAX_MB: z.coerce.number().int().min(50).optional().default(2048),
  // Work in progress kept per user in Redis (modules/work-state): days a page's unsaved work is kept.
  WORK_STATE_TTL_DAYS: z.coerce.number().int().min(1).max(60).optional().default(7),
  // Connections the report reads hold, apart from the live pool (lib/report-db),
  // so a wave of reports queues on its own and never starves telemetry ingest.
  REPORT_DB_POOL_MAX: z.coerce.number().int().min(1).max(20).optional().default(4),
  // Report PDFs are drawn on worker threads (lib/offload), never on the event
  // loop: 'off' draws them in-process as before. Threads default to one per
  // spare core, at most 2 (1 on the 2-vCPU box). Beyond the threads, QUEUE_MAX
  // wait; one more is answered 503 + Retry-After. A drawing past TIMEOUT_MS is
  // stopped (its thread is terminated); a thread's heap is capped at THREAD_MB.
  REPORT_OFFLOAD: z.enum(['on', 'off']).optional().default('on'),
  REPORT_RENDER_THREADS: z.coerce.number().int().min(1).max(8).optional(),
  REPORT_RENDER_QUEUE_MAX: z.coerce.number().int().min(0).max(500).optional().default(16),
  REPORT_RENDER_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional().default(120_000),
  REPORT_RENDER_THREAD_MB: z.coerce.number().int().min(64).max(4096).optional().default(768),
  // The database-heavy report routes (movements, end of shift, probe, …):
  // so many at once, so many waiting, and how long one may wait for a turn.
  REPORT_DATA_CONCURRENCY: z.coerce.number().int().min(1).max(64).optional().default(6),
  REPORT_DATA_QUEUE_MAX: z.coerce.number().int().min(0).max(1000).optional().default(64),
  REPORT_DATA_WAIT_MS: z.coerce.number().int().min(1_000).optional().default(90_000),
  // The live pool (lib/prisma). The worker process runs with a small one.
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).optional().default(14),
  // Finished fleet days of a unit's readings, shared by every Fuel Report
  // (telemetry day-series-cache): in memory, and on disk below this cap.
  FUEL_DAY_CACHE_MB: z.coerce.number().int().min(8).optional().default(128),
  FUEL_DAY_DISK_MB: z.coerce.number().int().min(50).optional().default(1024),

  // ── VSS dashcam platform (providers/vss) ─────────────────────────────────
  // Control Tech's VSS server, its account, and the plain password (the client
  // sends the MD5 the API asks for). All three unset = no camera feeds, and the
  // camera window says the service is not configured. Never in .env.example:
  // see loadProviderSecretsFromDotEnv below for how dev reads them from .env.
  VSS_BASE_URL: z.string().optional().default(''),
  VSS_USERNAME: z.string().optional().default(''),
  VSS_PASSWORD: z.string().optional().default(''),
  // The media server's secure WebSocket port, which the dashboard's player
  // connects to directly (VSS's own pages use 36301 behind https).
  VSS_STREAM_PORT: z.coerce.number().int().positive().optional().default(36301),
  // The clock VSS writes its alarm times in (its server's own, no zone given):
  // the dashcam alarms (modules/dashcam) read them in this zone.
  VSS_TIMEZONE: z.string().optional().default('Africa/Nairobi'),
  // Where the VSS login token is kept between restarts. Empty = the OS temp dir.
  VSS_SESSION_FILE: z.string().optional().default(''),

  // ── UniFi Protect, the site cameras (providers/unifi) ────────────────────
  // ONE CONSOLE PER FACTORY, not one server: Protect runs on site, so Nzoia,
  // Kabras and Sukari each have their own console, key and certificate. Hence
  // a list rather than the three flat keys VSS has — and a list in one value
  // rather than UNIFI_NZOIA_URL, UNIFI_NZOIA_KEY, … four keys per site in SSM
  // (docs/fleet-server-settings-in-ssm).
  //
  //   [{"site":"nzoia","url":"https://10.x.x.1","apiKey":"…",
  //     "fingerprint256":"AA:BB:…"}]
  //
  // `site` is the site-plan id (new-ui lib/sitePlans), which is what pairs a
  // camera to a gate. Each console needs `caCert` (PEM) or `fingerprint256`:
  // a Protect console is self-signed, and providers/unifi pins rather than
  // waving verification through, so a console with neither is ignored.
  //
  // Unset = no site cameras anywhere, and the card says so. Never in
  // .env.example: it holds admin API keys. Read from .env in dev, below.
  UNIFI_CONSOLES: z.preprocess(
    (raw) => {
      if (raw === undefined || raw === '') return []
      if (typeof raw !== 'string') return raw
      // A malformed value must stop the boot, not quietly disable cameras, so
      // this hands the schema something that cannot validate.
      try { return JSON.parse(raw) } catch { return 'UNIFI_CONSOLES is not valid JSON' }
    },
    z.array(z.object({
      site:           z.string().min(1),
      url:            z.string().url(),
      apiKey:         z.string().min(1),
      caCert:         z.string().optional(),
      fingerprint256: z.string().optional(),
    })).optional().default([]),
  ),

  /**
   * The stream relay, e.g. https://relay.nzoia.internal:1984 (go2rtc).
   *
   * Protect speaks RTSPS on port 7441 and no browser plays it, so without a
   * relay there is no live video and the card shows stills only. Left unset,
   * which is why `streamUrl` is null everywhere today — see
   * modules/site-camera. Not a secret: the relay holds the Protect credential,
   * this is only where to reach it.
   */
  UNIFI_RELAY_URL: z.string().url().optional(),

  /**
   * The relay's keeper sends this as X-Relay-Token to report a new address
   * (PUT /api/v1/site-camera-relay; see modules/site-camera/relay-address).
   * Unset turns that route off (404). A secret: SSM, never git.
   */
  UNIFI_RELAY_TOKEN: z.string().min(32).optional(),
})

/**
 * The VSS password and the UniFi console keys live only in .env, which git
 * ignores. When some OTHER file was loaded (DOTENV_CONFIG_PATH pointing
 * elsewhere, e.g. the tests' template), take the VSS_* and UNIFI_* keys (and
 * only those) from .env. Nothing already set is overwritten, and no other key
 * is read.
 */
function loadProviderSecretsFromDotEnv(): void {
  const loaded = process.env['DOTENV_CONFIG_PATH']
  if (!loaded || path.basename(loaded) === '.env') return
  let text: string
  try { text = fs.readFileSync(path.resolve('.env'), 'utf8') } catch { return }
  for (const [key, value] of Object.entries(dotenv.parse(text))) {
    const wanted = key.startsWith('VSS_') || key.startsWith('UNIFI_')
    if (wanted && process.env[key] === undefined) process.env[key] = value
  }
}
loadProviderSecretsFromDotEnv()

// Production must talk to the real (remote) database endpoint. localhost URLs
// are the SSH-tunnel entrance used from dev machines outside the VPC — booting
// prod against one means the tunnel config leaked into a deployment.
const isLocalDbUrl = (url: string) => /@(localhost|127\.0\.0\.1)[:/]/.test(url)

const guarded = schema.superRefine((cfg, ctx) => {
  if (cfg.NODE_ENV !== 'production') return
  // AUTH_BYPASS attaches a user with no token at all, so in production it is an
  // open door rather than a convenience: every request, from anyone who can
  // reach the host, runs as a platform account. Fatal on its own.
  //
  // DEPLOY NOTE: this used to be fatal only together with AUTHZ_ENFORCE,
  // because the live box ran AUTH_BYPASS=true and a refusal to boot would take
  // the fleet down. Set AUTH_BYPASS=false on the box BEFORE deploying this.
  if (cfg.AUTH_BYPASS) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_BYPASS'],
      message: 'must be false in production - it authenticates every request as a fixed account with no token',
    })
  }
  for (const key of ['DATABASE_URL', 'DIRECT_URL'] as const) {
    if (isLocalDbUrl(cfg[key])) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: 'points at localhost (SSH tunnel) — production must use the remote RDS endpoint',
      })
    }
  }
})

const parsed = guarded.safeParse(process.env)

if (!parsed.success) {
  console.error('❌  Invalid environment variables:\n', parsed.error.flatten().fieldErrors)
  process.exit(1)
}

export const env = parsed.data

/**
 * Resolved RaiFactorySuite API credentials.
 *
 * The provider is still reachable under its old configuration names on the
 * deployed box, so the canonical RAIFACTORYSUITE_* value wins and the
 * CONTROLTECH_* one is the fallback. Both being unset means the reconcile
 * poller stays off rather than hammering the default URL unauthenticated.
 */
export const raiFactorySuiteApi = {
  url: env.RAIFACTORYSUITE_API_URL || env.CONTROLTECH_API_URL || 'https://factorysuite.org/api/external/v1',
  key: env.RAIFACTORYSUITE_API_KEY || env.CONTROLTECH_API_KEY || '',
} as const

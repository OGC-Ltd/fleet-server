// Generic warmed in-memory cache for read endpoints.
//
// The remote pooler costs ~1s PER QUERY, so any endpoint that queries the DB
// on the request path blows the UI's latency budget. Pattern (established on
// the Drivers page, now shared by the Analytics + Maintenance endpoints):
//
//  - `createWarmCache` gives a keyed stale-while-revalidate cache: cached data
//    is returned immediately (a stale entry kicks off a background refresh);
//    only a never-computed key waits on the database, once.
//  - Caches that declare `warmKeysFor` are swept by the central warmer: at
//    boot and then every REFRESH_MS, every org's declared keys are recomputed
//    in the background, so even a client's FIRST request is served from
//    memory and data is never more than one sweep stale.
//
// Caches register at module-import time; index.ts starts the warmer after the
// app (and therefore every controller + cache module) has been imported.

import { prisma } from './prisma.js'
import { logger } from './logger.js'

const REFRESH_MS = 60_000

/** Above this, a build is worth a log line — see the note in `refresh`. */
const SLOW_BUILD_MS = 1_000

/** How long to leave a key alone after `failures` failed builds in a row:
 *  the refresh interval (at least a minute), doubling, capped at 30 minutes. */
export function retryAfterMs(refreshMs: number, failures: number): number {
  const base = Math.max(refreshMs, 60_000)
  return Math.min(base * 2 ** Math.max(0, failures - 1), 30 * 60_000)
}

/** How many caches the sweep rebuilds at once. See the note in `sweep`. */
const SWEEP_WIDTH = 2

/**
 * How long after its last read an organisation keeps being warmed.
 *
 * The sweep is O(orgs x caches) and walks orgs SEQUENTIALLY, so its cost is
 * linear in the number of customers on the platform — while the benefit is
 * linear in the number being LOOKED AT, which is usually one.
 *
 * Measured 2026-08-31, the day Menengai and West Sugar took the platform from
 * two organisations to four: `fleet-state` is meant to rebuild every 60 s and
 * the actual gaps between rebuilds of one key were 96-129 s, clustering at
 * 120 s. The sweep had stopped fitting inside its own interval and was running
 * back to back, permanently. In one 28-minute window it logged 151 slow builds
 * totalling 347 s — `fleet-state` 46 x 2.76 s, `fleet-tank-state` 42 x 2.79 s,
 * `machine-summary` 42 x 1.55 s — on a box with two vCPUs that also runs a
 * 2-second telemetry poll. Everything else on the instance was competing with
 * a cache sweep that never stopped.
 *
 * Four organisations x seventeen caches is 68 keys a sweep. With one operator
 * on one organisation, 51 of those rebuilds are work nobody will read.
 *
 * Fifteen minutes is long enough to cover someone switching between two or
 * three fleets and back, and short enough that an organisation nobody has
 * opened all day costs nothing.
 */
const ACTIVE_ORG_MS = 15 * 60_000

/** orgId → when a cache was last READ for it. Writes come from `get`. */
const lastRead = new Map<string, number>()

/**
 * The most organisations one sweep will warm, however many are being read.
 *
 * `ACTIVE_ORG_MS` bounds the sweep by WHO is reading, which is the right
 * question but not a bound: the clients decide how many organisations turn up
 * in fifteen minutes, and by 2026-12-11 they were turning up nearly all of
 * them. Measured that evening, `fleet-server` sat at 107% CPU — one of the
 * box's two vCPUs — for over two hours, with memory at 985 MiB of V8's
 * 1,120 MiB ceiling. The logs show why: ~20 warmed keys per organisation at
 * 1.0-1.5 s a build, and roughly ten organisations active because operators
 * and cross-fleet screens had touched `dashboard-summary` and `fleet-snapshot`
 * for each of them. That is ~100 s of work against a 60 s interval. Since
 * overlapping sweeps are skipped rather than queued the effect is not a
 * backlog: the sweep simply never stops, exactly as on 2026-08-31.
 *
 * A ceiling is the part the clients cannot lift. Three organisations x ~20 keys
 * at ~1.2 s, two at a time, is ~36 s — inside the interval, with room left for
 * the telemetry poll.
 *
 * What the organisations past the ceiling lose is the sweep, not the cache.
 * Their entries are still held and still served instantly; a read finds a stale
 * entry and starts its own background refresh (see `get`), so their cost moves
 * from every key every minute to one build, on demand, for the keys somebody
 * actually opens. The sweep's unique value is a key NOBODY has read yet, and
 * after the boot prime there is no such key.
 */
const WARM_ORGS_MAX = 3

/**
 * How long after an organisation's last read its cached payloads are dropped.
 *
 * `maxEntries` bounds the number of entries, which is the wrong quantity. Every
 * warmed key is org-scoped and there are 200-500 slots against a dozen or two
 * live keys, so nothing is ever evicted: a fleet somebody opened once in the
 * morning keeps a full `deliveries` payload for a 30-day window, a
 * `fleet-snapshot`, a `fleet-state` and the rest for as long as the process
 * lives. That is the shape of the growth measured on 2026-11-30, where RSS went
 * 905 -> 1,021 MiB over an hour while heapUsed stayed flat at ~234 MiB: not the
 * JS heap filling up, but payloads and the native buffers behind them being
 * held and never released.
 *
 * An hour is four times the activity window, so an organisation being switched
 * between keeps everything; one nobody has opened since this morning keeps
 * nothing. What it costs is one build, on demand, the next time somebody opens
 * it — the same price a cold key has always paid.
 */
const IDLE_EVICT_MS = 60 * 60_000

/**
 * The organisations one sweep warms: those read inside the window, most
 * recently read first, capped at `max`. Pure, so the choice can be tested
 * without running a sweep.
 */
export function orgsToWarm(
  all: readonly string[],
  readAt: ReadonlyMap<string, number>,
  now = Date.now(),
  max = WARM_ORGS_MAX,
): string[] {
  return all
    .filter(id => (readAt.get(id) ?? 0) > now - ACTIVE_ORG_MS)
    .sort((a, b) => (readAt.get(b) ?? 0) - (readAt.get(a) ?? 0))
    .slice(0, max)
}

/**
 * The organisation a cache key belongs to.
 *
 * Every key in the registry starts with the org id; what follows is the
 * cache's own business, and the separator is not consistent — `fleet-state`
 * uses `|`, `maintenance-history` uses `:`. Splitting on either is enough,
 * because a cuid contains neither.
 */
const orgOfKey = (key: string): string => key.split(/[|:]/)[0] ?? key

/**
 * Has anything READ data for this organisation recently?
 *
 * Exported because the cache sweep is not the only per-org job on a timer.
 * `startAiInsightWarmer` regenerates a brief for every organisation hourly, and
 * its fact-gathering reads through these caches — so before this existed, that
 * job marked all four organisations active every hour and held the cache sweep
 * at full width for fifteen minutes at a time regardless of who was looking.
 * Measured 2026-08-31, that is why scoping the cache sweep alone cut the build
 * load 3x rather than 4x.
 */
export function isOrgActive(orgId: string): boolean {
  return (lastRead.get(orgId) ?? 0) > Date.now() - ACTIVE_ORG_MS
}

interface Registered {
  name:    string
  keysFor: (orgId: string) => string[]
  /** Rebuild unless the entry is younger than the cache's own interval. */
  refreshIfStale: (key: string) => Promise<unknown>
}
const registry: Registered[] = []

/**
 * Every cache, warmed or not, for the sweep's eviction pass.
 *
 * Separate from `registry` on purpose: a cache with no `warmKeysFor` is not
 * swept, but it still holds whatever a request put in it, so it is exactly as
 * able to hold an idle organisation's payload for a week.
 */
interface Evictable { name: string; evictIdle: (now: number) => number }
const evictables: Evictable[] = []

export interface WarmCache<T> {
  /** SWR read: cached (possibly stale) data immediately; computes on first use. */
  get(key: string): Promise<T>
  /**
   * What is held for this key RIGHT NOW, without building or refreshing
   * anything. Undefined for a key nobody has read yet.
   *
   * For the caller that already knows what changed and can splice the change
   * into the cached value more cheaply than a rebuild. `open-trips` is the
   * case this exists for: a rebuild is measured at ~6 s for an organisation
   * (see the note on `inflight`), while the single dispatch that just arrived
   * costs one indexed query. A whole-cache rebuild per webhook would be the
   * most expensive way to learn the smallest possible fact.
   *
   * It hands back the LIVE object, not a copy, so a caller that mutates it is
   * mutating the cache. That is the point, and it is safe here only because
   * readers of these caches are synchronous — they read the value out and are
   * done inside one tick. Anything else belongs in `compute`.
   *
   * It does NOT mark the entry fresh: the sweep still rebuilds on its own
   * schedule, so a patch that got something wrong is corrected within a minute
   * rather than living in memory until restart.
   */
  peek(key: string): T | undefined
  /**
   * Rebuild this key now, for a caller that knows the data has just changed
   * and cannot wait for the sweep.
   *
   * If a build is already running it may have read the database before the
   * change landed, so this does not simply join it: it waits for it and then
   * builds once more. Callers that fire together share that one extra build.
   */
  rebuild(key: string): Promise<T>
}

export function createWarmCache<T>(opts: {
  name: string
  /** Compute the payload for one cache key (key format is the caller's). */
  compute: (key: string) => Promise<T>
  /** Keys the warmer keeps hot for an org — omit for on-demand-only caches. */
  warmKeysFor?: (orgId: string) => string[]
  /** Entry cap for caches whose keys grow with user input (default 500) —
   *  oldest entries are evicted first. */
  maxEntries?: number
  /**
   * How old an entry may get before it is rebuilt, defaulting to the sweep
   * interval.
   *
   * Raise it for a cache whose build is expensive relative to how fast its
   * answer moves. `probe-report` costs ~36 s against the live fleet and
   * describes faults that develop over days; refreshing that every 60 s would
   * hold a throttled instance at half its capacity permanently, to publish an
   * answer that had not changed. The sweep still VISITS the key every minute —
   * it just declines to rebuild a fresh one.
   */
  refreshMs?: number
}): WarmCache<T> {
  const store = new Map<string, { data: T; fetchedAt: number; refreshing: boolean }>()
  const maxEntries = opts.maxEntries ?? 500
  const refreshMs  = opts.refreshMs ?? REFRESH_MS

  /**
   * One computation per key at a time, shared by everyone who asks for it.
   *
   * Without this the same work ran up to three times concurrently, because
   * there were two independent ways in and neither knew about the other: a
   * cold-key `get()` called `refresh` directly with nothing recording that it
   * had, and the periodic sweep calls this function through the registry,
   * bypassing the `refreshing` flag on the entry entirely.
   *
   * That is not free on this database. `open-trips` computes
   * findOpenTripsByVehicle, measured at ~6.0 s per call against the live fleet
   * (88 open trips for SUKARI). Three of those in flight together is ~18 s of
   * work on an instance with roughly 1 GB of RAM, and on 2026-08-10 03:00-04:00
   * it took the API down with it: `Query read timeout` on open-trips,
   * fleet-snapshot and dashboard-summary alike, telemetry poll ticks skipping
   * for minutes, and one poll cycle stretching to 418 s. The logs show the two
   * entry points racing plainly — "warm-cache sweep refresh failed" and
   * "warm-cache background refresh failed" for the same key, seconds apart.
   *
   * Deduplicating does not make the 6 s query faster; it stops us paying for it
   * three times over. Same shape as the frontend's services/snapshot.js, which
   * already learned this lesson against the same endpoint.
   */
  const inflight = new Map<string, Promise<T>>()

  /**
   * Builds that failed, per key: when the last one did and how many in a row.
   *
   * Without this a failing build was retried on EVERY sweep. A key that has
   * never built has no entry, and a stale entry stays stale after a failed
   * refresh, so both read as "due" a minute later, every minute, forever. On
   * 2026-11-24 the probe report's build timed out (55 s statement timeout) for
   * all nine organisations after a restart; each sweep started the nine again,
   * so the database spent the night re-reading the same pages for builds that
   * could not finish, which slowed every other query, which kept the builds
   * failing. The maintenance queue's sensor sweep, which reads that report,
   * failed on every run.
   *
   * After a failure the sweep and background refreshes leave the key alone for
   * `retryAfterMs(n)`: the cache's own refresh interval (at least a minute),
   * doubling per consecutive failure, capped at 30 minutes. A request for a
   * key with nothing cached still computes, as before: somebody is waiting.
   */
  const failures = new Map<string, { at: number; n: number }>()
  const backingOff = (key: string): boolean => {
    const f = failures.get(key)
    return !!f && Date.now() - f.at < retryAfterMs(refreshMs, f.n)
  }

  const refresh = (key: string): Promise<T> => {
    const running = inflight.get(key)
    if (running) return running

    const p = (async () => {
      // Every cache's build cost, in one place. Which endpoint is expensive is
      // otherwise invisible: the whole point of this cache is that nobody waits
      // for the build, so a query that has quietly grown to fifteen seconds
      // looks exactly like one that takes fifty milliseconds from outside. The
      // probe report sat at 36 s for weeks on that basis.
      const startedAt = Date.now()
      let data: T
      try {
        data = await opts.compute(key)
      } catch (err) {
        const n = (failures.get(key)?.n ?? 0) + 1
        failures.set(key, { at: Date.now(), n })
        throw err
      }
      failures.delete(key)
      const ms = Date.now() - startedAt
      // Only the slow ones. A line per cache per sweep per org would be a
      // thousand lines a day saying nothing.
      if (ms >= SLOW_BUILD_MS) {
        logger.info({ cache: opts.name, key, ms }, 'warm-cache slow build')
      }
      if (store.size >= maxEntries && !store.has(key)) {
        let oldest: string | null = null, oldestAt = Infinity
        for (const [k, e] of store) if (e.fetchedAt < oldestAt) { oldestAt = e.fetchedAt; oldest = k }
        if (oldest) store.delete(oldest)
      }
      store.set(key, { data, fetchedAt: Date.now(), refreshing: false })
      return data
    })()

    inflight.set(key, p)
    // Cleared on failure too, or one rejection would wedge the key forever and
    // the cache would serve that entry stale until the process restarted.
    // `void` because the settle handler is bookkeeping — callers await `p`.
    void p.catch(() => undefined).finally(() => {
      if (inflight.get(key) === p) inflight.delete(key)
    })
    return p
  }

  const get = async (key: string): Promise<T> => {
    // A READ is what marks an organisation active — deliberately here and not
    // in the sweep, which calls `refreshIfStale`. If warming counted as
    // activity every org would keep itself warm forever and this would do
    // nothing at all.
    lastRead.set(orgOfKey(key), Date.now())

    const entry = store.get(key)
    if (entry) {
      if (Date.now() - entry.fetchedAt > refreshMs && !entry.refreshing && !backingOff(key)) {
        entry.refreshing = true
        refresh(key).catch(err => {
          entry.refreshing = false
          logger.warn({ err, cache: opts.name, key }, 'warm-cache background refresh failed — serving stale')
        })
      }
      return entry.data
    }
    return refresh(key)
  }

  /**
   * What the sweep calls. A key the sweep has already built recently is left
   * alone, so a cache with a long `refreshMs` costs nothing on the sweeps in
   * between rather than being rebuilt every minute by the warmer while `get`
   * politely waits its turn.
   */
  const refreshIfStale = (key: string): Promise<unknown> => {
    const entry = store.get(key)
    if (entry && Date.now() - entry.fetchedAt <= refreshMs) return Promise.resolve(entry.data)
    if (backingOff(key)) return Promise.resolve(entry?.data)
    return refresh(key)
  }

  const peek = (key: string): T | undefined => store.get(key)?.data

  // One follow-up build per key at most, however many callers ask during the
  // build that is already running.
  const queued = new Map<string, Promise<T>>()
  const rebuild = (key: string): Promise<T> => {
    const running = inflight.get(key)
    if (!running) return refresh(key)
    const waiting = queued.get(key)
    if (waiting) return waiting
    const next = running.catch(() => undefined).then(() => {
      queued.delete(key)
      return refresh(key)
    })
    queued.set(key, next)
    return next
  }

  /**
   * Drop what belongs to organisations nobody has read for IDLE_EVICT_MS.
   *
   * A build in flight is left alone: it is about to write its entry back, and
   * somebody is waiting on it. Dropping an entry is always safe — the next
   * `get` finds nothing and computes, which is the cold-key path that has
   * always existed.
   */
  const evictIdle = (now: number): number => {
    let dropped = 0
    for (const key of [...store.keys()]) {
      if (inflight.has(key)) continue
      if (now - (lastRead.get(orgOfKey(key)) ?? 0) < IDLE_EVICT_MS) continue
      store.delete(key)
      dropped++
    }
    return dropped
  }

  evictables.push({ name: opts.name, evictIdle })
  if (opts.warmKeysFor) registry.push({ name: opts.name, keysFor: opts.warmKeysFor, refreshIfStale })
  return { get, peek, rebuild }
}

/**
 * Boot-time + interval warmer for every registered cache. One org at a time,
 * but that org's keys refresh concurrently, so a full sweep of all orgs stays
 * well inside the interval. Overlapping sweeps are skipped, not queued.
 * Returns a stop function for shutdown.
 */
export function startCacheWarmer(): () => void {
  let stopped = false
  let sweeping = false
  let primed = false
  let wasCapped = false

  const sweep = async () => {
    if (sweeping) return
    sweeping = true
    try {
      const all = await prisma.organisation.findMany({ select: { id: true } })

      // Before warming anything, let go of the fleets nobody is looking at.
      // The sweep is the only timer that already runs every minute, and an
      // entry it is about to rebuild is one `evictIdle` will not touch, since
      // that organisation is active by definition.
      if (primed) {
        const now = Date.now()
        let dropped = 0
        for (const c of evictables) dropped += c.evictIdle(now)
        if (dropped) logger.info({ dropped, caches: evictables.length }, 'warm-cache dropped idle organisations')
      }

      // The FIRST sweep primes every organisation; the ones after it refresh
      // only what is being read.
      //
      // Both halves matter. Priming everything once is what stops a cold key
      // ever blocking a request — `get` waits on the database only for a key
      // that has never been computed, and after boot none has. From then on an
      // idle org's entry simply ages: a read still returns instantly from the
      // store and kicks off its own background refresh, so the cost of not
      // warming it is staleness on one screen, not latency.
      const orgs = (primed ? orgsToWarm(all.map(o => o.id), lastRead) : all.map(o => o.id))
        .map(id => ({ id }))

      if (primed && orgs.length < all.length) {
        logger.debug(
          { warming: orgs.length, of: all.length },
          'warm-cache sweep skipping organisations nobody is reading',
        )
      }

      // The ceiling biting is edge-triggered, because it is the one thing here
      // worth a line in production and a line a minute would bury it. It is not
      // a fault — it is the bound doing its job — but it does say that more
      // fleets are being watched than one sweep can hold hot, which is the thing
      // to look at before anyone blames the database again.
      const active = primed ? all.filter(o => isOrgActive(o.id)).length : orgs.length
      const capped = active > orgs.length
      if (capped !== wasCapped) {
        logger.info(
          { warming: orgs.length, active, of: all.length },
          capped
            ? 'warm-cache sweep at its organisation ceiling — the rest refresh when read'
            : 'warm-cache sweep back under its organisation ceiling',
        )
        wasCapped = capped
      }

      for (const org of orgs) {
        if (stopped) return

        // Bounded, not Promise.all over the whole registry.
        //
        // Firing every cache at once looks like it should be free — they are
        // independent queries and the database can interleave them. It is not,
        // on this instance. Concurrent builds contend for the same starved
        // buffer cache and the same fraction of a vCPU, and the measured effect
        // is close to linear: the same query run three ways at once took 3x as
        // long as it did alone. So the fan-out does not finish sooner, it just
        // makes every build slower and holds more connections while doing it.
        //
        // Measured 2026-08-20 with fifteen caches registered, a boot sweep put
        // excavator-area at 20.5 s against 8 s solo, fleet-state at 17.6 s
        // against 7 s, and fleet-tank-state at 14.0 s against 6.4 s — every one
        // of them roughly doubled by the company it was keeping.
        //
        // This is also the shape of the outage on 2026-08-10 03:00-04:00, when
        // concurrent builds produced "Query read timeout" on open-trips,
        // fleet-snapshot and dashboard-summary together and stretched one
        // telemetry poll cycle to 418 s.
        //
        // A small width keeps one slow cache from serialising the whole sweep
        // behind it while staying well short of the contention cliff.
        const jobs = registry.flatMap(reg =>
          reg.keysFor(org.id).map(key => ({ reg, key })))

        let next = 0
        await Promise.all(
          Array.from({ length: Math.min(SWEEP_WIDTH, jobs.length) }, async () => {
            for (;;) {
              const j = jobs[next++]
              if (!j || stopped) return
              await j.reg.refreshIfStale(j.key).catch(err =>
                logger.warn({ err, cache: j.reg.name, key: j.key }, 'warm-cache sweep refresh failed'))
            }
          }),
        )
      }
    } catch (err) {
      logger.warn({ err }, 'warm-cache sweep failed')
    } finally {
      sweeping = false
    }
  }

  sweep()
    .then(() => {
      primed = true
      if (!stopped) logger.info({ caches: registry.map(r => r.name) }, 'warm caches primed')
    })
  const timer = setInterval(() => void sweep(), REFRESH_MS)

  return () => { stopped = true; clearInterval(timer) }
}

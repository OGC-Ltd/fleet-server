/**
 * The sweep warms at most WARM_ORGS_MAX organisations, whatever the clients do.
 *
 * `ACTIVE_ORG_MS` (see warm-cache-active-orgs.test.ts) asks the right question
 * — who is reading? — but it is not a bound, because the answer is the
 * clients' to give. On 2026-12-11 they gave nearly the whole customer list:
 * operators and cross-fleet screens had read `dashboard-summary` and
 * `fleet-snapshot` for about ten organisations inside the window, which at ~20
 * warmed keys an organisation and 1.0-1.5 s a build is ~100 s of work against a
 * 60 s interval. Overlapping sweeps are skipped rather than queued, so the
 * sweep did not fall behind — it never stopped, and `fleet-server` held one of
 * the box's two vCPUs for hours with memory at 985 MiB of V8's 1,120 MiB
 * ceiling.
 *
 * So the properties here are about the bound, not about activity:
 *
 *   · never more than the ceiling, however many organisations are active;
 *   · the ones it keeps are the most RECENTLY read, since the operator who
 *     just looked at a fleet is the one still looking at it;
 *   · an organisation past the ceiling is dropped from the sweep only — its
 *     entries stay in the cache and a read still refreshes its own key.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../../src/lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { createWarmCache, startCacheWarmer, orgsToWarm } from '../../src/lib/warm-cache.js'

const built: string[] = []

const cache = createWarmCache<string>({
  name:        'test-ceiling',
  refreshMs:   0,
  warmKeysFor: (orgId) => [`${orgId}|k`],
  compute:     async (key) => { built.push(key); return key },
})

const orgsWarmed = () => [...new Set(built.map(k => k.split('|')[0]))].sort()

const FIVE = ['org_1', 'org_2', 'org_3', 'org_4', 'org_5']

// Module state (the cache store, the activity map) outlives a test, so the
// clock only ever moves forward — see the note in warm-cache-active-orgs.
let clock = Date.now()

beforeEach(() => {
  built.length = 0
  vi.useFakeTimers()
  clock += 60 * 60_000
  vi.setSystemTime(clock)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.organisation.findMany as any).mockResolvedValue(FIVE.map(id => ({ id })))
})

afterEach(() => { vi.useRealTimers() })

describe('orgsToWarm', () => {
  const readAt = (entries: Array<[string, number]>) => new Map(entries)

  it('keeps nothing when nothing has been read', () => {
    expect(orgsToWarm(FIVE, readAt([]), clock, 3)).toEqual([])
  })

  it('never returns more than the ceiling', () => {
    const map = readAt(FIVE.map((id, i) => [id, clock - i * 1_000] as [string, number]))
    expect(orgsToWarm(FIVE, map, clock, 3)).toHaveLength(3)
  })

  it('keeps the most recently read, newest first', () => {
    const map = readAt([
      ['org_1', clock - 9_000],
      ['org_2', clock - 1_000],
      ['org_3', clock - 5_000],
      ['org_4', clock - 2_000],
    ])
    expect(orgsToWarm(FIVE, map, clock, 3)).toEqual(['org_2', 'org_4', 'org_3'])
  })

  it('still drops organisations outside the activity window', () => {
    const map = readAt([
      ['org_1', clock - 1_000],
      ['org_2', clock - 16 * 60_000],
    ])
    expect(orgsToWarm(FIVE, map, clock, 3)).toEqual(['org_1'])
  })

  it('an organisation the platform no longer has is not warmed by a stale read', () => {
    const map = readAt([['org_gone', clock - 1_000], ['org_1', clock - 2_000]])
    expect(orgsToWarm(FIVE, map, clock, 3)).toEqual(['org_1'])
  })
})

describe('the sweep under a crowd of active organisations', () => {
  it('warms only the ceiling, and the most recent ones, when five are being read', async () => {
    const stop = startCacheWarmer()
    // The first sweep primes everything; that is the other file's property.
    await vi.waitFor(() => expect(orgsWarmed()).toEqual([...FIVE].sort()))

    // Five organisations read, oldest first, a second apart. A read is what
    // marks one active.
    for (const id of FIVE) {
      await cache.get(`${id}|k`)
      vi.setSystemTime((clock += 1_000))
    }
    built.length = 0

    await vi.advanceTimersByTimeAsync(61_000)

    expect(orgsWarmed()).toEqual(['org_3', 'org_4', 'org_5'])
    stop()
  })

  it('serves an organisation past the ceiling from cache, and refreshes it on read', async () => {
    const stop = startCacheWarmer()
    await vi.waitFor(() => expect(orgsWarmed()).toEqual([...FIVE].sort()))

    for (const id of FIVE) {
      await cache.get(`${id}|k`)
      vi.setSystemTime((clock += 1_000))
    }
    await vi.advanceTimersByTimeAsync(61_000)

    // org_1 is outside the ceiling. Its entry is still there, so a read answers
    // from memory, and the entry's own background refresh rebuilds that key —
    // one build for a key somebody opened, not twenty every minute.
    built.length = 0
    await expect(cache.get('org_1|k')).resolves.toBe('org_1|k')
    await vi.waitFor(() => expect(built).toEqual(['org_1|k']))
    stop()
  })
})

/**
 * The caches let go of organisations nobody is reading.
 *
 * `maxEntries` counts entries, which is the wrong quantity: every warmed key is
 * org-scoped, and 200-500 slots against a dozen or two live keys means nothing
 * is ever evicted. A fleet somebody opened once in the morning kept a 30-day
 * `deliveries` payload, a `fleet-snapshot` and the rest until the process died.
 * That is the shape of the growth measured on 2026-11-30: RSS 905 -> 1,021 MiB
 * in an hour while heapUsed stayed flat at ~234 MiB — payloads and the native
 * buffers behind them held, not a JS heap filling up.
 *
 * Dropping an entry is always safe, which is what makes this cheap: the next
 * read finds nothing and computes, the cold-key path that has always existed.
 * So the properties are about WHEN, not whether.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../../src/lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { createWarmCache, startCacheWarmer } from '../../src/lib/warm-cache.js'

const built: string[] = []

// On-demand only: no warmKeysFor, so the sweep never rebuilds these keys. A
// cache like this is not swept but still holds what a request put in it, which
// is exactly the case eviction has to cover.
const onDemand = createWarmCache<string>({
  name:      'test-evict-on-demand',
  refreshMs: 10 * 60_000,
  compute:   async (key) => { built.push(key); return key },
})

let clock = Date.now()

beforeEach(() => {
  built.length = 0
  vi.useFakeTimers()
  clock += 4 * 60 * 60_000
  vi.setSystemTime(clock)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.organisation.findMany as any).mockResolvedValue([{ id: 'org_a' }, { id: 'org_b' }])
})

afterEach(() => { vi.useRealTimers() })

describe('idle eviction', () => {
  // `peek` is the right question throughout: it says whether the entry is still
  // HELD, without building or refreshing. A plain `get` would answer from a
  // stale entry while starting a background refresh, so counting builds after a
  // read cannot tell "kept and refreshing" from "dropped and rebuilt".

  it('keeps what an organisation read minutes ago', async () => {
    const stop = startCacheWarmer()
    await onDemand.get('org_a|x')

    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(onDemand.peek('org_a|x')).toBe('org_a|x')
    stop()
  })

  it('drops a payload an hour after that organisation was last read, and rebuilds it on the next read', async () => {
    const stop = startCacheWarmer()
    await onDemand.get('org_b|y')
    built.length = 0

    await vi.advanceTimersByTimeAsync(61 * 60_000)

    // Gone from memory, and nothing rebuilt it: this cache is not swept, so an
    // idle organisation now costs nothing at all between reads.
    expect(onDemand.peek('org_b|y')).toBeUndefined()
    expect(built).toEqual([])

    // The whole price of letting it go: one build, for somebody who asked.
    await expect(onDemand.get('org_b|y')).resolves.toBe('org_b|y')
    expect(built).toEqual(['org_b|y'])
    stop()
  })

  it('counts the hour from the last read, not from the build', async () => {
    const stop = startCacheWarmer()
    await onDemand.get('org_a|z')

    await vi.advanceTimersByTimeAsync(40 * 60_000)
    await onDemand.get('org_a|z')

    // 80 minutes after the build, 40 after the read that renewed it.
    await vi.advanceTimersByTimeAsync(40 * 60_000)

    expect(onDemand.peek('org_a|z')).toBe('org_a|z')
    stop()
  })
})

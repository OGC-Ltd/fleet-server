/**
 * The camera relay reporting its own address.
 *
 * Pinned: a pushed address wins over UNIFI_RELAY_URL and reaches every
 * process through Redis; only an https origin on the relay's own domains is
 * accepted (it lands in every viewer's <video src>); the route is closed
 * without the token and absent without a configured one.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

const envMock = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('../../src/config/env.js', () => ({ env: new Proxy({}, {
  get: (_t, k: string) => envMock.current[k],
}) }))

const redis = vi.hoisted(() => ({
  up: true,
  store: new Map<string, string>(),
  failGet: false,
}))
vi.mock('../../src/lib/redis.js', () => ({
  getCacheRedis: () => redis.up ? {
    get: async (k: string) => { if (redis.failGet) throw new Error('down'); return redis.store.get(k) ?? null },
    set: async (k: string, v: string) => { redis.store.set(k, v); return 'OK' },
  } : null,
}))

import {
  relayBase, relayUrlProblem, refreshRelayBase, setRelayBase, _resetRelayBase, RELAY_KEY,
} from '../../src/modules/site-camera/relay-address.js'
import router, { requireRelayToken } from '../../src/modules/site-camera/relay-address.routes.js'

const QUICK = 'https://vote-geometry-fisheries-commerce.trycloudflare.com'

beforeEach(() => {
  envMock.current = {}
  redis.up = true
  redis.failGet = false
  redis.store.clear()
  _resetRelayBase()
})

describe('relayUrlProblem', () => {
  it('accepts a quick tunnel and a raioperations.com host', () => {
    expect(relayUrlProblem(QUICK)).toBeNull()
    expect(relayUrlProblem(`${QUICK}/`)).toBeNull()
    expect(relayUrlProblem('https://cams.raioperations.com')).toBeNull()
  })

  it.each([
    ['http://a.trycloudflare.com', 'https'],
    ['https://evil.example.com', 'host'],
    ['https://trycloudflare.com', 'host'],
    ['https://a.trycloudflare.com.evil.com', 'host'],
    ['https://u:p@a.trycloudflare.com', 'credentials'],
    ['https://a.trycloudflare.com/x', 'origin'],
    ['https://a.trycloudflare.com/?q=1', 'origin'],
    ['not a url', 'URL'],
  ])('refuses %s', (url, word) => {
    expect(relayUrlProblem(url)).toContain(word)
  })

  it('refuses anything that is not a string', () => {
    expect(relayUrlProblem(undefined)).not.toBeNull()
    expect(relayUrlProblem(42)).not.toBeNull()
  })
})

describe('relay address', () => {
  it('falls back to UNIFI_RELAY_URL, trailing slash trimmed', () => {
    envMock.current = { UNIFI_RELAY_URL: 'https://old.trycloudflare.com/' }
    expect(relayBase()).toBe('https://old.trycloudflare.com')
  })

  it('a pushed address wins over the env, and is stored as an origin', async () => {
    envMock.current = { UNIFI_RELAY_URL: 'https://old.trycloudflare.com' }
    const r = await setRelayBase(`${QUICK}/`)
    expect(r).toEqual({ url: QUICK, previous: 'https://old.trycloudflare.com', changed: true })
    expect(relayBase()).toBe(QUICK)
    expect(redis.store.get(RELAY_KEY)).toBe(QUICK)
  })

  it('pushing the same address again reports no change', async () => {
    await setRelayBase(QUICK)
    expect((await setRelayBase(QUICK)).changed).toBe(false)
  })

  it('another process picks the stored address up on refresh', async () => {
    redis.store.set(RELAY_KEY, QUICK)
    expect(relayBase()).toBe('')
    await refreshRelayBase()
    expect(relayBase()).toBe(QUICK)
  })

  it('reads Redis at most once per window', async () => {
    await refreshRelayBase(1_000_000)
    redis.store.set(RELAY_KEY, QUICK)
    await refreshRelayBase(1_005_000)
    expect(relayBase()).toBe('')
    await refreshRelayBase(1_011_000)
    expect(relayBase()).toBe(QUICK)
  })

  it('ignores a stored value it would not accept, and keeps its address when Redis fails', async () => {
    await setRelayBase(QUICK)
    redis.store.set(RELAY_KEY, 'https://evil.example.com')
    await refreshRelayBase(Date.now() + 60_000)
    expect(relayBase()).toBe(QUICK)
    redis.failGet = true
    await refreshRelayBase(Date.now() + 120_000)
    expect(relayBase()).toBe(QUICK)
  })

  it('refuses to store without Redis, rather than hold it in one process', async () => {
    redis.up = false
    await expect(setRelayBase(QUICK)).rejects.toMatchObject({ statusCode: 503 })
  })
})

describe('relay address routes', () => {
  const run = (headers: Record<string, unknown>) => {
    let passed: unknown = 'not called'
    requireRelayToken({ headers } as never, {} as never, (e?: unknown) => { passed = e })
    return passed as { statusCode?: number } | undefined
  }
  const TOKEN = 'x'.repeat(40)

  it('is absent (404) when no token is configured', () => {
    expect(run({ 'x-relay-token': TOKEN })?.statusCode).toBe(404)
  })

  it('refuses a missing or wrong token, and passes the right one', () => {
    envMock.current = { UNIFI_RELAY_TOKEN: TOKEN }
    expect(run({})?.statusCode).toBe(401)
    expect(run({ 'x-relay-token': 'y'.repeat(40) })?.statusCode).toBe(401)
    expect(run({ 'x-relay-token': 'short' })?.statusCode).toBe(401)
    expect(run({ 'x-relay-token': TOKEN })).toBeUndefined()
  })

  it('guards both routes with the token', () => {
    const stack = (router as unknown as {
      stack: { route?: { path: string; methods: Record<string, boolean>; stack: { handle: unknown }[] } }[]
    }).stack.filter((l) => l.route)
    expect(stack.map((l) => `${Object.keys(l.route!.methods)[0]} ${l.route!.path}`).sort()).toEqual(['get /', 'put /'])
    for (const l of stack) expect(l.route!.stack[0]!.handle).toBe(requireRelayToken)
  })
})

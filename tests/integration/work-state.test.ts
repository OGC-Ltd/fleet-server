/**
 * Work in progress through the app (modules/work-state): kept per organisation and user in Redis,
 * gzipped, with a time to live; a body of a few MB passes the 1 MB JSON limit; a bad key or no
 * Redis is said plainly.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import request from 'supertest'
import type { Express } from 'express'
import { gunzipSync } from 'node:zlib'
import { TEST_ORG_ID } from '../helpers/factories.js'
import { authMock, authorizeMock } from '../helpers/auth-mock.js'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/middleware/auth.ts', () => authMock())
vi.mock('../../src/middleware/authorize.ts', () => authorizeMock())

// A Redis of one map: SET … EX, GET as bytes, DEL
const kv = vi.hoisted(() => ({ store: new Map<string, { value: Buffer; ex: number }>(), up: true }))
vi.mock('../../src/lib/redis.js', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/redis.js')>()),
  getCacheRedis: () => (kv.up ? {
    set: async (k: string, v: Buffer, _ex: string, secs: number) => { kv.store.set(k, { value: v, ex: secs }); return 'OK' },
    getBuffer: async (k: string) => kv.store.get(k)?.value ?? null,
    del: async (k: string) => (kv.store.delete(k) ? 1 : 0),
  } : null),
}))

import { buildApp } from '../helpers/app.js'

let app: Express
beforeAll(async () => { app = await buildApp() })
beforeEach(() => { kv.store.clear(); kv.up = true })

const URL_ = `/api/v1/organisations/${TEST_ORG_ID}/work-state`

describe('work-state', () => {
  it('keeps a page’s work for the signed-in user and gives it back', async () => {
    const empty = await request(app).get(`${URL_}/monthly2:2026-11`)
    expect(empty.status).toBe(200)
    expect(empty.body.data).toEqual({ key: 'monthly2:2026-11', data: null, savedAt: null })

    const data = { month: '2026-11', edits: { figures: { 'use.km': 1200 } }, notes: 'Two units at the workshop' }
    const put = await request(app).put(`${URL_}/monthly2:2026-11`).send({ data })
    expect(put.status).toBe(200)
    expect(put.body.data.savedAt).toEqual(expect.any(String))

    // One key per organisation and user, gzipped, with a week to live
    const [[k, kept]] = [...kv.store.entries()]
    expect(k).toMatch(new RegExp(`^ws:${TEST_ORG_ID}:[^:]+:monthly2:2026-11$`))
    expect(kept!.ex).toBe(7 * 86_400)
    expect(JSON.parse(gunzipSync(kept!.value).toString()).data).toEqual(data)

    const back = await request(app).get(`${URL_}/monthly2:2026-11`)
    expect(back.body.data).toMatchObject({ key: 'monthly2:2026-11', data })

    const del = await request(app).delete(`${URL_}/monthly2:2026-11`)
    expect(del.status).toBe(200)
    expect(kv.store.size).toBe(0)
  })

  it('takes a built report of a few MB past the 1 MB JSON limit', async () => {
    const big = { units: Array.from({ length: 6000 }, (_, i) => ({ plate: `KXX ${i}`, km: i, words: 'x'.repeat(300) })) }
    expect(JSON.stringify(big).length).toBeGreaterThan(1_500_000)
    const put = await request(app).put(`${URL_}/monthly2:2026-11`).send({ data: big })
    expect(put.status).toBe(200)
  })

  it('refuses a key that is not one, and a body with no data', async () => {
    expect((await request(app).get(`${URL_}/bad%20key`)).status).toBe(400)
    expect((await request(app).put(`${URL_}/monthly2:2026-11`).send({})).status).toBe(400)
    expect(kv.store.size).toBe(0)
  })

  it('says so when Redis is not there', async () => {
    kv.up = false
    const res = await request(app).put(`${URL_}/monthly2:2026-11`).send({ data: { a: 1 } })
    expect(res.status).toBe(503)
  })
})

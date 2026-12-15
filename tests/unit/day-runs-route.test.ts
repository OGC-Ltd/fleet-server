/**
 * GET …/vehicles/:vehicleId/telemetry/days: a run of fleet days in one response, each day exactly
 * as GET …/telemetry/day answers it, from the same shared day cache (the Monthly report's reads).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'day-runs-'))
process.env['FUEL_DAY_CACHE_DIR'] = dir

vi.mock('../../src/lib/prisma.js', () => ({ prisma: {} }))
const daySeries = vi.fn(async (_v: string, _o: string, q: { day?: string }) => ({
  vehicleId: 'veh1', day: q.day, from: Date.parse(`${q.day}T00:00:00+03:00`), since: null,
  complete: Date.parse(`${q.day}T00:00:00+03:00`) + 86_400_000 <= Date.now(), truncated: false, count: 2,
  t: [0, 60], fuelMl: [100_000, 99_000], vext: [27.1, 27.2], vint: [null, null],
}))
// A unit whose org would draw a limit at each reading: the run leaves them out (`limitsLeftOut`)
let limited = false
// A unit whose day stored no supply voltage (before 13 Oct 2026, or no voltage sensor)
let noVolts = false
const readDay = vi.fn(async (v: string, o: string, q: { day?: string }, _db?: unknown, opts = { limits: true }) => {
  const read = await daySeries(v, o, q)
  const data = noVolts ? { ...read, vext: [null, null], vint: [null, null] } : read
  return { data: limited && opts.limits ? { ...data, lim: data.t.map(() => 60) } : data, limitsLeftOut: limited && !opts.limits }
})
vi.mock('../../src/modules/telemetry/telemetry.service.js', () => ({
  getVehicleDaySeries: async (...a: Parameters<typeof readDay>) => (await readDay(...a)).data,
  readVehicleDaySeries: readDay,
}))
const exists = vi.fn(async (v: string, o: string) => v === 'veh1' && o === 'org1')
vi.mock('../../src/modules/telemetry/telemetry.repository.js', () => ({ vehicleExistsInOrg: exists }))

const cache = await import('../../src/modules/telemetry/day-series-cache.js')
const { getVehicleDaySeriesHandler } = await import('../../src/modules/telemetry/telemetry.controller.js')
const { getVehicleDayRunHandler, dayRunQuerySchema, daysOfRun } = await import('../../src/modules/telemetry/day-runs.js')

type Body = { statusCode: number; status: string; data: Record<string, unknown> } | null
async function call(handler: typeof getVehicleDayRunHandler, query: Record<string, unknown>, orgId = 'org1') {
  let body: unknown = null
  let error: unknown
  const headers: Record<string, string> = {}
  const res = {
    set: vi.fn((k: string, v: string) => { headers[k] = v; return res }),
    type: vi.fn(() => res),
    status: vi.fn(() => res),
    send: vi.fn((b: string) => { body = JSON.parse(b) }),
    json: vi.fn((b: unknown) => { body = JSON.parse(JSON.stringify(b)) }),
  }
  await handler({ params: { orgId, vehicleId: 'veh1' }, query } as never, res as never, ((e: unknown) => { error = e }) as never)
  await new Promise((r) => setTimeout(r, 50))
  return { body: body as Body, headers, error }
}
const run = (from: string, to: string, orgId?: string) => call(getVehicleDayRunHandler, { from, to }, orgId)

beforeEach(() => { cache._clearDayMemory(); daySeries.mockClear(); exists.mockClear(); readDay.mockClear(); limited = false; noVolts = false })
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('a run of days', () => {
  it('answers each day exactly as the day route does, in order', async () => {
    const { body, headers } = await run('2026-09-01', '2026-09-03')
    expect(body).toMatchObject({ statusCode: 200, status: 'success', data: { vehicleId: 'veh1' } })
    const days = body!.data['days'] as Array<Record<string, unknown>>
    expect(days.map((d) => d['day'])).toEqual(['2026-09-01', '2026-09-02', '2026-09-03'])
    for (const d of days) {
      const one = await call(getVehicleDaySeriesHandler, { day: d['day'] })
      expect(one.body!.data).toEqual(d)
    }
    expect(headers['Cache-Control']).toBe('private, max-age=86400')
  })

  it('reads settled days from the database once, shared with the day route, and checks the organisation once', async () => {
    await call(getVehicleDaySeriesHandler, { day: '2026-09-10' })
    expect(daySeries).toHaveBeenCalledTimes(1)
    await run('2026-09-10', '2026-09-12')
    expect(daySeries).toHaveBeenCalledTimes(3)
    // the run checks the organisation once (a day read from the database is checked in the service, mocked here)
    expect(exists).toHaveBeenCalledTimes(1)
    await run('2026-09-10', '2026-09-12')
    expect(daySeries).toHaveBeenCalledTimes(3)
  })

  it('refuses a unit outside the path organisation before reading anything', async () => {
    const r = await run('2026-09-20', '2026-09-21', 'org2')
    expect(r.body).toBeNull()
    expect(r.error).toMatchObject({ message: 'Vehicle not found' })
    expect(daySeries).not.toHaveBeenCalled()
  })

  it('leaves out days that have not started, and lets a run that reaches today grow', async () => {
    const today = new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
    const ahead = new Date(Date.now() + 3 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10)
    const { body, headers } = await run(today, ahead)
    expect((body!.data['days'] as unknown[]).length).toBe(1)
    expect(headers['Cache-Control']).toBe('no-store')
  })

  it('asks for the days without the speed limit at each reading', async () => {
    await run('2026-09-25', '2026-09-26')
    expect(readDay).toHaveBeenCalledTimes(2)
    for (const c of readDay.mock.calls) expect(c[4]).toEqual({ limits: false })
  })

  it('keeps a day it read without limits apart, so the next run reads it once and the unit card still gets its limits', async () => {
    limited = true
    const r = await run('2026-08-10', '2026-08-11')
    expect((r.body!.data['days'] as Array<Record<string, unknown>>).every((d) => !('lim' in d))).toBe(true)
    await new Promise((res) => setTimeout(res, 50))
    // the second run reads both days from the cache (15 Dec 2026: every run used to read them again)
    const r2 = await run('2026-08-10', '2026-08-11')
    expect(daySeries).toHaveBeenCalledTimes(2)
    expect(r2.body!.data['days']).toEqual(r.body!.data['days'])
    // kept as a bare day, beside the full one's name
    expect(fs.existsSync(path.join(dir, 'veh1', '2026-08-10.v3.bare.json.gz'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'veh1', '2026-08-10.v3.json.gz'))).toBe(false)
    // the day route never takes a bare day: it reads it afresh, limits and all, and keeps it; the run then reads it from there
    daySeries.mockClear()
    const one = await call(getVehicleDaySeriesHandler, { day: '2026-08-10' })
    expect(daySeries).toHaveBeenCalledTimes(1)
    expect(one.body!.data['lim']).toEqual([60, 60])
    daySeries.mockClear()
    const again = await run('2026-08-10', '2026-08-10')
    expect(daySeries).not.toHaveBeenCalled()
    expect((again.body!.data['days'] as Array<Record<string, unknown>>)[0]['lim']).toEqual([60, 60])
  })

  it('keeps a day with no voltages bare, so runs read it once and the day route still fills it from Wialon', async () => {
    noVolts = true
    const r = await run('2026-07-20', '2026-07-21')
    await new Promise((res) => setTimeout(res, 50))
    const r2 = await run('2026-07-20', '2026-07-21')
    expect(daySeries).toHaveBeenCalledTimes(2)
    expect(r2.body!.data['days']).toEqual(r.body!.data['days'])
    expect(fs.existsSync(path.join(dir, 'veh1', '2026-07-20.v3.bare.json.gz'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'veh1', '2026-07-20.v3.json.gz'))).toBe(false)
    // the day route takes no bare day, and keeps none without voltages
    daySeries.mockClear()
    await call(getVehicleDaySeriesHandler, { day: '2026-07-20' })
    expect(daySeries).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(dir, 'veh1', '2026-07-20.v3.json.gz'))).toBe(false)
  })

  it('takes 1 to 31 days, forwards only', () => {
    expect(daysOfRun('2026-11-29', '2026-12-02')).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'])
    expect(dayRunQuerySchema.safeParse({ from: '2026-11-01', to: '2026-12-01' }).success).toBe(true)
    expect(dayRunQuerySchema.safeParse({ from: '2026-11-01', to: '2026-12-02' }).success).toBe(false)
    expect(dayRunQuerySchema.safeParse({ from: '2026-11-02', to: '2026-11-01' }).success).toBe(false)
    expect(dayRunQuerySchema.safeParse({ from: '2026-11-01' }).success).toBe(false)
    expect(dayRunQuerySchema.safeParse({ from: '1 Nov', to: '2026-11-02' }).success).toBe(false)
  })
})

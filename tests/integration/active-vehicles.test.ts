/**
 * Which units sent any reading in a window (the Monthly report leaves the silent ones out):
 * the window is checked before the database is asked, and the answer is only the ids.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import request from 'supertest'
import type { Express } from 'express'
import { TEST_ORG_ID } from '../helpers/factories.js'
import { authMock, authorizeMock } from '../helpers/auth-mock.js'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/middleware/auth.ts', () => authMock())
vi.mock('../../src/middleware/authorize.ts', () => authorizeMock())

import { prismaMock } from '../helpers/prisma.mock.js'
import { buildApp } from '../helpers/app.js'
import { findActiveVehicleIds } from '../../src/modules/telemetry/active-vehicles.js'

let app: Express
beforeAll(async () => { app = await buildApp() })
beforeEach(() => { prismaMock.$queryRaw.mockReset() })

const URL_ = `/api/v1/organisations/${TEST_ORG_ID}/telemetry/active-vehicles`

describe('GET /telemetry/active-vehicles', () => {
  it('answers the ids of the units with a reading in the window', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'v1' }, { id: 'v3' }] as never)
    const res = await request(app).get(`${URL_}?from=2026-10-31T21:00:00.000Z&to=2026-11-30T21:00:00.000Z`)
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ from: Date.parse('2026-10-31T21:00:00.000Z'), to: Date.parse('2026-11-30T21:00:00.000Z'), vehicleIds: ['v1', 'v3'] })
    // The org and the window go to the query as values, not text
    const [, ...values] = prismaMock.$queryRaw.mock.calls[0]! as unknown[]
    expect(values).toEqual([TEST_ORG_ID, new Date('2026-10-31T21:00:00.000Z'), new Date('2026-11-30T21:00:00.000Z')])
  })

  it('refuses a window that is backwards, missing or longer than 62 days, before the database is asked', async () => {
    for (const q of ['from=2026-11-30&to=2026-11-01', 'from=2026-11-01', 'from=2026-01-01&to=2026-12-01']) {
      expect((await request(app).get(`${URL_}?${q}`)).status).toBe(400)
    }
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('findActiveVehicleIds', () => {
  it('keeps only the units a narrowed user may see', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }] as never)
    await expect(findActiveVehicleIds('o', new Date(0), new Date(1), new Set(['v2', 'v9']))).resolves.toEqual(['v2'])
  })
})

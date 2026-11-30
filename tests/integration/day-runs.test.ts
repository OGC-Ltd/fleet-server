/**
 * The run-of-days route through the app: mounted beside /telemetry/day, and a run that is
 * longer than 31 days or runs backwards is refused before anything is read.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
import request from 'supertest'
import type { Express } from 'express'
import { TEST_ORG_ID } from '../helpers/factories.js'
import { authMock, authorizeMock } from '../helpers/auth-mock.js'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/middleware/auth.ts', () => authMock())
vi.mock('../../src/middleware/authorize.ts', () => authorizeMock())

import { prismaMock } from '../helpers/prisma.mock.js'
import { buildApp } from '../helpers/app.js'

let app: Express
beforeAll(async () => { app = await buildApp() })

const URL_ = `/api/v1/organisations/${TEST_ORG_ID}/vehicles/veh-1/telemetry/days`

describe('GET /vehicles/:vehicleId/telemetry/days', () => {
  it('refuses a run of more than 31 days, a backwards one, or one without its last day', async () => {
    for (const q of ['from=2026-11-01&to=2026-12-02', 'from=2026-11-02&to=2026-11-01', 'from=2026-11-01']) {
      expect((await request(app).get(`${URL_}?${q}`)).status).toBe(400)
    }
    expect(prismaMock.vehicle.findFirst).not.toHaveBeenCalled()
  })
})

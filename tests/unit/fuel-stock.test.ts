/**
 * Fuel Metrics › Fuel Stock (operator, 24 Dec 2026): FactorySuite's /fuel/stock
 * for the organisation's factory, passed through; none for an organisation
 * FactorySuite has no factory for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { fuelStockFor, fuelStockFactoryOf, clearFuelStockCache } from '../../src/modules/planner/fuel-stock.service.js'
import { RaiFactorySuiteClient } from '../../src/providers/raifactorysuite/raifactorysuite.client.js'
import { factoryFuelQuerySchema } from '../../src/modules/planner/planner.schema.js'

const TANK = { tank: 'MAIN TANK 1', kind: 'TANK', litres: 12000, capacityLitres: 30000, percent: 40, low: false }
const BODY = { factoryCode: 'MUFINDI PAPER MILLS', tanks: [TANK], days: [{ tank: 'MAIN TANK 1' }], dips: [{ tank: 'MAIN TANK 1', litres: 12000 }], deliveries: [], transfers: [], differences: [{ status: 'OPEN' }] }

function fetchReturning(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
}

beforeEach(() => clearFuelStockCache())
afterEach(() => vi.unstubAllGlobals())

describe('Fuel Stock', () => {
  it('belongs to Mufindi only, by its organisation code', () => {
    expect(fuelStockFactoryOf('KASULU')).toBe('MUFINDI PAPER MILLS')
    expect(fuelStockFactoryOf('SUKARI')).toBeNull()
    expect(fuelStockFactoryOf(null)).toBeNull()
  })

  it('asks FactorySuite for the factory and days, and passes its lists on as given', async () => {
    const fetch = fetchReturning(BODY)
    vi.stubGlobal('fetch', fetch)
    prismaMock.organisation.findUnique.mockResolvedValue({ code: 'KASULU' } as never)
    const out = await fuelStockFor('org1', '2026-11-25', '2026-12-24', new RaiFactorySuiteClient('https://fs.test/api', 'k'))
    const url = String((fetch.mock.calls[0] as unknown[])[0])
    expect(url).toBe('https://fs.test/api/fuel/stock?factoryCode=MUFINDI+PAPER+MILLS&from=2026-11-25&to=2026-12-24')
    expect(out).toMatchObject({ factory: 'MUFINDI PAPER MILLS', from: '2026-11-25', to: '2026-12-24', tanks: [TANK], deliveries: [], transfers: [] })
    expect(out.factory && out.differences).toEqual([{ status: 'OPEN' }])
  })

  it('reads FactorySuite once for the same days within two minutes', async () => {
    const fetch = fetchReturning(BODY)
    vi.stubGlobal('fetch', fetch)
    prismaMock.organisation.findUnique.mockResolvedValue({ code: 'KASULU' } as never)
    const c = new RaiFactorySuiteClient('https://fs.test/api', 'k')
    await fuelStockFor('org1', '2026-12-01', '2026-12-24', c)
    await fuelStockFor('org1', '2026-12-01', '2026-12-24', c)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('has no factory, and asks nothing, for another organisation', async () => {
    const fetch = fetchReturning(BODY)
    vi.stubGlobal('fetch', fetch)
    prismaMock.organisation.findUnique.mockResolvedValue({ code: 'SUKARI' } as never)
    expect(await fuelStockFor('org2', '2026-12-01', '2026-12-24', new RaiFactorySuiteClient('https://fs.test/api', 'k'))).toEqual({ factory: null, from: '2026-12-01', to: '2026-12-24' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('says so when FactorySuite refuses, and does not keep the failure', async () => {
    vi.stubGlobal('fetch', fetchReturning({ error: 'Date range too wide' }, 400))
    prismaMock.organisation.findUnique.mockResolvedValue({ code: 'KASULU' } as never)
    const c = new RaiFactorySuiteClient('https://fs.test/api', 'k')
    await expect(fuelStockFor('org1', '2026-12-01', '2026-12-24', c)).rejects.toThrow('/fuel/stock responded 400')
    vi.stubGlobal('fetch', fetchReturning(BODY))
    await expect(fuelStockFor('org1', '2026-12-01', '2026-12-24', c)).resolves.toMatchObject({ factory: 'MUFINDI PAPER MILLS' })
  })

  it('takes up to 31 days', () => {
    expect(factoryFuelQuerySchema.safeParse({ from: '2026-11-24', to: '2026-12-24' }).success).toBe(true)
    expect(factoryFuelQuerySchema.safeParse({ from: '2026-11-23', to: '2026-12-24' }).success).toBe(false)
  })
})

/**
 * Fuel Metrics › Fuel Stock (operator, 24 Dec 2026): FactorySuite's own fuel
 * stock for the organisation's factory — tanks and bowsers now, each tank's
 * balance over the days, dips, deliveries, transfers and stock differences —
 * passed through as FactorySuite gives it. Only Mufindi (KASULU) has a factory.
 *
 * Kept two minutes, so a page opened by several people reads FactorySuite once.
 */
import { prisma } from '../../lib/prisma.js'
import { ServiceUnavailableError } from '../../core/errors/errors.js'
import { MACHINE_FACTORY_TO_ORG } from '../../providers/raifactorysuite/raifactorysuite.machine-sync.js'
import { RaiFactorySuiteClient, type RaiFactorySuiteFuelStock } from '../../providers/raifactorysuite/raifactorysuite.client.js'

const FACTORY_OF_ORG: Record<string, string> = Object.fromEntries(
  Object.entries(MACHINE_FACTORY_TO_ORG).map(([factory, org]) => [org, factory]),
)
const CACHE_MS = 2 * 60_000

export type FuelStockForPage =
  | (RaiFactorySuiteFuelStock & { factory: string; from: string; to: string; fetchedAt: string })
  | { factory: null; from: string; to: string }

let clientInstance: RaiFactorySuiteClient | null = null
const client = () => (clientInstance ??= new RaiFactorySuiteClient())
const cache = new Map<string, { at: number; out: Promise<RaiFactorySuiteFuelStock & { fetchedAt: string }> }>()

/** The factory an organisation's fuel stock is FactorySuite's, or null. */
export const fuelStockFactoryOf = (orgCode: string | null | undefined): string | null => (orgCode ? FACTORY_OF_ORG[orgCode] ?? null : null)

export async function fuelStockFor(orgId: string, from: string, to: string, read: RaiFactorySuiteClient = client()): Promise<FuelStockForPage> {
  const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { code: true } })
  const factory = fuelStockFactoryOf(org?.code)
  if (!factory || !read.isConfigured) return { factory: null, from, to }

  const key = `${factory}|${from}|${to}`
  const hit = cache.get(key)
  if (!hit || Date.now() - hit.at >= CACHE_MS) {
    const out = read.getFuelStock(from, to, factory)
      .then(stock => ({ ...stock, fetchedAt: new Date().toISOString() }))
      .catch((err: unknown) => {
        if (err instanceof Error && err.name === 'AbortError') throw new ServiceUnavailableError('FactorySuite took too long to send the fuel stock. Try again in a minute.')
        throw err
      })
    cache.set(key, { at: Date.now(), out })
    out.catch(() => cache.delete(key))
  }
  return { factory, from, to, ...(await cache.get(key)!.out) }
}

/** Tests only. */
export const clearFuelStockCache = () => cache.clear()

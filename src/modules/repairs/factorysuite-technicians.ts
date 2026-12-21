/**
 * The technicians a job can be given to, per organisation.
 *
 * Two lists, side by side:
 *   · FactorySuite's sensor technicians (`/sensor-technicians?factoryCode=`),
 *     for the factories this organisation runs. Their email goes to
 *     FactorySuite as technician.email in the ticket events, so its job card
 *     reaches that person (FactorySuite's request, 2026-12-21).
 *   · This organisation's own accounts that take repair jobs
 *     (repair:take_jobs), as the Assign menu has always listed them.
 *
 * The factory codes come from our own tables, never from a provider string:
 * an unknown code is a 400 there. An organisation's own code is tried as well
 * (KABRAS and NZOIA are both), and a 400 for it is remembered, not repeated.
 *
 * Cached per organisation for 10 minutes. A FactorySuite outage leaves the
 * accounts list working: the pick then says the register could not be read.
 */

import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { RaiFactorySuiteClient, type RaiFactorySuiteSensorTechnicianRow } from '../../providers/raifactorysuite/raifactorysuite.client.js'
import { ALERT_FACTORY_TO_ORG } from '../webhooks/factory-map.js'
import { findAssignees } from './repairs.repository.js'

export interface FactorySuiteTechnician {
  id:          string
  name:        string
  email:       string | null
  factoryCode: string
  /** Our account with the same email in this organisation, when there is one. */
  userId:      string | null
}

export interface TechnicianChoices {
  factorySuite:   FactorySuiteTechnician[]
  /** False when FactorySuite could not be read: the list above is then empty, not "none". */
  factorySuiteOk: boolean
  accounts:       { id: string; fullName: string | null; email: string | null }[]
}

const TTL_MS = 10 * 60_000

let clientInstance: RaiFactorySuiteClient | null = null
const client = () => (clientInstance ??= new RaiFactorySuiteClient())

/** For tests. */
export function setTechnicianClient(c: RaiFactorySuiteClient | null): void {
  clientInstance = c
  cache.clear()
  unknownCodes.clear()
}

const cache = new Map<string, { at: number; rows: RaiFactorySuiteSensorTechnicianRow[]; ok: boolean }>()
const unknownCodes = new Set<string>()

/** The FactorySuite factory codes an organisation runs, from our own tables. */
export function factoryCodesFor(orgCode: string): string[] {
  const mapped = Object.entries(ALERT_FACTORY_TO_ORG).filter(([, org]) => org === orgCode).map(([code]) => code)
  return [...new Set([...mapped, orgCode])].filter((c) => !unknownCodes.has(c))
}

const isUnknownCode = (err: unknown) => err instanceof Error && / responded 400$/.test(err.message)

async function registerFor(orgId: string, orgCode: string) {
  const hit = cache.get(orgId)
  if (hit && Date.now() - hit.at < TTL_MS) return hit
  if (!client().isConfigured) return { at: Date.now(), rows: [], ok: false }
  const rows: RaiFactorySuiteSensorTechnicianRow[] = []
  let ok = true
  for (const code of factoryCodesFor(orgCode)) {
    try {
      rows.push(...await client().listSensorTechnicians(code))
    } catch (err) {
      if (isUnknownCode(err)) { unknownCodes.add(code); continue }
      ok = false
      logger.warn({ err, orgCode, factoryCode: code }, 'FactorySuite sensor technicians could not be read')
    }
  }
  const entry = { at: Date.now(), rows, ok }
  // A failed read is not cached: the next pick tries again.
  if (ok) cache.set(orgId, entry)
  return entry
}

const lower = (e: string | null | undefined) => (e ? e.trim().toLowerCase() : '')

/** Every technician this organisation's jobs can be given to. */
export async function technicianChoices(orgId: string): Promise<TechnicianChoices> {
  const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { code: true } })
  const [register, accounts] = await Promise.all([
    org ? registerFor(orgId, org.code) : Promise.resolve({ rows: [], ok: true }),
    findAssignees(orgId),
  ])
  const byEmail = new Map(accounts.map((a) => [lower(a.email), a.id]))
  const seen = new Set<string>()
  const factorySuite = register.rows
    .filter((r) => r.id && r.name && !seen.has(r.id) && seen.add(r.id))
    .map((r) => ({
      id: String(r.id), name: r.name.trim(), email: r.email?.trim() || null, factoryCode: r.factoryCode,
      userId: byEmail.get(lower(r.email)) ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { factorySuite, factorySuiteOk: register.ok, accounts }
}

/** One FactorySuite technician of this organisation, or null. */
export async function factorySuiteTechnician(orgId: string, fsId: string): Promise<FactorySuiteTechnician | null> {
  const { factorySuite } = await technicianChoices(orgId)
  return factorySuite.find((t) => t.id === fsId) ?? null
}

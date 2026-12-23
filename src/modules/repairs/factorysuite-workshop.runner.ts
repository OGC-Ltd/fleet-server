/**
 * Reads FactorySuite's workshop feeds and hands them to the sync. Two callers:
 * the reconcile loop (every cycle; parts hourly) and the webhook, whose
 * jobcard.* / breakdown.* / requisition.* / part.* events ask for a pass now
 * rather than at the next cycle. One pass at a time; a request that lands
 * while one runs gets one more pass after it, never a queue of them.
 */

import { logger } from '../../lib/logger.js'
import { RaiFactorySuiteClient } from '../../providers/raifactorysuite/raifactorysuite.client.js'
import { syncBreakdowns, syncJobCards, syncParts, syncRequisitions, type WorkshopSyncReport } from './factorysuite-workshop.sync.js'
import { syncSensorChecks, syncSensorJobs, type SensorCheck } from './factorysuite-sensor-jobs.js'
import type { RaiFactorySuiteSensorJobRow } from '../../providers/raifactorysuite/raifactorysuite.client.js'
import { MACHINE_FACTORY_TO_ORG } from '../../providers/raifactorysuite/raifactorysuite.machine-sync.js'

const PARTS_EVERY_MS = 60 * 60_000
/** Breakdowns need a window (≤ 31 days); a breakdown older than this is carded or dead. */
const BREAKDOWN_DAYS = 30

// Made on first use: building it reads env, which some test suites mock without it.
let clientInstance: RaiFactorySuiteClient | null = null
const client = () => (clientInstance ??= new RaiFactorySuiteClient())
let partsAt = 0
let running: Promise<WorkshopSyncReport | null> | null = null
let again = false
let partsWanted = false

const ymd = (d: Date) => d.toISOString().slice(0, 10)

/**
 * The breakdowns window, both ends inclusive days: tomorrow (UTC; EAT is ahead)
 * back to BREAKDOWN_DAYS days before it. FactorySuite refuses more than 31
 * days with a 400 ("Date range too wide"); now-30 d to now+1 d was 32 (live,
 * 2026-11-18), so no breakdown was ever read.
 */
export function breakdownWindow(now = Date.now()): { from: string; to: string } {
  const to = new Date(now + 86_400_000)
  const from = new Date(to.getTime() - BREAKDOWN_DAYS * 86_400_000)
  return { from: ymd(from), to: ymd(to) }
}

async function pass(opts: { silent: boolean; parts?: boolean }): Promise<WorkshopSyncReport> {
  const cards = await client().listJobCards()
  const report = await syncJobCards(cards, { silent: opts.silent })
  // A failure past the cards costs only that feed.
  try {
    const { from, to } = breakdownWindow()
    await syncBreakdowns(await client().listBreakdowns(from, to), { silent: opts.silent }, report)
  } catch (err) { logger.warn({ err }, 'FactorySuite workshop: breakdowns not read') }
  try {
    await syncRequisitions(await client().listWorkshopRequisitions(), report)
  } catch (err) { logger.warn({ err }, 'FactorySuite workshop: requisitions not read') }
  // The sensorjob.updated bodies first: they carry FactorySuite's stage and the
  // day's state, which the list may not. Then the list, the catch-up.
  // Inside the pass, so a body and the list never write a ticket at once.
  const bodies = [...pendingJobs.values()]
  pendingJobs.clear()
  if (bodies.length) {
    try {
      const sj = await syncSensorJobs(bodies, { silent: opts.silent })
      if (sj.moved || sj.lines) logger.info({ events: bodies.length, ...sj }, 'FactorySuite sensor job events applied')
    } catch (err) { logger.warn({ err }, 'FactorySuite workshop: sensor job events not applied') }
  }
  const checks = [...pendingChecks.values()]
  pendingChecks.clear()
  if (checks.length) {
    try {
      const sc = await syncSensorChecks(checks, MACHINE_FACTORY_TO_ORG)
      logger.info(sc, 'FactorySuite sensor checks applied')
    } catch (err) { logger.warn({ err }, 'FactorySuite workshop: sensor checks not applied') }
  }
  // Sensor jobs, per factory: the SR- cards FactorySuite works our sensor tickets under.
  for (const factory of Object.keys(MACHINE_FACTORY_TO_ORG)) {
    try {
      const sj = await syncSensorJobs(await client().listSensorJobs(factory), { silent: opts.silent })
      if (sj.moved || sj.lines) logger.info({ factory, ...sj }, 'FactorySuite sensor jobs synced')
    } catch (err) { logger.warn({ err, factory }, 'FactorySuite workshop: sensor jobs not read') }
  }
  if (opts.parts || partsWanted || Date.now() - partsAt >= PARTS_EVERY_MS) {
    try {
      await syncParts(await client().listParts(), report)
      partsAt = Date.now()
      partsWanted = false
    } catch (err) { logger.warn({ err }, 'FactorySuite workshop: parts not read') }
  }
  return report
}

/** One pass now (the reconciler awaits it). Throws if the job cards cannot be read. */
export async function runWorkshopSync(opts: { silent: boolean; parts?: boolean }): Promise<WorkshopSyncReport | null> {
  if (!client().isConfigured) return null
  if (running) { again = true; return running }
  running = (async () => {
    try {
      const report = await pass(opts)
      if (report.created || report.adopted || report.moved || report.voided || report.flagged || report.history) {
        logger.info({ ...report, noVehicle: [...new Set(report.noVehicle)] }, 'FactorySuite workshop synced')
      }
      return report
    } finally {
      running = null
      if (again) {
        again = false
        void runWorkshopSync({ silent: false }).catch((err) => logger.warn({ err }, 'FactorySuite workshop: follow-up pass failed'))
      }
    }
  })()
  return running
}

let timer: NodeJS.Timeout | null = null

/** Bodies of sensorjob.updated / sensorcheck.updated waiting for the next pass, the latest per job or check. */
const pendingJobs = new Map<string, RaiFactorySuiteSensorJobRow>()
const pendingChecks = new Map<string, SensorCheck>()
const PENDING_MAX = 500

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)

/** Whose body the card shows: a sensor job's, a sensor check's, or neither. Not sensor.job.card.*: those are the job cards, another shape. */
export function sensorEventKind(event: string): 'job' | 'check' | null {
  if (/^(event\.)?sensor\.?job\.(?!card)/.test(event)) return 'job'
  if (/^(event\.)?sensor\.?check\./.test(event)) return 'check'
  return null
}

/** Keep an event's body for the next pass, where it carries what the card shows. */
export function keepSensorEvent(event: string, body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  const o = body as Record<string, unknown>
  const kind = sensorEventKind(event)
  if (kind === 'job') {
    const key = str(o['id']) ?? str(o['ticketNo'])
    if (key && str(o['ticketNo']) && pendingJobs.size < PENDING_MAX) {
      pendingJobs.delete(key)
      pendingJobs.set(key, body as RaiFactorySuiteSensorJobRow)
    }
  } else if (kind === 'check') {
    // Per check and stage: a request and its result arriving together both show.
    const key = str(o['id']) ? `${str(o['id'])}|${str(o['stage']) ?? ''}` : JSON.stringify(o)
    if (str(o['machine']) && pendingChecks.size < PENDING_MAX) {
      pendingChecks.delete(key)
      pendingChecks.set(key, body as SensorCheck)
    }
  }
}

/** A workshop webhook event arrived: sync in a moment (events come in bursts). */
export function requestWorkshopSync(event: string, body?: unknown) {
  if (body !== undefined) keepSensorEvent(event, body)
  if (event.startsWith('part.')) partsWanted = true
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void runWorkshopSync({ silent: false }).catch((err) => logger.warn({ err, event }, 'FactorySuite workshop: webhook pass failed'))
  }, 3_000)
  timer.unref?.()
}

/**
 * Webhook event names that belong to the workshop. The sensor job card names
 * (event.sensor.job.card, sensor.job.card.*, sensorjobcard.*) are the job
 * cards FactorySuite opens for our event.probe.accepted: the same feed, read
 * the same way (integration-events). sensorjob.* and sensorcheck.* say a
 * sensor job moved (Isaac, 2026-12-23): the pass re-reads /sensor-jobs.
 */
export function isWorkshopEvent(kind: string) {
  return kind.startsWith('jobcard.') || kind.startsWith('breakdown.') || kind.startsWith('requisition.') || kind.startsWith('part.')
    || kind.startsWith('purchaseorder.')
    || /^(event\.)?sensor\.?job\.?card/.test(kind)
    || /^(event\.)?sensor\.?(job|check)\./.test(kind)
}

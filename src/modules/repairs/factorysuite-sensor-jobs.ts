/**
 * FactorySuite's sensor jobs move our sensor tickets (operator, 2026-12-23).
 *
 * When ControlTech sends a unit to the workshop, FactorySuite opens a sensor
 * job card for it (SR-YYYY-NNNN) and works it there: accepted, a workshop day,
 * arrival, release, done. None of that reached the ticket: those jobs are not
 * on the workshop job-card feed, and we had not subscribed to their events.
 * FT 01 (RT-2026-00992, SR-2026-0004) was done in FactorySuite at 13:35 and
 * still read "Awaiting assessment" here. Isaac (FactorySuite), 2026-12-23:
 * subscribe to sensorjob.updated and sensorcheck.updated, re-read
 * GET /sensor-jobs?factoryCode=…, and match each job to the ticket by ticketNo.
 *
 * What a job records moves the ticket (agreed with the operator 2026-12-23):
 *
 *   accepted, technician   → stays where it is; a trail line
 *   visit day booked       → booked       (Workshop)
 *   arrived                → fixing       (Repair)
 *   released               → a trail line
 *   done                   → completed    (Verification), and the technician who
 *                            accepted the job is emailed to confirm it. They,
 *                            or the Control Room, verify and close it
 *                            (factorysuite-done).
 *   remarks, parts         → work log lines
 *
 * Beyond those moves the card shows what FactorySuite reports, as it reports
 * it (operator, 2026-12-23: "we just display whatever is going on there"):
 * its own stage (PART_NEEDED → "FactorySuite: Part needed"), the workshop
 * day with its state, each part with its status and approval, each remark.
 * sensorcheck.updated, FactorySuite's tracker and fuel sensor check after the
 * workshop has worked on a machine, goes on that machine's open ticket.
 *
 * A remote fix with no visit goes from where it is straight to completed. The
 * ticket only moves FORWARD, and never past completed: closing stays with the
 * Control Room, as for any job ControlTech completes.
 *
 * Idempotent without a table of its own: every step writes a fixed line, and
 * a line already on the trail (or work log) is not written again, nor does it
 * move the ticket again. A pass that reads the same job twice changes nothing,
 * and a rejected verification stays rejected.
 */

import { Prisma } from '../../../generated/prisma/client.js'
import { env } from '../../config/env.js'
import { logger } from '../../lib/logger.js'
import { sensorJobDoneEmail } from '../../lib/mailer/templates.js'
import { enqueueMail } from '../../lib/queues/outbound.js'
import { prisma } from '../../lib/prisma.js'
import { emitDashboardRepairChanged } from '../../lib/sse.js'
import type { RaiFactorySuiteSensorJobRow } from '../../providers/raifactorysuite/raifactorysuite.client.js'
import { isOurTicket } from '../integration-events/integration-events.js'
import { appendStage, type StageEvent } from './repairs.repository.js'
import { jobSelect, refOf, tell, type Job } from './repairs.workflow.js'
import { COMPLETED_PUSH } from './repairs.workflow.notify.js'
import type { Stage } from './repairs.schema.js'

type Tx = Prisma.TransactionClient

const BY = 'FactorySuite'

/** Forward order for this feed. A step moves the ticket only to a stage later than its own. */
const ORDER: readonly string[] = [
  'pending', 'forwarded', 'remote_fix', 'awaiting_assessment', 'booked', 'towing',
  'field_inspection', 'in_workshop', 'fixing', 'spare_outsourced', 'completed',
]
const rank = (stage: string) => ORDER.indexOf(stage)

/** Stages past which nothing here moves the ticket. */
const SETTLED = new Set(['completed', 'fixed', 'failed', 'void'])

export interface SensorJobStep {
  /** When it happened; null = when first read. */
  at: string | null
  /** The stage it moves the ticket to, or null for a trail line only. */
  stage: Stage | null
  /** The trail line. Null = a work-log line only. */
  trail: string | null
  /** A work-log line, when the step writes one. */
  log: { kind: 'repair' | 'note'; text: string } | null
  /**
   * FactorySuite's stage line: written when it differs from the last stage
   * line on the trail, not only the first time, so a job that goes back to a
   * stage it was at before shows it again.
   */
  latest?: true
}

/** The prefix of the stage line; nothing else on the trail starts with it. */
const STAGE_PREFIX = 'FactorySuite: '

const clean = (v: unknown): string | null => {
  if (v == null) return null
  const s = String(v).trim()
  return s ? s : null
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-12-24" → "Thu 24 Dec". Anything else as FactorySuite wrote it. */
export function dayLabel(v: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v)
  if (!m) return v
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12))
  return `${WEEKDAY[d.getUTCDay()]} ${d.getUTCDate()} ${MONTH[d.getUTCMonth()]}`
}

/**
 * FactorySuite's own words made readable: "PART_NEEDED" → "Part needed",
 * "CONTROL_TECH" → "Control tech". Anything not in capitals is left as written.
 */
export function readable(v: unknown): string | null {
  const s = clean(v)
  if (!s) return null
  if (!/^[A-Z0-9_ ]+$/.test(s) || !/[A-Z]/.test(s)) return s
  const words = s.replace(/_/g, ' ').replace(/\s+/g, ' ').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** One remark or part as a line: the names FactorySuite uses, else the usual ones, else the raw value. */
function itemText(v: unknown, names: string[], extra: (o: Record<string, unknown>) => string = () => ''): string | null {
  if (v == null) return null
  if (typeof v !== 'object') return clean(v)
  const o = v as Record<string, unknown>
  for (const n of names) {
    const t = clean(o[n])
    if (t) return t + extra(o)
  }
  return clean(JSON.stringify(o))
}
/** A remark as sensorjob.updated gives it: { text, by, role, at }. "Cable chewed (Jane Doe, Control tech)". */
const remarkText = (r: unknown) => itemText(r, ['text', 'remark', 'note', 'comment', 'message'], (o) => {
  const who = [clean(o['by'] ?? o['author'] ?? o['user'] ?? o['createdBy']), readable(o['role'])].filter(Boolean).join(', ')
  return who ? ` (${who})` : ''
})
/**
 * A part as sensorjob.updated gives it: { part, quantity, status, approval,
 * expectedOn, … }. "Probe cable × 2 · Needed · Approval pending · Expected Thu 24 Dec".
 * Each change of status or approval is a new line, so the log shows its progress.
 */
const partText = (p: unknown) => itemText(p, ['part', 'name', 'partName', 'itemName', 'description', 'item'], (o) => {
  const q = clean(o['quantity'] ?? o['qty'])
  const status = readable(o['status'])
  const approval = readable(o['approval'])
  const expected = clean(o['expectedOn'])
  return [
    q ? ` × ${q}` : '',
    status ? ` · ${status}` : '',
    approval ? ` · Approval ${approval.toLowerCase()}` : '',
    expected ? ` · Expected ${dayLabel(expected)}` : '',
  ].join('')
})
const atOf = (v: unknown): string | null =>
  v && typeof v === 'object' ? clean((v as Record<string, unknown>)['at']) : null

/**
 * The steps a sensor job has been through, in order. Pure: the job in, the
 * lines and stages out. The lines are fixed text, so the same job gives the
 * same lines on every read.
 */
export function sensorJobSteps(row: RaiFactorySuiteSensorJobRow): SensorJobStep[] {
  const card = clean(row.cardNumber)
  // " (SR-2026-0004)" after a line; nothing before FactorySuite has numbered the card.
  const tag = card ? ` (${card})` : ''
  const tech = clean(row.technician)
  const place = readable(row.place)
  const steps: SensorJobStep[] = []

  if (tech && row.acceptedAt) {
    steps.push({ at: row.acceptedAt, stage: null, trail: `Accepted in FactorySuite by ${tech}${tag}`, log: null })
  }
  const day = clean(row.visitDay)
  if (day) {
    // With its state where FactorySuite gives one: "… Thu 24 Dec at Workshop (agreed)".
    const state = readable(row.dateState)
    const trail = state
      ? `Workshop day in FactorySuite: ${dayLabel(day)}${place ? ` at ${place}` : ''} (${state.toLowerCase()})${tag}`
      : `Workshop day booked in FactorySuite: ${dayLabel(day)}${place ? ` at ${place}` : ''}${tag}`
    steps.push({ at: null, stage: 'booked', trail, log: null })
  }
  if (row.arrivedAt) {
    steps.push({ at: row.arrivedAt, stage: 'fixing', trail: `Arrived at the workshop${place ? ` (${place})` : ''}${tag}`, log: null })
  }
  if (row.releasedAt) {
    steps.push({ at: row.releasedAt, stage: null, trail: `Released from the workshop${tag}`, log: null })
  }

  const parts = (row.parts ?? []).map(partText).filter((t): t is string => !!t)
  const remarks = (row.remarks ?? [])
    .map((r) => ({ text: remarkText(r), at: atOf(r) }))
    .filter((r): r is { text: string; at: string | null } => !!r.text)

  const done = !!row.doneAt || clean(row.status)?.toUpperCase() === 'DONE'
  if (done) {
    const diagnosis = clean(row.diagnosis)
    const work = clean(row.workDone)
    const before = clean(row.readingBefore)
    const after = clean(row.readingAfter)
    const reading = before || after ? `Reading ${before ?? '-'} → ${after ?? '-'}` : null
    const trail = [
      `Repair done${tech ? ` by ${tech}` : ''} in FactorySuite${tag}`,
      ...(diagnosis ? [`Diagnosis: ${diagnosis}`] : []),
      ...(work ? [`Work done: ${work}`] : []),
      ...(reading ? [reading] : []),
    ].join(' · ')
    const log = [
      `Done${tech ? ` by ${tech}` : ''} in FactorySuite${tag}.`,
      ...(diagnosis ? [`Diagnosis: ${diagnosis}.`] : []),
      ...(work ? [`Work done: ${work}.`] : []),
      ...(reading ? [`${reading}.`] : []),
      ...(parts.length ? [] : ['No parts.']),
    ].join(' ')
    steps.push({ at: row.doneAt, stage: 'completed', trail, log: { kind: 'repair', text: log } })
  }

  // FactorySuite's own stage, last: where the job stands now.
  const stage = readable(row.stage)
  if (stage) steps.push({ at: null, stage: null, trail: `${STAGE_PREFIX}${stage}${tag}`, log: null, latest: true })

  for (const p of parts) steps.push({ at: null, stage: null, trail: null, log: { kind: 'note', text: `Part${tag}: ${p}` } })
  for (const r of remarks) steps.push({ at: r.at, stage: null, trail: null, log: { kind: 'note', text: `FactorySuite remark${tag}: ${r.text}` } })
  return steps
}

/** The stage the steps take a ticket at `current` to: the furthest one ahead of it, else where it is. */
export function stageAfter(current: string, steps: readonly SensorJobStep[]): string {
  if (SETTLED.has(current)) return current
  let to = current
  for (const s of steps) if (s.stage && rank(s.stage) > rank(to)) to = s.stage
  return to
}

export interface SensorJobReport { jobs: number; matched: number; moved: number; lines: number }

interface Applied { job: Job; to: string; moved: boolean; lines: number }

async function apply(tx: Tx, job: Job, row: RaiFactorySuiteSensorJobRow, now: Date): Promise<Applied | null> {
  const steps = sensorJobSteps(row)
  const history = Array.isArray(job.stageHistory) ? (job.stageHistory as unknown as StageEvent[]) : []
  const seen = new Set(history.map((e) => e.note).filter(Boolean))
  // The stage line is new whenever it differs from the last one written.
  let lastStage = [...history].reverse().find((e) => e.note?.startsWith(STAGE_PREFIX))?.note ?? null
  const isNew = (s: SensorJobStep) => !!s.trail && (s.latest ? s.trail !== lastStage : !seen.has(s.trail))
  const logged = new Set((await tx.repairWorkEntry.findMany({
    where: { repairItemId: job.id, byName: BY }, select: { text: true },
  })).map((e) => e.text))

  // New trail lines, each at the stage the ticket stands at once it is written.
  let stage = job.stage
  let trail: unknown = job.stageHistory
  let lines = 0
  for (const s of steps) {
    if (!s.trail || !isNew(s)) continue
    if (s.latest) lastStage = s.trail
    if (s.stage && !SETTLED.has(stage) && rank(s.stage) > rank(stage)) stage = s.stage
    trail = appendStage(trail, { stage: stage as Stage, at: s.at ?? now.toISOString(), by: null, byName: BY, note: s.trail })
    lines++
  }
  // Only a step seen for the first time moves the ticket. A done the
  // technician or the Control Room rejected (back to fixing) is not done again
  // on the next read; a new FactorySuite step after it moves it once more.
  const to = stageAfter(job.stage, steps.filter((s) => !s.latest && s.trail && !seen.has(s.trail)))
  const moved = to !== job.stage

  // The job goes by FactorySuite's card number from now on (operator,
  // 2026-12-24); our RT number stays the link (linkTicketOf).
  const card = clean(row.cardNumber)
  // Ticket numbers are unique: a card another job already goes by is left alone.
  const renamed = !!card && isOurTicket(job.ticketNo) && card !== job.ticketNo
    && !(await tx.repairReportItem.findFirst({ where: { ticketNo: card }, select: { id: true } }))
  if (renamed) {
    trail = appendStage(trail, { stage: stage as Stage, at: now.toISOString(), by: null, byName: BY, note: `Ticket ${job.ticketNo} now goes by FactorySuite's job card ${card}` })
    lines++
  }

  const data: Prisma.RepairReportItemUncheckedUpdateManyInput = {}
  if (lines) data.stageHistory = trail as Prisma.InputJsonValue
  if (renamed) data.ticketNo = card
  if (moved) {
    data.stage = to
    data.stageChangedAt = now
    if (!job.diagnosis && clean(row.diagnosis)) data.diagnosis = clean(row.diagnosis)
    if (to === 'completed') {
      const reading = clean(row.readingBefore) || clean(row.readingAfter)
        ? `Reading ${clean(row.readingBefore) ?? '-'} → ${clean(row.readingAfter) ?? '-'}` : null
      Object.assign(data, {
        completedAt: row.doneAt ? new Date(row.doneAt) : now, completedById: null,
        // FactorySuite's done is the test: a job ControlTech completes is a pass.
        testResult: 'pass', testNote: reading,
        fixNote: clean(row.workDone) ?? clean(row.diagnosis) ?? `Done in FactorySuite (${clean(row.cardNumber) ?? 'sensor job'})`,
      })
    }
  }
  if (Object.keys(data).length) {
    // Guarded on the stage it was read at: a move made meanwhile wins, and the next pass tries again.
    const { count } = await tx.repairReportItem.updateMany({ where: { id: job.id, resolvedAt: null, stage: job.stage }, data })
    if (!count) return null
  }

  for (const s of steps) {
    if (!s.log || logged.has(s.log.text)) continue
    await tx.repairWorkEntry.create({
      data: {
        organisationId: job.organisationId, repairItemId: job.id, byId: null, byName: BY,
        kind: s.log.kind, text: s.log.text, at: s.at ? new Date(s.at) : now,
      },
    })
    logged.add(s.log.text)
    lines++
  }
  return lines || moved ? { job, to, moved, lines } : null
}

async function announce(a: Applied, row: RaiFactorySuiteSensorJobRow) {
  const card = clean(row.cardNumber) ?? 'sensor job'
  const ref = refOf(a.job, a.to)
  const lines = [
    { label: 'Job card', value: card },
    ...(clean(row.technician) ? [{ label: 'Technician', value: clean(row.technician)! }] : []),
    ...(clean(row.diagnosis) ? [{ label: 'Diagnosis', value: clean(row.diagnosis)! }] : []),
    ...(clean(row.workDone) ? [{ label: 'Work done', value: clean(row.workDone)! }] : []),
  ]
  if (a.to === 'completed') {
    await tell(ref, {
      key: `fs-sensor-completed-${card}`, severity: 'warning', headline: 'Sensor job done in FactorySuite: verify it',
      text: `done in FactorySuite (${card}), awaiting the Control Room${clean(row.workDone) ? `: ${clean(row.workDone)}` : ''}`,
      lines, audience: ['channel'], source: 'repair_ticket', push: COMPLETED_PUSH,
    })
  } else {
    await tell(ref, {
      key: `fs-sensor-${a.to}-${card}`, severity: 'info', headline: 'FactorySuite sensor job progress',
      text: a.to === 'booked' ? `workshop day booked in FactorySuite (${card})` : `arrived at the workshop (${card})`,
      lines, audience: ['control_room', 'assignee'],
    })
  }
}

const EAT_MS = 3 * 3_600_000
/** "23 Dec 13:35", Kenyan time. */
export function eatStamp(iso: string | null | undefined): string | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const d = new Date(t + EAT_MS)
  return `${d.getUTCDate()} ${MONTH[d.getUTCMonth()]} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

/**
 * The job is done in FactorySuite: email the technician who accepted it here,
 * to confirm it (operator, 2026-12-23). Once per job: only the pass that moves
 * the ticket to completed sends it. No accepted technician, or no address, no
 * mail. Never throws: the ticket has moved either way.
 */
export async function mailSensorJobDone(job: Job, row: RaiFactorySuiteSensorJobRow): Promise<'queued' | 'no-technician' | 'no-email' | 'failed'> {
  if (!job.assignedToId || job.assignmentStatus !== 'accepted') return 'no-technician'
  try {
    const [user, org] = await Promise.all([
      prisma.user.findUnique({ where: { id: job.assignedToId }, select: { fullName: true, email: true } }),
      prisma.organisation.findUnique({ where: { id: job.organisationId }, select: { name: true } }),
    ])
    const to = user?.email?.trim()
    if (!to) return 'no-email'
    const name = user?.fullName?.trim() || 'Technician'
    const before = clean(row.readingBefore), after = clean(row.readingAfter)
    const base = env.APP_BASE_URL.replace(/\/+$/, '')
    await enqueueMail(to, name, sensorJobDoneEmail({
      technicianName: name, orgName: org?.name ?? 'Fleet operations',
      plate: job.vehicle.registrationPlate, ticketNo: job.ticketNo, cardNumber: clean(row.cardNumber),
      doneBy: clean(row.technician), doneAt: eatStamp(row.doneAt),
      diagnosis: clean(row.diagnosis), workDone: clean(row.workDone),
      reading: before || after ? `${before ?? '-'} → ${after ?? '-'}` : null,
      ...(base ? { link: base } : {}),
    }))
    return 'queued'
  } catch (err) {
    logger.error({ err, ticketNo: job.ticketNo }, 'FactorySuite sensor job: the done email could not be queued')
    return 'failed'
  }
}

/**
 * One factory's sensor jobs onto our tickets. Jobs with no ticket of ours are
 * FactorySuite's own and are left alone; a ticket already closed is not touched.
 */
export async function syncSensorJobs(
  rows: RaiFactorySuiteSensorJobRow[], opts: { silent: boolean; now?: Date },
  report: SensorJobReport = { jobs: 0, matched: 0, moved: 0, lines: 0 },
): Promise<SensorJobReport> {
  const now = opts.now ?? new Date()
  const ours = rows.filter((r) => /^RT-\d{4}-\d{5}$/.test(r.ticketNo?.trim() ?? ''))
  report.jobs += rows.length
  if (!ours.length) return report
  // A job that already took its card's number is found through the events
  // that carried our RT number to FactorySuite (linkTicketOf).
  const rts = [...new Set(ours.map((r) => r.ticketNo!.trim()))]
  const events = await prisma.integrationEvent.findMany({
    where: { ticketNo: { in: rts }, repairItemId: { not: null } }, select: { ticketNo: true, repairItemId: true },
  })
  const jobs = await prisma.repairReportItem.findMany({
    where: { resolvedAt: null, OR: [{ ticketNo: { in: rts } }, { id: { in: [...new Set(events.map((e) => e.repairItemId!))] } }] },
    select: jobSelect,
  })
  const byId = new Map(jobs.map((j) => [j.id, j]))
  const byTicket = new Map<string, Job>()
  for (const e of events) { const j = byId.get(e.repairItemId!); if (j && e.ticketNo) byTicket.set(e.ticketNo, j) }
  for (const j of jobs) if (j.ticketNo && isOurTicket(j.ticketNo)) byTicket.set(j.ticketNo, j)
  const touched = new Set<string>()
  for (const row of ours) {
    const job = byTicket.get(row.ticketNo!.trim())
    if (!job) continue
    report.matched++
    try {
      const a = await prisma.$transaction((tx) => apply(tx, job, row, now))
      if (!a) continue
      touched.add(job.organisationId)
      report.lines += a.lines
      if (a.moved) {
        report.moved++
        if (!opts.silent) await announce(a, row)
        // The email goes even on the first (silent) pass: a job done while we
        // were not reading still needs its technician to confirm it.
        if (a.to === 'completed') await mailSensorJobDone(job, row)
      }
    } catch (err) {
      logger.warn({ err, ticketNo: row.ticketNo, card: row.cardNumber }, 'FactorySuite sensor job: could not apply')
    }
  }
  for (const orgId of touched) emitDashboardRepairChanged(orgId)
  return report
}

/**
 * sensorcheck.updated, as FactorySuite described it on 2026-12-23: the tracker
 * and fuel sensor check after the workshop has worked on a machine. It names
 * the machine and FactorySuite's job card, not our ticket.
 */
export interface SensorCheck {
  id?:            string | null
  stage?:         string | null
  factoryCode?:   string | null
  machine?:       string | null
  machineName?:   string | null
  jobCardNumber?: string | null
  technician?:    string | null
  requestedAt?:   string | null
  checkedAt?:     string | null
  checkedBy?:     string | null
  result?:        string | null
  note?:          string | null
}

/**
 * The check as a trail line, from what it carries:
 * "Sensor check in FactorySuite (JC-0412): Checked · Result: Fault · By Jane Doe · Fuel sensor not reading".
 * Each change (requested, then checked) is a new line.
 */
export function sensorCheckLine(c: SensorCheck): string | null {
  const stage = readable(c.stage)
  const result = readable(c.result)
  if (!stage && !result) return null
  const card = clean(c.jobCardNumber)
  const by = clean(c.checkedBy)
  const tech = by ? null : clean(c.technician)
  return [
    `Sensor check in FactorySuite${card ? ` (${card})` : ''}: ${stage ?? 'Updated'}`,
    ...(result ? [`Result: ${result}`] : []),
    ...(by ? [`By ${by}`] : []),
    ...(tech ? [`Technician: ${tech}`] : []),
    ...(clean(c.note) ? [clean(c.note)!] : []),
  ].join(' · ')
}

const fold = (ref: string) => ref.trim().toUpperCase().replace(/\s+/g, '')

export interface SensorCheckReport { checks: number; written: number; noTicket: number }

/**
 * Sensor checks onto the open ticket of the machine checked: the factory names
 * our organisation, the machine its unit (by its register reference), and the
 * unit's latest open ticket takes the line. A line only, never a move. No unit
 * or no open ticket: nothing to show it on, logged.
 */
export async function syncSensorChecks(
  checks: SensorCheck[], factories: Record<string, string>, opts: { now?: Date } = {},
): Promise<SensorCheckReport> {
  const now = opts.now ?? new Date()
  const report: SensorCheckReport = { checks: checks.length, written: 0, noTicket: 0 }
  const touched = new Set<string>()
  for (const c of checks) {
    const line = sensorCheckLine(c)
    const orgCode = factories[clean(c.factoryCode) ?? '']
    const machine = clean(c.machine)
    if (!line || !orgCode || !machine) continue
    try {
      const org = await prisma.organisation.findUnique({ where: { code: orgCode }, select: { id: true } })
      if (!org) continue
      const units = await prisma.vehicle.findMany({
        where: { organisationId: org.id, equipmentReference: { not: null } },
        select: { id: true, equipmentReference: true },
      })
      const unitIds = units.filter((v) => fold(v.equipmentReference!) === fold(machine)).map((v) => v.id)
      const job = unitIds.length ? await prisma.repairReportItem.findFirst({
        where: { vehicleId: { in: unitIds }, resolvedAt: null, ticketNo: { not: null } },
        orderBy: { ticketIssuedAt: { sort: 'desc', nulls: 'last' } },
        select: jobSelect,
      }) : null
      if (!job) {
        report.noTicket++
        logger.info({ machine, factory: c.factoryCode, card: c.jobCardNumber }, 'FactorySuite sensor check: no open ticket for the machine')
        continue
      }
      const history = Array.isArray(job.stageHistory) ? (job.stageHistory as unknown as StageEvent[]) : []
      if (history.some((e) => e.note === line)) continue
      const trail = appendStage(job.stageHistory, {
        stage: job.stage as Stage, at: clean(c.checkedAt) ?? clean(c.requestedAt) ?? now.toISOString(),
        by: null, byName: BY, note: line,
      })
      // Guarded on the trail it was read with: a write meanwhile wins, the next event tries again.
      const { count } = await prisma.repairReportItem.updateMany({
        where: { id: job.id, resolvedAt: null, stage: job.stage, stageChangedAt: job.stageChangedAt },
        data: { stageHistory: trail as Prisma.InputJsonValue },
      })
      if (!count) continue
      report.written++
      touched.add(job.organisationId)
    } catch (err) {
      logger.warn({ err, machine, card: c.jobCardNumber }, 'FactorySuite sensor check: could not apply')
    }
  }
  for (const orgId of touched) emitDashboardRepairChanged(orgId)
  return report
}

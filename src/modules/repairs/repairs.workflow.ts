/**
 * The Vehicle Support and Repair Workflow, on top of the repair job.
 * See docs/vehicle-support-repair-workflow-plan.md (§2 maps every step).
 *
 *   flag ─▶ forwarded (telematics: ControlTech queue) ─▶ claim ─▶ path
 *        └▶ awaiting_assessment (mechanical: straight to the workshop)
 *   remote ─▶ remote_fix ─▶ complete            physical ─▶ awaiting_assessment
 *   assessment: roadworthy ─▶ book (3 a day) ─▶ booked ─▶ arrive ─▶ in_workshop
 *               immobile   ─▶ towing ─▶ arrive  |  field_inspection (ticket at start)
 *   damage class ─▶ fixing (malicious opens a security investigation, never a gate)
 *   parts by source ─▶ work log ─▶ complete (tested) ─▶ completed
 *   Control Room verify: accept ─▶ fixed (Fuel Audit closes) | reject ─▶ fixing
 *
 * THE JOB STAYS THE ONE OBJECT. Every move here is a guarded update of
 * repair_report_items (`resolvedAt: null` and the stage it was read at in the
 * WHERE), written onto the same stageHistory trail the tracking line draws,
 * so a move that races another one matches nothing and is answered 409.
 *
 * Notifications go AFTER the transaction commits (repairs.workflow.notify),
 * and never undo a write.
 */

import { Prisma } from '../../../generated/prisma/client.js'
import { env } from '../../config/env.js'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { ConflictError, ForbiddenError, NotFoundError, UnprocessableError } from '../../core/errors/errors.js'
import { appendStage, findItemById, type StageEvent } from './repairs.repository.js'
import { withEffectiveStages } from './effective-stage.js'
import { assertNoOutstandingParts } from './repairs.overhaul.js'
import { canReceiveTriage } from './repairs.authz.js'
import { repairSignedOff } from '../fuel/fuel-followup.service.js'
import { humanKind, STAGE_LABEL } from './repairs.service.js'
import { assigneeMayVerify } from './factorysuite-done.js'
import { notifyWorkflow, rightHolderEmails, SECURITY_RIGHT, TICKET_PUSH, COMPLETED_PUSH, type JobRef, type WorkflowEvent } from './repairs.workflow.notify.js'
import { holdersOf, userHolds } from '../../lib/authz/holders.js'
import { publishProbeAccepted, publishProbeAssessed, publishProbeVerified, publishTechnicianAssigned } from '../integration-events/integration-events.js'
import { factorySuiteTechnician } from './factorysuite-technicians.js'
import { requestPush } from '../integration-events/integration-events.push.js'
import { mailAssignedTechnician } from './technician-assigned-mail.js'
import {
  checklistFor, queueFor, type Assessment, type Booking, type Complete, type Damage,
  type FaultCategory, type FlagUnits, type InvestigationUpdate, type PathBody, type SpotFix, type Verify,
  type VoidBody, type WarrantyVoid, type WorkEntry, type WorkEdit, type WorkshopAssign, type MovePhase, type TechnicianPick,
} from './repairs.workflow.schema.js'
import type { Stage } from './repairs.schema.js'

type Tx = Prisma.TransactionClient
type Scope = Set<string> | null

export const CATEGORY_LABEL: Record<FaultCategory, string> = {
  fuel_probe: 'Fuel probe', tracker: 'Tracker', gps: 'GPS', ignition: 'Ignition', sensor: 'Sensor',
  engine: 'Engine', transmission: 'Transmission', brakes: 'Brakes',
  suspension_steering: 'Suspension and steering', tyres: 'Tyres',
  electrical: 'Electrical', hydraulics: 'Hydraulics', body: 'Body', other: 'Other',
}

/** Stages a job is being physically worked at, once it has a ticket. */
const WORKING: Stage[] = ['in_workshop', 'field_inspection', 'fixing', 'spare_outsourced']
/** Stages a technician may complete from. */
const COMPLETABLE: Stage[] = ['remote_fix', 'in_workshop', 'field_inspection', 'fixing']

export const jobSelect = {
  id: true, organisationId: true, vehicleId: true, stage: true, stageHistory: true, resolvedAt: true,
  outcome: true, targetKind: true, faultKind: true, faultCategory: true, faultCategories: true, queue: true, path: true,
  ticketNo: true, assignedToId: true, assignmentStatus: true, workshopTechnicianId: true,
  damageClass: true, completedById: true, stageChangedAt: true, diagnosis: true, fixNote: true,
  vehicle: { select: { registrationPlate: true } },
} as const
export type Job = Prisma.RepairReportItemGetPayload<{ select: typeof jobSelect }>

export function labelOf(job: Pick<Job, 'faultCategory' | 'faultKind'> & { faultCategories?: string[] | null }): string {
  // A consolidated telematics job names every fault it covers: "Fuel probe, GPS".
  if ((job.faultCategories?.length ?? 0) > 1) {
    return job.faultCategories!.map((c) => CATEGORY_LABEL[c as FaultCategory] ?? c).join(', ')
  }
  return job.faultCategory ? CATEGORY_LABEL[job.faultCategory as FaultCategory] ?? job.faultCategory : humanKind(job.faultKind)
}

export function refOf(job: Job, stage: string = job.stage, ticketNo: string | null = job.ticketNo): JobRef {
  return {
    itemId: job.id, orgId: job.organisationId, vehicleId: job.vehicleId,
    plate: job.vehicle.registrationPlate, ticketNo, label: labelOf(job),
    stage: STAGE_LABEL[stage] ?? stage,
    assignedToId: job.assignedToId, workshopTechnicianId: job.workshopTechnicianId,
  }
}

async function nameOf(tx: Tx, userId: string): Promise<string | null> {
  const u = await tx.user.findUnique({ where: { id: userId }, select: { fullName: true } })
  return u?.fullName ?? null
}

function assertInScope(scope: Scope, vehicleId: string) {
  if (scope && !scope.has(vehicleId)) throw new ForbiddenError('This unit is not one of the units assigned to you')
}

/** The open job, or a 404 / 409 that says which. */
async function openJob(tx: Tx, itemId: string, orgId: string): Promise<Job> {
  const job = await tx.repairReportItem.findFirst({ where: { id: itemId, organisationId: orgId }, select: jobSelect })
  if (!job) throw new NotFoundError('Repair job not found')
  if (job.resolvedAt) throw new ConflictError('This job is closed')
  return job
}

function assertStage(job: Job, allowed: Stage[], doing: string) {
  if (!allowed.includes(job.stage as Stage)) {
    throw new ConflictError(`A job that is ${STAGE_LABEL[job.stage] ?? job.stage} cannot be ${doing}`)
  }
}

/**
 * Move the job and record why, guarded on the stage it was read at. `data`
 * rides along in the same update, so the columns and the trail cannot disagree.
 */
async function move(
  tx: Tx, job: Job, to: Stage, userId: string, note: string | undefined,
  data: Prisma.RepairReportItemUncheckedUpdateManyInput = {},
) {
  const at = new Date()
  const byName = await nameOf(tx, userId)
  const event: StageEvent = {
    stage: to, at: at.toISOString(), by: userId, ...(byName ? { byName } : {}), ...(note ? { note } : {}),
  }
  const { count } = await tx.repairReportItem.updateMany({
    where: { id: job.id, resolvedAt: null, stage: job.stage },
    data: {
      ...data,
      ...(to !== job.stage ? { stage: to, stageChangedAt: at, stageHistory: appendStage(job.stageHistory, event) } : {}),
    },
  })
  if (count === 0) throw new ConflictError('This job changed while you were working on it. Reload and try again')
}

async function workEntry(tx: Tx, job: Job, userId: string, kind: WorkEntry['kind'], text: string, labourMinutes?: number) {
  return tx.repairWorkEntry.create({
    data: {
      organisationId: job.organisationId, repairItemId: job.id, byId: userId,
      byName: await nameOf(tx, userId), kind, text, ...(labourMinutes !== undefined ? { labourMinutes } : {}),
    },
  })
}

/** Notify, never throwing. `by` is whoever took the action: everyone else
 *  hears about it, they do not (operator, 2026-10-27). */
export async function tell(ref: JobRef, ev: WorkflowEvent, by?: string) {
  try { await notifyWorkflow(ref, by ? { ...ev, actorId: by } : ev) } catch { /* see repairs.workflow.notify */ }
}

/** RT-YYYY-NNNNN from the sequence. Never reused, never edited. */
export async function nextTicketNo(tx: Tx): Promise<string> {
  const [row] = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('repair_ticket_seq') AS n`
  return `RT-${new Date().getUTCFullYear()}-${String(row!.n).padStart(5, '0')}`
}

/**
 * The job's ticket, issued the moment its path is set: remote or physical,
 * every fix carries a ticket number (operator, 2026-10-27). Before, only a
 * workshop arrival or a field inspection issued one, and a remote fix closed
 * with none. Returns the update fields, empty when the job already has one.
 */
async function ticketFields(tx: Tx, job: { ticketNo: string | null }, at = new Date()) {
  return job.ticketNo ? {} : { ticketNo: await nextTicketNo(tx), ticketIssuedAt: at }
}

/**
 * Push the ticket numbers just issued to the operator, Head of Security and
 * Assistant Head of Security: one notice per unit, naming every ticket it got.
 * A push notification, not mail (operator, 2026-10-27). The feed line is a
 * repair_ticket item: only the operator, supervisor and both security heads
 * see it (notifications/restricted-sources), never the technicians.
 */
async function tellTickets(jobs: Job[], how: string | ((j: Job) => string), by?: string) {
  const howOf = typeof how === 'function' ? how : () => how
  const byUnit = new Map<string, Job[]>()
  for (const j of jobs) if (j.ticketNo) byUnit.set(j.vehicleId, [...(byUnit.get(j.vehicleId) ?? []), j])
  for (const group of byUnit.values()) {
    const nos = group.map((j) => j.ticketNo!).join(', ')
    const tickets = group.map((j) => `${j.ticketNo} (${labelOf(j)})`).join(', ')
    const paths = [...new Set(group.map(howOf))].join('; ')
    await tell({ ...refOf(group[0]!), label: group.map(labelOf).join(', '), ticketNo: nos }, {
      key: 'ticket', severity: 'info', headline: 'Repair ticket issued',
      text: `ticket issued: ${paths}`,
      lines: [{ label: group.length > 1 ? 'Tickets' : 'Ticket', value: tickets }, { label: 'Path', value: paths }],
      audience: [], push: TICKET_PUSH, source: 'repair_ticket',
    }, by)
  }
}

/**
 * A step that issued the job's ticket says so in its OWN notice rather than
 * in a second one: one notification per case, not two (operator, 2026-10-27).
 * The notice becomes a repair_ticket item, seen by the operator, supervisor
 * and both security heads, and pushed to the operator and the security heads;
 * the Control Room is not also mailed about it.
 */
function withTicket(ev: WorkflowEvent, job: { ticketNo: string | null; issued?: boolean }): WorkflowEvent {
  if (!job.issued || !job.ticketNo) return ev
  return {
    ...ev,
    // The feed line already leads with "plate · ticket", so say it was issued, not which.
    text: ev.text.includes(job.ticketNo) ? ev.text : `${ev.text} · ticket issued`,
    lines: [...(ev.lines ?? []), { label: 'Ticket', value: job.ticketNo }],
    audience: ev.audience.filter((a) => a !== 'control_room'),
    push: TICKET_PUSH, source: 'repair_ticket',
  }
}

const day = (d: Date) => d.toISOString().slice(0, 10)
const utcDay = (iso: string) => new Date(`${iso}T00:00:00.000Z`)
function addDays(d: Date, n: number) { return new Date(d.getTime() + n * 86_400_000) }
/**
 * Today as the workshop counts it: the calendar day in Nairobi, as a
 * midnight-UTC date like every DATE column here. From 21:00 UTC it is already
 * tomorrow there, and offering the day that has just ended would let a unit be
 * booked into a day nobody can drive it to. Never earlier than the UTC day, so
 * the booking schema's "not in the past" check still passes.
 */
function utcToday() {
  const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  return new Date(`${iso}T00:00:00.000Z`)
}

// ── 2 · Flag and forward ────────────────────────────────────────────────────

/** Where a flag of this category starts. */
function landing(category: FaultCategory, chosen: FlagUnits['queue'], forward: boolean) {
  if (!forward) return { stage: 'pending' as Stage, queue: null, path: null, forwardedAt: null }
  const queue = queueFor(category, chosen)
  return queue === 'controltech'
    ? { stage: 'forwarded' as Stage, queue, path: null, forwardedAt: new Date() }
    // Mechanical: ControlTech cannot fix a gearbox remotely, so there is no
    // remote decision to make. Straight to the Control Room's assessment.
    : { stage: 'awaiting_assessment' as Stage, queue, path: 'physical', forwardedAt: new Date() }
}

export async function flagUnits(orgId: string, userId: string, dto: FlagUnits, scope: Scope) {
  const vehicleIds = [...new Set(dto.vehicleIds)]
  const vehicles = await prisma.vehicle.findMany({
    where: { id: { in: vehicleIds }, organisationId: orgId }, select: { id: true, registrationPlate: true },
  })
  const stray = vehicleIds.find((id) => !vehicles.some((v) => v.id === id))
  if (stray) throw new NotFoundError(`Vehicle ${stray} is not in this organisation`)
  for (const v of vehicles) assertInScope(scope, v.id)

  // A probe flag is a probe job, so Fuel Audit and "Probe reported" see it.
  // Everything else is a fault on the unit, keyed by its category.
  //
  // Every fault bound for ControlTech is ONE job per unit, with one ticket
  // (operator, 2026-11-21: "that should not create individual items but a
  // consolidated item with a single ticket"). It leads with the fuel probe
  // when that is among them, so Fuel Audit and "Probe reported" still see a
  // probe job, and lists every category in faultCategories. A workshop fault
  // is still one job per category. All are refused if any is already open.
  const categories = dto.faultCategories as FaultCategory[]
  const ctCats = categories.filter((c) => queueFor(c, dto.queue) === 'controltech')
  const ctLead = ctCats.includes('fuel_probe') ? 'fuel_probe' as FaultCategory : ctCats[0]
  const leads = [...(ctLead ? [ctLead] : []), ...categories.filter((c) => !ctCats.includes(c))]
  const coverOf = (c: FaultCategory): string[] => (c === ctLead ? [ctLead, ...ctCats.filter((x) => x !== ctLead)] : [c])
  const kindOf = (c: FaultCategory) => (c === 'fuel_probe' ? 'probe' : 'unit') as 'probe' | 'unit'
  const unitCats = categories.filter((c) => kindOf(c) === 'unit')
  const open = await prisma.repairReportItem.findMany({
    where: {
      organisationId: orgId, vehicleId: { in: vehicleIds }, resolvedAt: null,
      OR: [
        ...(categories.includes('fuel_probe') ? [{ targetKind: 'probe' }] : []),
        ...(unitCats.length ? [{ targetKind: 'unit', faultCategory: { in: unitCats } }] : []),
        // A consolidated job holding one of these among its others.
        { faultCategories: { hasSome: categories } },
      ],
    },
    select: { targetKind: true, faultCategory: true, faultCategories: true, vehicle: { select: { registrationPlate: true } } },
  })
  if (open.length > 0) {
    const what = [...new Set(open.flatMap((o) => ((o.faultCategories?.length ?? 0) > 1
      ? o.faultCategories.filter((c) => categories.includes(c as FaultCategory))
      : [o.targetKind === 'probe' ? 'fuel_probe' : o.faultCategory]
    ).map((c) => CATEGORY_LABEL[c as FaultCategory]?.toLowerCase() ?? 'repair')))]
    const plates = [...new Set(open.map((o) => o.vehicle.registrationPlate))].join(', ')
    throw new ConflictError(`A ${what.join(' and ')} repair is already open for ${plates}`)
  }

  const flaggedAt = new Date()
  const byName = await nameOf(prisma, userId)
  const lands = new Map(leads.map((c) => [c, landing(c, dto.queue, dto.forward)]))
  const noteOf = (stage: Stage) => stage === 'forwarded' ? 'Flagged and forwarded to ControlTech'
    : stage === 'awaiting_assessment' ? 'Flagged; mechanical fault, to the workshop for assessment'
      : 'Flagged'
  // A mechanical fault lands on the physical path at once, so it is ticketed
  // now. So is the ControlTech job: one ticket for every telematics fault on
  // the unit, from the moment it is flagged (operator, 2026-11-21).
  const ticketsFor = new Map<FaultCategory, string[]>()
  for (const c of leads) {
    if (lands.get(c)!.path !== 'physical' && c !== ctLead) continue
    const nos: string[] = []
    for (let i = 0; i < vehicles.length; i++) nos.push(await nextTicketNo(prisma))
    ticketsFor.set(c, nos)
  }
  let report
  try {
    report = await prisma.repairReport.create({
      data: {
        organisationId: orgId, reportedById: userId, note: `Control Room flag: ${dto.suspectedFault}`,
        items: {
          create: vehicles.flatMap((v, vi) => leads.map((c) => {
            const land = lands.get(c)!
            const ticketNo = ticketsFor.get(c)?.[vi]
            return {
              ...(ticketNo ? { ticketNo, ticketIssuedAt: flaggedAt } : {}),
              organisationId: orgId, targetKind: kindOf(c), vehicleId: v.id, outcome: 'flagged',
              faultCategory: c, faultCategories: coverOf(c), suspectedFault: dto.suspectedFault,
              problemNote: dto.suspectedFault,
              ...(c === 'fuel_probe' ? { faultKind: 'fuel_probe_dead' } : {}),
              stage: land.stage, queue: land.queue, path: land.path, forwardedAt: land.forwardedAt,
              stageChangedAt: flaggedAt,
              stageHistory: [{
                stage: land.stage, at: flaggedAt.toISOString(), by: userId, ...(byName ? { byName } : {}),
                note: noteOf(land.stage),
              }] satisfies StageEvent[],
            }
          })),
        },
      },
      include: { items: { select: jobSelect } },
    })
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') throw new ConflictError('A repair is already open for one of these units')
    throw err
  }

  // One notice per unit, not per job: a flag naming transmission and fuel
  // probe is one report, and two feed rows and two mails read as two flags
  // (operator, 2026-10-27). The first job's id keys the feed row. It is for
  // the technicians alone: the Control Room flagged it and neither sees it on
  // its Live Feed nor gets mail about it.
  const byUnit = new Map<string, Job[]>()
  for (const job of report.items) byUnit.set(job.vehicleId, [...(byUnit.get(job.vehicleId) ?? []), job])
  for (const jobs of byUnit.values()) {
    const ref = { ...refOf(jobs[0]!), label: jobs.map(labelOf).join(', ') }
    const routes = jobs.length > 1
      ? [{ label: 'Routed', value: jobs.map((j) => `${labelOf(j)}: ${STAGE_LABEL[j.stage] ?? j.stage}`).join('; ') }]
      : []
    await tell(ref, {
      key: 'flagged', severity: 'warning',
      headline: jobs.every((j) => j.queue === 'controltech') ? 'Unit flagged for ControlTech' : 'Unit flagged for repair',
      text: `flagged by ${byName ?? 'the Control Room'}: ${dto.suspectedFault}`,
      lines: [
        { label: 'Suspected fault', value: dto.suspectedFault }, ...routes,
        { label: 'Flagged by', value: byName ?? 'Control Room' },
      ],
      audience: [], source: 'repair_flag',
    }, userId)
  }
  // One ticket notice per unit, naming the workshop's and ControlTech's tickets alike.
  await tellTickets(report.items, (j) => (j.path === 'physical' ? 'physical: to the workshop for assessment' : 'to ControlTech'), userId)
  return Promise.all(report.items.map((i) => findItemById(i.id, orgId)))
}

/** Forward a job that is still pending: an unforwarded flag, or a Fuel Audit job. */
export async function forwardJob(orgId: string, itemId: string, userId: string, chosen?: 'controltech' | 'workshop') {
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertStage(job, ['pending'], 'forwarded')
    const category = (job.faultCategory ?? 'fuel_probe') as FaultCategory
    const land = landing(category, chosen, true)
    const ticket = land.path === 'physical' ? await ticketFields(tx, job) : {}
    await move(tx, job, land.stage, userId, land.queue === 'controltech' ? 'Forwarded to ControlTech' : 'Forwarded to the workshop for assessment', {
      queue: land.queue, path: land.path, forwardedAt: land.forwardedAt,
      // A job ControlTech rejected goes back on the queue unclaimed.
      ...(job.assignmentStatus === 'declined' ? { assignedToId: null, assignedById: null, assignedAt: null, assignmentStatus: 'accepted', assignmentNote: null } : {}),
      ...(job.faultCategory ? {} : { faultCategory: category }), ...ticket,
    })
    return { ...job, stage: land.stage, queue: land.queue, ticketNo: ticket.ticketNo ?? job.ticketNo, issued: !!ticket.ticketNo }
  })
  await tell(refOf(job), withTicket({
    key: 'forwarded', severity: 'info', headline: 'Repair forwarded',
    text: job.queue === 'controltech' ? 'forwarded to ControlTech' : 'forwarded to the workshop for assessment',
    audience: job.queue === 'controltech' ? ['controltech'] : ['control_room'],
  }, job), userId)
  return findItemById(itemId, orgId)
}

/**
 * Fixed on the spot (Maintenance > Probe health): a technician on a round
 * fixed the unit there and then, with nothing from stores, so triage and
 * assessment have nothing to decide. The job is born completed, ticketed and
 * classified genuine, and waits for the Control Room's verification like any
 * other: the shortcut skips the questions, never the second pair of eyes.
 */
export async function spotFix(orgId: string, userId: string, dto: SpotFix, scope: Scope) {
  const ok = await canReceiveTriage(userId, orgId)
  if (!ok.ok) throw new ForbiddenError('Only a technician of this organisation can record an on-the-spot fix')
  const vehicleIds = [...new Set(dto.vehicleIds)]
  const vehicles = await prisma.vehicle.findMany({
    where: { id: { in: vehicleIds }, organisationId: orgId }, select: { id: true },
  })
  const stray = vehicleIds.find((id) => !vehicles.some((v) => v.id === id))
  if (stray) throw new NotFoundError(`Vehicle ${stray} is not in this organisation`)
  for (const v of vehicles) assertInScope(scope, v.id)

  const targetKind = dto.faultCategory === 'fuel_probe' ? 'probe' : 'unit'
  const open = await prisma.repairReportItem.findMany({
    where: {
      organisationId: orgId, vehicleId: { in: vehicleIds }, resolvedAt: null, targetKind,
      ...(targetKind === 'unit' ? { faultCategory: dto.faultCategory } : {}),
    },
    select: { vehicle: { select: { registrationPlate: true } } },
  })
  if (open.length > 0) {
    const plates = open.map((o) => o.vehicle.registrationPlate).join(', ')
    throw new ConflictError(`A repair is already open for ${plates}: complete that job in Workshop`)
  }

  let items: Job[]
  try {
    items = await prisma.$transaction(async (tx) => {
      const at = new Date()
      const byName = await nameOf(tx, userId)
      const tickets: string[] = []
      for (let i = 0; i < vehicles.length; i++) tickets.push(await nextTicketNo(tx))
      const report = await tx.repairReport.create({
        data: {
          organisationId: orgId, reportedById: userId, note: `Fixed on the spot: ${dto.suspectedFault}`,
          items: {
            create: vehicles.map((v, i) => ({
              organisationId: orgId, targetKind, vehicleId: v.id, outcome: 'flagged',
              faultCategory: dto.faultCategory, suspectedFault: dto.suspectedFault, problemNote: dto.suspectedFault,
              ...(dto.faultCategory === 'fuel_probe' ? { faultKind: 'fuel_probe_dead' } : {}),
              stage: 'completed', queue: queueFor(dto.faultCategory, undefined), path: 'physical', forwardedAt: at,
              ticketNo: tickets[i], ticketIssuedAt: at,
              assignedToId: userId, assignedById: userId, assignedAt: at, assignmentStatus: 'accepted',
              damageClass: 'genuine', damageClassifiedById: userId, damageClassifiedAt: at, warrantyVoid: false,
              completedAt: at, completedById: userId, testResult: 'pass', testNote: dto.testNote ?? null,
              fixNote: dto.fixNote, stageChangedAt: at,
              stageHistory: [{
                stage: 'completed', at: at.toISOString(), by: userId, ...(byName ? { byName } : {}),
                note: `Fixed on the spot, no spare from stores: ${dto.fixNote}`,
              }] satisfies StageEvent[],
            })),
          },
        },
        include: { items: { select: jobSelect } },
      })
      for (const job of report.items) {
        await workEntry(tx, job, userId, 'repair', dto.fixNote, dto.labourMinutes)
        await workEntry(tx, job, userId, 'test', `Test passed${dto.testNote ? `: ${dto.testNote}` : ''}`)
      }
      return report.items
    })
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') throw new ConflictError('A repair is already open for one of these units')
    throw err
  }

  for (const job of items) {
    await tell(refOf(job), {
      key: 'completed', severity: 'warning', headline: 'Fixed on the spot: verify it',
      text: `fixed on the spot, awaiting the Control Room: ${dto.fixNote}`,
      lines: [{ label: 'What was wrong', value: dto.suspectedFault }, { label: 'What was done', value: dto.fixNote }],
      audience: ['control_room', 'channel'],
    }, userId)
  }
  return Promise.all(items.map((i) => findItemById(i.id, orgId)))
}

/** The units a caller may flag: the Flag dialog's picker, within their scope. */
export async function flaggableUnits(orgId: string, scope: Scope) {
  return prisma.vehicle.findMany({
    where: { organisationId: orgId, isActive: true, ...(scope ? { id: { in: [...scope] } } : {}) },
    select: { id: true, registrationPlate: true, name: true },
    orderBy: { registrationPlate: 'asc' },
  })
}

// ── 2 · The ControlTech queue ───────────────────────────────────────────────

export async function queue(orgId: string) {
  const rows = await prisma.repairReportItem.findMany({
    where: { organisationId: orgId, resolvedAt: null, queue: 'controltech', stage: { in: ['forwarded', 'remote_fix'] } },
    include: {
      vehicle: { select: { id: true, registrationPlate: true, name: true } },
      assignedTo: { select: { id: true, fullName: true } },
    },
    orderBy: { forwardedAt: 'asc' },
  })
  return rows
}

/**
 * A technician's own jobs (operator, 2026-10-27): every job assigned to them
 * or given to them in the workshop, open or closed, wherever it has got to.
 * The ControlTech queue drops a job once it leaves ControlTech; this keeps
 * it, so a job sent on to the workshop, or signed off, is still theirs to
 * find. Not vehicle scoped: a closed job's unit is no longer flagged.
 */
export async function mine(orgId: string, userId: string) {
  const rows = await prisma.repairReportItem.findMany({
    where: { organisationId: orgId, OR: [{ assignedToId: userId }, { workshopTechnicianId: userId }] },
    include: {
      vehicle: { select: { id: true, registrationPlate: true, name: true } },
      assignedTo: { select: { id: true, fullName: true } },
      workshopTechnician: { select: { id: true, fullName: true } },
      bookings: {
        where: { status: { in: ['booked', 'arrived'] } },
        select: { id: true, bookingDate: true, status: true, workshop: { select: { name: true } } },
        take: 1,
      },
    },
    orderBy: { id: 'desc' },
    take: 300,
  })
  return withEffectiveStages(rows)
}

/** A ControlTech technician takes a job from the queue: a self-assignment, already accepted. */
export async function claim(orgId: string, itemId: string, userId: string) {
  const ok = await canReceiveTriage(userId, orgId)
  if (!ok.ok) throw new ForbiddenError('Only a technician of this organisation can claim a job')
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertStage(job, ['forwarded', 'pending'], 'claimed')
    if (job.assignedToId && job.assignedToId !== userId) throw new ConflictError('Someone else has already claimed this job')
    const at = new Date()
    const byName = await nameOf(tx, userId)
    const history = appendStage(appendStage(job.stageHistory, {
      kind: 'assignment', assignedToId: userId, ...(byName ? { assignedToName: byName } : {}),
      by: userId, ...(byName ? { byName } : {}), at: at.toISOString(), note: 'Claimed from the ControlTech queue',
    }), { kind: 'assignment_response', status: 'accepted', by: userId, ...(byName ? { byName } : {}), at: at.toISOString() })
    const { count } = await tx.repairReportItem.updateMany({
      where: { id: itemId, resolvedAt: null, stage: job.stage, OR: [{ assignedToId: null }, { assignedToId: userId }] },
      data: {
        assignedToId: userId, assignedById: userId, assignedAt: at, assignmentStatus: 'accepted',
        assignmentNote: 'Claimed from the ControlTech queue', stageHistory: history as Prisma.InputJsonValue,
      },
    })
    if (count === 0) throw new ConflictError('Someone else has just claimed this job')
    return { ...job, assignedToId: userId, byName }
  })
  await tell(refOf(job), {
    key: 'claimed', severity: 'info', headline: 'Repair claimed by ControlTech',
    text: `claimed by ${job.byName ?? 'a ControlTech technician'}`, audience: ['control_room'],
  }, userId)
  // A sensor job accepted: FactorySuite is told (event.probe.accepted) and
  // acknowledges receipt; it opens no job card until the technician decides
  // remote or physical (decidePath). Recorded after the claim commits; never
  // fails the claim (integration-events).
  if (await publishProbeAccepted(itemId)) requestPush()
  return findItemById(itemId, orgId)
}

/**
 * A ControlTech technician turns a job down (operator, 2026-11-21: "we need
 * to add a reject"), with the reason. It goes back to the Control Room as a
 * pending flag, off the ControlTech queue and out of the technicians' units;
 * the Control Room forwards it again, sends it to the workshop, or voids it.
 * Only a job not yet sent remote or physical, and not one another technician
 * has accepted.
 */
export async function reject(orgId: string, itemId: string, userId: string, reason: string) {
  const ok = await canReceiveTriage(userId, orgId)
  if (!ok.ok) throw new ForbiddenError('Only a technician of this organisation can reject a job')
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertStage(job, ['forwarded'], 'rejected')
    if (job.assignedToId && job.assignedToId !== userId) throw new ConflictError('Another technician has accepted this job')
    const byName = await nameOf(tx, userId)
    await move(tx, job, 'pending', userId, `Rejected by ControlTech: ${reason}`, {
      queue: null, forwardedAt: null,
      assignedToId: userId, assignedById: userId, assignedAt: new Date(),
      assignmentStatus: 'declined', assignmentNote: reason,
    })
    return { ...job, byName }
  })
  await tell(refOf(job, 'pending'), {
    key: 'rejected', severity: 'warning', headline: 'Repair rejected by ControlTech',
    text: `rejected by ${job.byName ?? 'a ControlTech technician'}: ${reason}`,
    lines: [{ label: 'Reason', value: reason }], audience: ['control_room'],
  }, userId)
  return findItemById(itemId, orgId)
}

/** Remote or physical: the claiming technician's call (telematics jobs). */
export async function decidePath(orgId: string, itemId: string, userId: string, dto: PathBody) {
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertStage(job, ['forwarded', 'pending', 'remote_fix'], 'sent that way')
    const to: Stage = dto.path === 'remote' ? 'remote_fix' : 'awaiting_assessment'
    const note = dto.path === 'remote'
      ? `Fixing remotely${dto.note ? `: ${dto.note}` : ''}`
      : `${job.stage === 'remote_fix' ? 'Remote fix not possible' : 'Physical inspection needed'}${dto.note ? `: ${dto.note}` : ''}`
    const ticket = await ticketFields(tx, job)
    await move(tx, job, to, userId, note, {
      path: dto.path, pathNote: dto.note ?? null, pathDecidedById: userId, pathDecidedAt: new Date(), ...ticket,
    })
    return { ...job, to, note, ticketNo: ticket.ticketNo ?? job.ticketNo, issued: !!ticket.ticketNo }
  })
  await tell(refOf(job, job.to), withTicket(job.to === 'remote_fix'
    ? { key: 'path-remote', severity: 'info', headline: 'Fixing remotely', text: job.note, audience: ['control_room'] }
    : {
      key: 'path-physical', severity: 'warning', headline: 'Physical inspection needed: assess the unit',
      text: `${job.note}. Book a physical inspection`, audience: ['control_room'],
    }, job), userId)
  // The technician's assessment: FactorySuite opens its job card on this event
  // (event.probe.assessed) and acknowledges with the card number.
  if (await publishProbeAssessed(itemId, { path: dto.path, note: dto.note, by: userId })) requestPush()
  return findItemById(itemId, orgId)
}

// ── 3 · Assessment ──────────────────────────────────────────────────────────

export async function assess(orgId: string, itemId: string, userId: string, dto: Assessment, scope: Scope) {
  const tech = dto.technician ? await resolveTechnician(orgId, dto.technician) : null
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertInScope(scope, job.vehicleId)
    if (job.stage === 'booked') throw new ConflictError('Cancel the workshop booking before reassessing this unit')
    assertStage(job, ['awaiting_assessment', 'towing', 'field_inspection'], 'assessed')
    const byName = await nameOf(tx, userId)
    await tx.repairAssessment.create({
      data: {
        organisationId: orgId, repairItemId: itemId, roadworthy: dto.roadworthy, intervention: dto.intervention,
        reason: dto.reason ?? null, interventionDetail: (dto.detail ?? undefined) as Prisma.InputJsonValue | undefined,
        assessedById: userId, assessedBy: byName,
      },
    })
    const to: Stage = dto.intervention === 'tow' ? 'towing'
      : dto.intervention === 'field_inspection' ? 'field_inspection' : 'awaiting_assessment'
    const note = dto.roadworthy ? 'Assessed roadworthy: book a workshop day'
      : `Not roadworthy (${dto.reason}); ${dto.intervention === 'tow' ? 'tow to the workshop' : 'inspect on site'}`
    // A field inspection is the visit itself, so it gets its ticket now (plan Q3a).
    const ticketNo = to === 'field_inspection' && !job.ticketNo ? await nextTicketNo(tx) : job.ticketNo
    await move(tx, { ...job, stage: job.stage }, to, userId, note, {
      path: 'physical',
      ...(ticketNo && ticketNo !== job.ticketNo ? { ticketNo, ticketIssuedAt: new Date() } : {}),
    })
    if (to === job.stage) {
      // Same stage (a reassessment that stays put): the trail still records it.
      const at = new Date()
      await tx.repairReportItem.update({
        where: { id: itemId },
        data: { stageHistory: appendStage(job.stageHistory, { stage: to, at: at.toISOString(), by: userId, ...(byName ? { byName } : {}), note }) },
      })
    }
    const changed = tech ? await setTechnician(tx, job, userId, tech) : false
    return { ...job, changed, to, note, ticketNo, intervention: dto.intervention, reason: dto.reason, issued: ticketNo !== job.ticketNo }
  })
  if (tech) await afterTechnician({ ...job, stage: job.to }, userId, tech, job.changed)
  const ref = refOf(job, job.to, job.ticketNo)
  await tell(ref, withTicket(job.intervention === 'workshop'
    ? { key: 'assessed', severity: 'info', headline: 'Assessed roadworthy', text: job.note, audience: ['control_room'] }
    : {
      key: 'assessed', severity: 'warning',
      headline: job.intervention === 'tow' ? 'Unit not roadworthy: tow arranged' : 'Unit not roadworthy: field inspection',
      text: job.note, lines: [{ label: 'Reason', value: job.reason ?? '' }],
      audience: ['control_room', 'controltech', 'channel'],
    }, job), userId)
  return findItemById(itemId, orgId)
}

// ── 3A · Workshops, availability and booking (the 3-a-day cap) ──────────────

/** The organisation's workshops; one "Auto Workshop" is created on first use (plan Q5a). */
export async function workshops(orgId: string) {
  const rows = await prisma.workshop.findMany({ where: { organisationId: orgId, isActive: true }, orderBy: { name: 'asc' } })
  if (rows.length > 0) return rows
  return [await prisma.workshop.create({ data: { organisationId: orgId, name: 'Auto Workshop' } })]
}

async function workshopIn(orgId: string, workshopId: string, tx: Tx = prisma) {
  const w = await tx.workshop.findFirst({ where: { id: workshopId, organisationId: orgId, isActive: true } })
  if (!w) throw new NotFoundError('Workshop not found')
  return w
}

export async function updateWorkshop(orgId: string, workshopId: string, dto: { name?: string | undefined; dailyCapacity?: number | undefined; location?: string | undefined }) {
  await workshopIn(orgId, workshopId)
  return prisma.workshop.update({
    where: { id: workshopId },
    data: {
      ...(dto.name ? { name: dto.name } : {}),
      ...(dto.dailyCapacity !== undefined ? { dailyCapacity: dto.dailyCapacity } : {}),
      ...(dto.location !== undefined ? { location: dto.location || null } : {}),
    },
  })
}

const LIVE_BOOKING = ['booked', 'arrived']

async function bookedOn(tx: Tx, workshopId: string, date: Date) {
  return tx.workshopBooking.count({ where: { workshopId, bookingDate: date, status: { in: LIVE_BOOKING } } })
}

/** Free slots per day from today, for the booking picker. */
export async function availability(orgId: string, workshopId: string, days: number) {
  const w = await workshopIn(orgId, workshopId)
  const from = utcToday()
  const to = addDays(from, days)
  const rows = await prisma.workshopBooking.groupBy({
    by: ['bookingDate'],
    where: { workshopId, status: { in: LIVE_BOOKING }, bookingDate: { gte: from, lt: to } },
    _count: { _all: true },
  })
  const count = new Map(rows.map((r) => [day(r.bookingDate), r._count._all]))
  return {
    workshop: w,
    days: Array.from({ length: days }, (_, i) => {
      const d = day(addDays(from, i))
      const booked = count.get(d) ?? 0
      return { date: d, capacity: w.dailyCapacity, booked, free: Math.max(0, w.dailyCapacity - booked) }
    }),
  }
}

/** One workshop day: the booked units, and units that arrived without a booking (tows). */
/** Did the trail record an arrival at the workshop on this UTC day? */
function arrivedOn(history: Prisma.JsonValue, date: Date): boolean {
  if (!Array.isArray(history)) return false
  const from = date.getTime()
  const to = addDays(date, 1).getTime()
  return history.some((e) => {
    const ev = e as { stage?: unknown; at?: unknown } | null
    if (ev?.stage !== 'in_workshop' || typeof ev.at !== 'string') return false
    const t = Date.parse(ev.at)
    return t >= from && t < to
  })
}

export async function workshopDay(orgId: string, workshopId: string, iso: string) {
  const w = await workshopIn(orgId, workshopId)
  const date = utcDay(iso)
  const itemInclude = {
    vehicle: { select: { id: true, registrationPlate: true, name: true } },
    workshopTechnician: { select: { id: true, fullName: true } },
    // The FactorySuite card, when there is one: its check-in and release are
    // when the unit arrived and left, and a check-in is the unit's booking.
    fsJobCards: { select: { cardNumber: true, checkedInAt: true, releasedAt: true }, orderBy: { checkedInAt: 'asc' as const } },
  } as const
  const [bookings, arrivals] = await Promise.all([
    prisma.workshopBooking.findMany({
      where: { workshopId, bookingDate: date, status: { not: 'cancelled' } },
      include: { repairItem: { include: itemInclude } },
      orderBy: { bookedAt: 'asc' },
    }),
    // An arrival is the in_workshop step on the trail. The ticket's date no
    // longer says it: a job is ticketed when its path is set, days earlier.
    // A FactorySuite check-in arrives this way too: its card is the booking
    // (operator, 21 Nov).
    prisma.repairReportItem.findMany({
      where: {
        organisationId: orgId, stageChangedAt: { gte: date },
        stageHistory: { array_contains: [{ stage: 'in_workshop' }] },
        bookings: { none: { status: { in: LIVE_BOOKING } } },
      },
      include: itemInclude,
    }).then((rows) => rows.filter((r) => arrivedOn(r.stageHistory, date))),
  ])
  const booked = bookings.filter((b) => LIVE_BOOKING.includes(b.status)).length
  return { workshop: w, date: iso, capacity: w.dailyCapacity, booked, bookings, unbookedArrivals: arrivals }
}

export async function book(orgId: string, itemId: string, userId: string, dto: Booking, scope: Scope) {
  const result = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertInScope(scope, job.vehicleId)
    assertStage(job, ['awaiting_assessment'], 'booked in')
    const last = await tx.repairAssessment.findFirst({ where: { repairItemId: itemId }, orderBy: { assessedAt: 'desc' } })
    if (!last) throw new ConflictError('Assess the unit before booking it: can it reach the workshop?')
    if (!last.roadworthy) throw new ConflictError('This unit was assessed as not roadworthy. Tow it or inspect it on site')
    const w = await workshopIn(orgId, dto.workshopId, tx)

    // Two bookings for the last slot of a day must not both succeed: the lock
    // serialises every booking for this workshop and day.
    const key = `${w.id}:${day(dto.date)}`
    await tx.$queryRaw`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext(${key}))`
    const taken = await bookedOn(tx, w.id, dto.date)
    if (taken >= w.dailyCapacity) {
      let next: string | null = null
      for (let i = 1; i <= 60 && !next; i++) {
        const d = addDays(dto.date, i)
        if (await bookedOn(tx, w.id, d) < w.dailyCapacity) next = day(d)
      }
      throw new ConflictError(`${w.name} is full on ${day(dto.date)} (${w.dailyCapacity} vehicles a day)${next ? `. The next free day is ${next}` : ''}`)
    }
    const byName = await nameOf(tx, userId)
    await tx.workshopBooking.create({
      data: {
        organisationId: orgId, workshopId: w.id, repairItemId: itemId, bookingDate: dto.date,
        bookedById: userId, bookedBy: byName,
      },
    })
    const note = `Booked into ${w.name} on ${day(dto.date)} (${taken + 1} of ${w.dailyCapacity})`
    await move(tx, job, 'booked', userId, note)
    return { job, note }
  })
  await tell(refOf(result.job, 'booked'), {
    key: 'booked', severity: 'info', headline: 'Workshop booked', text: result.note,
    audience: ['control_room', 'assignee'],
  }, userId)
  return findItemById(itemId, orgId)
}

export async function cancelBooking(orgId: string, itemId: string, userId: string, reason: string, scope: Scope) {
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertInScope(scope, job.vehicleId)
    assertStage(job, ['booked'], 'unbooked')
    const { count } = await tx.workshopBooking.updateMany({
      where: { repairItemId: itemId, status: 'booked' },
      data: { status: 'cancelled', cancelReason: reason, cancelledAt: new Date() },
    })
    if (count === 0) throw new ConflictError('This job has no live booking')
    await move(tx, job, 'awaiting_assessment', userId, `Booking cancelled: ${reason}`)
    return job
  })
  await tell(refOf(job, 'awaiting_assessment'), {
    key: 'booking-cancelled', severity: 'info', headline: 'Workshop booking cancelled', text: `booking cancelled: ${reason}`,
    audience: ['control_room'],
  }, userId)
  return findItemById(itemId, orgId)
}

// ── 4 · Arrival, ticket, workshop technician ────────────────────────────────

/** The unit is at the workshop: issue the ticket number. Idempotent. */
export async function arrive(orgId: string, itemId: string, userId: string, scope: Scope) {
  const result = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertInScope(scope, job.vehicleId)
    if (job.stage === 'in_workshop') return { job, ticketNo: job.ticketNo, already: true }
    assertStage(job, ['booked', 'towing'], 'checked in')
    const ticketNo = job.ticketNo ?? await nextTicketNo(tx)
    await tx.workshopBooking.updateMany({
      where: { repairItemId: itemId, status: 'booked' }, data: { status: 'arrived', arrivedAt: new Date() },
    })
    await move(tx, job, 'in_workshop', userId, `Arrived at the workshop; ticket ${ticketNo}`, {
      ticketNo, ...(job.ticketNo ? {} : { ticketIssuedAt: new Date() }),
    })
    return { job: { ...job, ticketNo }, ticketNo, already: false, issued: !job.ticketNo }
  })
  if (!result.already) {
    await tell(refOf(result.job, 'in_workshop', result.ticketNo), withTicket({
      key: 'arrived', severity: 'info', headline: 'Unit arrived at the workshop',
      text: `arrived; repair ticket ${result.ticketNo}`, audience: ['control_room', 'assignee', 'channel'],
    }, { ticketNo: result.ticketNo, issued: result.issued }), userId)
  }
  return findItemById(itemId, orgId)
}

export async function workshopAssign(orgId: string, itemId: string, userId: string, dto: WorkshopAssign) {
  const tech = await resolveTechnician(orgId, dto)
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    const changed = await setTechnician(tx, job, userId, tech)
    return { job, changed }
  })
  await afterTechnician(job.job, userId, tech, job.changed)
  return findItemById(itemId, orgId)
}

/** A technician pick, checked and named: who the job goes to. */
interface ResolvedTechnician {
  technicianId: string | null
  name:         string | null
  email:        string | null
  fsId:         string | null
}

/**
 * Check a pick against this organisation before anything is written. A
 * FactorySuite technician must be on the register for this organisation's
 * factories; when they also hold an account here (same email), the job is
 * given to that account too, so it reaches My jobs and the notifications.
 */
export async function resolveTechnician(orgId: string, pick: TechnicianPick): Promise<ResolvedTechnician> {
  if (pick.factorySuiteId) {
    const t = await factorySuiteTechnician(orgId, pick.factorySuiteId)
    if (!t) throw new UnprocessableError('That technician is not on FactorySuite\'s register for this organisation')
    const holder = t.userId && (await canReceiveTriage(t.userId, orgId)).ok ? t.userId : null
    return { technicianId: holder, name: t.name, email: t.email, fsId: t.id }
  }
  if (pick.technicianId) {
    const ok = await canReceiveTriage(pick.technicianId, orgId)
    if (!ok.ok) throw new UnprocessableError('That person is not a technician of this organisation. Type their name instead')
    const u = await prisma.user.findUnique({ where: { id: pick.technicianId }, select: { fullName: true, email: true } })
    return { technicianId: pick.technicianId, name: u?.fullName ?? null, email: u?.email ?? null, fsId: null }
  }
  return { technicianId: null, name: pick.name?.trim() || null, email: null, fsId: null }
}

/** Write the pick. True when it names someone new (another email), so they are mailed once, not on every re-save. */
async function setTechnician(tx: Tx, job: Job, userId: string, t: ResolvedTechnician): Promise<boolean> {
  const prior = await tx.repairReportItem.findUnique({ where: { id: job.id }, select: { workshopTechnicianEmail: true } })
  await tx.repairReportItem.update({
    where: { id: job.id },
    data: {
      workshopTechnicianId: t.technicianId, workshopTechnicianName: t.name,
      workshopTechnicianEmail: t.email, workshopTechnicianFsId: t.fsId,
    },
  })
  await workEntry(tx, job, userId, 'note', `Workshop technician: ${t.name ?? 'unnamed'}${t.fsId ? ' (FactorySuite)' : ''}`)
  return (t.email ?? '').trim().toLowerCase() !== (prior?.workshopTechnicianEmail ?? '').trim().toLowerCase()
}

/** After the write: tell the account holder, tell FactorySuite who its card goes to, and email the technician. */
async function afterTechnician(job: Job, userId: string, t: ResolvedTechnician, changed: boolean) {
  if (t.technicianId) {
    await tell(refOf({ ...job, workshopTechnicianId: t.technicianId }), {
      key: `ws-assign-${t.technicianId}`, severity: 'info', headline: 'Workshop repair assigned to you',
      text: `workshop technician: ${t.name}`, audience: ['assignee'],
    }, userId)
  }
  if (await publishTechnicianAssigned(job.id, { by: userId })) requestPush()
  if (changed) {
    const ref = refOf(job)
    const out = await mailAssignedTechnician({
      orgId: job.organisationId, assignedById: userId,
      plate: ref.plate, ticketNo: ref.ticketNo ?? null, label: ref.label, stage: ref.stage,
      technician: { name: t.name, email: t.email, accountId: t.technicianId },
    })
    logger.info({ itemId: job.id, out }, 'technician assigned: email')
  }
}

// ── 4 / 4.2 · Damage, security investigation, warranty void ─────────────────

export async function classifyDamage(orgId: string, itemId: string, userId: string, dto: Damage) {
  const result = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertStage(job, WORKING, 'classified')
    const at = new Date()
    const malicious = dto.damageClass === 'suspected_malicious'
    const data: Prisma.RepairReportItemUncheckedUpdateManyInput = {
      damageClass: dto.damageClass, damageNote: dto.note ?? null,
      damageClassifiedById: userId, damageClassifiedAt: at,
      ...(dto.diagnosis ? { diagnosis: dto.diagnosis } : {}),
      // Genuine damage voids nothing. The CHECK holds the same rule.
      ...(!malicious ? { warrantyVoid: false } : {}),
    }
    const to: Stage = job.stage === 'in_workshop' || job.stage === 'field_inspection' ? 'fixing' : job.stage as Stage
    const note = malicious ? `Suspected malicious damage: ${dto.note}` : 'Genuine damage; repair under way'
    await move(tx, job, to, userId, note, data)
    if (dto.diagnosis) await workEntry(tx, job, userId, 'diagnosis', dto.diagnosis)

    // The investigation is opened beside the repair and never gates it.
    let opened = false
    const existing = await tx.securityInvestigation.findUnique({ where: { repairItemId: itemId } })
    const byName = await nameOf(tx, userId)
    const entry = (status: string, n: string) => ({ status, at: at.toISOString(), by: userId, ...(byName ? { byName } : {}), note: n })
    if (malicious && !existing) {
      await tx.securityInvestigation.create({
        data: {
          organisationId: orgId, repairItemId: itemId, vehicleId: job.vehicleId, openedById: userId,
          history: [entry('open', `Opened from repair: ${dto.note}`)] as Prisma.InputJsonValue,
        },
      })
      opened = true
    } else if (!malicious && existing && !existing.closedAt) {
      await tx.securityInvestigation.update({
        where: { id: existing.id },
        data: {
          status: 'closed_unfounded', closedAt: at, closedById: userId,
          history: appendHistory(existing.history, entry('closed_unfounded', 'The workshop reclassified the damage as genuine')),
        },
      })
    }
    return { job, to, malicious, opened, note: dto.note }
  })
  if (result.malicious) {
    await tell(refOf(result.job, result.to), {
      key: 'malicious', severity: 'critical', headline: 'Suspected malicious damage',
      text: `suspected malicious damage: ${result.note}. Head of Security notified; the repair continues`,
      lines: [{ label: 'Damage', value: result.note ?? '' }, { label: 'Investigation', value: result.opened ? 'Opened' : 'Already open' }],
      audience: ['control_room', 'head_of_security'],
    }, userId)
  }
  return findItemById(itemId, orgId)
}

function appendHistory(history: unknown, entry: Record<string, unknown>): Prisma.InputJsonValue {
  const prior = Array.isArray(history) ? history : []
  return [...prior, entry].slice(-200) as Prisma.InputJsonValue
}

export async function voidWarranty(orgId: string, itemId: string, userId: string, dto: WarrantyVoid) {
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    if (job.damageClass !== 'suspected_malicious') {
      throw new ConflictError('A warranty is voided only for suspected malicious damage. Classify the damage first')
    }
    const list = checklistFor(job.faultCategory, job.faultCategories)
    const stray = dto.components.find((c) => list.length > 0 && !list.includes(c))
    if (stray) throw new UnprocessableError(`${stray} is not on this job's checklist`)
    await tx.repairReportItem.update({
      where: { id: itemId },
      data: {
        warrantyVoid: true, warrantyVoidNote: dto.note, warrantyVoidComponents: dto.components,
        warrantyVoidedById: userId, warrantyVoidedAt: new Date(),
      },
    })
    const what = dto.components.length ? dto.components.join(', ') : 'the whole unit'
    await workEntry(tx, job, userId, 'note', `Warranty marked void (${what}): ${dto.note}`)
    return { ...job, what }
  })
  await tell(refOf(job), {
    key: 'warranty-void', severity: 'warning', headline: 'Warranty marked void',
    text: `warranty void (${job.what}): ${dto.note}`, lines: [{ label: 'Components', value: job.what }],
    audience: ['control_room', 'head_of_security'],
  }, userId)
  return findItemById(itemId, orgId)
}

/** Security clears a void (plan Q6a: only Security, security_case:update). */
export async function clearWarranty(orgId: string, itemId: string, userId: string, note: string) {
  await prisma.$transaction(async (tx) => {
    const job = await tx.repairReportItem.findFirst({ where: { id: itemId, organisationId: orgId }, select: jobSelect })
    if (!job) throw new NotFoundError('Repair job not found')
    await tx.repairReportItem.update({ where: { id: itemId }, data: { warrantyVoid: false } })
    await workEntry(tx, job, userId, 'note', `Warranty void cleared by Security: ${note}`)
  })
  return findItemById(itemId, orgId)
}

// ── 6 · Work log, completion, verification ──────────────────────────────────

/**
 * Which work log entries a stage opens (operator, 2026-10-27). Diagnosis is
 * the technician's at triage and in the workshop; repair and test are the
 * technician's while the repair is under way; verification is the Control
 * Room's once the job is completed. A stage not named opens none.
 */
export const WORK_KINDS_AT: Partial<Record<Stage, WorkEntry['kind'][]>> = {
  forwarded: ['diagnosis', 'note'], in_workshop: ['diagnosis', 'note'], field_inspection: ['diagnosis', 'note'],
  remote_fix: ['repair', 'test', 'note'], fixing: ['repair', 'test', 'note'], spare_outsourced: ['repair', 'note'],
  completed: ['verification'],
}
const WORK_KIND_LABEL: Record<WorkEntry['kind'], string> = {
  diagnosis: 'Diagnosis', repair: 'Repair', test: 'Test', note: 'Note', verification: 'Verification',
}

/**
 * Log work on a job, and let the work move the job on (operator,
 * 2026-10-27): the entry that finishes a stage runs that stage's step, so
 * its rules, ticket and notices are the step's own.
 *
 *   - a diagnosis in the workshop, with the damage class, starts the repair
 *     (classifyDamage), Workshop → Repair;
 *   - a passed test completes the job with the logged repair as its account
 *     (complete), Repair → Verification; a failed one is logged and the work
 *     goes on;
 *   - a verification verifies or rejects (verify).
 *
 * Other entries are logged where they stand. The route has checked the
 * permission the kind needs (repair:verify for verification, repair:resolve
 * otherwise); this checks the stage, and that a technician's entry comes
 * from the job's own technician, not anyone who may work any job.
 */
export async function addWork(orgId: string, itemId: string, userId: string, dto: WorkEntry, scope: Scope = null) {
  const job = await prisma.repairReportItem.findFirst({ where: { id: itemId, organisationId: orgId }, select: jobSelect })
  if (!job) throw new NotFoundError('Repair job not found')
  if (job.resolvedAt) throw new ConflictError('This job is closed')
  if (!WORK_KINDS_AT[job.stage as Stage]?.includes(dto.kind)) {
    throw new ConflictError(`A ${WORK_KIND_LABEL[dto.kind].toLowerCase()} entry cannot be logged while the job is ${STAGE_LABEL[job.stage] ?? job.stage}`)
  }
  const technician = job.workshopTechnicianId === userId || (job.assignedToId === userId && job.assignmentStatus === 'accepted')
  if (dto.kind !== 'verification' && !technician) {
    throw new ForbiddenError("Only the job's technician logs work at this stage")
  }
  // One entry of each kind while the job stands at a stage: a second is an
  // edit of the first, or follows its deletion.
  const logged = await prisma.repairWorkEntry.findFirst({
    where: { repairItemId: itemId, kind: dto.kind, ...(job.stageChangedAt ? { at: { gte: job.stageChangedAt } } : {}) },
    select: { id: true },
  })
  if (logged) throw new ConflictError(`A ${WORK_KIND_LABEL[dto.kind].toLowerCase()} entry is already logged at this stage: edit it, or delete it to log another`)

  if (dto.kind === 'diagnosis' && (job.stage === 'in_workshop' || job.stage === 'field_inspection')) {
    if (!dto.damageClass) throw new UnprocessableError('Say whether the damage is genuine or suspected malicious')
    return classifyDamage(orgId, itemId, userId, { damageClass: dto.damageClass, note: dto.damageNote, diagnosis: dto.text })
  }
  if (dto.kind === 'test') {
    // The account of the repair is what was logged as repair, oldest first.
    const repairs = await prisma.repairWorkEntry.findMany({
      where: { repairItemId: itemId, kind: 'repair' }, orderBy: { at: 'asc' }, select: { text: true },
    })
    if (dto.testResult === 'pass' && repairs.length === 0) throw new UnprocessableError('Log the repair before the test that passes it')
    return complete(orgId, itemId, userId, {
      testResult: dto.testResult!, testNote: dto.text,
      fixNote: repairs.map((r) => r.text).join('\n').slice(0, 2000) || dto.text.slice(0, 2000),
      ...(dto.recommendation ? { recommendation: dto.recommendation } : {}),
    })
  }
  if (dto.kind === 'verification') {
    const out = await verify(orgId, itemId, userId, { decision: dto.verdict!, note: dto.text }, scope)
    await prisma.$transaction((tx) => workEntry(tx, job, userId, 'verification', `${dto.verdict === 'accept' ? 'Verified' : 'Rejected'}: ${dto.text}`))
    return out
  }
  return prisma.$transaction(async (tx) => workEntry(tx, await openJob(tx, itemId, orgId), userId, dto.kind, dto.text, dto.labourMinutes))
}

/** An entry its author may change: on an open job, and logged by them. */
async function ownEntry(orgId: string, itemId: string, entryId: string, userId: string) {
  const job = await prisma.repairReportItem.findFirst({ where: { id: itemId, organisationId: orgId }, select: jobSelect })
  if (!job) throw new NotFoundError('Repair job not found')
  if (job.resolvedAt) throw new ConflictError('This job is closed')
  const entry = await prisma.repairWorkEntry.findFirst({ where: { id: entryId, repairItemId: itemId, organisationId: orgId } })
  if (!entry) throw new NotFoundError('Work log entry not found')
  if (entry.byId !== userId) throw new ForbiddenError('Only the person who logged an entry changes it')
  return { job, entry }
}

const kindName = (kind: string) => WORK_KIND_LABEL[kind as WorkEntry['kind']]?.toLowerCase() ?? kind

/** Note an edit or deletion on the trail; the stage stays where it is. */
async function trailNote(tx: Tx, job: Job, userId: string, note: string) {
  const byName = await nameOf(tx, userId)
  await tx.repairReportItem.update({
    where: { id: job.id },
    data: {
      stageHistory: appendStage(job.stageHistory, {
        kind: 'work_log', by: userId, ...(byName ? { byName } : {}), at: new Date().toISOString(), note,
      }) as Prisma.InputJsonValue,
    },
  })
}

/**
 * Edit a work log entry, from this stage or an earlier one (operator,
 * 2026-10-27). The job does not move: it stays at the stage it stands at.
 * Where the job carries the entry's words (the diagnosis; the repair in the
 * account of the fix), they change with it.
 */
export async function editWork(orgId: string, itemId: string, entryId: string, userId: string, dto: WorkEdit) {
  const { job, entry } = await ownEntry(orgId, itemId, entryId, userId)
  return prisma.$transaction(async (tx) => {
    const updated = await tx.repairWorkEntry.update({
      where: { id: entryId },
      data: { text: dto.text, ...(dto.labourMinutes !== undefined ? { labourMinutes: dto.labourMinutes } : {}) },
    })
    const mirror: Prisma.RepairReportItemUncheckedUpdateInput = {}
    if (entry.kind === 'diagnosis' && job.diagnosis === entry.text) mirror.diagnosis = dto.text
    if (entry.kind === 'repair' && job.fixNote?.includes(entry.text)) mirror.fixNote = job.fixNote.replace(entry.text, dto.text).slice(0, 2000)
    if (Object.keys(mirror).length) await tx.repairReportItem.update({ where: { id: itemId }, data: mirror })
    await trailNote(tx, job, userId, `Edited the ${kindName(entry.kind)} entry`)
    return updated
  })
}

/**
 * Delete a work log entry logged at the stage the job stands at, which
 * opens that kind to be logged again. An earlier stage's entry is the
 * record of what moved the job on: it can be edited, not deleted.
 */
export async function deleteWork(orgId: string, itemId: string, entryId: string, userId: string) {
  const { job, entry } = await ownEntry(orgId, itemId, entryId, userId)
  const open = WORK_KINDS_AT[job.stage as Stage] ?? []
  if (!open.includes(entry.kind as WorkEntry['kind']) || (job.stageChangedAt && entry.at < job.stageChangedAt)) {
    throw new ConflictError('This entry belongs to an earlier stage: edit it instead')
  }
  await prisma.$transaction(async (tx) => {
    await tx.repairWorkEntry.delete({ where: { id: entryId } })
    await trailNote(tx, job, userId, `Deleted the ${kindName(entry.kind)} entry: ${entry.text.slice(0, 200)}`)
  })
  return { deleted: entryId }
}

export async function complete(orgId: string, itemId: string, userId: string, dto: Complete) {
  const pre = await prisma.repairReportItem.findFirst({ where: { id: itemId, organisationId: orgId }, select: jobSelect })
  if (!pre) throw new NotFoundError('Repair job not found')
  if (pre.resolvedAt) throw new ConflictError('This job is closed')
  if (pre.stage === 'spare_outsourced') throw new ConflictError('This job is still waiting on spare parts')
  assertStage(pre, COMPLETABLE, 'completed')
  // A workshop or field job is classified before it is closed (rule 4); a remote fix has nothing to classify.
  if (pre.stage !== 'remote_fix' && pre.ticketNo && !pre.damageClass) throw new UnprocessableError('Classify the damage (genuine or suspected malicious) before completing')
  await assertNoOutstandingParts(itemId, orgId)

  const result = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    if (dto.testResult === 'fail') {
      await workEntry(tx, job, userId, 'test', `Test failed${dto.testNote ? `: ${dto.testNote}` : ''}`)
      return { job, failed: true }
    }
    await workEntry(tx, job, userId, 'test', `Test passed${dto.testNote ? `: ${dto.testNote}` : ''}`)
    await move(tx, job, 'completed', userId, `Completed and tested: ${dto.fixNote}`, {
      completedAt: new Date(), completedById: userId, testResult: 'pass', testNote: dto.testNote ?? null,
      fixNote: dto.fixNote, ...(dto.recommendation ? { recommendation: dto.recommendation } : {}),
    })
    return { job, failed: false }
  })
  if (!result.failed) {
    // Completed and tested: to the operator, supervisor and both security
    // heads, in their feed and by push, not to everyone (operator, 2026-10-27).
    await tell(refOf(result.job, 'completed'), {
      key: 'completed', severity: 'warning', headline: 'Repair completed: verify it',
      text: `completed and tested, awaiting the Control Room: ${dto.fixNote}`,
      lines: [{ label: 'What was done', value: dto.fixNote }],
      audience: ['channel'], source: 'repair_ticket', push: COMPLETED_PUSH,
    }, userId)
  }
  const item = await findItemById(itemId, orgId)
  return { item, testFailed: result.failed }
}

export async function verify(orgId: string, itemId: string, userId: string, dto: Verify, scope: Scope) {
  const result = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    assertInScope(scope, job.vehicleId)
    assertStage(job, ['completed'], 'verified')
    if (job.completedById === userId) throw new ForbiddenError('A repair is verified by someone other than the person who completed it')
    const at = new Date()
    // FactorySuite's done, confirmed by the technician who accepted the job (factorysuite-done).
    const who = assigneeMayVerify(job, userId) ? 'the technician who accepted the job' : 'the Control Room'
    if (dto.decision === 'accept') {
      await move(tx, job, 'fixed', userId, `Verified by ${who}${dto.note ? `: ${dto.note}` : ''}`, {
        verifiedAt: at, verifiedById: userId, verifyNote: dto.note ?? null,
        resolvedAt: at, resolvedById: job.completedById ?? userId,
      })
    } else {
      await move(tx, job, 'fixing', userId, `Verification rejected: ${dto.note}`, {
        verifyNote: dto.note ?? null, completedAt: null, completedById: null, testResult: null,
      })
    }
    return { ...job, who }
  })
  // The existing sign-off chain: Fuel Audit cases close, "Probe reported" lifts.
  if (dto.decision === 'accept') await repairSignedOff(orgId, itemId)
  // FactorySuite hears the verdict on a ticket it was told about (event.probe.verified).
  if (await publishProbeVerified(itemId, { passed: dto.decision === 'accept', note: dto.note, by: userId })) requestPush()
  // The Control Room's answer goes to the technicians who did the work: their
  // feed and a push to each of them (operator, 2026-10-27).
  const technicians = [result.completedById, result.assignedToId, result.workshopTechnicianId]
  await tell(refOf(result, dto.decision === 'accept' ? 'fixed' : 'fixing'), dto.decision === 'accept'
    ? {
      key: 'verified', severity: 'info', headline: 'Repair verified: unit available',
      text: `verified by ${result.who}; the unit is fixed and available`, audience: ['channel'],
      source: 'repair_verified', pushUsers: technicians,
    }
    : {
      key: 'verify-rejected', severity: 'warning', headline: 'Repair verification rejected',
      text: `verification rejected: ${dto.note}`, lines: [{ label: 'Reason', value: dto.note ?? '' }],
      audience: ['control_room', 'assignee'], pushUsers: technicians,
    }, userId)
  return findItemById(itemId, orgId)
}

export async function voidJob(orgId: string, itemId: string, userId: string, dto: VoidBody) {
  const job = await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    if (dto.precededById) {
      const other = await tx.repairReportItem.findFirst({ where: { id: dto.precededById, organisationId: orgId }, select: { id: true } })
      if (!other || other.id === itemId) throw new UnprocessableError('The job this duplicates was not found')
    }
    await tx.workshopBooking.updateMany({
      where: { repairItemId: itemId, status: 'booked' },
      data: { status: 'cancelled', cancelReason: `Job void: ${dto.reason}`, cancelledAt: new Date() },
    })
    await move(tx, job, 'void', userId, `Void: ${dto.reason}`, {
      voidReason: dto.reason, resolvedAt: new Date(), resolvedById: userId,
      ...(dto.precededById ? { precededById: dto.precededById } : {}),
    })
    return job
  })
  await tell(refOf(job, 'void'), {
    key: 'void', severity: 'info', headline: 'Repair job void', text: `void: ${dto.reason}`, audience: ['control_room'],
  }, userId)
  return findItemById(itemId, orgId)
}

// ── Moving a job by hand ────────────────────────────────────────────────────

/** The six phases of the ladder, and the stage each one is entered at. */
const PHASE_LABEL: Record<MovePhase['phase'], string> = {
  flag: 'Flagged', triage: 'Triage', assess: 'Assessment', workshop: 'Workshop', repair: 'Repair', verify: 'Verification',
}
const PHASE_OF: Record<string, MovePhase['phase']> = {
  pending: 'flag', forwarded: 'triage', awaiting_assessment: 'assess', booked: 'workshop', towing: 'workshop',
  in_workshop: 'workshop', remote_fix: 'repair', field_inspection: 'repair', spare_outsourced: 'repair', fixing: 'repair',
  completed: 'verify',
}
const PHASE_ORDER = ['flag', 'triage', 'assess', 'workshop', 'repair', 'verify'] as const

/**
 * Move an open job to another phase by hand, back or forward: the fix for a
 * wrong click, or a step done outside the app (operator, 2026-10-27). The job
 * lands on the phase's entry stage and the trail says who moved it, from
 * where and why. Data the move would leave false is tidied: leaving
 * Verification clears the completion; moving before the Workshop cancels a
 * live booking; reaching the Workshop, Repair or Verification keeps or issues
 * the ticket. No notification: the move corrects the record, it is not news.
 */
export async function movePhase(orgId: string, itemId: string, userId: string, dto: MovePhase) {
  await prisma.$transaction(async (tx) => {
    const job = await openJob(tx, itemId, orgId)
    const from = PHASE_OF[job.stage]
    if (!from) throw new ConflictError(`A job that is ${STAGE_LABEL[job.stage] ?? job.stage} cannot be moved`)
    if (from === dto.phase) throw new ConflictError(`This job is already in ${PHASE_LABEL[dto.phase]}`)
    if (dto.phase === 'triage' && job.queue !== 'controltech') {
      throw new ConflictError('A mechanical fault has no triage: it goes straight to the workshop')
    }
    const to: Stage = ({
      flag: 'pending', triage: 'forwarded', assess: 'awaiting_assessment', workshop: 'in_workshop',
      repair: job.path === 'remote' ? 'remote_fix' : 'fixing', verify: 'completed',
    } as const)[dto.phase]
    const at = new Date()
    if (PHASE_ORDER.indexOf(dto.phase) < PHASE_ORDER.indexOf('workshop')) {
      await tx.workshopBooking.updateMany({ where: { repairItemId: itemId, status: 'booked' }, data: { status: 'cancelled' } })
    }
    // Past triage every job carries a ticket, remote or physical: a hand move
    // must not open a way round that ("No ticket yet" while fixing).
    const ticketed = dto.phase === 'workshop' || dto.phase === 'repair' || dto.phase === 'verify'
    const physical = dto.phase === 'workshop' || (dto.phase === 'repair' && job.path !== 'remote')
    await move(tx, job, to, userId,
      `Moved by hand from ${PHASE_LABEL[from]} to ${PHASE_LABEL[dto.phase]}${dto.note ? `: ${dto.note}` : ''}`, {
        ...(job.stage === 'completed' ? { completedAt: null, completedById: null, testResult: null } : {}),
        ...(to === 'completed' ? { completedAt: at, completedById: null } : {}),
        ...(physical ? { path: 'physical' } : {}),
        ...(ticketed ? await ticketFields(tx, job, at) : {}),
      })
  })
  return findItemById(itemId, orgId)
}

// ── 7 · The ticket, and the unit's service state ────────────────────────────

export async function ticket(orgId: string, itemId: string) {
  const item = await prisma.repairReportItem.findFirst({
    where: { id: itemId, organisationId: orgId },
    include: {
      vehicle: { select: { id: true, registrationPlate: true, name: true } },
      assignedTo: { select: { id: true, fullName: true } },
      workshopTechnician: { select: { id: true, fullName: true } },
      resolvedBy: { select: { id: true, fullName: true } },
      assessments: { orderBy: { assessedAt: 'asc' } },
      bookings: { include: { workshop: { select: { id: true, name: true } } }, orderBy: { bookedAt: 'asc' } },
      spareParts: { orderBy: { orderedAt: 'asc' } },
      inspections: { orderBy: { inspectedAt: 'asc' } },
      workEntries: { orderBy: { at: 'asc' } },
      securityInvestigation: { select: { id: true, status: true, openedAt: true, closedAt: true } },
      // The FactorySuite card(s) behind the job: meter and fuel in/out, the
      // workshop's own times and diagnosis (docs/factorysuite-workshop-integration.md).
      fsJobCards: { omit: { raw: true }, orderBy: { checkedInAt: 'asc' } },
      report: { select: { id: true, reportedAt: true, source: true, reportedBy: { select: { fullName: true } } } },
    },
  })
  if (!item) throw new NotFoundError('Repair job not found')
  const people = await prisma.user.findMany({
    where: { id: { in: [item.completedById, item.verifiedById, item.pathDecidedById, item.damageClassifiedById].filter((x): x is string => !!x) } },
    select: { id: true, fullName: true },
  })
  const nameFor = (id: string | null) => people.find((p) => p.id === id)?.fullName ?? null
  return {
    ...item,
    checklist: checklistFor(item.faultCategory, item.faultCategories),
    completedByName: nameFor(item.completedById),
    verifiedByName: nameFor(item.verifiedById),
    pathDecidedByName: nameFor(item.pathDecidedById),
    damageClassifiedByName: nameFor(item.damageClassifiedById),
  }
}

export type ServiceState = 'in_workshop' | 'awaiting_repair' | 'awaiting_verification'
const RANK: Record<ServiceState, number> = { awaiting_repair: 1, in_workshop: 2, awaiting_verification: 3 }

function stateOf(stage: string): ServiceState {
  if (stage === 'completed') return 'awaiting_verification'
  if ((WORKING as string[]).includes(stage)) return 'in_workshop'
  return 'awaiting_repair'
}

/** Per unit with an open job: the most advanced state (plan §3.7). Derived, never written to vehicles.status. */
export async function serviceStates(orgId: string, scope: Scope) {
  const rows = await prisma.repairReportItem.findMany({
    where: { organisationId: orgId, resolvedAt: null, ...(scope ? { vehicleId: { in: [...scope] } } : {}) },
    select: { id: true, vehicleId: true, stage: true, ticketNo: true, faultCategory: true, faultKind: true },
  })
  const out = new Map<string, { vehicleId: string; state: ServiceState; itemId: string; stage: string; ticketNo: string | null; label: string; jobs: number }>()
  for (const r of rows) {
    const state = stateOf(r.stage)
    const prev = out.get(r.vehicleId)
    const jobs = (prev?.jobs ?? 0) + 1
    if (!prev || RANK[state] > RANK[prev.state]) {
      out.set(r.vehicleId, { vehicleId: r.vehicleId, state, itemId: r.id, stage: r.stage, ticketNo: r.ticketNo, label: labelOf(r), jobs })
    } else prev.jobs = jobs
  }
  return [...out.values()]
}

// ── 4.2 · Security investigations (Head of Security) ────────────────────────

export async function investigations(orgId: string, status?: 'open' | 'closed' | 'all') {
  return prisma.securityInvestigation.findMany({
    where: {
      organisationId: orgId,
      ...(status === 'open' ? { closedAt: null } : status === 'closed' ? { closedAt: { not: null } } : {}),
    },
    include: {
      vehicle: { select: { id: true, registrationPlate: true, name: true } },
      assignedTo: { select: { id: true, fullName: true } },
      repairItem: {
        select: {
          id: true, ticketNo: true, stage: true, faultCategory: true, faultKind: true, suspectedFault: true,
          damageNote: true, damageClassifiedAt: true, diagnosis: true,
          warrantyVoid: true, warrantyVoidNote: true, warrantyVoidComponents: true,
          workshopTechnicianName: true,
        },
      },
    },
    orderBy: { openedAt: 'desc' },
  })
}

export async function updateInvestigation(orgId: string, id: string, userId: string, dto: InvestigationUpdate) {
  const inv = await prisma.securityInvestigation.findFirst({ where: { id, organisationId: orgId } })
  if (!inv) throw new NotFoundError('Investigation not found')
  if (dto.assignedToId) {
    // security_case:hold (the Head of Security role by name until 2026-11-14).
    if (!(await userHolds(dto.assignedToId, orgId, SECURITY_RIGHT))) {
      throw new UnprocessableError('An investigation is held by somebody allowed to hold security investigations here')
    }
  }
  const at = new Date()
  const byName = await nameOf(prisma, userId)
  const closing = dto.status === 'closed_confirmed' || dto.status === 'closed_unfounded'
  const status = dto.status ?? inv.status
  const note = [dto.note, dto.findings && dto.findings !== inv.findings ? 'Findings updated' : null].filter(Boolean).join('. ')
  return prisma.securityInvestigation.update({
    where: { id },
    data: {
      ...(dto.status ? { status: dto.status } : {}),
      ...(dto.findings !== undefined ? { findings: dto.findings } : {}),
      ...(dto.assignedToId !== undefined ? { assignedToId: dto.assignedToId } : {}),
      ...(closing ? { closedAt: at, closedById: userId } : dto.status ? { closedAt: null, closedById: null } : {}),
      history: appendHistory(inv.history, { status, at: at.toISOString(), by: userId, ...(byName ? { byName } : {}), ...(note ? { note } : {}) }),
    },
    include: { vehicle: { select: { id: true, registrationPlate: true, name: true } }, assignedTo: { select: { id: true, fullName: true } } },
  })
}

/** Who an investigation can be handed to: the holders of security_case:hold. */
export async function securityHolders(orgId: string) {
  return (await holdersOf(orgId, [SECURITY_RIGHT])).map(({ id, fullName, email }) => ({ id, fullName, email }))
}

// ── The daily chases (plan §6, sweep additions) ─────────────────────────────

/**
 * Every open job runs through the workflow. A job filed the old way (the
 * Maintenance outcome buttons, a Fuel Audit escalation) has no queue yet; it
 * is taken in where it stands. Not yet started: forwarded like a flag. Already
 * being worked or waiting on a part: ticketed in place, so it is classified,
 * completed and verified like the rest. The queue is the mark, so a job is
 * taken in once.
 */
async function adoptLegacyJobs(): Promise<number> {
  const legacy = await prisma.repairReportItem.findMany({
    where: { resolvedAt: null, queue: null, outcome: { not: 'flagged' }, stage: { in: ['pending', 'fixing', 'spare_outsourced'] } },
    select: jobSelect,
  })
  let n = 0
  for (const job of legacy) {
    try {
      await prisma.$transaction(async (tx) => {
        const category = (job.faultCategory ?? 'fuel_probe') as FaultCategory
        const queue = queueFor(category, undefined)
        const at = new Date()
        const started = job.stage !== 'pending'
        const to: Stage = started ? job.stage as Stage : queue === 'controltech' ? 'forwarded' : 'awaiting_assessment'
        const ticketNo = started ? await nextTicketNo(tx) : null
        const note = started ? 'Moved into the Workshop workflow and ticketed'
          : `Moved into the Workshop workflow: ${queue === 'controltech' ? 'forwarded to ControlTech' : 'to the workshop for assessment'}`
        const { count } = await tx.repairReportItem.updateMany({
          where: { id: job.id, resolvedAt: null, stage: job.stage, queue: null },
          data: {
            queue, forwardedAt: at, faultCategory: category,
            ...(started || queue === 'workshop' ? { path: 'physical' } : {}),
            ...(ticketNo ? { ticketNo, ticketIssuedAt: at } : {}),
            ...(to !== job.stage ? { stage: to, stageChangedAt: at } : {}),
            stageHistory: appendStage(job.stageHistory, { stage: to, at: at.toISOString(), by: null, note }),
          },
        })
        n += count
      })
    } catch (err) {
      logger.warn({ err, itemId: job.id }, 'repair sweep: could not move a job into the workflow')
    }
  }
  return n
}

/** Days an investigation may stay open before it is chased. */
const INVESTIGATION_STALE_DAYS = 14

/**
 * Called from the repair sweep. Booked units whose day passed without arrival
 * become no-shows and go back for rebooking; completed repairs nobody verified
 * and queue jobs nobody claimed are chased once a day (the feed id carries the
 * day). Investigations are chased but never touch the job.
 */
/** Open jobs whose path is set but which carry no ticket: those from before
 *  tickets were issued at the path decision. */
async function ticketPathedJobs(): Promise<number> {
  const jobs = await prisma.repairReportItem.findMany({
    where: { resolvedAt: null, ticketNo: null, path: { not: null }, queue: { not: null } },
    select: jobSelect,
  })
  let n = 0
  for (const job of jobs) {
    try {
      const issued = await prisma.$transaction(async (tx) => {
        const data = await ticketFields(tx, job)
        const { count } = await tx.repairReportItem.updateMany({ where: { id: job.id, resolvedAt: null, ticketNo: null }, data })
        return count ? data.ticketNo ?? null : null
      })
      if (issued) {
        n++
        await tellTickets([{ ...job, ticketNo: issued }], job.path === 'remote' ? 'fixing remotely' : 'physical')
      }
    } catch (err) {
      logger.error({ err, itemId: job.id }, 'repair sweep: could not ticket a job')
    }
  }
  return n
}

export async function workflowSweep(now = new Date()) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const stamp = day(today)
  const adopted = await adoptLegacyJobs()
  const ticketed = await ticketPathedJobs()

  const missed = await prisma.workshopBooking.findMany({
    where: { status: 'booked', bookingDate: { lt: today } },
    select: { id: true, bookingDate: true, repairItemId: true, organisationId: true },
  })
  for (const b of missed) {
    try {
      const job = await prisma.$transaction(async (tx) => {
        const { count } = await tx.workshopBooking.updateMany({ where: { id: b.id, status: 'booked' }, data: { status: 'no_show' } })
        if (count === 0) return null
        const job = await tx.repairReportItem.findFirst({ where: { id: b.repairItemId, resolvedAt: null }, select: jobSelect })
        if (!job || job.stage !== 'booked') return job
        const at = new Date()
        await tx.repairReportItem.updateMany({
          where: { id: job.id, resolvedAt: null, stage: 'booked' },
          data: {
            stage: 'awaiting_assessment', stageChangedAt: at,
            stageHistory: appendStage(job.stageHistory, {
              stage: 'awaiting_assessment', at: at.toISOString(), by: null,
              note: `Did not arrive on ${day(b.bookingDate)}: rebook it`,
            }),
          },
        })
        return job
      })
      if (job) {
        await tell(refOf(job, 'awaiting_assessment'), {
          key: `no-show-${day(b.bookingDate)}`, severity: 'warning', headline: 'Booked unit did not arrive',
          text: `did not arrive on its workshop day ${day(b.bookingDate)}; rebook it`, audience: ['control_room'],
        })
      }
    } catch { /* the next run picks it up */ }
  }

  const staleCompleted = await prisma.repairReportItem.findMany({
    where: {
      resolvedAt: null, stage: 'completed',
      completedAt: { lt: new Date(now.getTime() - env.REPAIR_VERIFY_STALE_HOURS * 3_600_000) },
    },
    select: jobSelect,
  })
  for (const job of staleCompleted) {
    await tell(refOf(job), {
      key: `verify-stale-${stamp}`, severity: 'warning', headline: 'Completed repair waiting for verification',
      text: `completed more than ${env.REPAIR_VERIFY_STALE_HOURS} h ago and not yet verified`, audience: ['control_room'],
    })
  }

  const unclaimed = await prisma.repairReportItem.findMany({
    where: {
      resolvedAt: null, stage: 'forwarded', queue: 'controltech', assignedToId: null,
      forwardedAt: { lt: new Date(now.getTime() - 86_400_000) },
    },
    select: jobSelect,
  })
  for (const job of unclaimed) {
    await tell(refOf(job), {
      key: `unclaimed-${stamp}`, severity: 'warning', headline: 'Repair unclaimed in the ControlTech queue',
      text: 'forwarded more than a day ago and not yet claimed', audience: ['controltech', 'control_room'],
    })
  }

  const oldCases = await prisma.securityInvestigation.findMany({
    where: { closedAt: null, openedAt: { lt: new Date(now.getTime() - INVESTIGATION_STALE_DAYS * 86_400_000) } },
    include: { repairItem: { select: jobSelect } },
  })
  for (const c of oldCases) {
    await tell(refOf(c.repairItem), {
      key: `investigation-stale-${stamp}`, severity: 'warning', headline: 'Security investigation still open',
      text: `security investigation open more than ${INVESTIGATION_STALE_DAYS} days`, audience: ['head_of_security'],
    })
  }

  logger.info({ adopted, ticketed, noShows: missed.length, unverified: staleCompleted.length, unclaimed: unclaimed.length, investigations: oldCases.length }, 'repair sweep: workflow checks done')
}

export { rightHolderEmails }

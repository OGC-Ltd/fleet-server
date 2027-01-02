/**
 * Driver conduct follow-up, kept here rather than in each browser (operator,
 * 2 Nov 2026: the count beside Reports differed from machine to machine).
 *
 * The Reports page still works out the cases when it runs the report (new-ui
 * lib/followUp casesFromRun: one per vehicle per fleet day that calls for
 * follow-up) and sends them here. A run updates a case's counts and driver;
 * what an operator recorded on it - status, action, note, who and when - is
 * never overwritten by a run. The incidents operators log by hand (lib/
 * operatorLog) live here too. Times go out as epoch ms, as the page keeps them.
 */
import type { DriverConductCase, OperatorIncident } from '../../../generated/prisma/client.js'
import { prisma } from '../../lib/prisma.js'
import { NotFoundError } from '../../core/errors/errors.js'
import type { FoundCase, StoredCase, CaseAction, IncidentBody } from './driver-conduct.schema.js'

/** A case as the page holds it. */
export interface ConductCase {
  id: string
  day: string
  unitKey: string
  plate: string
  group: string | null
  driver: string
  accel: number; brake: number; seatbelt: number; phone: number; covered: number; corner: number
  openedAt: number
  status: 'pending' | 'done'
  action: string | null
  note: string
  /** Who recorded the action (the signed-in user). */
  by: string
  /** Who gave the feedback, as the operator typed it. */
  feedbackBy: string
  actedAt: number | null
  /** When it was shared on WhatsApp; null until then. Changes no report figure. */
  sharedAt: number | null
  /** Who marked it shared (the signed-in user). */
  sharedBy: string
}

/**
 * A case opened on alarms since marked "False alarm", with nothing else to
 * follow up (operator, 2 Jan 2027). Apart from 'done' on purpose: nobody acted
 * on the driver, so it counts neither as pending nor as action taken. No page or
 * report reads it, and a run that finds the case again puts it back to pending.
 */
export const FALSE_ALARM = 'false_alarm'
/** The cases a page or a report reads: all but those. */
export const REAL_CASES = { status: { not: FALSE_ALARM } } as const

/** The most the page is sent at once; years of a fleet's cases stay under it. */
export const MAX_CASES = 10_000

export function toCase(r: DriverConductCase): ConductCase {
  return {
    id: r.caseKey, day: r.day, unitKey: r.unitKey, plate: r.plate, group: r.groupName, driver: r.driver,
    accel: r.accel, brake: r.brake, seatbelt: r.seatbelt, phone: r.phone, covered: r.covered, corner: r.corner,
    openedAt: r.openedAt.getTime(),
    status: r.status === 'done' ? 'done' : 'pending',
    action: r.action, note: r.note, by: r.actedBy, feedbackBy: r.feedbackBy, actedAt: r.actedAt?.getTime() ?? null,
    sharedAt: r.sharedAt?.getTime() ?? null, sharedBy: r.sharedBy,
  }
}

const counts = (f: FoundCase) => ({
  day: f.day, unitKey: f.unitKey, plate: f.plate, groupName: f.group ?? null, driver: f.driver,
  accel: f.accel, brake: f.brake, seatbelt: f.seatbelt, phone: f.phone, covered: f.covered, corner: f.corner ?? 0,
})

export async function listCases(orgId: string, q: { from?: string; to?: string } = {}): Promise<ConductCase[]> {
  const rows = await prisma.driverConductCase.findMany({
    where: { organisationId: orgId, ...REAL_CASES, day: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } },
    orderBy: { openedAt: 'asc' },
    take: MAX_CASES,
  })
  return rows.map(toCase)
}

/** The sidebar's count: cases nobody has acted on. */
export const pendingCount = (orgId: string) =>
  prisma.driverConductCase.count({ where: { organisationId: orgId, status: 'pending' } })

/** What a run writes on a case it already holds, as stored. */
export type StoredCounts = ReturnType<typeof counts> & { openedAt: Date; status?: string }

const COUNT_KEYS = ['day', 'unitKey', 'plate', 'groupName', 'driver', 'accel', 'brake', 'seatbelt', 'phone', 'covered', 'corner'] as const

/**
 * What a run should write for each case it found, against what is stored:
 * new ones open pending; known ones take the run's counts and driver, the
 * earlier of the two openings, and keep everything an operator recorded.
 * A known case the run would leave exactly as stored is not written at all:
 * every run sends back every case it found, nearly all of them unchanged.
 */
export function planFound(stored: Map<string, StoredCounts>, found: FoundCase[]) {
  const create: FoundCase[] = []
  const update: Array<{ caseKey: string; data: StoredCounts }> = []
  for (const f of new Map(found.map((x) => [x.id, x])).values()) {
    const old = stored.get(f.id)
    if (!old) { create.push(f); continue }
    const data = { ...counts(f), openedAt: new Date(Math.min(old.openedAt.getTime(), f.openedAt)) }
    // Closed as a false alarm and found again (the mark was changed): written, so it is pending again
    const same = old.status !== FALSE_ALARM && data.openedAt.getTime() === old.openedAt.getTime() && COUNT_KEYS.every((k) => data[k] === old[k])
    if (!same) update.push({ caseKey: f.id, data })
  }
  return { create, update }
}

/**
 * Every changed case in ONE statement. It was one UPDATE per case inside a
 * $transaction: hundreds of round trips under Prisma's 5 s interactive limit,
 * and on 2026-11-30 07:34-07:54 UTC, with the database slow, nine runs went
 * past it and answered 500. Times go as ISO text cast to timestamp(3): the
 * column holds UTC without a zone, and the cast drops the trailing Z.
 */
function updateFound(orgId: string, update: Array<{ caseKey: string; data: StoredCounts }>) {
  const col = <T,>(pick: (d: StoredCounts) => T) => update.map((u) => pick(u.data))
  return prisma.$executeRaw`
    UPDATE driver_conduct_cases AS c
       SET day = v.day, unit_key = v.unit_key, plate = v.plate, group_name = v.group_name, driver = v.driver,
           accel = v.accel, brake = v.brake, seatbelt = v.seatbelt, phone = v.phone, covered = v.covered,
           corner = v.corner, opened_at = v.opened_at::timestamp(3),
           status = CASE WHEN c.status = ${FALSE_ALARM} THEN 'pending' ELSE c.status END, updated_at = (now() AT TIME ZONE 'UTC')
      FROM unnest(
             ${update.map((u) => u.caseKey)}::text[], ${col((d) => d.day)}::text[], ${col((d) => d.unitKey)}::text[],
             ${col((d) => d.plate)}::text[], ${col((d) => d.groupName)}::text[], ${col((d) => d.driver)}::text[],
             ${col((d) => d.accel)}::int[], ${col((d) => d.brake)}::int[], ${col((d) => d.seatbelt)}::int[],
             ${col((d) => d.phone)}::int[], ${col((d) => d.covered)}::int[], ${col((d) => d.corner)}::int[],
             ${col((d) => d.openedAt.toISOString())}::text[]
           ) AS v(case_key, day, unit_key, plate, group_name, driver, accel, brake, seatbelt, phone, covered, corner, opened_at)
     WHERE c.organisation_id = ${orgId} AND c.case_key = v.case_key`
}

/**
 * Close the cases a run left with nothing but false alarms. Only ones still
 * pending with no action recorded: what an operator recorded always stands.
 */
function closeFalseAlarms(orgId: string, ids: string[]) {
  return prisma.driverConductCase.updateMany({
    where: { organisationId: orgId, caseKey: { in: ids }, status: 'pending', action: null, actedAt: null },
    data: { status: FALSE_ALARM },
  })
}

export async function mergeFound(orgId: string, found: FoundCase[], falseAlarms: string[] = []): Promise<ConductCase[]> {
  if (found.length) {
    const stored = await prisma.driverConductCase.findMany({
      where: { organisationId: orgId, caseKey: { in: found.map((f) => f.id) } },
      select: {
        caseKey: true, openedAt: true, day: true, unitKey: true, plate: true, groupName: true, driver: true,
        accel: true, brake: true, seatbelt: true, phone: true, covered: true, corner: true, status: true,
      },
    })
    const { create, update } = planFound(new Map(stored.map(({ caseKey, ...s }) => [caseKey, s])), found)
    // At most two statements now, so the transaction stays well inside its limit.
    const writes = [
      ...(create.length ? [prisma.driverConductCase.createMany({
        data: create.map((f) => ({ organisationId: orgId, caseKey: f.id, ...counts(f), openedAt: new Date(f.openedAt) })),
        skipDuplicates: true,
      })] : []),
      ...(update.length ? [updateFound(orgId, update)] : []),
    ]
    if (writes.length) await prisma.$transaction(writes)
  }
  const foundIds = new Set(found.map((f) => f.id))
  const close = falseAlarms.filter((id) => !foundIds.has(id))
  if (close.length) await closeFalseAlarms(orgId, close)
  return listCases(orgId)
}

/** Record what was done on a case, by the signed-in user; a null action reopens it. */
export async function recordAction(orgId: string, caseKey: string, a: CaseAction, by: string): Promise<ConductCase> {
  const where = { organisationId_caseKey: { organisationId: orgId, caseKey } }
  const found = await prisma.driverConductCase.findUnique({ where, select: { id: true } })
  if (!found) throw new NotFoundError('That follow-up case was not found')
  const row = await prisma.driverConductCase.update({
    where,
    data: a.action
      ? { status: 'done', action: a.action, note: a.note.slice(0, 1000), actedBy: by, feedbackBy: (a.feedbackBy ?? '').trim().slice(0, 160), actedAt: new Date() }
      : { status: 'pending', action: null, note: '', actedBy: '', feedbackBy: '', actedAt: null },
  })
  return toCase(row)
}

/**
 * Mark a case shared on WhatsApp (now, by the signed-in user), or not. Touches
 * only shared_at and shared_by: status, action and the counts the reports read
 * stay as they are, so the case is still pending until an action is recorded.
 */
export async function setCaseShared(orgId: string, caseKey: string, shared: boolean, by: string): Promise<ConductCase> {
  const where = { organisationId_caseKey: { organisationId: orgId, caseKey } }
  const found = await prisma.driverConductCase.findUnique({ where, select: { id: true } })
  if (!found) throw new NotFoundError('That follow-up case was not found')
  const row = await prisma.driverConductCase.update({
    where,
    data: shared ? { sharedAt: new Date(), sharedBy: by } : { sharedAt: null, sharedBy: '' },
  })
  return toCase(row)
}

/**
 * Cases a browser kept, brought here once: a case not held is added as it
 * was; one held already takes the browser's record only when that was acted
 * on later (the rule the page's own Import used).
 */
export function planImport(stored: Map<string, { actedAt: Date | null }>, incoming: StoredCase[]) {
  const create: StoredCase[] = []
  const update: StoredCase[] = []
  for (const c of new Map(incoming.map((x) => [x.id, x])).values()) {
    const old = stored.get(c.id)
    if (!old) create.push(c)
    else if ((c.actedAt ?? 0) > (old.actedAt?.getTime() ?? 0)) update.push(c)
  }
  return { create, update }
}

const recorded = (c: StoredCase) => ({
  status: c.status === 'done' && c.action ? 'done' : 'pending',
  action: c.status === 'done' ? c.action ?? null : null,
  note: c.status === 'done' ? c.note : '',
  actedBy: c.status === 'done' ? c.by : '',
  feedbackBy: c.status === 'done' ? c.feedbackBy ?? '' : '',
  actedAt: c.status === 'done' && c.actedAt ? new Date(c.actedAt) : null,
})

export async function importCases(orgId: string, incoming: StoredCase[]): Promise<{ added: number; cases: ConductCase[] }> {
  const stored = await prisma.driverConductCase.findMany({
    where: { organisationId: orgId, caseKey: { in: incoming.map((c) => c.id) } },
    select: { caseKey: true, actedAt: true },
  })
  const { create, update } = planImport(new Map(stored.map((s) => [s.caseKey, s])), incoming)
  await prisma.$transaction([
    ...(create.length ? [prisma.driverConductCase.createMany({
      data: create.map((c) => ({ organisationId: orgId, caseKey: c.id, ...counts(c), openedAt: new Date(c.openedAt), ...recorded(c) })),
      skipDuplicates: true,
    })] : []),
    ...update.map((c) => prisma.driverConductCase.update({
      where: { organisationId_caseKey: { organisationId: orgId, caseKey: c.id } },
      data: recorded(c),
    })),
  ])
  return { added: create.length, cases: await listCases(orgId) }
}

// ── incidents operators logged ──────────────────────────────────────────────

export interface LoggedIncident {
  id: string; kind: string; other: string; at: number; vehicleId: string | null; plate: string
  driver: string; location: string; status: 'Online' | 'Offline'; details: string; by: string; loggedAt: number
  /** When it was shared; null until then. */
  sharedAt: number | null
}

export function toIncident(r: OperatorIncident): LoggedIncident {
  return {
    id: r.id, kind: r.kind, other: r.other, at: r.at.getTime(), vehicleId: r.vehicleId, plate: r.plate,
    driver: r.driver, location: r.location, status: r.status === 'Offline' ? 'Offline' : 'Online',
    details: r.details, by: r.loggedBy, loggedAt: r.loggedAt.getTime(), sharedAt: r.sharedAt?.getTime() ?? null,
  }
}

const incidentFields = (e: IncidentBody) => ({
  kind: e.kind, other: e.kind === 'other' ? e.other : '', at: new Date(e.at), vehicleId: e.vehicleId ?? null,
  plate: e.plate, driver: e.driver, location: e.location, status: e.status, details: e.details,
})

export async function listIncidents(orgId: string): Promise<LoggedIncident[]> {
  const rows = await prisma.operatorIncident.findMany({ where: { organisationId: orgId }, orderBy: { at: 'desc' }, take: MAX_CASES })
  return rows.map(toIncident)
}

/** Add or change an entry. A new one is logged by the signed-in user; an edit keeps who logged it. */
export async function saveIncident(orgId: string, e: IncidentBody, by: string): Promise<LoggedIncident> {
  const old = await prisma.operatorIncident.findUnique({ where: { id: e.id }, select: { organisationId: true } })
  if (old && old.organisationId !== orgId) throw new NotFoundError('That incident was not found')
  const row = old
    ? await prisma.operatorIncident.update({ where: { id: e.id }, data: incidentFields(e) })
    : await prisma.operatorIncident.create({ data: { id: e.id, organisationId: orgId, ...incidentFields(e), loggedBy: by, loggedAt: new Date() } })
  return toIncident(row)
}

export async function deleteIncident(orgId: string, id: string): Promise<void> {
  const { count } = await prisma.operatorIncident.deleteMany({ where: { id, organisationId: orgId } })
  if (!count) throw new NotFoundError('That incident was not found')
}

/** Mark an entry shared (now) or not shared. */
export async function setIncidentShared(orgId: string, id: string, shared: boolean): Promise<LoggedIncident> {
  const { count } = await prisma.operatorIncident.updateMany({ where: { id, organisationId: orgId }, data: { sharedAt: shared ? new Date() : null } })
  if (!count) throw new NotFoundError('That incident was not found')
  return toIncident((await prisma.operatorIncident.findUnique({ where: { id } }))!)
}

/** Entries a browser kept, brought here once; one held already (same id) is left as it is. */
export async function importIncidents(orgId: string, entries: IncidentBody[]): Promise<{ added: number; entries: LoggedIncident[] }> {
  const { count } = entries.length
    ? await prisma.operatorIncident.createMany({
      data: entries.map((e) => ({
        id: e.id, organisationId: orgId, ...incidentFields(e), loggedBy: e.by, loggedAt: new Date(e.loggedAt ?? e.at),
      })),
      skipDuplicates: true,
    })
    : { count: 0 }
  return { added: count, entries: await listIncidents(orgId) }
}

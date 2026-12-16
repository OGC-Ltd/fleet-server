/**
 * The people who may be named under "Feedback provided by" on a driver conduct
 * case (ConductSupervisor): site managers, road patrol, transport managers at
 * the customer.
 *
 * Why (operator, 16 Dec 2026): the name was free text and 23 people had been
 * typed 101 ways, so no report could count who had given feedback. An admin
 * keeps the list under IAM; the dialog offers it and still accepts a name that
 * is not on it.
 *
 * The list the dialog is given is the stored list MERGED with the names
 * already used on this organisation's cases. That is deliberate: the dropdown
 * is useful before anybody has curated anything, a name typed as "someone
 * else" appears next time rather than being lost, and the admin page can show
 * which names are in use but not yet on the list.
 */
import { prisma } from '../../lib/prisma.js'
import { BadRequestError, ConflictError, NotFoundError } from '../../core/errors/errors.js'

/** One name the dialog may offer. */
export interface SupervisorOption {
  name: string
  /** What they do, from the stored list; empty for a name known only from cases. */
  title: string
  /** Cases in this organisation that already name them. */
  cases: number
  /** Whether an admin has put them on the list. */
  onList: boolean
}

/** A stored row, reduced to what the merge needs. */
export interface ListedSupervisor { name: string; title: string }
/** A name found on cases, with how many name it. */
export interface UsedName { name: string; cases: number }

/**
 * The options, most-used first and then by name, case ignored for the ordering
 * only. A used name that matches a listed one exactly is the same person; one
 * that does not is offered too, marked `onList: false`.
 *
 * Inactive supervisors are not passed in: someone who has left keeps their
 * name on past cases but drops out of the list. Their name can therefore come
 * back through `used` — which is right, because an old case still shows it and
 * an operator editing that case must be able to leave it as it is.
 */
export function mergeOptions(listed: ListedSupervisor[], used: UsedName[]): SupervisorOption[] {
  const byName = new Map<string, SupervisorOption>()
  for (const l of listed) {
    const name = l.name.trim()
    if (name) byName.set(name, { name, title: l.title ?? '', cases: 0, onList: true })
  }
  for (const u of used) {
    const name = u.name.trim()
    if (!name) continue
    const have = byName.get(name)
    if (have) have.cases = u.cases
    else byName.set(name, { name, title: '', cases: u.cases, onList: false })
  }
  return [...byName.values()].sort((a, b) =>
    b.cases - a.cases || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
}

/** The names already on this organisation's cases, with how many name each. */
export async function usedNames(orgId: string): Promise<UsedName[]> {
  const rows = await prisma.driverConductCase.groupBy({
    by: ['feedbackBy'],
    where: { organisationId: orgId, feedbackBy: { not: '' } },
    _count: { _all: true },
  })
  return rows.map((r) => ({ name: r.feedbackBy, cases: r._count._all }))
}

/** What the Record action dialog offers for one organisation. */
export async function listSupervisors(orgId: string): Promise<SupervisorOption[]> {
  const [listed, used] = await Promise.all([
    prisma.conductSupervisor.findMany({
      where: { organisationId: orgId, active: true },
      select: { name: true, title: true },
    }),
    usedNames(orgId),
  ])
  return mergeOptions(listed, used)
}

/* ------------------------------------------------------------------ *
 * The admin list (IAM › Supervisors). The read above is what the
 * Record action dialog offers; these are what keeps it.
 * ------------------------------------------------------------------ */

/** The longest a name may be: the case column it is written to takes 160. */
export const NAME_MAX = 160

/**
 * A name as it will be stored: the spaces inside it collapsed and the ends
 * trimmed. "  Mr   Hance " and "Mr Hance" must not become two people — the
 * unique key is exact, so this is what stops the problem the list exists to
 * solve from coming straight back in through the admin page.
 */
export const tidyName = (raw: string): string => raw.replace(/\s+/g, ' ').trim()

/** One row of the admin list. */
export interface AdminSupervisor {
  /** Null for a name used on cases that nobody has added to the list. */
  id: string | null
  name: string
  title: string
  active: boolean
  /** Cases in this organisation that name them. */
  cases: number
  /** Added by an admin (true), or only ever typed on a case (false). */
  onList: boolean
}

/**
 * What the admin page shows for one organisation: every stored supervisor,
 * active or not, and every name used on its cases, with how many cases each.
 * A name used but never added is listed too, so the page can offer to add it
 * in one click — that is how the list fills itself without anybody retyping
 * 23 names.
 */
export async function adminList(orgId: string): Promise<AdminSupervisor[]> {
  const [rows, used] = await Promise.all([
    prisma.conductSupervisor.findMany({
      where: { organisationId: orgId },
      select: { id: true, name: true, title: true, active: true },
    }),
    usedNames(orgId),
  ])
  const byName = new Map<string, AdminSupervisor>()
  for (const r of rows) byName.set(r.name, { ...r, cases: 0, onList: true })
  for (const u of used) {
    const have = byName.get(u.name)
    if (have) have.cases = u.cases
    else byName.set(u.name, { id: null, name: u.name, title: '', active: true, cases: u.cases, onList: false })
  }
  return [...byName.values()].sort((a, b) =>
    Number(b.active) - Number(a.active)
    || Number(b.onList) - Number(a.onList)
    || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
}

/** Add someone. The name is tidied first; a name already there is refused. */
export async function addSupervisor(
  orgId: string, body: { name: string; title?: string }, by: string,
): Promise<AdminSupervisor> {
  const name = tidyName(body.name)
  if (!name) throw new BadRequestError('A name is needed')
  if (name.length > NAME_MAX) throw new BadRequestError(`A name may be at most ${NAME_MAX} characters`)
  const held = await prisma.conductSupervisor.findUnique({
    where: { organisationId_name: { organisationId: orgId, name } },
  })
  if (held) throw new ConflictError(`${name} is already on this organisation's list`)
  const made = await prisma.conductSupervisor.create({
    data: { organisationId: orgId, name, title: (body.title ?? '').trim(), createdBy: by },
    select: { id: true, name: true, title: true, active: true },
  })
  return { ...made, cases: 0, onList: true }
}

/**
 * Change someone: their name, what they do, or whether they are still offered.
 *
 * Renaming here does NOT rewrite the cases that already carry the old name —
 * a case is a record of what was done and who said so at the time. The page
 * says as much, and the old name goes on appearing in the admin list as a
 * used-but-not-listed row until it is added or its cases are edited.
 */
export async function updateSupervisor(
  orgId: string, id: string, body: { name?: string; title?: string; active?: boolean },
): Promise<AdminSupervisor> {
  const held = await prisma.conductSupervisor.findFirst({ where: { id, organisationId: orgId } })
  if (!held) throw new NotFoundError('No such person on this list')
  const name = body.name === undefined ? held.name : tidyName(body.name)
  if (!name) throw new BadRequestError('A name is needed')
  if (name.length > NAME_MAX) throw new BadRequestError(`A name may be at most ${NAME_MAX} characters`)
  if (name !== held.name) {
    const clash = await prisma.conductSupervisor.findUnique({
      where: { organisationId_name: { organisationId: orgId, name } },
    })
    if (clash) throw new ConflictError(`${name} is already on this organisation's list`)
  }
  const saved = await prisma.conductSupervisor.update({
    where: { id },
    data: {
      name,
      ...(body.title === undefined ? {} : { title: body.title.trim() }),
      ...(body.active === undefined ? {} : { active: body.active }),
    },
    select: { id: true, name: true, title: true, active: true },
  })
  const cases = await prisma.driverConductCase.count({
    where: { organisationId: orgId, feedbackBy: saved.name },
  })
  return { ...saved, cases, onList: true }
}

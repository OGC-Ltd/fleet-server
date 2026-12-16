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

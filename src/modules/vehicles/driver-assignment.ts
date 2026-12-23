/**
 * Who was driving a vehicle at a given moment.
 *
 * A vehicle's assignments come from three places: an organisation's driver
 * list (a standing posting, open until someone ends it), POST
 * /vehicles/:id/assignments, and the Control Tech webhooks, which open one row
 * per cane dispatch or sales run (`controltech:dispatch:<id>`,
 * `controltech:sale:<id>`).
 *
 * Until 2026-11-23 the run's return time closed it, and a run whose return
 * never arrived stayed open for ever. Measured 2026-10-30 on
 * SUKARI: 884 open dispatch rows on 262 trucks, 698 of them over a week old,
 * and 81 trucks naming two or more different drivers at once, while a closed
 * run lasts 13.7 h at the median and 38.9 h at p90. Every reader took
 * `unassignedAt: null, take: 1`, so which of those drivers a truck showed, and
 * which one its speeding was stamped with, was whatever row Postgres returned.
 *
 * The rule, in one place:
 *
 *   · the assignment that covers the moment and STARTED LAST wins — a run
 *     names who actually took the truck out, so it overrides the standing
 *     posting, and a newer run overrides an older one;
 *   · an assignment ends at the EARLIER of its sign-in (`returnedAt`) and
 *     its close (`unassignedAt`). vehicles/run-assignment still writes the
 *     next run's start into `unassignedAt`, which closes the runs that never
 *     came back; the sign-in ends the run before that when it arrives.
 *
 * From 2026-11-23 a run held its truck until the NEXT dispatch, past the
 * sign-in, and only scorecards stopped at the sign-in (dutySpan). That kept a
 * driver's name on the truck, on every GPS reading and on its overspeeding
 * while it stood in the yard: KDM 337M was signed in on 15 Nov and 12 Dec and
 * still credited TOBIAS OUMA OKUMU with 21 overspeeding events after them.
 * Operator, 2026-12-23: the driver is unlinked at the sign-in, and a truck back
 * in the yard reads Unassigned until it is signed out again.
 */
import { Prisma } from '../../../generated/prisma/client.js'

const RUN_PREFIX = 'controltech:'

export interface AssignmentSpan {
  assignedAt:   Date
  unassignedAt: Date | null
  /** The yard's sign-in; ends the assignment when it comes first. */
  returnedAt?:  Date | null
  notes:        string | null
}

/** A per-run link from a Control Tech dispatch or sale, not a standing posting. */
export const isRun = (notes: string | null | undefined): boolean => !!notes?.startsWith(RUN_PREFIX)

/** When this assignment stops covering its vehicle: the earlier of sign-in and close; null = still covering. */
export function coversUntil(a: Pick<AssignmentSpan, 'unassignedAt' | 'returnedAt'>): Date | null {
  const back = a.returnedAt ?? null
  if (!back) return a.unassignedAt
  return a.unassignedAt && a.unassignedAt <= back ? a.unassignedAt : back
}

/**
 * The assignment with its end at `coversUntil`, so code that reads
 * `unassignedAt` as the end sees the sign-in. Since 2026-12-23 holding and duty
 * are the same span; the name stays for the readers that charge time.
 */
export function dutySpan<T extends { unassignedAt: Date | null; returnedAt?: Date | null }>(a: T): T {
  const back = a.returnedAt
  if (!back || (a.unassignedAt && a.unassignedAt <= back)) return a
  return { ...a, unassignedAt: back }
}

/** The assignment that held the vehicle at `at`, or null. Pure. */
export function assignmentAt<T extends AssignmentSpan>(rows: readonly T[], at: Date): T | null {
  let best: T | null = null
  for (const a of rows) {
    if (a.assignedAt > at) continue
    const until = coversUntil(a)
    if (until && until <= at) continue
    if (!best || a.assignedAt > best.assignedAt) best = a
  }
  return best
}

/**
 * Whether `userId` held the vehicle at `at` on one of `rows` (that vehicle's
 * assignments): from sign-out to the earlier of sign-in and close. For an
 * event whose record names a driver, so a stale name is not trusted. Pure.
 */
export function heldBy<T extends AssignmentSpan & { userId: string }>(rows: readonly T[], userId: string, at: Date): boolean {
  return rows.some((a) => {
    if (a.userId !== userId || a.assignedAt > at) return false
    const until = coversUntil(a)
    return !until || until > at
  })
}

/**
 * The same rule as a query filter, for "who holds it NOW": started, not
 * closed and not signed back in. Use with `orderBy: { assignedAt: 'desc' },
 * take: 1`, which supplies "started last".
 */
export function currentAssignmentWhere(now = new Date()): Prisma.VehicleAssignmentWhereInput {
  return {
    assignedAt: { lte: now },
    AND: [
      { OR: [{ unassignedAt: null }, { unassignedAt: { gt: now } }] },
      { OR: [{ returnedAt: null }, { returnedAt: { gt: now } }] },
    ],
  }
}

/** Newest first: with `currentAssignmentWhere`, the first row is the one that holds the vehicle. */
export const CURRENT_ASSIGNMENT_ORDER = { assignedAt: 'desc' } as const

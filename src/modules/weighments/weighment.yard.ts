/**
 * Each centre's cane yard at every midnight (operator, 18 Dec 2026: "keep
 * track that at every midnight what is the yard opening balance, which is the
 * total tonnes on the yard").
 *
 * Only counted openings are stored (weighbridge_yard_openings). Every other
 * midnight follows from the latest counted one before it:
 *
 *   opening(d + 1) = opening(d) + deliveries(d) − transfers(d)
 *
 * where deliveries are the centre's CANE_DELIVERY tickets and transfers its
 * CANE_TRANSFER tickets, both at the centre's own scale (net), filed under the
 * fleet day (Africa/Nairobi) their token was raised. A counted opening on a day
 * replaces what the roll would have said for that day and every day after it,
 * so a recount corrects the yard from then on without rewriting the past.
 *
 * The Factory has no yard here: cane arriving there goes to the mill, and
 * nothing on the tickets says how much was crushed. A centre with no counted
 * opening has no yard either, rather than a yard that starts at zero.
 */
import { prisma } from '../../lib/prisma.js'
import { BadRequestError } from '../../core/errors/errors.js'
import { fleetDayBounds } from '../../lib/provider-time.js'
import { findOrgCentres } from './weighment.repository.js'

export interface YardOpening { centerCode: number; day: string; netKg: number; note: string | null; setByName: string | null }
export interface YardMove { centerCode: number; day: string; category: string; tickets: number; netKg: number }
export interface YardDay {
  day: string
  /** At 00:00 that day, kg. */
  openingKg: number
  /** True when somebody counted this opening rather than it being rolled forward. */
  counted: boolean
  deliveries: { tickets: number; netKg: number }
  transfers:  { tickets: number; netKg: number }
  /** At 24:00, which is the next day's opening unless that one was counted. */
  closingKg: number
}
export interface YardCentre {
  code: number
  name: string
  /** The counted opening the first day shown rolls from; null when there is none yet. */
  since: YardOpening | null
  days: YardDay[]
}

const DAY = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000

/** Every fleet day from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = []
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += DAY_MS) {
    out.push(new Date(t).toISOString().slice(0, 10))
  }
  return out
}

/**
 * The roll itself, with no database in it.
 *
 * For each centre: start from its latest counted opening on or before `from`
 * (or its first one inside the range), walk every day to `to` adding that day's
 * deliveries and taking away its transfers, and let any counted opening met on
 * the way take over. Days before a centre's first counted opening are left out.
 */
export function rollYard(
  centres: { code: number; name: string }[],
  openings: YardOpening[],
  moves: YardMove[],
  from: string,
  to: string,
): YardCentre[] {
  const moveOf = new Map<string, { d: { tickets: number; netKg: number }; t: { tickets: number; netKg: number } }>()
  for (const m of moves) {
    const k = `${m.centerCode}|${m.day}`
    const e = moveOf.get(k) ?? { d: { tickets: 0, netKg: 0 }, t: { tickets: 0, netKg: 0 } }
    const side = m.category === 'CANE_TRANSFER' ? e.t : e.d
    side.tickets += m.tickets
    side.netKg += m.netKg
    moveOf.set(k, e)
  }

  const out: YardCentre[] = []
  for (const c of centres) {
    const mine = openings.filter((o) => o.centerCode === c.code && o.day <= to).sort((a, b) => a.day.localeCompare(b.day))
    if (mine.length === 0) continue
    const start = [...mine].reverse().find((o) => o.day <= from) ?? mine[0]!
    const counted = new Map(mine.map((o) => [o.day, o]))
    const days: YardDay[] = []
    let since = start
    let opening = start.netKg
    for (const day of daysBetween(start.day, to)) {
      const recount = counted.get(day)
      if (recount) { opening = recount.netKg; since = recount }
      const m = moveOf.get(`${c.code}|${day}`)
      const deliveries = m?.d ?? { tickets: 0, netKg: 0 }
      const transfers = m?.t ?? { tickets: 0, netKg: 0 }
      const closing = opening + deliveries.netKg - transfers.netKg
      if (day >= from) {
        if (days.length === 0) since = recount ?? since
        days.push({ day, openingKg: opening, counted: Boolean(recount), deliveries, transfers, closingKg: closing })
      }
      opening = closing
    }
    out.push({ code: c.code, name: c.name, since: { ...since }, days })
  }
  return out
}

/** The counted openings and the per-day movements, then the roll. */
export async function getYard(organisationId: string, q: { from: string; to: string }): Promise<{ from: string; to: string; centres: YardCentre[] }> {
  if (!DAY.test(q.from) || !DAY.test(q.to) || q.from > q.to) throw new BadRequestError('`from` and `to` must be YYYY-MM-DD, from on or before to')
  if (daysBetween(q.from, q.to).length > 366) throw new BadRequestError('At most a year of days at once')

  const stored = await prisma.weighbridgeYardOpening.findMany({
    where: { organisationId, day: { lte: new Date(`${q.to}T00:00:00Z`) } },
    orderBy: { day: 'asc' },
  })
  const openings: YardOpening[] = stored.map((o) => ({
    centerCode: o.centerCode, day: o.day.toISOString().slice(0, 10), netKg: o.netKg, note: o.note, setByName: o.setByName,
  }))
  if (openings.length === 0) return { from: q.from, to: q.to, centres: [] }

  // The roll starts at the earliest opening any centre needs: its latest on
  // or before `from`, or else its first one inside the range.
  const firstNeeded = new Map<number, string>()
  for (const code of new Set(openings.map((o) => o.centerCode))) {
    const mine = openings.filter((o) => o.centerCode === code)
    firstNeeded.set(code, [...mine].reverse().find((o) => o.day <= q.from)?.day ?? mine[0]!.day)
  }
  const startDay = [...firstNeeded.values()].sort()[0]!
  const since = fleetDayBounds(startDay)!.from
  const until = fleetDayBounds(q.to)!.to

  // Per centre, per fleet day, per kind of ticket. token_at is stored in UTC
  // and Africa/Nairobi is +03:00 all year, so +3 h then the date is the fleet day.
  const moves = await prisma.$queryRaw<YardMove[]>`
    SELECT center_code AS "centerCode",
           to_char((token_at + interval '3 hours')::date, 'YYYY-MM-DD') AS "day",
           category::text AS "category",
           count(*)::int AS "tickets",
           coalesce(sum(net_weight_kg), 0)::float8 AS "netKg"
      FROM weighments
     WHERE organisation_id = ${organisationId}
       AND token_at >= ${since} AND token_at < ${until}
       AND category IN ('CANE_DELIVERY', 'CANE_TRANSFER')
     GROUP BY 1, 2, 3`

  const names = await findOrgCentres(organisationId)
  const centres = [...firstNeeded.keys()].sort((a, b) => a - b)
    .map((code) => ({ code, name: names.find((n) => n.code === code)?.name ?? `Centre ${code}` }))
  return { from: q.from, to: q.to, centres: rollYard(centres, openings, moves, q.from, q.to) }
}

/** Count a centre's yard at 00:00 on a day; a recount of the same day replaces it. */
export async function setYardOpening(
  organisationId: string,
  input: { centre: number; day: string; tonnes: number; note?: string | null },
  by: { id?: string | null; name?: string | null },
) {
  if (!DAY.test(input.day)) throw new BadRequestError('`day` must be YYYY-MM-DD')
  const day = new Date(`${input.day}T00:00:00Z`)
  const netKg = Math.round(input.tonnes * 1000)
  const data = { netKg, note: input.note ?? null, setById: by.id ?? null, setByName: by.name ?? null }
  const row = await prisma.weighbridgeYardOpening.upsert({
    where: { organisationId_centerCode_day: { organisationId, centerCode: input.centre, day } },
    create: { organisationId, centerCode: input.centre, day, ...data },
    update: data,
  })
  return { centerCode: row.centerCode, day: input.day, netKg: row.netKg, note: row.note, setByName: row.setByName }
}

/** Take a counted opening away; the days after it roll from the one before again. */
export async function deleteYardOpening(organisationId: string, centre: number, dayKey: string) {
  if (!DAY.test(dayKey)) throw new BadRequestError('`day` must be YYYY-MM-DD')
  const { count } = await prisma.weighbridgeYardOpening.deleteMany({
    where: { organisationId, centerCode: centre, day: new Date(`${dayKey}T00:00:00Z`) },
  })
  return { deleted: count }
}

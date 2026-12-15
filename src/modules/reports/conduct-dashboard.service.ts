/**
 * Driver Conduct dashboard — the figures behind the page.
 *
 * Built 14 Dec 2026 from a prototype rendered against live Sukari data and
 * approved panel by panel. `prototypes/DRIVER-CONDUCT-SPEC.md` on branch
 * proto/driver-conduct-dashboard records the decisions; the ones that change
 * the numbers are repeated here, next to the code that depends on them,
 * because each was wrong on the first attempt.
 *
 * ## The definitions that matter
 *
 * 1. A BREACH is one of five things (REPORTABLE), each from ONE source of
 *    record. The same event reaches us from two feeds: the dashcam reports
 *    "Over speed" while speeding_incidents reports the same overspeed, and
 *    reports harsh braking that notifications also carries. Counting both put
 *    the first live render at 3,708 breaches — 111 per 1,000 km — against a
 *    true 1,833. The dashcam copy is dropped; cornering is kept from the
 *    dashcam because nothing else detects it.
 *
 * 2. DEVICE EVENTS ARE NOT CONDUCT. The dashcam feed carries wake-ups, lost
 *    SIM cards and blank labels. One week held 452 "Wake-up: wake on
 *    Collision" alone. A tracker waking up is not a driver doing something.
 *
 * 3. AN ACTION IS NOT A DISMISSAL. "No action needed" is the most common
 *    value in `action`, and counting it as follow-up put the action rate at
 *    27% when it is 20%. Dismissals are reported separately and never count
 *    as action anywhere, least of all in the re-offence cohort.
 *
 * 4. SCOPE BY PLATE, NOT BY organisationId. 2,308 of Sukari's 3,857 conduct
 *    cases carry Menengai and Timsales vehicles: `driver_conduct_cases` is
 *    being written with the wrong organisation somewhere upstream. Filtering
 *    by organisationId alone shows another company's drivers. Every case is
 *    checked against this organisation's own fleet by plate. This is a guard,
 *    not a fix — the write still needs correcting.
 *
 * 5. GROUP BY THE VEHICLE, NOT BY `groupName`. That column is null on most
 *    rows and carries another company's vocabulary on the rest. Grouping by
 *    it makes every group card read zero. The group comes from the vehicle,
 *    using modules/reports/vehicle-kind so a unit lands in the same group
 *    here as on every other report.
 *
 * 6. THE RE-OFFENCE COHORT gives every driver the same chance: drivers
 *    actioned in the month ENDING 30 days ago, each observed for a full 30
 *    days. "Everyone actioned in the last 30 days" would give one driver a
 *    day to re-offend and another twenty-eight, understating re-offending
 *    most in the weeks we have been busiest. That is why 90 days of cases are
 *    read, not 30.
 *
 * 7. COVERAGE IS STATED BEFORE ANY COUNT. Only a third of Sukari's units
 *    report. Without the coverage line, "breaches down 359" cannot be told
 *    apart from "forty fewer trackers reported".
 *
 * ## Cost
 *
 * Queries run ONE AT A TIME and every one is bounded by organisation and
 * period. A per-day report loop once exhausted the connection pool on this
 * database (#155). Rows are fetched once and counted in memory rather than
 * re-queried per panel.
 */
import { prisma } from '../../lib/prisma.js'
import { Prisma } from '../../../generated/prisma/client.js'
import { NotFoundError } from '../../core/errors/errors.js'
import { typeHeading, ROAD_PLATE, primeMoverTest, PRIME_MOVERS } from './vehicle-kind.js'

/** Nairobi is UTC+3 all year; a fleet day runs midnight to midnight there. */
const EAT_MS = 3 * 60 * 60 * 1000
const DAY_MS = 86_400_000

/** The five types the operator reports on (14 Dec 2026). */
export const REPORTABLE = ['Overspeed', 'Harsh acceleration', 'Harsh turn', 'No seat belt', 'Phone call'] as const
export type Reportable = (typeof REPORTABLE)[number]

/** Dashcam labels that are a device talking about itself, not a driver driving. */
const DEVICE_EVENT = /wake-?up|sim card|^\s*$/i
/** Dashcam labels whose event is already counted from its own source of record. */
const COUNTED_ELSEWHERE = /over\s*speed|harsh\s*brak|harsh\s*accel/i
/** The dashcam labels we do report, mapped to their reportable name. */
const DASHCAM_TYPES: Record<string, Reportable> = {
  'harsh turn': 'Harsh turn',
  'no seat belt': 'No seat belt',
  'phone call': 'Phone call',
}

/** A closed case that took no measure against the driver. */
const NO_ACTION = /no action/i

/** Hours before an open case counts as overdue. Not a policy anyone has set. */
export const OVERDUE_HOURS = 48
/** Cases in 30 days that make a driver a repeat offender. Not set either. */
export const REPEAT_CASES = 3
/** Days a driver is watched after an action, and the length of the cohort window. */
export const OBSERVE_DAYS = 30
/** Days of daily history behind the trend line. */
export const TREND_DAYS = 28
/** Days in the moving average drawn over it. */
export const MA_WINDOW = 7
/** Hours to a first action that count as on time (the operator's sample, 15 Dec 2026). */
export const FIRST_ACTION_HOURS = 24
/** Weeks in the weekly trend, Monday to Sunday, the last one holding the period's end. */
export const TREND_WEEKS = 8
/** Flagged cases listed by name, most recent first. */
export const FLAGGED_LIST = 50
/** An action note that says nothing about what was done. */
const VAGUE_NOTE = /^(ok(ay)?|done|noted|n\/?a|nil|none|seen|checked|yes|no|sorted|handled|-+|\.+)\.?$/i

const plateKey = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : null)
const fleetDay = (d: Date) => new Date(d.getTime() + EAT_MS).toISOString().slice(0, 10)

/**
 * Which fleet group a unit belongs to.
 *
 * vehicle-kind's rules, plus one the reports apply by plate: an untyped KTC…
 * unit is a tractor. Sukari runs 502 of them and they are typed UNSPECIFIED,
 * so without this they land in "Other" and the largest card on the page is
 * meaningless.
 */
function groupOf (
  v: { vehicleType: string | null; registrationPlate: string | null; name: string },
  isPrime: (u: { plate: string | null; name: string }) => boolean,
): string {
  const plate = v.registrationPlate ?? ''
  if (isPrime({ plate, name: v.name })) return PRIME_MOVERS
  const type = String(v.vehicleType ?? 'UNSPECIFIED').toUpperCase()
  if (type === 'UNSPECIFIED') {
    if (/^KTC/i.test(plateKey(plate))) return 'Tractors'
    if (ROAD_PLATE.test(plate)) return 'Trucks'
  }
  return typeHeading(type)
}

// ── the period asked for ────────────────────────────────────────────────────

/**
 * How the page names a period (operator, 15 Dec 2026: "custom pick the dates
 * across and multiple dates"): the last `days` days up to now, a range of
 * fleet days `from`–`to`, or a set of separate fleet days `dates`.
 */
export type PeriodInput = number | { days?: number; from?: string; to?: string; dates?: string[] }

/** One stretch of time inside the period: whole fleet days, or up to now. */
interface Window { from: Date; to: Date }

/** Midnight in Nairobi at the start of a fleet day 'YYYY-MM-DD'. */
const dayStart = (key: string) => new Date(Date.parse(`${key}T00:00:00.000Z`) - EAT_MS)

/**
 * The period as windows. Separate days that touch are joined, so a run of
 * picked days is one window. A day that is today ends now, not at midnight.
 */
export function periodWindows (period: PeriodInput, now = new Date()): {
  windows: Window[]; days: number; dates: string[] | null
} {
  const p = typeof period === 'number' ? { days: period } : period
  if (p.dates?.length || (p.from && p.to)) {
    const keys = p.dates?.length
      ? [...new Set(p.dates)].sort()
      : (() => {
          const out: string[] = []
          for (let t = Date.parse(`${p.from}T00:00:00Z`); t <= Date.parse(`${p.to}T00:00:00Z`); t += DAY_MS) {
            out.push(new Date(t).toISOString().slice(0, 10))
          }
          return out
        })()
    const windows: Window[] = []
    for (const k of keys) {
      const from = dayStart(k)
      const to = new Date(Math.min(from.getTime() + DAY_MS, now.getTime()))
      if (to <= from) continue // a day that has not begun
      const last = windows[windows.length - 1]
      if (last && last.to.getTime() === from.getTime()) last.to = to
      else windows.push({ from, to })
    }
    if (!windows.length) windows.push({ from: now, to: now })
    return { windows, days: keys.length, dates: p.dates?.length ? keys : null }
  }
  const days = p.days ?? 7
  return { windows: [{ from: new Date(now.getTime() - days * DAY_MS), to: now }], days, dates: null }
}

// ── what the endpoint answers with ──────────────────────────────────────────

export interface ConductDashboard {
  /** `dates` is the set of separate days picked, or null for one stretch. */
  meta: { from: string; to: string; days: number; dates: string[] | null; builtAt: string; organisation: { id: string; name: string } }
  coverage: {
    activeUnits: number
    reportingUnits: number
    reportingUnitsPrev: number
    percent: number | null
    byGroup: Record<string, { active: number; reporting: number }>
  }
  kpis: {
    breaches: number
    breachesPrev: number
    cases: number
    acted: number
    dismissed: number
    stillOpen: number
    overdue: number
    repeatOffenders: number
    km: number
    ratePer1000: number | null
    actionRate: number | null
  }
  breachesByType: Array<{ type: string; count: number }>
  groups: Array<{
    group: string
    breaches: number
    cases: number
    acted: number
    dismissed: number
    overdue: number
    actionRate: number | null
    km: number | null
    ratePer1000: number | null
    coverage: { active: number; reporting: number } | null
    /** Cases with a first action within FIRST_ACTION_HOURS, and that as a share of all. */
    onTime: number
    onTimeRate: number | null
    /** Median hours from a case opening to its first action, over cases that have one. */
    medianHours: number | null
    open: number
    /** The status matrix: closed in time, closed late, open but not yet overdue, overdue. */
    closedOnTime: number
    closedLate: number
    openWithin: number
  }>
  /** How fast cases were handled in the period. */
  handling: { targetHours: number; overdueHours: number; medianFirstActionHours: number | null; onTime: number; onTimeRate: number | null }
  /** Week by week (Monday start): cases reported, first actions recorded, median hours to act. */
  weekly: Array<{ weekStart: string; reported: number; actioned: number; medianHours: number | null }>
  /** Closed cases whose record says too little: per group, and the cases themselves. */
  quality: {
    cases: number
    flagged: number
    byGroup: Array<{ group: string; blank: number; vague: number; closedNoAction: number; noReason: number; flagged: number; cases: number; share: number | null }>
    events: Array<{ openedAt: string; plate: string; group: string | null; driver: string; status: string; action: string | null; issue: string }>
  }
  /** Who gave the feedback recorded on cases in the period. */
  feedback: Array<{ name: string; cases: number; mostRecent: string }>
  daily: Array<{ day: string; breaches: number; average: number | null }>
  trend: Array<{ from: string; to: string; cases: number; actioned: number }>
  actionsByType: Array<{ action: string; count: number }>
  effect: {
    cohort: number
    reoffended: number
    rate: number | null
    medianDays: number | null
    byAction: Array<{ action: string; drivers: number; again: number; rate: number | null }>
    control: { drivers: number; again: number; rate: number | null }
    drivers: Array<{ driver: string; group: string | null; action: string; actedAt: string; since: number; daysTo: number | null }>
    repeatedlyActioned: Array<{ driver: string; group: string | null; actions: number; measures: string[] }>
  }
  repeatOffenders: Array<{
    driver: string; group: string | null; cases: number
    acted: number; dismissed: number; open: number; measures: string[]
    lastAction: string | null; mostRecent: string
  }>
  integrity: { casesWithoutDriver: number; casesOnOtherFleets: number; deviceEvents: number; duplicates: number }
}

interface ScopedCase {
  plate: string
  group: string | null
  driver: string
  openedAt: Date
  status: string
  action: string | null
  actedAt: Date | null
  note: string
  feedbackBy: string
}

interface Breach { at: Date; plate: string; group: string | null; type: Reportable }

/**
 * Every figure on the Driver Conduct dashboard, for one organisation and one
 * period: the last `days` days, a range of days or a set of separate days
 * (periodWindows). `full` lists every flagged case, not the FLAGGED_LIST most
 * recent: the whole-list report (operator, 15 Dec 2026). History beyond it is read only where a panel needs it (90
 * days for the cohort, 28 for the trend line), counted back from its end.
 */
export async function getConductDashboard (orgId: string, period: PeriodInput, opts: { full?: boolean } = {}): Promise<ConductDashboard> {
  const org = await prisma.organisation.findUnique({
    where: { id: orgId },
    select: { id: true, code: true, name: true },
  })
  if (!org) throw new NotFoundError('Organisation not found')

  const now = new Date()
  const { windows, days, dates } = periodWindows(period, now)
  const from = windows[0].from
  const to = windows[windows.length - 1].to
  // The period before: every window moved back by the whole span, so a range
  // is compared with the same length before it, and separate days with the
  // same days one span earlier. For "last N days" this is the N days before.
  const spanMs = Math.max(DAY_MS, to.getTime() - from.getTime())
  const prevWindows = windows.map((w) => ({ from: new Date(w.from.getTime() - spanMs), to: new Date(w.to.getTime() - spanMs) }))
  const inPeriod = (at: Date) => windows.some((w) => at >= w.from && at < w.to)
  /** A Prisma filter on one column: inside any of the windows. */
  const within = <K extends string>(col: K, ws: Window[]) =>
    ({ OR: ws.map((w) => ({ [col]: { gte: w.from, lt: w.to } })) }) as { OR: Array<Record<K, { gte: Date; lt: Date }>> }
  /** The same, as SQL on a timestamp column. */
  const sqlWithin = (col: string, ws: Window[]) => Prisma.sql`(${Prisma.join(
    ws.map((w) => Prisma.sql`(${Prisma.raw(col)} >= ${w.from} AND ${Prisma.raw(col)} < ${w.to})`), ' OR ')})`
  const ninetyFrom = new Date(to.getTime() - 90 * DAY_MS)
  const thirtyFrom = new Date(to.getTime() - OBSERVE_DAYS * DAY_MS)

  // ── the fleet, and the group each unit belongs to ────────────────────────
  const vehicles = await prisma.vehicle.findMany({
    where: { organisationId: orgId, isActive: true },
    select: { id: true, name: true, registrationPlate: true, vehicleType: true },
  })
  const isPrime = primeMoverTest(org.code)
  const groupById = new Map<string, string>()
  const groupByPlate = new Map<string, string>()
  const activeByGroup = new Map<string, number>()
  for (const v of vehicles) {
    const g = groupOf(v, isPrime)
    groupById.set(v.id, g)
    groupByPlate.set(plateKey(v.registrationPlate ?? v.name), g)
    activeByGroup.set(g, (activeByGroup.get(g) ?? 0) + 1)
  }
  /** Definition 4: is this plate ours at all? */
  const ours = (plate: string | null | undefined) => groupByPlate.has(plateKey(plate))

  // ── coverage (definition 7) ──────────────────────────────────────────────
  // vehicle_telemetries carries no organisation_id of its own, so this joins
  // through vehicles. One grouped aggregate over an indexed captured_at.
  const reporting = await prisma.$queryRaw<Array<{ vehicle_id: string }>>`
    SELECT DISTINCT t.vehicle_id
      FROM vehicle_telemetries t
      JOIN vehicles v ON v.id = t.vehicle_id
     WHERE v.organisation_id = ${orgId}
       AND t.captured_at >= ${from}
       AND t.captured_at <  ${to}
       AND ${sqlWithin('t.captured_at', windows)}`
  const reportingByGroup = new Map<string, number>()
  for (const r of reporting) {
    const g = groupById.get(r.vehicle_id)
    if (g) reportingByGroup.set(g, (reportingByGroup.get(g) ?? 0) + 1)
  }

  const prevRows = await prisma.$queryRaw<Array<{ units: bigint }>>`
    SELECT count(DISTINCT t.vehicle_id) AS units
      FROM vehicle_telemetries t
      JOIN vehicles v ON v.id = t.vehicle_id
     WHERE v.organisation_id = ${orgId}
       AND t.captured_at >= ${prevWindows[0].from}
       AND t.captured_at <  ${prevWindows[prevWindows.length - 1].to}
       AND ${sqlWithin('t.captured_at', prevWindows)}`
  const prevUnits = Number(prevRows[0]?.units ?? 0)

  // ── breaches, each from its one source of record (definitions 1 and 2) ───
  const speeding = await prisma.speedingIncident.findMany({
    where: { organisationId: orgId, ...within('startedAt', windows) },
    select: { vehicleId: true, startedAt: true },
  })
  const harsh = await prisma.notification.findMany({
    where: { organisationId: orgId, ...within('occurredAt', windows), alertType: 'HARSH_ACCELERATION' },
    select: { vehicleId: true, plate: true, occurredAt: true },
  })
  const alarms = await prisma.dashcamAlarm.findMany({
    where: { organisationId: orgId, ...within('occurredAt', windows) },
    select: { vehicleId: true, plate: true, occurredAt: true, label: true },
  })

  const breaches: Breach[] = []
  const groupFor = (vehicleId: string | null, plate: string | null | undefined) =>
    (vehicleId ? groupById.get(vehicleId) : null) ?? groupByPlate.get(plateKey(plate)) ?? null

  for (const s of speeding) {
    breaches.push({ at: s.startedAt, plate: '', group: groupFor(s.vehicleId, null), type: 'Overspeed' })
  }
  for (const h of harsh) {
    breaches.push({ at: h.occurredAt, plate: h.plate ?? '', group: groupFor(h.vehicleId, h.plate), type: 'Harsh acceleration' })
  }
  let deviceEvents = 0
  let duplicates = 0
  for (const a of alarms) {
    // Definition 4 again: the dashcam feed is clean today, but it is the same
    // class of table as the cases and costs nothing to guard.
    if (a.plate && !ours(a.plate) && !groupById.has(a.vehicleId ?? '')) continue
    const label = a.label ?? ''
    if (DEVICE_EVENT.test(label)) { deviceEvents++; continue }
    if (COUNTED_ELSEWHERE.test(label)) { duplicates++; continue }
    const type = DASHCAM_TYPES[label.trim().toLowerCase()]
    if (!type) continue
    breaches.push({ at: a.occurredAt, plate: a.plate ?? '', group: groupFor(a.vehicleId, a.plate), type })
  }

  // The previous period, counted the SAME way rather than scaled. The
  // prototype approximated it and had to say so on the page; three counts
  // make the comparison exact.
  const prevSpeeding = await prisma.speedingIncident.count({
    where: { organisationId: orgId, ...within('startedAt', prevWindows) },
  })
  const prevHarsh = await prisma.notification.count({
    where: { organisationId: orgId, ...within('occurredAt', prevWindows), alertType: 'HARSH_ACCELERATION' },
  })
  const prevAlarms = await prisma.dashcamAlarm.count({
    where: { organisationId: orgId, ...within('occurredAt', prevWindows), label: { in: Object.keys(DASHCAM_TYPES).map(titleCase) } },
  })

  // ── cases: ninety days, scoped and regrouped (definitions 4 and 5) ───────
  const rawCases = await prisma.driverConductCase.findMany({
    where: { organisationId: orgId, openedAt: { gte: ninetyFrom, lt: to } },
    select: { plate: true, driver: true, openedAt: true, status: true, action: true, actedAt: true, note: true, feedbackBy: true },
  })
  const casesOnOtherFleets = rawCases.filter((c) => !ours(c.plate)).length
  const cases90: ScopedCase[] = rawCases
    .filter((c) => ours(c.plate))
    .map((c) => ({
      plate: c.plate,
      group: groupByPlate.get(plateKey(c.plate)) ?? null,
      driver: (c.driver ?? '').trim(),
      openedAt: c.openedAt,
      status: c.status,
      action: c.action,
      actedAt: c.actedAt,
      note: (c.note ?? '').trim(),
      feedbackBy: (c.feedbackBy ?? '').trim(),
    }))
  const cases30 = cases90.filter((c) => c.openedAt >= thirtyFrom)
  const cases = cases90.filter((c) => inPeriod(c.openedAt))

  const closed = cases.filter((c) => c.status === 'done')
  const dismissed = closed.filter((c) => NO_ACTION.test(c.action ?? ''))
  const acted = closed.filter((c) => !NO_ACTION.test(c.action ?? ''))
  const stillOpen = cases.filter((c) => c.status !== 'done')
  // Overdue is about today: a case still open is late by now, whenever the
  // period it was raised in ended.
  const ageHours = (c: ScopedCase) => (now.getTime() - c.openedAt.getTime()) / 3_600_000
  const overdue = stillOpen.filter((c) => ageHours(c) > OVERDUE_HOURS)

  // ── km driven, for the rate per 1,000 km ─────────────────────────────────
  const kmRows = await prisma.trip.groupBy({
    by: ['vehicleId'],
    where: { vehicle: { organisationId: orgId }, ...within('beganAt', windows) },
    _sum: { mileageKm: true },
  }).catch(() => [] as Array<{ vehicleId: string; _sum: { mileageKm: number | null } }>)
  const kmByGroup = new Map<string, number>()
  let km = 0
  for (const row of kmRows) {
    const dist = row._sum.mileageKm ?? 0
    km += dist
    // A trip on a unit we cannot group still counts in the fleet total.
    // Dropping it would quietly inflate every group's rate per 1,000 km.
    const g = groupById.get(row.vehicleId)
    if (g) kmByGroup.set(g, (kmByGroup.get(g) ?? 0) + dist)
  }

  // ── the daily series behind the trend line ───────────────────────────────
  // Whole fleet days only. The prototype first drew the trailing 7 days and
  // the line always fell at the right-hand end, because the first and last
  // days of the window were partial.
  // A period in the past ends its line on its own last day.
  const trendTo = new Date(`${fleetDay(new Date(Math.min(now.getTime() - 1, to.getTime() + DAY_MS - 1)))}T00:00:00.000Z`)
  const trendFrom = new Date(trendTo.getTime() - TREND_DAYS * DAY_MS)
  const dailyRows = await prisma.$queryRaw<Array<{ day: Date; breaches: bigint }>>`
    SELECT day, sum(c) AS breaches FROM (
      SELECT ((started_at + interval '3 hours')::date) AS day, count(*) AS c
        FROM speeding_incidents
       WHERE organisation_id = ${orgId} AND started_at >= ${trendFrom} AND started_at < ${trendTo}
       GROUP BY 1
      UNION ALL
      SELECT ((occurred_at + interval '3 hours')::date), count(*)
        FROM notifications
       WHERE organisation_id = ${orgId} AND alert_type = 'HARSH_ACCELERATION'
         AND occurred_at >= ${trendFrom} AND occurred_at < ${trendTo}
       GROUP BY 1
      UNION ALL
      SELECT ((occurred_at + interval '3 hours')::date), count(*)
        FROM dashcam_alarms
       WHERE organisation_id = ${orgId} AND label IN ('Harsh turn', 'No seat belt', 'Phone call')
         AND occurred_at >= ${trendFrom} AND occurred_at < ${trendTo}
       GROUP BY 1
    ) t GROUP BY day ORDER BY day`
  const daily = withMovingAverage(dailyRows.map((r) => ({
    day: typeof r.day === 'string' ? r.day : fleetDay(new Date(r.day)),
    breaches: Number(r.breaches),
  })))

  // ── four-week trend of cases raised and actioned ─────────────────────────
  // Counted from the scoped cases already in memory, not re-queried.
  const trend = []
  for (let w = 3; w >= 0; w--) {
    const wTo = new Date(to.getTime() - w * spanMs)
    const wFrom = new Date(wTo.getTime() - spanMs)
    const inWeek = cases90.filter((c) => c.openedAt >= wFrom && c.openedAt < wTo)
    trend.push({
      from: wFrom.toISOString(),
      to: wTo.toISOString(),
      cases: inWeek.length,
      actioned: inWeek.filter((c) => c.status === 'done' && !NO_ACTION.test(c.action ?? '')).length,
    })
  }

  return {
    meta: {
      from: from.toISOString(), to: to.toISOString(), days, dates,
      builtAt: now.toISOString(),
      organisation: { id: org.id, name: org.name },
    },
    coverage: {
      activeUnits: vehicles.length,
      reportingUnits: reporting.length,
      reportingUnitsPrev: prevUnits,
      percent: pct(reporting.length, vehicles.length),
      byGroup: Object.fromEntries([...activeByGroup].map(([g, active]) =>
        [g, { active, reporting: reportingByGroup.get(g) ?? 0 }])),
    },
    kpis: {
      breaches: breaches.length,
      breachesPrev: prevSpeeding + prevHarsh + prevAlarms,
      cases: cases.length,
      acted: acted.length,
      dismissed: dismissed.length,
      stillOpen: stillOpen.length,
      overdue: overdue.length,
      repeatOffenders: repeatOffenders(cases30).length,
      km: Math.round(km),
      ratePer1000: km > 0 ? Number(((breaches.length / km) * 1000).toFixed(2)) : null,
      actionRate: pct(acted.length, cases.length),
    },
    breachesByType: tally(breaches, (b) => b.type).map(([type, count]) => ({ type, count })),
    groups: groupCards({ activeByGroup, reportingByGroup, breaches, cases, kmByGroup, now }),
    handling: {
      targetHours: FIRST_ACTION_HOURS,
      overdueHours: OVERDUE_HOURS,
      medianFirstActionHours: median(cases.map(firstActionHours)),
      onTime: cases.filter(onTime).length,
      onTimeRate: pct(cases.filter(onTime).length, cases.length),
    },
    weekly: weekly(cases90, to),
    quality: quality(cases, [...activeByGroup.keys()], opts.full === true),
    feedback: feedback(cases),
    daily,
    trend,
    actionsByType: tally(acted.filter((c) => c.action), (c) => c.action as string)
      .map(([action, count]) => ({ action, count })),
    effect: effectOfAction(cases90, to),
    repeatOffenders: repeatOffenders(cases30),
    integrity: {
      casesWithoutDriver: cases.filter((c) => !c.driver).length,
      casesOnOtherFleets,
      deviceEvents,
      duplicates,
    },
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** "harsh turn" → "Harsh turn", the spelling the dashcam feed stores. */
function titleCase (s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function tally<T> (rows: T[], key: (r: T) => string): Array<[string, number]> {
  const m = new Map<string, number>()
  for (const r of rows) {
    const k = key(r)
    m.set(k, (m.get(k) ?? 0) + 1)
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1])
}

/** The line and the average drawn over it, in one pass. */
function withMovingAverage (rows: Array<{ day: string; breaches: number }>) {
  return rows.map((r, i, all) => {
    const slice = all.slice(Math.max(0, i - MA_WINDOW + 1), i + 1)
    const avg = slice.reduce((acc, x) => acc + x.breaches, 0) / slice.length
    return { day: r.day, breaches: r.breaches, average: i >= MA_WINDOW - 1 ? Number(avg.toFixed(1)) : null }
  })
}

function groupCards (input: {
  activeByGroup: Map<string, number>
  reportingByGroup: Map<string, number>
  breaches: Breach[]
  cases: ScopedCase[]
  kmByGroup: Map<string, number>
  now: Date
}) {
  const { activeByGroup, reportingByGroup, breaches, cases, kmByGroup, now } = input
  return [...activeByGroup.keys()].map((group) => {
    const gc = cases.filter((c) => c.group === group)
    const closed = gc.filter((c) => c.status === 'done')
    const acted = closed.filter((c) => !NO_ACTION.test(c.action ?? ''))
    const dismissed = closed.filter((c) => NO_ACTION.test(c.action ?? ''))
    const open = gc.filter((c) => c.status !== 'done')
    const gkm = kmByGroup.get(group) ?? null
    const count = breaches.filter((b) => b.group === group).length
    const late = (c: ScopedCase) => (now.getTime() - c.openedAt.getTime()) / 3_600_000 > OVERDUE_HOURS
    const done = gc.filter((c) => c.status === 'done')
    return {
      group,
      breaches: count,
      cases: gc.length,
      acted: acted.length,
      dismissed: dismissed.length,
      // The same 48-hour test used fleet-wide. `open` alone would flag a case
      // raised an hour ago, and the card would disagree with the tile above it.
      overdue: open.filter((c) => (now.getTime() - c.openedAt.getTime()) / 3_600_000 > OVERDUE_HOURS).length,
      actionRate: pct(acted.length, gc.length),
      km: gkm == null ? null : Math.round(gkm),
      ratePer1000: gkm ? Number(((count / gkm) * 1000).toFixed(2)) : null,
      coverage: { active: activeByGroup.get(group) ?? 0, reporting: reportingByGroup.get(group) ?? 0 },
      onTime: gc.filter(onTime).length,
      onTimeRate: pct(gc.filter(onTime).length, gc.length),
      medianHours: median(gc.map(firstActionHours)),
      open: open.length,
      closedOnTime: done.filter(onTime).length,
      closedLate: done.filter((c) => !onTime(c)).length,
      openWithin: open.filter((c) => !late(c)).length,
    }
  }).sort((a, b) => b.breaches - a.breaches)
}

/** Drivers with REPEAT_CASES or more cases in the last 30 days, named. */
function repeatOffenders (cases30: ScopedCase[]) {
  const byDriver = new Map<string, {
    driver: string; group: string | null; cases: number
    acted: number; dismissed: number; open: number; measures: string[]
    lastAction: string | null; mostRecent: string; lastActedAt: number
  }>()
  for (const c of cases30) {
    if (!c.driver) continue
    const e = byDriver.get(c.driver) ??
      { driver: c.driver, group: c.group, cases: 0, acted: 0, dismissed: 0, open: 0, measures: [], lastAction: null, mostRecent: c.openedAt.toISOString(), lastActedAt: 0 }
    e.cases++
    if (c.openedAt.toISOString() > e.mostRecent) e.mostRecent = c.openedAt.toISOString()
    if (c.action && c.actedAt && c.actedAt.getTime() > e.lastActedAt) { e.lastAction = c.action; e.lastActedAt = c.actedAt.getTime() }
    if (!c.actedAt) e.open++
    if (c.action && NO_ACTION.test(c.action)) e.dismissed++
    else if (c.action) {
      e.acted++
      if (!e.measures.includes(c.action)) e.measures.push(c.action)
    }
    byDriver.set(c.driver, e)
  }
  return [...byDriver.values()]
    .filter((e) => e.cases >= REPEAT_CASES)
    .sort((a, b) => b.cases - a.cases)
    .map(({ lastActedAt: _t, ...e }) => e)
}

/**
 * Does the ladder work? The re-offence rate after action (definition 6).
 *
 * Cohort: drivers subject to a GENUINE action in the month ending OBSERVE_DAYS
 * ago, each then watched for a full OBSERVE_DAYS. A driver closed as "no
 * action needed" was not actioned and is not in it.
 */
function effectOfAction (cases90: ScopedCase[], to: Date): ConductDashboard['effect'] {
  const cohortTo = new Date(to.getTime() - OBSERVE_DAYS * DAY_MS)
  const cohortFrom = new Date(cohortTo.getTime() - OBSERVE_DAYS * DAY_MS)

  /** The driver's first case after `when`, inside the observation window. */
  const nextAfter = (driver: string, when: Date) => {
    const limit = new Date(when.getTime() + OBSERVE_DAYS * DAY_MS)
    return cases90
      .filter((c) => c.driver === driver && c.openedAt > when && c.openedAt <= limit)
      .sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime())[0] ?? null
  }

  // One row per driver: the first genuine action taken against them in the
  // cohort window. A driver actioned twice is one member, not two.
  const firstAction = new Map<string, ScopedCase>()
  for (const c of cases90) {
    if (!c.driver || !c.actedAt || NO_ACTION.test(c.action ?? '')) continue
    if (c.actedAt < cohortFrom || c.actedAt >= cohortTo) continue
    const held = firstAction.get(c.driver)
    if (!held || c.actedAt < (held.actedAt as Date)) firstAction.set(c.driver, c)
  }

  const drivers = [...firstAction.values()].map((c) => {
    const since = cases90.filter((x) =>
      x.driver === c.driver &&
      x.openedAt > (c.actedAt as Date) &&
      x.openedAt <= new Date((c.actedAt as Date).getTime() + OBSERVE_DAYS * DAY_MS)).length
    const next = nextAfter(c.driver, c.actedAt as Date)
    return {
      driver: c.driver,
      group: c.group,
      action: c.action ?? '',
      actedAt: (c.actedAt as Date).toISOString(),
      since,
      daysTo: next ? Number(((next.openedAt.getTime() - (c.actedAt as Date).getTime()) / DAY_MS).toFixed(1)) : null,
    }
  }).sort((a, b) => b.since - a.since)

  const again = drivers.filter((r) => r.since > 0)
  const gaps = again.map((r) => r.daysTo).filter((n): n is number => n != null).sort((a, b) => a - b)

  const byAction = tally(drivers, (r) => r.action).map(([action]) => {
    const rows = drivers.filter((r) => r.action === action)
    const re = rows.filter((r) => r.since > 0).length
    return { action, drivers: rows.length, again: re, rate: pct(re, rows.length) }
  })

  // Drivers NOT actioned in the same window, for contrast. Observed, not
  // controlled — the worst drivers are the likeliest to be actioned, which
  // pushes the actioned group's rate up. The page says so.
  const notActioned = new Map<string, ScopedCase>()
  for (const c of cases90) {
    if (!c.driver || firstAction.has(c.driver)) continue
    if (c.actedAt && !NO_ACTION.test(c.action ?? '')) continue
    if (c.openedAt < cohortFrom || c.openedAt >= cohortTo) continue
    const held = notActioned.get(c.driver)
    if (!held || c.openedAt < held.openedAt) notActioned.set(c.driver, c)
  }
  const controlRows = [...notActioned.values()].map((c) => !!nextAfter(c.driver, c.openedAt))

  // Drivers actioned more than REPEAT_CASES times in the 90 days: the measure
  // is not working for them and a different step is called for.
  const actionsPer = new Map<string, { driver: string; group: string | null; actions: number; measures: string[] }>()
  for (const c of cases90) {
    if (!c.driver || !c.actedAt || NO_ACTION.test(c.action ?? '')) continue
    const e = actionsPer.get(c.driver) ?? { driver: c.driver, group: c.group, actions: 0, measures: [] }
    e.actions++
    if (c.action && !e.measures.includes(c.action)) e.measures.push(c.action)
    actionsPer.set(c.driver, e)
  }

  return {
    cohort: drivers.length,
    reoffended: again.length,
    rate: pct(again.length, drivers.length),
    medianDays: gaps.length ? gaps[Math.floor(gaps.length / 2)] : null,
    byAction,
    control: {
      drivers: controlRows.length,
      again: controlRows.filter(Boolean).length,
      rate: pct(controlRows.filter(Boolean).length, controlRows.length),
    },
    drivers,
    repeatedlyActioned: [...actionsPer.values()]
      .filter((e) => e.actions > REPEAT_CASES)
      .sort((a, b) => b.actions - a.actions),
  }
}

/** Hours from a case opening to its first recorded action, or null for none yet. */
function firstActionHours (c: ScopedCase): number | null {
  return c.actedAt ? Math.max(0, (c.actedAt.getTime() - c.openedAt.getTime()) / 3_600_000) : null
}

/** A first action within FIRST_ACTION_HOURS. "No action needed" is a response too. */
function onTime (c: ScopedCase): boolean {
  const h = firstActionHours(c)
  return h != null && h <= FIRST_ACTION_HOURS
}

/** The median of the numbers given, to one decimal; nulls are left out. */
function median (xs: Array<number | null>): number | null {
  const v = xs.filter((x): x is number => x != null).sort((a, b) => a - b)
  if (!v.length) return null
  const m = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2
  return Number(m.toFixed(1))
}

/** The Monday (fleet day key) of the week a fleet day falls in. */
function mondayOf (dayKey: string): string {
  const t = Date.parse(`${dayKey}T00:00:00Z`)
  const back = (new Date(t).getUTCDay() + 6) % 7
  return new Date(t - back * DAY_MS).toISOString().slice(0, 10)
}

/**
 * TREND_WEEKS weeks, Monday to Sunday, the last holding the period's end.
 * Reported counts cases by the day they opened; actioned counts genuine
 * actions by the day they were recorded (the sample's reading: a week's
 * bar of actions can include cases reported the week before).
 */
function weekly (cases90: ScopedCase[], to: Date) {
  const lastMonday = mondayOf(fleetDay(new Date(to.getTime() - 1)))
  const weeks = Array.from({ length: TREND_WEEKS }, (_, i) =>
    new Date(Date.parse(`${lastMonday}T00:00:00Z`) - (TREND_WEEKS - 1 - i) * 7 * DAY_MS).toISOString().slice(0, 10))
  return weeks.map((weekStart) => {
    const reported = cases90.filter((c) => mondayOf(fleetDay(c.openedAt)) === weekStart)
    const actioned = cases90.filter((c) =>
      c.actedAt && !NO_ACTION.test(c.action ?? '') && c.action && mondayOf(fleetDay(c.actedAt)) === weekStart)
    return {
      weekStart,
      reported: reported.length,
      actioned: actioned.length,
      medianHours: median(reported.map(firstActionHours)),
    }
  })
}

/**
 * What is wrong with a closed case's record, if anything. One issue per case,
 * the plainest first:
 *   · closed with no action recorded at all
 *   · "No action needed" with no reason given
 *   · an action with no note of what was done
 *   · an action with a note that says nothing ("ok", "done")
 */
function qualityIssue (c: ScopedCase): 'closedNoAction' | 'noReason' | 'blank' | 'vague' | null {
  if (c.status !== 'done') return null
  if (!c.action) return 'closedNoAction'
  if (NO_ACTION.test(c.action)) return c.note ? null : 'noReason'
  if (!c.note) return 'blank'
  return VAGUE_NOTE.test(c.note) || c.note.split(/\s+/).length < 2 ? 'vague' : null
}

const ISSUE_WORDS = {
  closedNoAction: 'Closed with no action',
  noReason: 'No action, no reason given',
  blank: 'Blank action note',
  vague: 'Vague action note',
} as const

function quality (cases: ScopedCase[], groups: string[], full = false): ConductDashboard['quality'] {
  const rows = cases.map((c) => ({ c, issue: qualityIssue(c) }))
  const flaggedRows = rows.filter((r) => r.issue)
  const byGroup = groups.map((group) => {
    const mine = rows.filter((r) => r.c.group === group)
    const n = (k: string) => mine.filter((r) => r.issue === k).length
    const flagged = mine.filter((r) => r.issue).length
    return {
      group,
      blank: n('blank'), vague: n('vague'), closedNoAction: n('closedNoAction'), noReason: n('noReason'),
      flagged, cases: mine.length, share: pct(flagged, mine.length),
    }
  }).filter((g) => g.flagged > 0).sort((a, b) => b.flagged - a.flagged)
  return {
    cases: cases.length,
    flagged: flaggedRows.length,
    byGroup,
    events: flaggedRows
      .sort((a, b) => b.c.openedAt.getTime() - a.c.openedAt.getTime())
      .slice(0, full ? undefined : FLAGGED_LIST)
      .map(({ c, issue }) => ({
        openedAt: c.openedAt.toISOString(), plate: c.plate, group: c.group, driver: c.driver,
        status: c.status, action: c.action, issue: ISSUE_WORDS[issue as keyof typeof ISSUE_WORDS],
      })),
  }
}

/** Who gave the feedback, as the operator typed it, most cases first. */
function feedback (cases: ScopedCase[]): ConductDashboard['feedback'] {
  const by = new Map<string, { name: string; cases: number; mostRecent: string }>()
  for (const c of cases) {
    if (!c.feedbackBy) continue
    const key = c.feedbackBy.toLowerCase()
    const when = (c.actedAt ?? c.openedAt).toISOString()
    const e = by.get(key) ?? { name: c.feedbackBy, cases: 0, mostRecent: when }
    e.cases++
    if (when > e.mostRecent) e.mostRecent = when
    by.set(key, e)
  }
  return [...by.values()].sort((a, b) => b.cases - a.cases || b.mostRecent.localeCompare(a.mostRecent))
}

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
 * 1. A BREACH IS A DRIVER CONDUCT INCIDENT, counted as the Driver conduct
 *    report counts it (conduct-incidents.ts; operator, 15 Dec 2026: "make
 *    sure that the conduct report reflect what is on the driver conduct").
 *    Six kinds: harsh acceleration, braking and cornering, no seatbelt, on
 *    phone, camera covered. Overspeeding is the Overspeeding report's, not
 *    conduct's. The first pages counted five kinds of their own (overspeed
 *    in, harsh braking and camera covered out) and read 1,871 breaches for a
 *    week the report put at 1,270 incidents.
 *
 * 2. THE PERIOD IS FLEET DAYS AND A CASE BELONGS TO ITS DAY. "7 days" is
 *    today and the six days before it, from midnight, as the Reports page
 *    opens; it was 168 hours back from now, which took in part of an eighth
 *    day. A follow-up case is one vehicle on one fleet day, and is in the
 *    period when its day is (the report's periodCases), not when it opened.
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
 *    report. Without the coverage line, "incidents down 359" cannot be told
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
import { pairedCameraCount } from '../dashcam/dashcam.service.js'
import { listedGroupOf } from './fleet-groups.js'
import { REAL_CASES } from './driver-conduct.service.js'
import {
  unitsOf, unitFinder, keyOf, fleetDayKey, DASHCAM_REACH_DAYS, KINDS, KIND_NAMES, type Kind,
} from './conduct-incidents.js'

/** Nairobi is UTC+3 all year; a fleet day runs midnight to midnight there. */
const EAT_MS = 3 * 60 * 60 * 1000
const DAY_MS = 86_400_000

/** A closed case that took no measure against the driver. */
const NO_ACTION = /no action/i

/**
 * A case counts as actioned when its feedback column names someone: the
 * operator's rule, 15 Dec 2026 ("the number of actioned should be the number
 * of cases that have value in the feedback provided by column"). Recording an
 * action was the old test, and it asked only whether a supervisor had typed
 * something into his own form; this asks whether the case went back to anyone.
 *
 * Measured over all 16,698 stored cases on the day it was chosen:
 *   1,007 have both an action and feedback
 *     257 have an action recorded but no feedback  (no longer actioned)
 *     423 have feedback but no action, every one of them closed
 *         "No action needed"                       (now actioned)
 *
 * Any value counts, placeholders included: "None" and "Not applicable" are
 * feedback that someone gave. That was chosen deliberately over a test that
 * strips them, which would have read 869 instead of 1,430.
 *
 * It is used EVERYWHERE, the Effect panel's cohort included (operator,
 * 16 Dec 2026). That panel held out until then, on the argument that it asks
 * whether a driver was disciplined rather than whether anyone wrote a name
 * down; but a report whose every figure is one population and whose last panel
 * is another cannot be read as one report, and its ten drivers against the
 * card's seven cases was the question that settled it.
 */
const ACTIONED = (c: { feedbackBy: string }) => c.feedbackBy.length > 0

/**
 * A case is CLOSED when feedback was given, and by nothing else.
 *
 * The `status` column plays no part (operator, 16 Dec 2026: "of the 1042, the
 * only figure that we are interested in are the 7 that were closed, disregard
 * the column done"). It had drifted away from what his operators mean by
 * closed: measured on Kabras over 17 Nov - 16 Dec 2026, 128 cases carried
 * status 'done' while 24 carried a feedback name, so the two columns disagreed
 * on more than a hundred cases in one month on one fleet.
 *
 * `stillOpen` and `overdue` follow from it, so the cards on the row are all
 * slices of the same test instead of two different ones side by side.
 */
const CLOSED = ACTIONED

/**
 * A case is SHARED on WhatsApp (operator, 21 Dec 2026) when any of:
 *   - someone marked it shared (`sharedAt`, the site's Mark as shared);
 *   - an operator logged On phone, No seatbelt or Camera covered for its
 *     plate on its day: they reported it already (`logged`);
 *   - it has feedback: "as long as it has a feedback provided by value then
 *     it means it was shared on whatsapp".
 * So every actioned case is a shared one, and Action taken as a share of the
 * shared cases never passes 100%.
 */
const SHARED = (c: { feedbackBy: string; sharedAt: Date | null; logged: boolean }) =>
  ACTIONED(c) || c.sharedAt != null || c.logged

/**
 * A DASHCAM case: one with a no seatbelt, on phone or camera covered incident
 * (an operator's logged one included), whatever else it has. These are what go
 * on WhatsApp; a case of system incidents only (harsh acceleration, braking,
 * cornering) goes by the email report (operator, 21 Dec 2026). Shared and
 * actioned-of-shared are read over dashcam cases only, so the two percentages
 * are shared ÷ dashcam cases and actioned ÷ shared, 70% the target for both.
 */
const DASHCAM = (c: { counts: Record<Kind, number>; logged: boolean }) =>
  c.counts.seatbelt + c.counts.phone + c.counts.covered > 0 || c.logged

/** The sharing figures of a set of cases: the fleet's, or one group's. */
function sharing (list: Array<{ counts: Record<Kind, number>; logged: boolean; feedbackBy: string; sharedAt: Date | null }>) {
  const dashcam = list.filter(DASHCAM)
  const shared = dashcam.filter(SHARED)
  const sharedActed = shared.filter(ACTIONED)
  return {
    dashcamCases: dashcam.length,
    systemOnlyCases: list.length - dashcam.length,
    shared: shared.length,
    sharedActed: sharedActed.length,
    sharedRate: pct(shared.length, dashcam.length),
    sharedActionRate: pct(sharedActed.length, shared.length),
  }
}

/** The logged kinds that share a case; "other" counts nothing and shares nothing. */
const SHARING_KINDS = ['phone', 'seatbelt', 'covered']

/** Hours before an open case counts as overdue. Not a policy anyone has set. */
export const OVERDUE_HOURS = 48
/** Cases in 30 days that make a driver a repeat offender. Not set either. */
export const REPEAT_CASES = 3
/** Days a driver is watched after an action, and the length of the cohort window. */
export const OBSERVE_DAYS = 30
/**
 * Whole days behind the trend line: those inside the dashcam's reach from
 * now, so no day on the line has lost its seatbelt, phone and camera counts
 * to the reach (the report would show those days without them, and the line
 * would seem to rise where the counting began).
 */
export const TREND_DAYS = DASHCAM_REACH_DAYS - 1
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
  // Today and the N-1 days before it, from midnight: the days the Reports
  // page opens on (new-ui lastSevenDays), not N times 24 hours back from now.
  const days = p.days ?? 7
  const from = new Date(dayStart(fleetDay(now)).getTime() - (days - 1) * DAY_MS)
  return { windows: [{ from, to: now }], days, dates: null }
}

// ── what the endpoint answers with ──────────────────────────────────────────

export interface ConductDashboard {
  /** `dates` is the set of separate days picked, or null for one stretch. */
  meta: {
    from: string; to: string; days: number; dates: string[] | null; builtAt: string; organisation: { id: string; name: string }
    /** The dashcam alarms count from here (the report's reach); null when the whole period is inside it. */
    dashcamFrom: string | null
    /** Harsh cornering is counted: the period is a day or less, as on the report. */
    cornerCounted: boolean
    /** The organisation has dashcams paired; without them no seatbelt, phone or cover alarm can exist. */
    dashcams: boolean
    /** The dashcam alarms could not be read: those kinds count only what operators logged, as on the report. */
    dashcamFailed: boolean
  }
  coverage: {
    activeUnits: number
    reportingUnits: number
    reportingUnitsPrev: number
    percent: number | null
    byGroup: Record<string, { active: number; reporting: number }>
  }
  kpis: {
    /** The Driver conduct report's incidents in the period. */
    breaches: number
    /** The same before, counted the same way; null where the dashcam's reach makes the two unlike. */
    breachesPrev: number | null
    /** Vehicles in the period, as the report's strip counts its rows (one with only an operator's entry is one). */
    vehicles: number
    /** Incidents operators logged by hand that no camera alarm already counted. */
    logged: number
    cases: number
    acted: number
    /** Cases with a dashcam incident (DASHCAM), and the rest: system incidents only. */
    dashcamCases: number
    systemOnlyCases: number
    /** Dashcam cases shared on WhatsApp (SHARED): marked, logged by an operator, or with feedback. */
    shared: number
    /** Of those, the ones with feedback (ACTIONED). */
    sharedActed: number
    /** Shared ÷ dashcam cases, and actioned ÷ shared: the Supervisor Action card's two percentages. */
    sharedRate: number | null
    sharedActionRate: number | null
    dismissed: number
    stillOpen: number
    overdue: number
    repeatOffenders: number
    km: number
    ratePer1000: number | null
    actionRate: number | null
  }
  /** The report's six kinds in its order, each with the vehicles behind it. */
  breachesByType: Array<{ type: string; count: number; vehicles: number }>
  /** The same incidents under the two families the report groups them by. */
  breachFamilies: Array<{ family: string; count: number; vehicles: number }>
  groups: Array<{
    group: string
    breaches: number
    cases: number
    acted: number
    dismissed: number
    overdue: number
    actionRate: number | null
    /** The group's sharing figures (`sharing`), as the Supervisor Action card
     *  reads them fleet-wide — what the group cards and their sentence read
     *  (operator, 21 Dec 2026). */
    dashcamCases: number
    systemOnlyCases: number
    shared: number
    sharedActed: number
    sharedRate: number | null
    sharedActionRate: number | null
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
  weekly: Array<{ weekStart: string; reported: number; actioned: number; dashcam: number; system: number; medianHours: number | null }>
  /** Closed cases whose record says too little: per group, and the cases themselves. */
  quality: {
    cases: number
    flagged: number
    byGroup: Array<{ group: string; blank: number; vague: number; closedNoAction: number; noReason: number; flagged: number; cases: number; share: number | null }>
    events: Array<{ openedAt: string; plate: string; group: string | null; driver: string; status: string; action: string | null; issue: string }>
  }
  /** Who gave the feedback recorded on cases in the period. */
  feedback: Array<{ name: string; cases: number; mostRecent: string }>
  daily: Array<{ day: string; breaches: number; dashcam: number; system: number; actioned: number; average: number | null }>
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
  /** untypedAlarms: dashcam alarms VSS gave no type for, which no kind counts (the report says so too). */
  integrity: { casesWithoutDriver: number; casesOnOtherFleets: number; untypedAlarms: number }
}

interface ScopedCase {
  /** The fleet day the case is about, YYYY-MM-DD. */
  day: string
  /** The unit the case was raised against, for counting vehicles per kind. */
  unitKey: string
  /** What the case was raised for: the six kinds, as the operator's report found them. */
  counts: Record<Kind, number>
  plate: string
  group: string | null
  driver: string
  openedAt: Date
  status: string
  action: string | null
  actedAt: Date | null
  note: string
  feedbackBy: string
  /** When someone marked it shared on WhatsApp, else null. */
  sharedAt: Date | null
  /** An operator logged a sharing kind for its plate on its day. */
  logged: boolean
}

/**
 * Every figure on the Driver Conduct dashboard, for one organisation and one
 * period: the last `days` days, a range of days or a set of separate days
 * (periodWindows). `full` lists every flagged case, not the FLAGGED_LIST most
 * recent: the whole-list report (operator, 15 Dec 2026). History beyond it is read only where a panel needs it (90
 * days of cases for the cohort, TREND_DAYS of incidents for the trend line), counted back from its end.
 */
export async function getConductDashboard (orgId: string, period: PeriodInput, opts: { full?: boolean } = {}): Promise<ConductDashboard> {
  const org = await prisma.organisation.findUnique({
    where: { id: orgId },
    select: { id: true, code: true, name: true },
  })
  if (!org) throw new NotFoundError('Organisation not found')

  const now = new Date()
  const nowMs = now.getTime()
  const reach = nowMs - DASHCAM_REACH_DAYS * DAY_MS
  // Read before the windows are laid out: whether this organisation has
  // cameras paired decides whether the period before it can be compared at
  // all, and so whether it is worth reading. One indexed count.
  const cameras = await pairedCameraCount(orgId, null).catch(() => 0)
  const { windows, days, dates } = periodWindows(period, now)
  const from = windows[0].from
  const to = windows[windows.length - 1].to
  // The period before: every window moved back by the whole span, so a range
  // is compared with the same length before it, and separate days with the
  // same days one span earlier. For "last N days" this is the N days before.
  const spanMs = Math.max(DAY_MS, to.getTime() - from.getTime())
  const shifted = windows.map((w) => ({ from: new Date(w.from.getTime() - spanMs), to: new Date(w.to.getTime() - spanMs) }))
  // ...but only where the page can show it. A period whose comparison begins
  // before the dashcam's reach has lost its seatbelt, phone and cover counts,
  // so `comparable` below threw that comparison away while the report had
  // still paid to read it: on a month for an organisation with cameras, two
  // reads of history (a second pass over vehicle_telemetries, and the harsh
  // events back to the comparison's start) for a figure nobody ever saw. It
  // is measured, not supposed: the second telemetry pass alone took 54.5 s of
  // the 55 s statement_timeout on 15 Dec 2026, which is what began answering
  // 500 for a month (operator: "why now if i try to run the report for a
  // month i get this error"). Where there is nothing to show, the report now
  // reads the period it was asked for and nothing else.
  // The rule is the one `comparable` already applied below, moved ahead of
  // the reads so that a comparison which will be thrown away is never paid
  // for in the first place.
  const comparing = cameras === 0 || shifted[0]!.from.getTime() >= reach
  const prevWindows = comparing ? shifted : []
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
  // An organisation that sends its own fleet list (Menengai) is grouped by it,
  // its unlisted vehicles under Other (operator, 22 Dec 2026); every other by
  // vehicle type.
  const listed = listedGroupOf(org.code)
  const groupById = new Map<string, string>()
  const activeByGroup = new Map<string, number>()
  for (const v of vehicles) {
    const g = listed ? listed(v) : groupOf(v, isPrime)
    groupById.set(v.id, g)
    activeByGroup.set(g, (activeByGroup.get(g) ?? 0) + 1)
  }
  // The Driver conduct report's units: the vehicles under one plate are one,
  // keyed as its follow-up cases are ("<unit key>|<day>")
  const units = unitsOf(vehicles)
  const groupByUnit = new Map(units.map((u) => [u.key, groupById.get(u.vehicles[0]!.id) ?? null]))
  /** Definition 4: is this case about one of our units? The report's own test (its unit key in scope). */
  const ours = (c: { unitKey: string }) => groupByUnit.has(c.unitKey)

  // ── coverage (definition 7) ──────────────────────────────────────────────
  // vehicle_telemetries carries no organisation_id of its own, so this joins
  // through vehicles. One grouped aggregate over an indexed captured_at.
  // The question is "which units reported at all", and it was answered by
  // reading every ping they sent and then DISTINCT-ing them: on a month for
  // Sukari (644 units, vehicle_telemetries at 117 M rows) that is tens of
  // millions of index entries read to produce 234 ids, and it timed out at
  // the 55 s statement_timeout. Measured against live data, 15 Dec 2026:
  //
  //   JOIN vehicles, DISTINCT over the month   54,529 ms   234 units
  //   vehicle_id IN (644 ids), DISTINCT        47,756 ms   234 units
  //   EXISTS per unit (below)                      115 ms  234 units
  //
  // EXISTS stops at the first row each unit sent, so it is one short index
  // probe per unit rather than a month-long scan. Same table, same index,
  // same answer - the DISTINCT was doing all the work for nothing.
  const vehicleIds = vehicles.map((v) => v.id)
  const reporting = vehicleIds.length === 0 ? [] : await prisma.$queryRaw<Array<{ vehicle_id: string }>>`
    SELECT v.id AS vehicle_id
      FROM unnest(${vehicleIds}::text[]) AS v(id)
     WHERE EXISTS (
       SELECT 1 FROM vehicle_telemetries t
        WHERE t.vehicle_id = v.id
          AND t.captured_at >= ${from}
          AND t.captured_at <  ${to}
          AND ${sqlWithin('t.captured_at', windows)})`
  const reportingByGroup = new Map<string, number>()
  for (const r of reporting) {
    const g = groupById.get(r.vehicle_id)
    if (g) reportingByGroup.set(g, (reportingByGroup.get(g) ?? 0) + 1)
  }

  const prevRows = !comparing || vehicleIds.length === 0 ? [] : await prisma.$queryRaw<Array<{ units: bigint }>>`
    SELECT count(*) AS units
      FROM unnest(${vehicleIds}::text[]) AS v(id)
     WHERE EXISTS (
       SELECT 1 FROM vehicle_telemetries t
        WHERE t.vehicle_id = v.id
          AND t.captured_at >= ${prevWindows[0]!.from}
          AND t.captured_at <  ${prevWindows[prevWindows.length - 1]!.to}
          AND ${sqlWithin('t.captured_at', prevWindows)})`
  const prevUnits = Number(prevRows[0]?.units ?? 0)

  // ── incidents, as the report counts them: from the cases, and nothing else ─
  //
  // The three feeds this used to read — the dashcam alarms (VSS), the harsh
  // driving notifications and the cornering events — are gone (operator,
  // 16 Dec 2026: "yes drop them"). Every figure on the report comes from the
  // cases now, so the reads fed nothing but two footnotes about how the FEEDS
  // were counted, which the report no longer does. They were the slow part:
  // the dashcam read walks every paired device, and on a local server without
  // Redis it goes to live VSS once per run.
  const trendSpan = trendWindow(to, now)

  // ── cases: ninety days of them, by their day, scoped and regrouped
  // (definitions 2, 4 and 5) ────────────────────────────────────────────────
  const firstDay = fleetDay(from)
  const lastDay = fleetDay(new Date(to.getTime() - 1))
  const picked = dates ? new Set(dates) : null
  /** The report's periodCases: a case is in the period when its fleet day is. */
  const dayInPeriod = (d: string) => (picked ? picked.has(d) : d >= firstDay && d <= lastDay)
  const rawCases = await prisma.driverConductCase.findMany({
    where: { organisationId: orgId, ...REAL_CASES, day: { gte: fleetDay(ninetyFrom), lte: lastDay } },
    select: {
      day: true, unitKey: true, plate: true, driver: true, openedAt: true, status: true,
      action: true, actedAt: true, note: true, feedbackBy: true, sharedAt: true,
      accel: true, brake: true, corner: true, seatbelt: true, phone: true, covered: true,
    },
  })
  // What operators logged that shares a case: "<unit key>|<fleet day>", the
  // unit found as the report finds it (vehicle, else plate), else the plate's
  // own key. The same ninety days as the cases, a day either side for the
  // Nairobi offset.
  const sharingLogs = await prisma.operatorIncident.findMany({
    where: {
      organisationId: orgId, kind: { in: SHARING_KINDS },
      at: { gte: new Date(ninetyFrom.getTime() - DAY_MS), lt: new Date(to.getTime() + DAY_MS) },
    },
    select: { vehicleId: true, plate: true, at: true },
  })
  const findUnit = unitFinder(units)
  const loggedOn = new Set(sharingLogs.map((e) =>
    `${findUnit(e)?.u.key ?? keyOf(e.plate)}|${fleetDay(e.at)}`))
  const casesOnOtherFleets = rawCases.filter((c) => dayInPeriod(c.day) && !ours(c)).length
  // Every case, handled or not, with the unhandled ones marked rather than
  // dropped (operator, 15 Dec 2026: "keep every case and mark the unhandled
  // ones instead"). Tried the other way the same evening - the report scoped
  // to closed cases alone - and it hid what matters: Sukari's last two days
  // held 128 cases with nothing done on any of them, and the chart drew a
  // zero where the real story was 128 untouched. `stillOpen` and `overdue`
  // are what mark them.
  const cases90: ScopedCase[] = rawCases
    .filter(ours)
    .map((c) => ({
      day: c.day,
      unitKey: c.unitKey,
      counts: { accel: c.accel, brake: c.brake, corner: c.corner, seatbelt: c.seatbelt, phone: c.phone, covered: c.covered },
      plate: c.plate,
      group: groupByUnit.get(c.unitKey) ?? null,
      driver: (c.driver ?? '').trim(),
      openedAt: c.openedAt,
      status: c.status,
      action: c.action,
      actedAt: c.actedAt,
      note: (c.note ?? '').trim(),
      feedbackBy: (c.feedbackBy ?? '').trim(),
      sharedAt: c.sharedAt,
      logged: loggedOn.has(`${c.unitKey}|${c.day}`),
    }))
  const cases30 = cases90.filter((c) => c.day >= fleetDay(thirtyFrom))
  // The report covers the cases somebody closed, and nothing else: the
  // "Actions taken" tab of the workbook the operator works from, for the
  // range he picks (15 Dec 2026, "use action taken tab", "we should not
  // include other cases outside this"). A case nobody has touched is not on
  // that tab and is not on this report, so `stillOpen` and `overdue` are
  // necessarily 0 here - the page no longer says how much was left undone.
  const cases = cases90.filter((c) => dayInPeriod(c.day))

  // ── every incident figure on the report, from the cases ──────────────────
  const counted = tallyCases(cases)
  const prevCases = comparing
    ? cases90.filter((c) => prevWindows.some((w) => {
      const d = fleetDay(w.from)
      const dTo = fleetDay(new Date(w.to.getTime() - 1))
      return c.day >= d && c.day <= dTo
    }))
    : []
  const breachesPrev = comparing ? tallyCases(prevCases).total : null
  const incidentsByGroup = new Map<string, number>()
  for (const c of cases) {
    if (!c.group) continue
    const n = KINDS.reduce((t, k) => t + (c.counts[k] ?? 0), 0)
    if (n) incidentsByGroup.set(c.group, (incidentsByGroup.get(c.group) ?? 0) + n)
  }

  // Still read off `status`, and only for this: "No action needed" is about
  // what the quality panel says of a record somebody finished, not about the
  // count of open work. Untouched on 16 Dec 2026 because nobody asked for it.
  const closedByStatus = cases.filter((c) => c.status === 'done')
  const dismissed = closedByStatus.filter((c) => NO_ACTION.test(c.action ?? ''))
  // `acted` and `dismissed` no longer partition `closed`: a case closed with
  // "No action needed" and a name in feedback is in both. They are reported
  // side by side, never added together.
  const acted = cases.filter(ACTIONED)
  const stillOpen = cases.filter((c) => !CLOSED(c))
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
  // Whole fleet days only: the prototype drew the trailing days and the line
  // always fell at the right-hand end, because the last day was partial. A
  // period in the past ends its line on its own last day. Counted as the
  // period is, from the records read above.
  const daily = withMovingAverage(dailySeries(cases90, trendSpan))

  // ── four-period trend of cases raised and actioned ───────────────────────
  // Counted from the scoped cases already in memory, not re-queried; a case
  // falls in the period its day does, as in the period itself.
  const trend = []
  for (let w = 3; w >= 0; w--) {
    const wTo = new Date(to.getTime() - w * spanMs)
    const wFrom = new Date(wTo.getTime() - spanMs)
    const a = fleetDay(wFrom)
    const b = fleetDay(new Date(wTo.getTime() - 1))
    const inWeek = cases90.filter((c) => c.day >= a && c.day <= b)
    trend.push({
      from: wFrom.toISOString(),
      to: wTo.toISOString(),
      cases: inWeek.length,
      actioned: inWeek.filter(ACTIONED).length,
    })
  }

  return {
    meta: {
      from: from.toISOString(), to: to.toISOString(), days, dates,
      builtAt: now.toISOString(),
      organisation: { id: org.id, name: org.name },
      // As the report says it: before the reach only what operators logged counts
      // Both caveats were about reading the feeds: the dashcam's 14 days, and
      // cornering over a day or less. The figures come from the cases now, so
      // neither limits what the period shows and the report stops saying they
      // do (operator, 16 Dec 2026).
      dashcamFrom: null,
      cornerCounted: true,
      dashcams: cameras > 0,
      // Nothing is read from the dashcam feed any more, so it cannot fail.
      dashcamFailed: false,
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
      breaches: counted.total,
      breachesPrev,
      vehicles: counted.vehicles,
      // Operator entries were counted off the feeds; the cases do not record
      // which of their incidents an operator logged by hand.
      logged: 0,
      cases: cases.length,
      acted: acted.length,
      ...sharing(cases),
      dismissed: dismissed.length,
      stillOpen: stillOpen.length,
      overdue: overdue.length,
      repeatOffenders: repeatOffenders(cases30).length,
      km: Math.round(km),
      ratePer1000: km > 0 ? Number(((counted.total / km) * 1000).toFixed(2)) : null,
      actionRate: pct(acted.length, cases.length),
    },
    breachesByType: counted.byKind.map(({ type, count, vehicles: v }) => ({ type, count, vehicles: v })),
    breachFamilies: counted.families,
    groups: groupCards({ activeByGroup, reportingByGroup, incidentsByGroup, cases, kmByGroup, now }),
    handling: {
      targetHours: FIRST_ACTION_HOURS,
      overdueHours: OVERDUE_HOURS,
      medianFirstActionHours: median(cases.map(firstActionHours)),
      onTime: cases.filter(onTime).length,
      onTimeRate: pct(cases.filter(onTime).length, cases.length),
    },
    weekly: weekly(cases, from, to),
    quality: quality(cases, [...activeByGroup.keys()], opts.full === true),
    feedback: feedback(cases),
    daily,
    trend,
    // What was actually done, which is a different question from how many
    // cases were actioned: this stays on the action itself, so a case closed
    // "No action needed" is never listed here as an action taken, however its
    // feedback column reads.
    actionsByType: tally(
      closedByStatus.filter((c) => c.action && !NO_ACTION.test(c.action)), (c) => c.action as string)
      .map(([action, count]) => ({ action, count })),
    effect: effectOfAction(cases90, to),
    repeatOffenders: repeatOffenders(cases30),
    integrity: {
      casesWithoutDriver: cases.filter((c) => !c.driver).length,
      casesOnOtherFleets,
      // The untyped-alarm count came from the dashcam feed, which is no longer read.
      untypedAlarms: 0,
    },
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/**
 * The whole fleet days behind the trend line: TREND_DAYS of them, ending with
 * the period's last whole day. A period that runs to now ends its line
 * yesterday: today is not over.
 *
 * The line is NOT clipped to the period's own start, though the period is
 * what the page asked for. Tried on 15 Dec 2026 and reverted: TREND_DAYS is
 * 13, so on a month it already falls inside the period and clipping changes
 * nothing, while on a 7-day period it cut the line to 6 points and left the
 * 7-day moving average with no window to sit on, so it never drew at all.
 * The line needs its lead-in. A month reads no history for it either way.
 */
export function trendWindow (to: Date, now: Date): { from: number; to: number } {
  const end = to.getTime() < now.getTime() ? to.getTime() : dayStart(fleetDay(now)).getTime()
  return { from: end - TREND_DAYS * DAY_MS, to: end }
}

/**
 * The incidents a set of cases carries, by kind.
 *
 * EVERY figure on the report is counted from the cases and nothing else
 * (operator, 16 Dec 2026: "everything in the report should be based on the
 * first card"). A case stores what the operator's own report found on that
 * truck that day, so the counts have the period's dates on them and no
 * dependence on how far back a feed still reaches. Read off the feeds, the
 * camera kinds stopped at the dashcam's 14 days and a month-long period
 * showed a fortnight - which is what made the page unreadable.
 */
/** The two families the kinds fall into: what a camera saw, and what the tracker measured. */
const DASHCAM_KINDS: Kind[] = ['seatbelt', 'phone', 'covered']
const SYSTEM_KINDS: Kind[] = ['accel', 'brake', 'corner']
const sumKinds = (c: ScopedCase, kinds: Kind[]) => kinds.reduce((n, k) => n + (c.counts[k] ?? 0), 0)

function tallyCases (cases: ScopedCase[]) {
  const byKind = KINDS.map((k) => ({
    kind: k,
    type: KIND_NAMES[k],
    count: cases.reduce((n, c) => n + (c.counts[k] ?? 0), 0),
    vehicles: new Set(cases.filter((c) => (c.counts[k] ?? 0) > 0).map((c) => c.unitKey)).size,
  }))
  return {
    total: byKind.reduce((n, k) => n + k.count, 0),
    vehicles: new Set(cases.filter((c) => KINDS.some((k) => (c.counts[k] ?? 0) > 0)).map((c) => c.unitKey)).size,
    byKind,
    // Per family as well as per kind. The vehicle figure CANNOT be summed from
    // the kinds - one truck with a seatbelt alarm and a phone alarm is two
    // rows and one vehicle - so each family counts its own distinct units.
    families: [
      { family: 'Dashcam alarms', kinds: DASHCAM_KINDS },
      { family: 'System incidents', kinds: SYSTEM_KINDS },
    ].map(({ family, kinds }) => ({
      family,
      count: cases.reduce((n, c) => n + sumKinds(c, kinds), 0),
      vehicles: new Set(cases.filter((c) => sumKinds(c, kinds) > 0).map((c) => c.unitKey)).size,
    })),
  }
}

/** Incidents per fleet day over the trend window, from the cases' own days, a day with none at 0. */
function dailySeries (cases: ScopedCase[], span: { from: number; to: number }) {
  const per = new Map<string, { dashcam: number; system: number; actioned: number }>()
  const at = (day: string) => {
    let e = per.get(day)
    if (!e) per.set(day, (e = { dashcam: 0, system: 0, actioned: 0 }))
    return e
  }
  for (const c of cases) {
    const e = at(c.day)
    e.dashcam += sumKinds(c, DASHCAM_KINDS)
    e.system += sumKinds(c, SYSTEM_KINDS)
    // Actioned is cases, not incidents (operator, 16 Dec 2026): the bar beside
    // the two counts is how many of that day's cases somebody came back on.
    if (ACTIONED(c)) e.actioned += 1
  }
  const out: Array<{ day: string; breaches: number; dashcam: number; system: number; actioned: number }> = []
  for (let t = span.from; t < span.to; t += DAY_MS) {
    const day = fleetDayKey(t)
    const e = per.get(day) ?? { dashcam: 0, system: 0, actioned: 0 }
    out.push({ day, breaches: e.dashcam + e.system, ...e })
  }
  return out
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
function withMovingAverage<T extends { day: string; breaches: number }> (rows: T[]) {
  return rows.map((r, i, all) => {
    const slice = all.slice(Math.max(0, i - MA_WINDOW + 1), i + 1)
    const avg = slice.reduce((acc, x) => acc + x.breaches, 0) / slice.length
    return { ...r, average: i >= MA_WINDOW - 1 ? Number(avg.toFixed(1)) : null }
  })
}

function groupCards (input: {
  activeByGroup: Map<string, number>
  reportingByGroup: Map<string, number>
  incidentsByGroup: Map<string, number>
  cases: ScopedCase[]
  kmByGroup: Map<string, number>
  now: Date
}) {
  const { activeByGroup, reportingByGroup, incidentsByGroup, cases, kmByGroup, now } = input
  return [...activeByGroup.keys()].map((group) => {
    const gc = cases.filter((c) => c.group === group)
    const closedByStatus = gc.filter((c) => c.status === 'done')
    const acted = gc.filter(ACTIONED)
    const dismissed = closedByStatus.filter((c) => NO_ACTION.test(c.action ?? ''))
    // Closed means feedback given, as it does fleet-wide: the group rows are
    // the tiles broken up, and the two cannot answer differently.
    const open = gc.filter((c) => !CLOSED(c))
    const gkm = kmByGroup.get(group) ?? null
    const count = incidentsByGroup.get(group) ?? 0
    const late = (c: ScopedCase) => (now.getTime() - c.openedAt.getTime()) / 3_600_000 > OVERDUE_HOURS
    const done = gc.filter(CLOSED)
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
      ...sharing(gc),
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

  // One row per driver: the first case of theirs that was answered inside the
  // cohort window. A driver actioned twice is one member, not two.
  //
  // Answered means FEEDBACK WAS GIVEN, as it does everywhere else on the
  // report (operator, 16 Dec 2026). This was the last panel still counting on
  // the action column, which made its cohort a different population from the
  // one every card measures: ten drivers where the card read seven cases.
  const firstAction = new Map<string, ScopedCase>()
  for (const c of cases90) {
    if (!c.driver || !c.actedAt || !ACTIONED(c)) continue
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
    if (ACTIONED(c)) continue
    if (c.openedAt < cohortFrom || c.openedAt >= cohortTo) continue
    const held = notActioned.get(c.driver)
    if (!held || c.openedAt < held.openedAt) notActioned.set(c.driver, c)
  }
  const controlRows = [...notActioned.values()].map((c) => !!nextAfter(c.driver, c.openedAt))

  // Drivers actioned more than REPEAT_CASES times in the 90 days: the measure
  // is not working for them and a different step is called for.
  const actionsPer = new Map<string, { driver: string; group: string | null; actions: number; measures: string[] }>()
  for (const c of cases90) {
    if (!c.driver || !c.actedAt || !ACTIONED(c)) continue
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
 * The weeks the period covers, Monday to Sunday, the last holding its end.
 * Both bars count a case by the day it OPENED, so the pair of bars in a week
 * is that week's cases and how many of them carry feedback, and the actioned
 * bars add up to the Action taken tile.
 *
 * Actioned was counted by the day the action was recorded until 15 Dec 2026.
 * That is defensible on its own - it says what was done that week - but it
 * puts a case opened in October into a November bar, so the chart totalled 11
 * while the tile beside it read 7, and the operator rightly called it: "action
 * taken not matching whats in the graph". One clock for both.
 *
 * It drew TREND_WEEKS fixed weeks until 15 Dec 2026, which reached outside
 * the period on a short one and cut it short on a long one; the operator was
 * reading bars of 223 and 276 on a report whose own total was 381 ("some
 * components are still holding the huge data"). At most TREND_WEEKS are
 * drawn, so a long range stays legible.
 */
/*
 * Counted on the case's FLEET DAY and over the PERIOD'S cases only (operator,
 * 16 Dec 2026). It used `openedAt` over ninety days of cases, which made the
 * chart disagree with the cards twice over: a week that straddles the start of
 * the period carried the days before it (Sukari's 16 Nov case, so the bars read
 * 8 where the card read 7), and a case raised late at night for the previous
 * day fell in a different week from the one every card puts it in.
 */
function weekly (cases: ScopedCase[], from: Date, to: Date) {
  const lastMonday = mondayOf(fleetDay(new Date(to.getTime() - 1)))
  const firstMonday = mondayOf(fleetDay(from))
  const span = Math.round((Date.parse(`${lastMonday}T00:00:00Z`) - Date.parse(`${firstMonday}T00:00:00Z`)) / (7 * DAY_MS))
  const count = Math.max(1, Math.min(TREND_WEEKS, span + 1))
  const weeks = Array.from({ length: count }, (_, i) =>
    new Date(Date.parse(`${lastMonday}T00:00:00Z`) - (count - 1 - i) * 7 * DAY_MS).toISOString().slice(0, 10))
  return weeks.map((weekStart) => {
    const reported = cases.filter((c) => mondayOf(c.day) === weekStart)
    const actioned = reported.filter(ACTIONED)
    return {
      weekStart,
      reported: reported.length,
      actioned: actioned.length,
      dashcam: reported.reduce((n, c) => n + sumKinds(c, DASHCAM_KINDS), 0),
      system: reported.reduce((n, c) => n + sumKinds(c, SYSTEM_KINDS), 0),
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

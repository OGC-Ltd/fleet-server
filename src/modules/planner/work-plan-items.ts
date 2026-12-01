/**
 * FactorySuite work plan lines as items the watch keeps, one row per plan
 * line. Pure.
 *
 * Operator 2026-11-19: "if an item was drafted and awaiting approval we should
 * update it based on the new changes either accepted or rejected no point of
 * having duplicates records", and "do not restrict … let it be dynamic but
 * ensure that we don't get a duplicated on the plan line".
 *
 * So an item is a plan line, keyed by FactorySuite's own line id: a line on a
 * pending plan is updated in place when the plan is approved or rejected, or
 * when the line is edited, and the same line is never kept twice. A machine
 * can be on any number of plans and shifts; each of its lines is its own item.
 */

import type { RaiFactorySuiteWorkPlanLine, RaiFactorySuiteWorkPlanRow } from '../../providers/raifactorysuite/raifactorysuite.client.js'
import { requestKey } from './work-plan-match.js'

/** A plan line as the watch keeps it, with the plan fields it needs. */
export interface WorkPlanItem {
  /** FactorySuite's line id: one item per plan line. */
  lineId: string
  day: string
  machine: string
  shiftNo: number | null
  planId: string
  planCode: string
  department: string | null
  /** The plan's status: what the item is now (DRAFT, SUBMITTED, APPROVED, REJECTED, CANCELLED). */
  status: string
  taskId: string | null
  /** The line as FactorySuite returned it, for the field comparison. */
  line: RaiFactorySuiteWorkPlanLine
  reviewedBy: string | null
  reviewedAt: string | null
}

/**
 * Every active line of these plans as one item. A line id that comes back
 * twice in one read (FactorySuite repeating a row) is kept once, the first.
 */
export function itemsFromPlans(plans: RaiFactorySuiteWorkPlanRow[]): WorkPlanItem[] {
  const byLine = new Map<string, WorkPlanItem>()
  for (const p of plans) {
    for (const l of p.lines ?? []) {
      if (l.active === false || !l.id || byLine.has(l.id)) continue
      byLine.set(l.id, {
        lineId: l.id, day: p.startDate, machine: l.machine, shiftNo: l.shiftNo ?? null,
        planId: p.id, planCode: p.planCode, department: p.department ?? null, status: p.status,
        taskId: l.taskId ?? null, line: l,
        reviewedBy: p.reviewedBy ?? null, reviewedAt: p.reviewedAt ?? null,
      })
    }
  }
  return [...byLine.values()]
}

/** Line fields compared, in the order an edit lists them. */
const LINE_FIELDS = [
  'machine', 'shiftNo', 'shiftStart', 'plannedHours', 'fullTank', 'litresRequested', 'plannedKm',
  'activity', 'workLocation', 'fuelingLocation', 'operator', 'secondOperator', 'thirdOperator', 'supervisor',
  'expectedOutput', 'decision', 'notes',
] as const

/** A value as compared and stored: null for absent or empty, the rest as text. */
export function asText(v: unknown): string | null {
  if (v == null) return null
  if (typeof v === 'string') return v.trim() === '' ? null : v.trim()
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

/** Whitespace and case do not count ("Frank" vs "FRANK "). */
const same = (a: string | null, b: string | null) =>
  (a ?? '').replace(/\s+/g, ' ').toUpperCase() === (b ?? '').replace(/\s+/g, ' ').toUpperCase()

export interface ItemEdit { field: string; from: string | null; to: string | null }

/**
 * What differs between the kept item and the new read of the same line: the
 * plan's status, the day, and the line's own fields. Empty when nothing did.
 */
export function itemEdits(prev: Pick<WorkPlanItem, 'status' | 'day' | 'line'>, next: Pick<WorkPlanItem, 'status' | 'day' | 'line'>): ItemEdit[] {
  const out: ItemEdit[] = []
  if (!same(prev.status, next.status)) out.push({ field: 'status', from: asText(prev.status), to: asText(next.status) })
  if (prev.day !== next.day) out.push({ field: 'day', from: prev.day, to: next.day })
  for (const f of LINE_FIELDS) {
    const a = asText(prev.line?.[f]), b = asText(next.line?.[f])
    if (!same(a, b)) out.push({ field: f, from: a, to: b })
  }
  return out
}

/*
 * Duplicate plan lines (operator 2026-11-19: "let it be dynamic but ensure
 * that we don't get a duplicated on the plan line"). On 19 Nov WP-261119-CIV-2
 * (draft) repeated all 14 machine-shifts of the approved WP-261119-CIV, so
 * every Civil machine read as two shifts and as "pending". The screens that
 * read plans (map, Fuel, Operators, Supervisors, the monthly report) take out
 * a line that only copies work standing on a better plan, keyed like
 * FactorySuite keys a fuel request (requestKey: machine, day, shift):
 * approved (or released) over pending (draft, submitted) over rejected over
 * cancelled.
 *
 * Lines of the same standing all stand. A shift can hold two operations that
 * run on different hours (operator 2026-12-01: "in a shift there could be two
 * operation hence we need to capture those since they run on diffrent
 * hours"): DG-15 on 28 Nov ran 08:01 for 7 h on one approved plan and 16:00
 * for 14 h on another, and FactorySuite counts both, so the month's planned
 * hours are its own (Mufindi, November: 20,465.5 h on 1,904 approved lines,
 * where keeping one line a machine-shift had shown 19,822.5 h).
 * The watch's own table still keeps every FactorySuite line as it is.
 */

/** Higher stands. A status FactorySuite adds later counts as pending. */
const STATUS_RANK: Record<string, number> = {
  APPROVED: 4, RELEASED: 4,
  SUBMITTED: 3, DRAFT: 3,
  REJECTED: 2,
  CANCELLED: 1,
}
export const statusRank = (status: string | null | undefined) => STATUS_RANK[String(status ?? '').toUpperCase()] ?? 3

/**
 * The plans with no line that copies better-standing work: a line whose
 * machine, day and shift a better plan also holds is taken out of its plan,
 * and a plan left with no active line by that is dropped. Plans are one day
 * each; the key uses startDate. Returns the same array when nothing was taken.
 */
export function collapsePlans(plans: RaiFactorySuiteWorkPlanRow[]): RaiFactorySuiteWorkPlanRow[] {
  const best = new Map<string, number>()
  for (const p of plans) {
    for (const l of p.lines ?? []) {
      if (l.active === false) continue
      const k = requestKey(l.machine, p.startDate, l.shiftNo)
      best.set(k, Math.max(best.get(k) ?? 0, statusRank(p.status)))
    }
  }
  const stands = (p: RaiFactorySuiteWorkPlanRow, l: RaiFactorySuiteWorkPlanLine) =>
    l.active === false || statusRank(p.status) >= (best.get(requestKey(l.machine, p.startDate, l.shiftNo)) ?? 0)
  if (plans.every(p => (p.lines ?? []).every(l => stands(p, l)))) return plans

  const out: RaiFactorySuiteWorkPlanRow[] = []
  for (const p of plans) {
    const all = p.lines ?? []
    const lines = all.filter(l => stands(p, l))
    if (lines.length === all.length) { out.push(p); continue }
    if (lines.some(l => l.active !== false)) out.push({ ...p, lines })
  }
  return out
}

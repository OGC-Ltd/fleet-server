/**
 * How far back the first read of other weighments reaches.
 *
 * Other weighments (sugar, molasses, diesel …) were first stored on
 * 2026-12-21, and the operator wanted them from 1 December. The provider
 * still serves them that far back (293 tickets for 1-20 Dec, measured
 * 2026-12-21), so the FIRST reconcile pass after a start reaches back to
 * OTHER_WEIGHMENTS_SINCE — no further than the provider's 31-day cap allows —
 * and every pass after it uses the usual window. The writes are upserts, so a
 * restart repeating it is harmless.
 */
import { fleetDayKey } from '../../lib/provider-time.js'

export const OTHER_WEIGHMENTS_SINCE = '2026-12-01'
/** Well inside the provider's 31-day cap, the window ending tomorrow. */
export const PROVIDER_MAX_WINDOW_DAYS = 28

/** The first read's start: OTHER_WEIGHMENTS_SINCE, never further back than
 *  the provider will serve, and never later than the usual `from`. */
export function otherCatchUpFrom(from: string, now = Date.now()): string {
  const floor = fleetDayKey(new Date(now - PROVIDER_MAX_WINDOW_DAYS * 86_400_000)).toISOString().slice(0, 10)
  const since = OTHER_WEIGHMENTS_SINCE > floor ? OTHER_WEIGHMENTS_SINCE : floor
  return since < from ? since : from
}

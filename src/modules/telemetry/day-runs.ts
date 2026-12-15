/**
 * A run of a unit's fleet days in one response: each day as GET …/telemetry/day answers it, less
 * the speed limit at each reading (`lim`), which the reports that read runs never use.
 *
 * For the Monthly report, which reads a month of every unit. One request per unit-day meant
 * 6,900 requests for Menengai's November (239 trackers), and from Kenya each one waits out a
 * ~281 ms round trip to Cape Town while the server spends ~49 ms on it (live run, 1 Dec 2026:
 * 3 min 50 s for that step). A run of ten days is one round trip instead of ten.
 *
 * The days come the same way as the single-day route: a settled day from the shared day cache
 * (day-series-cache) when it is kept there, else from the database, and kept for the next reader
 * on the same terms (a day read without its limits as a `bare` day). The days are read one after another, so a run costs the server about what
 * its days cost one at a time, and the body is the kept JSON joined, never parsed again.
 * At most 31 days, so a busy unit's run stays a few MB.
 */
import type { RequestHandler } from 'express'
import { z } from 'zod'
import { readVehicleDaySeries } from './telemetry.service.js'
import { vehicleExistsInOrg } from './telemetry.repository.js'
import { cachedDay, keepDay, settled } from './day-series-cache.js'
import { hasVoltages } from './day-voltage-fill.js'
import { fleetDayBounds } from '../../lib/provider-time.js'
import { NotFoundError } from '../../core/errors/errors.js'

export const DAY_RUN_MAX = 31
const DAY_MS = 86_400_000
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const dayMs = (day: string) => Date.parse(`${day}T00:00:00.000Z`)

export const dayRunQuerySchema = z.object({
  /** First fleet day, `YYYY-MM-DD`, Africa/Nairobi. */
  from: z.string().regex(DAY_RE, 'from must be YYYY-MM-DD'),
  /** Last fleet day, inclusive. */
  to:   z.string().regex(DAY_RE, 'to must be YYYY-MM-DD'),
})
  .refine((q) => Number.isFinite(dayMs(q.from)) && Number.isFinite(dayMs(q.to)), { message: 'not a date', path: ['from'] })
  .refine((q) => dayMs(q.to) >= dayMs(q.from), { message: 'to must not be before from', path: ['to'] })
  .refine((q) => (dayMs(q.to) - dayMs(q.from)) / DAY_MS + 1 <= DAY_RUN_MAX, {
    message: `at most ${DAY_RUN_MAX} days`, path: ['to'],
  })

export type DayRunQuery = z.infer<typeof dayRunQuerySchema>

/** The fleet days from `from` to `to`, inclusive. */
export function daysOfRun(from: string, to: string): string[] {
  const out: string[] = []
  for (let t = dayMs(from); t <= dayMs(to); t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

/** One day's `data` JSON, as GET …/telemetry/day would send it; `complete` says whether it can still grow. */
async function dayJson(vehicleId: string, orgId: string, day: string, now: number): Promise<{ json: string; complete: boolean }> {
  const end = fleetDayBounds(day)!.to.getTime()
  const finished = settled(end, now)
  if (finished) {
    // the day as the day route keeps it (limits and all), else as a run kept it without them
    const kept = (await cachedDay(vehicleId, day, now)) ?? (await cachedDay(vehicleId, day, now, 'bare'))
    if (kept) return { json: kept, complete: true }
  }
  // Without the speed limit at each reading: the reports that read runs only sum the day, and on
  // Kasulu the limits are a zone lookup per position (9 Dec 2026: the Operations performance report’s
  // "Each unit’s days" slow). Such a day is kept as a `bare` day, apart from the full ones the unit
  // card reads for its limits. Until 15 Dec 2026 it was not kept at all, so every run of the reports
  // read every busy unit-day of a limit org from the database again (~5 s each, cold).
  const { data, limitsLeftOut } = await readVehicleDaySeries(vehicleId, orgId, { day }, undefined, { limits: false })
  const json = JSON.stringify(data)
  // A day with no supply voltages is kept bare too: the day route and the Fuel Report read only
  // full days, so they still fill its voltages from Wialon first. Until 15 Dec 2026 such a day (any
  // day before 13 Oct, or a unit with no voltage stored) was never kept and every run read it again.
  if (finished && data.complete && !data.truncated) {
    void keepDay(vehicleId, day, json, now, limitsLeftOut || !hasVoltages(data) ? 'bare' : 'full')
  }
  return { json, complete: data.complete }
}

export const getVehicleDayRunHandler: RequestHandler = async (req, res, next) => {
  try {
    const vehicleId = req.params['vehicleId'] as string
    const orgId = req.params['orgId'] as string
    const q = req.query as unknown as DayRunQuery
    // The day cache is keyed by unit, not organisation: the path org is checked here, once.
    if (!(await vehicleExistsInOrg(vehicleId, orgId))) throw new NotFoundError('Vehicle')

    const now = Date.now()
    const parts: string[] = []
    let complete = true
    for (const day of daysOfRun(q.from, q.to)) {
      // A day that has not started has no readings and is left out, as the day route refuses it
      if (fleetDayBounds(day)!.from.getTime() > now) break
      const d = await dayJson(vehicleId, orgId, day, now)
      if (!d.complete) complete = false
      parts.push(d.json)
    }
    // Finished days never change, so the browser may keep them; a run that reaches today grows.
    res.set('Cache-Control', complete ? 'private, max-age=86400' : 'no-store')
    res.type('application/json').send(
      `{"statusCode":200,"status":"success","data":{"vehicleId":${JSON.stringify(vehicleId)},"days":[${parts.join(',')}]}}`,
    )
  } catch (err) { next(err) }
}

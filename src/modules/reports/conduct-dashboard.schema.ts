/** The Driver Conduct dashboard's request: which period. */
import { z } from 'zod'

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000
const at = (k: string) => Date.parse(`${k}T00:00:00Z`)
/** Today in Nairobi, where a fleet day runs midnight to midnight. */
const todayKey = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
const realDay = (k: string) => DAY_KEY.test(k) && new Date(at(k)).toISOString().slice(0, 10) === k

/** Days in any one period. The page reads 90 days of cases and 28 days of
 * daily counts on top of the period itself, and a longer one would pull
 * months of rows to draw a week's picture. */
export const MAX_DAYS = 31
/** How far apart separate days may lie: the earliest and latest picked. */
export const MAX_SPREAD_DAYS = 92

/**
 * One of three ways to name the period (operator, 15 Dec 2026: "custom pick
 * the dates across and multiple dates"):
 *
 *   ?days=7                         the last 7 days up to now (the default)
 *   ?from=2026-12-01&to=2026-12-10  a range of fleet days, both included
 *   ?dates=2026-12-01,2026-12-04    separate fleet days
 */
export const conductDashboardQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(MAX_DAYS).default(7),
  from: z.string().refine(realDay, 'from must be a day, YYYY-MM-DD').optional(),
  to: z.string().refine(realDay, 'to must be a day, YYYY-MM-DD').optional(),
  dates: z.string()
    .transform((s) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))].sort())
    .refine((ds) => ds.length > 0 && ds.every(realDay), 'dates must be days, YYYY-MM-DD, separated by commas')
    .optional(),
  /** Every row of every list, for the whole-list report: ?full=1. */
  full: z.enum(['1', 'true', '0', 'false']).optional().transform((v) => v === '1' || v === 'true'),
}).superRefine((q, ctx) => {
  const today = todayKey()
  if ((q.from == null) !== (q.to == null)) {
    ctx.addIssue({ code: 'custom', message: 'from and to go together', path: ['from'] })
    return
  }
  if (q.from && q.to) {
    if (q.dates) ctx.addIssue({ code: 'custom', message: 'Ask for a range or for dates, not both', path: ['dates'] })
    if (q.from > q.to) ctx.addIssue({ code: 'custom', message: 'from comes after to', path: ['from'] })
    if (q.to > today) ctx.addIssue({ code: 'custom', message: 'to is in the future', path: ['to'] })
    if ((at(q.to) - at(q.from)) / DAY_MS + 1 > MAX_DAYS) {
      ctx.addIssue({ code: 'custom', message: `A range is at most ${MAX_DAYS} days`, path: ['to'] })
    }
  }
  if (q.dates) {
    if (q.dates.length > MAX_DAYS) ctx.addIssue({ code: 'custom', message: `At most ${MAX_DAYS} dates`, path: ['dates'] })
    if (q.dates[q.dates.length - 1] > today) ctx.addIssue({ code: 'custom', message: 'A date is in the future', path: ['dates'] })
    if ((at(q.dates[q.dates.length - 1]) - at(q.dates[0])) / DAY_MS + 1 > MAX_SPREAD_DAYS) {
      ctx.addIssue({ code: 'custom', message: `Dates lie at most ${MAX_SPREAD_DAYS} days apart`, path: ['dates'] })
    }
  }
})
export type ConductDashboardQuery = z.infer<typeof conductDashboardQuerySchema>

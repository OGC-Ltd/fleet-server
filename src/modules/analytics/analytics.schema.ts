import { z } from 'zod'
import { env } from '../../config/env.js'

export const analyticsRangeSchema = z.object({
  from: z.coerce.date(),
  to:   z.coerce.date(),
})

export const speedingQuerySchema = analyticsRangeSchema.extend({
  // Defaults to the configured fleet limit, so an unfiltered Speeding screen
  // shows exactly what the live feed alerts on. A caller may still pass its own
  // threshold to explore.
  thresholdKmh: z.coerce.number().int().min(1).default(env.OVERSPEED_LIMIT_KMH),
})

// Deliveries dashboard: a trailing window of `days` (default 30), optionally
// ending at `to` instead of now.
export const deliveriesQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  to:   z.coerce.date().optional(),
  // Vehicle-type filter, comma separated plate-prefix categories ("EX,CTR").
  // A STRING rather than an array: it is resolved to vehicle ids by
  // analytics/vehicle-filter, which owns the one definition of what a category
  // is, and validating the members here would be a second list to keep in step
  // with a vocabulary that differs per fleet.
  //
  // Absent means the whole fleet, which is NOT the same as an empty selection —
  // see parseCategories.
  categories: z.string().optional(),
  // Unit filter, comma separated vehicle ids. A string for the same reason,
  // and unvalidated here for a stronger one: an id is only meaningful against
  // THIS organisation's fleet, which is a database question. vehicleIdsFor
  // answers it by intersection, so an id from another organisation narrows the
  // answer to nothing rather than reaching its data.
  vehicles: z.string().optional(),
})

// Fuel cost: the same trailing window as deliveries, plus the price to cost the
// litres at. `pricePerLitre` is optional because the server has a configured
// default (env.FUEL_PRICE_PER_LITRE) — it is a query param only so an operator
// can re-price a period without a redeploy (e.g. "what would last month have
// cost at the new EPRA rate?"). The quantities never depend on it.
export const fuelCostQuerySchema = deliveriesQuerySchema.extend({
  pricePerLitre: z.coerce.number().positive().optional(),
})

/** Fleet days, inclusive, at most 31 of them — see driver-score.service. */
const fleetDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')

/** Longest period the Drivers page's Analytics tab may ask for. */
export const DRIVERS_PERIOD_MAX_DAYS = 366

/**
 * The Drivers overview: the trailing `days` window as before, or a period of
 * fleet days, `from` and `to` inclusive (operator, 2026-12-23: "on the
 * analytics we need also to filter by period").
 */
export const driversOverviewQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  from: fleetDay.optional(),
  to:   fleetDay.optional(),
})
  .refine(q => (q.from == null) === (q.to == null), { message: 'Give both from and to, or neither' })
  .refine(q => !q.from || !q.to || q.from <= q.to, { message: 'from must not be after to' })
  .refine(q => !q.from || !q.to
    || (Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000 + 1 <= DRIVERS_PERIOD_MAX_DAYS,
  { message: `Pick ${DRIVERS_PERIOD_MAX_DAYS} days or fewer` })
const driverScoresRange = z.object({ from: fleetDay, to: fleetDay })
export const driverScoresQuerySchema = driverScoresRange
  .refine(q => q.from <= q.to, { message: 'from must not be after to' })
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < 31, { message: 'at most 31 days' })

/** The scorecard PDF: the same range, and `drivers=id,id` for some of them (all when absent). */
export const driverScoresPdfQuerySchema = driverScoresRange
  .extend({
    drivers: z.string().optional()
      .transform(v => (v ? [...new Set(v.split(',').map(s => s.trim()).filter(Boolean))] : null))
      .refine(v => v == null || (v.length > 0 && v.length <= 500), { message: 'drivers: 1 to 500 ids, comma-separated' }),
  })
  .refine(q => q.from <= q.to, { message: 'from must not be after to' })
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < 31, { message: 'at most 31 days' })

export type AnalyticsRange  = z.infer<typeof analyticsRangeSchema>
export type SpeedingQuery   = z.infer<typeof speedingQuerySchema>
export type DeliveriesQuery = z.infer<typeof deliveriesQuerySchema>
export type FuelCostQuery   = z.infer<typeof fuelCostQuerySchema>
export type DriversOverviewQuery = z.infer<typeof driversOverviewQuerySchema>
export type DriverScoresQuery = z.infer<typeof driverScoresQuerySchema>
export type DriverScoresPdfQuery = z.infer<typeof driverScoresPdfQuerySchema>

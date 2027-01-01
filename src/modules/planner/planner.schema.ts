import { z } from 'zod'

/** An .xlsx, base64, as the page reads it from the file picker. ~2 MB of file. */
const fileSchema = z.object({
  fileName: z.string().max(200).default(''),
  data:     z.string().min(10).max(2_800_000),
})

export const previewSheetSchema = fileSchema

/** A calendar day, yyyy-mm-dd, that exists (2026-13-45 is refused, not a 500). */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Not a calendar day')

const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })

export const saveSheetSchema = fileSchema.extend({
  /** What the person corrected on the preview; the sheet's own values otherwise. */
  plate:      z.string().trim().min(1).max(40).optional(),
  vehicleId:  z.string().max(64).nullable().optional(),
  driverName: z.string().trim().max(120).optional(),
  planDate:   day.optional(),
  /** A point per customer code, for lines the sheet gave none (or a wrong one). */
  points:     z.record(z.string(), point).optional(),
  /** Per customer code: an existing geofence's id to use, or 'new' for a fresh circle. Left out, the server picks as the preview did. */
  fences:     z.record(z.string(), z.string().min(1).max(64)).optional(),
})

export const planListQuerySchema = z.object({
  from: day,
  to:   day,
})

/** The Live Map's Work plans switch: one day, today (EAT) by default. */
export const workPlansQuerySchema = z.object({
  day: day.optional(),
})

/** The Maintenance page's Plan submissions: the 14 days ending on `day`. */
export const planSubmissionsQuerySchema = z.object({
  day: day.optional(),
})

// The Fuel page's range: both days inclusive, at most 31 (FactorySuite's own limit).
export const factoryFuelQuerySchema = z.object({
  from: day,
  to: day,
}).refine(q => q.from <= q.to, { message: 'from must not be after to' })
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 30, { message: 'At most 31 days' })

// Fuelling: plan vs actual (planner/fuelling-plan): one `day`, or `from`..`to`
// (operator 2026-11-27: "the date picker should allow a range"), at most 14 days
export const FUELLING_PLAN_MAX_DAYS = 14
export const fuellingPlanQuerySchema = z.object({
  day: day.optional(),
  from: day.optional(),
  to: day.optional(),
}).refine(q => q.day != null || q.from != null, { message: 'Give day, or from and to' })
  .transform(q => {
    const from = (q.from ?? q.day)!
    return { from, to: q.to ?? from }
  })
  .refine(q => q.from <= q.to, { message: 'from must not be after to' })
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < FUELLING_PLAN_MAX_DAYS, { message: `At most ${FUELLING_PLAN_MAX_DAYS} days` })

// The Fuel page's refills over its range: one machine in full (the panel), or
// every machine's meters (the table) when none is named.
export const factoryFuelRefillsQuerySchema = z.object({
  from: day,
  to: day,
  machine: z.string().trim().min(1).max(64).optional(),
}).refine(q => q.from <= q.to, { message: 'from must not be after to' })
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 30, { message: 'At most 31 days' })

export const stopUpdateSchema = z.object({
  outcome: z.enum(['FULL', 'PARTLY', 'REJECTED']).nullable().optional(),
  remarks: z.string().max(500).optional(),
  /** "Mark for today": the fleet day the stop is due, or null to clear it. */
  dueDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
})

/** Which Deliveries report the sheet is read on: Van Sales, Finished Goods, or null for its fleet group. */
export const planListSchema = z.object({
  list: z.enum(['vs', 'fg']).nullable(),
})
export type PlanList = z.infer<typeof planListSchema>

/** A fence for a customer that has none, drawn as a circle where the person says. */
export const customerFenceSchema = z.object({
  name:    z.string().trim().min(1).max(200),
  lat:     z.number().min(-90).max(90),
  lng:     z.number().min(-180).max(180),
  radiusM: z.number().int().min(10).max(5_000).default(100),
})

export const customerListQuerySchema = z.object({
  q: z.string().max(80).optional(),
  /** "true": only customers tied to a geofence (Deliveries names its fenced points by them). */
  fenced: z.enum(['true', 'false']).optional(),
})

export type PreviewSheet = z.infer<typeof previewSheetSchema>
export type CustomerFence = z.infer<typeof customerFenceSchema>
export type SaveSheet    = z.infer<typeof saveSheetSchema>
export type PlanListQuery = z.infer<typeof planListQuerySchema>
export type StopUpdate   = z.infer<typeof stopUpdateSchema>
export type WorkPlansQuery = z.infer<typeof workPlansQuerySchema>
export type PlanSubmissionsQuery = z.infer<typeof planSubmissionsQuerySchema>
// The daily output log, read on the site from the uploaded Excel (planner/output-log).
// Kept under the 1 MB body limit: about a year of entries.
export const OUTPUT_LOG_MAX = 4000
const amount = z.number().finite().min(0).max(100_000_000)
export const saveOutputLogSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  entries: z.array(z.object({
    day,
    machine:    z.string().trim().min(1).max(60),
    department: z.string().trim().max(120).nullish(),
    planned:    amount.nullish(),
    actual:     amount,
    unit:       z.string().trim().max(40).nullish(),
    sheet:      z.string().trim().max(120).nullish(),
    row:        z.number().int().min(1).max(1_100_000).nullish(),
  })).min(1).max(OUTPUT_LOG_MAX, `At most ${OUTPUT_LOG_MAX} entries in one upload`),
})
export type SaveOutputLog = z.infer<typeof saveOutputLogSchema>

// One unit's line on the Daily Output page (planner/daily-output): its output, its working time, or both.
// A null output clears it; null times go back to the plan's. An
// end at or before the start is the next day's, and the same time twice is 24 hours.
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM')
export const saveDailyOutputSchema = z.object({
  actual: amount.nullable().optional(),
  start:  clock.nullable().optional(),
  end:    clock.nullable().optional(),
}).strict()
  .refine(b => b.actual !== undefined || b.start !== undefined, { message: 'Nothing to save' })
  .refine(b => (b.start == null) === (b.end == null) && (b.start === undefined) === (b.end === undefined), { message: 'Give both times' })
export type SaveDailyOutput = z.infer<typeof saveDailyOutputSchema>
export const dailyOutputQuerySchema = z.object({
  from: day,
  to: day,
  /** The report also asks when each engine first came on and last went off. */
  spans: z.enum(['0', '1']).optional(),
  /** Only what is already here, without waiting for FactorySuite or the trackers. */
  ready: z.enum(['0', '1']).optional(),
}).refine(q => q.from <= q.to, { message: 'from must not be after to' })
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 30, { message: 'At most 31 days' })
export type DailyOutputQuery = z.infer<typeof dailyOutputQuerySchema>

export type FactoryFuelQuery = z.infer<typeof factoryFuelQuerySchema>
export type FuellingPlanQuery = z.infer<typeof fuellingPlanQuerySchema>
export type FactoryFuelRefillsQuery = z.infer<typeof factoryFuelRefillsQuerySchema>

/** The Driver Conduct dashboard's only request parameter: how long a period. */
import { z } from 'zod'

/**
 * Days in the reporting window. Capped at 31: the page reads 90 days of cases
 * and 28 days of daily counts on top of the window itself, and a longer one
 * would pull months of rows to draw a week's picture.
 */
export const conductDashboardQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(31).default(7),
})
export type ConductDashboardQuery = z.infer<typeof conductDashboardQuerySchema>

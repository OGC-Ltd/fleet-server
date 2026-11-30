/**
 * Which of an organisation's units sent any reading in [from, to).
 *
 * For the Monthly report, which reads a month of every unit a day at a time.
 * On Menengai's 30 Nov run, 416 of 644 trackers had sent nothing all month, and
 * each still cost 30 day requests of ~0.35 s each from Kenya: 12,480 of the
 * 19,327 requests, about two thirds of an 18-minute wait. Asked first, the
 * silent ones are left out.
 *
 * One probe per unit on (vehicle_id, captured_at), stopping at the first row.
 * The table is partitioned by month, so only the partitions the window touches
 * are read.
 */
import type { RequestHandler } from 'express'
import { z } from 'zod'
import { prisma } from '../../lib/prisma.js'
import { sendSuccess } from '../../core/response/response.js'

/** A report's month with room either side; a longer window is not what this is for. */
export const ACTIVE_WINDOW_MAX_DAYS = 62

export const activeVehiclesQuerySchema = z.object({
  from: z.coerce.date(),
  to:   z.coerce.date(),
})
  .refine((q) => q.to.getTime() > q.from.getTime(), { message: 'to must be after from', path: ['to'] })
  .refine((q) => q.to.getTime() - q.from.getTime() <= ACTIVE_WINDOW_MAX_DAYS * 86_400_000, {
    message: `window must be at most ${ACTIVE_WINDOW_MAX_DAYS} days`, path: ['to'],
  })

export type ActiveVehiclesQuery = z.infer<typeof activeVehiclesQuerySchema>

/** The ids of the org's units with a reading in [from, to); `scope` narrows to the units the user may see. */
export async function findActiveVehicleIds(orgId: string, from: Date, to: Date, scope: Set<string> | null = null, db: typeof prisma = prisma): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT v.id FROM vehicles v
    WHERE v.organisation_id = ${orgId}
      AND EXISTS (
        SELECT 1 FROM vehicle_telemetries t
        WHERE t.vehicle_id = v.id AND t.captured_at >= ${from} AND t.captured_at < ${to}
      )
  `
  return rows.map((r) => r.id).filter((id) => !scope || scope.has(id))
}

export const getActiveVehiclesHandler: RequestHandler = async (req, res, next) => {
  try {
    const q = req.query as unknown as ActiveVehiclesQuery
    const ids = await findActiveVehicleIds(req.params['orgId'] as string, q.from, q.to, req.authz?.vehicleIds ?? null)
    sendSuccess(res, { from: q.from.getTime(), to: q.to.getTime(), vehicleIds: ids })
  } catch (err) { next(err) }
}

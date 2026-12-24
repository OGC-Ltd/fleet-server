import type { Request, RequestHandler } from 'express'
import { z } from 'zod'
import { sendSuccess } from '../../core/response/response.js'
import { ForbiddenError } from '../../core/errors/errors.js'
import { workshopOwnCardsIn } from '../../lib/authz/subject.js'
import { jobCardsBetween, searchParts, vehicleJobCards as cardsOf, workshopBoard } from './factorysuite-workshop.sync.js'

const p = (req: Request, key: string) => req.params[key] as string
const scope = (req: Request) => req.authz?.vehicleIds ?? null

const handle = (fn: (req: Request) => Promise<unknown>): RequestHandler =>
  async (req, res, next) => {
    try { sendSuccess(res, await fn(req)) } catch (err) { next(err) }
  }

const partsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  low: z.enum(['1', 'true']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
})
const boardQuery = z.object({ days: z.coerce.number().int().min(1).max(90).optional() })
const DAY = /^\d{4}-\d{2}-\d{2}$/
/** At most 92 days: a quarter of job cards is a few thousand rows. */
export const cardsRangeQuery = z.object({ from: z.string().regex(DAY), to: z.string().regex(DAY) })
  .refine((q) => q.from <= q.to, { message: 'from must not be after to' })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < 92, { message: 'at most 92 days' })

export const parts = handle((req) => {
  const q = partsQuery.parse(req.query)
  return searchParts(p(req, 'orgId'), q.q, { lowOnly: !!q.low, ...(q.limit ? { limit: q.limit } : {}) })
})

export const board = handle(async (req) => {
  const q = boardQuery.parse(req.query)
  const out = await workshopBoard(p(req, 'orgId'), q.days ?? 7)
  const s = scope(req)
  // Everyone sees the whole board on their units, as Jobs lists it (operator,
  // 2026-12-24: Jobs showed 10 units in the workshop, Auto Workshop 1).
  // `repair:workshop_own_cards`, on no role, hides the rest: only the cards of
  // their ControlTech jobs and of their own jobs (My jobs), no booked-and-
  // released history, no workshop-wide figures (the 2026-11-21 technician rule).
  if (req.authz && await workshopOwnCardsIn(req.authz.userId, p(req, 'orgId'))) {
    const me = req.authz.userId
    const theirs = (j: NonNullable<(typeof out.open)[number]['repairItem']>) => j.queue === 'controltech'
      || (j.assignedToId === me && j.assignmentStatus !== 'declined') || j.workshopTechnicianId === me
    return {
      ...out,
      open: out.open.filter((c) => (!s || (c.vehicleId && s.has(c.vehicleId))) && !!c.repairItem && theirs(c.repairItem)),
      moves: [],
      summary: null,
    }
  }
  return s ? {
    ...out,
    open:  out.open.filter((c) => c.vehicleId && s.has(c.vehicleId)),
    moves: out.moves.filter((m) => m.vehicle && s.has(m.vehicle.id)),
  } : out
})

/** The cards in the workshop at any time over from..to, for the monthly report; scoped to the caller's units. */
export const jobCards = handle(async (req) => {
  const q = cardsRangeQuery.parse(req.query)
  const out = await jobCardsBetween(p(req, 'orgId'), q.from, q.to)
  const s = scope(req)
  return s ? { ...out, cards: out.cards.filter((c) => c.vehicleId && s.has(c.vehicleId)) } : out
})

const cardsFor = async (req: Request) => {
  const vehicleId = p(req, 'vehicleId')
  const s = scope(req)
  if (s && !s.has(vehicleId)) throw new ForbiddenError('This unit is not one of the units assigned to you')
  return cardsOf(p(req, 'orgId'), vehicleId)
}
export const vehicleJobCards = handle(cardsFor)

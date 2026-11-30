/**
 * Saved report drafts: what the page sends. `data` is the page's own (the figures as read, the
 * corrections and the key notes); the server only checks that it is an object and not too big.
 */
import { z } from 'zod'

/** The reports that keep drafts. */
export const DRAFT_KINDS = ['monthly2'] as const
/** A draft's data, as JSON, at most this many characters (a month of a large fleet is well under). */
export const DRAFT_MAX_CHARS = 3_000_000

const data = z.record(z.string(), z.unknown()).refine((d) => JSON.stringify(d).length <= DRAFT_MAX_CHARS, 'The draft is too big to save')

export const listDraftsQuerySchema = z.object({
  kind: z.enum(DRAFT_KINDS),
  period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
})

export const createDraftSchema = z.object({
  kind: z.enum(DRAFT_KINDS),
  period: z.string().regex(/^\d{4}-\d{2}$/),
  title: z.string().trim().max(120).default(''),
  data,
})

export const updateDraftSchema = z.object({
  title: z.string().trim().max(120).optional(),
  data,
})

export type ListDraftsQuery = z.infer<typeof listDraftsQuerySchema>
export type CreateDraftBody = z.infer<typeof createDraftSchema>
export type UpdateDraftBody = z.infer<typeof updateDraftSchema>

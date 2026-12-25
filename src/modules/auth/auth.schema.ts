import { z } from 'zod'

/**
 * `remember` is "keep me signed in", and it DEFAULTS TO TRUE when absent.
 *
 * That is not a preference, it is compatibility: before the checkbox existed
 * every sign-in got a thirty-day session, and any caller still posting the old
 * body — a script, a mobile client, a dashboard build that has not shipped yet
 * — must keep getting what it got yesterday. The UI sends the field either
 * way, so the default is only ever read by callers that do not know about it.
 */
export const loginSchema = z.object({
  // Every stored email is lower case with no spaces around it, and login looks it up exactly. A phone that
  // capitalises the first letter ("Op7@...") or a pasted trailing space used to be "Invalid credentials".
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(8),
  remember: z.boolean().optional().default(true),
})

/**
 * The refresh token normally arrives in the httpOnly `fleet_rt` cookie, which
 * the browser attaches by itself — so the usual request has NO BODY AT ALL.
 *
 * Hence `.optional().default({})`: express.json leaves `req.body` undefined
 * when nothing is posted, and a bare object schema rejects that with a 400,
 * which would make the ordinary browser refresh the one case that fails. The
 * field stays for non-browser callers and for the shape the previous API used.
 */
export const refreshSchema = z
  .object({ refreshToken: z.string().min(1).optional() })
  .optional()
  .default({})

export type LoginDto = z.infer<typeof loginSchema>
export type RefreshDto = z.infer<typeof refreshSchema>

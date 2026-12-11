import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'
import { mintToken, hashToken } from '../../lib/tokens.js'
import { env } from '../../config/env.js'
import { UnauthorizedError } from '../../core/errors/errors.js'
import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import type { LoginDto } from './auth.schema.js'

/**
 * Self-contained auth: credentials live in users.password_hash (bcrypt).
 *
 * The two tokens are deliberately different KINDS of thing.
 *
 * The ACCESS token stays a stateless HS256 JWT, checked with no database round
 * trip, and is short — 15 minutes by default, down from an hour. Statelessness
 * is what keeps it cheap; the short life is what bounds the damage, because a
 * revoked account keeps working until its current access token expires.
 *
 * The REFRESH token is NOT a JWT. It is 32 random bytes, stored as a sha256
 * hash in `auth_sessions`. Once a token has to be looked up anyway — and it
 * does, because rotation means knowing whether this exact token has been spent
 * — a signature proves nothing the lookup has not already established. Signing
 * it would only make it longer.
 *
 * ROTATION WITH REUSE DETECTION. Every refresh spends the presented token and
 * issues a successor in the same `familyId`. Presenting a token that has
 * already been spent means two parties hold it: the legitimate client and
 * whoever copied it. There is no way to tell which one is asking, so the whole
 * family is revoked and both are forced to log in again. A stolen refresh token
 * therefore buys at most one rotation before it locks itself out and leaves a
 * record saying so.
 *
 * REMEMBER ME. The password form decides how long the refresh token lives:
 * thirty days when the box is ticked, twelve hours when it is not, and in the
 * second case the cookie carries no expiry either, so it goes when the browser
 * does. The choice is stored on the session row and copied into every successor
 * in the family, because the alternative — re-deriving it per request — has no
 * way to know what was asked for at a sign-in that happened days ago.
 */

export interface TokenPayload {
  sub: string          // user id
  email: string
  /** The auth_sessions row this token was minted from. */
  sid?: string
  typ: 'access' | 'refresh'
}

const userSelect = {
  id: true,
  organisationId: true,
  email: true,
  fullName: true,
  status: true,
} as const

type SafeUser = { id: string; organisationId: string; email: string | null; fullName: string; status: string }

export type SessionContext = { userAgent?: string | null; ip?: string | null }

// Lifted into lib/tokens.ts so the password-token service shares one
// definition of how a secret is minted and hashed, rather than a second copy
// that could drift.
const sha256 = hashToken

/** Opaque, unguessable, and URL-safe so it survives a cookie round trip intact. */
const mintRefreshToken = mintToken

function signAccessToken(user: { id: string; email: string | null }, sid: string): string {
  // Accounts synced from the RaiFactorySuite driver registry carry no email
  // (the provider holds none) and therefore cannot hold a session — the token
  // subject is the email, and login only ever matches a non-null one.
  if (!user.email) throw new UnauthorizedError('Account cannot sign in')
  return jwt.sign(
    { sub: user.id, email: user.email, sid, typ: 'access' } satisfies TokenPayload,
    env.JWT_SECRET,
    { expiresIn: env.ACCESS_TTL_S },
  )
}

/**
 * How long a refresh token lives, by whether the sign-in asked to be
 * remembered. Thirty days against twelve hours, both configurable.
 */
export const refreshTtlS = (remember: boolean): number =>
  remember ? env.REFRESH_TTL_S : env.SESSION_TTL_S

/**
 * What a new session inherits from the one that came before it, if any.
 *
 * An options bag rather than two more positional arguments: both are about
 * the SAME thing — how long this family is allowed to live — and reading
 * `issueSession(u, ctx, fam, true, false, someDate)` at a call site tells you
 * nothing about which `false` is which.
 */
export interface SessionTerms {
  /** Did the sign-in that opened this family ask to be remembered? */
  remember?: boolean
  /**
   * An expiry to use instead of `now + ttl`.
   *
   * This is what makes the short lifetime an ACTUAL CAP rather than an idle
   * timeout. Every rotation mints a row, and a row that recomputes its own
   * expiry resets the clock: a tab refreshing every fifteen minutes would
   * carry a twelve-hour session forward for as long as it stayed open, which
   * is precisely the shared-terminal case the short lifetime exists for.
   * Passing the parent's expiry down pins the whole family to the deadline
   * its sign-in set.
   */
  expiresAt?: Date
}

/**
 * Open a new session family, or extend an existing one by one rotation.
 *
 * `remember` is a property of the FAMILY, decided once at the password form.
 * A rotation must pass back what it read off the row it is replacing, never a
 * default — defaulting here is how a twelve-hour session silently becomes a
 * thirty-day one at the first refresh, fifteen minutes after sign-in, which is
 * the one bug this whole feature can have.
 */
export async function issueSession(
  user: { id: string; email: string | null },
  ctx: SessionContext,
  familyId?: string,
  recordLogin = false,
  terms: SessionTerms = {},
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number; remember: boolean }> {
  const remember = terms.remember ?? true
  const refreshToken = mintRefreshToken()
  const issuedAt = new Date()
  const data = {
    userId:    user.id,
    familyId:  familyId ?? crypto.randomUUID(),
    tokenHash: sha256(refreshToken),
    issuedAt,
    expiresAt: terms.expiresAt ?? new Date(issuedAt.getTime() + refreshTtlS(remember) * 1000),
    userAgent: ctx.userAgent?.slice(0, 512) ?? null,
    ip:        ctx.ip ?? null,
    remember,
  }
  const session = recordLogin
    ? (await prisma.$transaction([
        prisma.authSession.create({ data, select: { id: true } }),
        prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: issuedAt }, select: { id: true } }),
        prisma.userLoginEvent.create({ data: { userId: user.id, loggedInAt: issuedAt }, select: { id: true } }),
      ]))[0]
    : await prisma.authSession.create({ data, select: { id: true } })

  return {
    accessToken: signAccessToken(user, session.id),
    refreshToken,
    expiresIn:   env.ACCESS_TTL_S,
    // Returned so the controller can write the cookies the choice implies,
    // without having to know how the choice was made or re-read the row.
    remember,
  }
}

/**
 * Compared against when no account matches, so both paths cost one bcrypt.
 * A fixed hash of a throwaway string, at the cost factor real hashes use.
 */
const DUMMY_HASH = '$2b$12$eQdtLJ.ZskfeseIFkD1Y2ugtMZio/no3C6BIM4OKYxzHvNr9IivKm'

export async function login(dto: LoginDto, ctx: SessionContext = {}) {
  const user = await prisma.user.findFirst({
    where: { email: dto.email, deletedAt: null },
    select: { ...userSelect, passwordHash: true },
  })

  // One generic message for unknown email / no password set / wrong password —
  // a distinct "no such account" reply would let callers enumerate emails. The
  // dummy compare keeps the TIME the same too: skipping bcrypt answered a
  // missing account tens of milliseconds sooner than a wrong password.
  if (!user?.passwordHash) {
    await bcrypt.compare(dto.password, DUMMY_HASH)
    throw new UnauthorizedError('Invalid credentials')
  }
  const valid = await bcrypt.compare(dto.password, user.passwordHash)
  if (!valid) throw new UnauthorizedError('Invalid credentials')

  if (user.status !== 'ACTIVE') throw new UnauthorizedError(`Account ${user.status.toLowerCase()}`)

  const { passwordHash: _ph, ...safeUser } = user
  return {
    ...(await issueSession(user, ctx, undefined, true, { remember: dto.remember })),
    user: safeUser as SafeUser,
  }
}

/**
 * Revoke the entire family rather than the presented row: the honest client's
 * current token is a descendant of this one, and leaving it live would leave
 * the thief's next rotation working too. Always throws.
 */
async function revokeFamilyForReuse(
  session: { userId: string; familyId: string },
  ctx: SessionContext,
): Promise<never> {
  await prisma.authSession.updateMany({
    where: { familyId: session.familyId, revokedAt: null },
    data:  { revokedAt: new Date(), revokedReason: 'refresh token reuse detected' },
  })
  logger.warn(
    { userId: session.userId, familyId: session.familyId, ip: ctx.ip },
    'auth: refresh token reuse — session family revoked',
  )
  throw new UnauthorizedError('Invalid refresh token')
}

/**
 * How long a device must have gone without refreshing before coming back counts
 * as a login.
 *
 * Refresh tokens last 30 days, so most people never see the login form: they
 * open the site and their cookie quietly signs them in. Only recording the
 * password form left the Login Activity report showing nobody but those who had
 * been signed out. An open tab refreshes every access-token lifetime (15 min),
 * so a gap of an hour means the app was closed and the person returned.
 */
export const RETURN_AFTER_MS = 60 * 60 * 1000

export async function refresh(rawToken: string, ctx: SessionContext = {}) {
  if (!rawToken) throw new UnauthorizedError('Invalid refresh token')

  const session = await prisma.authSession.findUnique({
    where:  { tokenHash: sha256(rawToken) },
    select: {
      id: true, userId: true, familyId: true, issuedAt: true,
      expiresAt: true, rotatedAt: true, revokedAt: true, remember: true,
    },
  })

  // Unknown token. Says nothing about whether it was never valid or was pruned;
  // the caller gets the same answer either way.
  if (!session) throw new UnauthorizedError('Invalid refresh token')

  if (session.revokedAt) throw new UnauthorizedError('Invalid refresh token')

  // REUSE. This token was already exchanged, so a copy of it is in circulation.
  if (session.rotatedAt) await revokeFamilyForReuse(session, ctx)

  if (session.expiresAt.getTime() <= Date.now()) {
    throw new UnauthorizedError('Invalid refresh token')
  }

  // Re-check the account on every refresh so a suspended/terminated/deleted
  // user is locked out within one access-token lifetime.
  const user = await prisma.user.findFirst({
    where:  { id: session.userId, deletedAt: null },
    select: userSelect,
  })
  if (!user) throw new UnauthorizedError('Invalid refresh token')
  if (user.status !== 'ACTIVE') throw new UnauthorizedError(`Account ${user.status.toLowerCase()}`)

  // Spend the presented token, then mint its successor in the same family.
  //
  // Conditional, so exactly one caller can spend it. Two requests carrying the
  // same token both pass the `rotatedAt` check above; an unconditional update
  // let both rotate, forking the family past reuse detection. The loser here is
  // treated exactly as a reuse.
  const { count } = await prisma.authSession.updateMany({
    where: { id: session.id, rotatedAt: null, revokedAt: null },
    data:  { rotatedAt: new Date() },
  })
  if (count === 0) await revokeFamilyForReuse(session, ctx)

  const returning = Date.now() - session.issuedAt.getTime() >= RETURN_AFTER_MS
  // `?? true` covers a row written before the column existed, read through a
  // client that has not been regenerated, or any other path that leaves it
  // undefined: the old behaviour was to remember, so that is what absence means.
  const remember = session.remember ?? true
  return {
    ...(await issueSession(user, ctx, session.familyId, returning, {
      remember,
      // A session nobody asked to keep expires when the ORIGINAL sign-in said
      // it would, so twelve hours means twelve hours and not "twelve hours
      // after you last touched it". A remembered one keeps the rolling thirty
      // days it has always had: that is what makes a daily user never see the
      // password form, and shortening it is not this change's business.
      ...(remember ? {} : { expiresAt: session.expiresAt }),
    })),
    user: user as SafeUser,
  }
}

/**
 * Was the session this access token came from opened with "keep me signed in"?
 *
 * For the paths that mint a REPLACEMENT session for a device already signed in
 * — changing a password, which revokes every session including the caller's
 * own. Those cannot read the refresh cookie: it is scoped to `/api/v1/auth` on
 * purpose and is never sent to the account routes. The access token carries
 * `sid`, the row it was minted from, and that row remembers the answer.
 *
 * True whenever it cannot tell — no session id, an unknown id, a row from
 * before the column existed. Thirty days is what every one of those got before
 * the choice existed, and guessing "forget me" would sign people out early on
 * the strength of a lookup that simply failed.
 */
export async function rememberOfSession(sessionId: string | null | undefined): Promise<boolean> {
  if (!sessionId) return true
  const row = await prisma.authSession
    .findUnique({ where: { id: sessionId }, select: { remember: true } })
    .catch(() => null)
  return row?.remember ?? true
}

/**
 * End this device's session chain.
 *
 * Revokes the whole FAMILY, not the one row: the family is the device, and
 * leaving an unrotated ancestor live would let a saved copy resume.
 */
export async function logout(rawToken: string | undefined): Promise<void> {
  if (!rawToken) return
  const session = await prisma.authSession.findUnique({
    where:  { tokenHash: sha256(rawToken) },
    select: { familyId: true },
  })
  if (!session) return
  await prisma.authSession.updateMany({
    where: { familyId: session.familyId, revokedAt: null },
    data:  { revokedAt: new Date(), revokedReason: 'logout' },
  })
}

/** Sign every device out. For a password reset, or an account being disabled. */
export async function revokeAllSessions(userId: string, reason: string): Promise<number> {
  const { count } = await prisma.authSession.updateMany({
    where: { userId, revokedAt: null },
    data:  { revokedAt: new Date(), revokedReason: reason },
  })
  return count
}

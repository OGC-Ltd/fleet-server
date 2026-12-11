/**
 * "Keep me signed in", and the one bug it can have.
 *
 * The lifetime of a session is decided once, at the password form, and every
 * refresh afterwards mints a NEW row. So the choice has to be written down and
 * read back on each rotation. A rotation that re-derives it, or that lets a
 * default stand in for it, turns a twelve-hour session into a thirty-day one
 * fifteen minutes after sign-in — silently, and in the direction that matters,
 * because the person asking not to be remembered is the person at a shared
 * terminal.
 *
 * That property is what most of this file tests: not "the flag is stored", but
 * "the flag survives being rotated through".
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import crypto from 'node:crypto'

vi.mock('../../src/lib/prisma.js')
// Real bcrypt on a real hash costs ~100ms per comparison at cost factor 12,
// and this file signs in a dozen times. The password check is not what is
// under test here; rotation is.
vi.mock('bcryptjs', () => ({
  default: { compare: vi.fn(async () => true) },
}))

import { prismaMock } from '../helpers/prisma.mock.js'
import * as authService from '../../src/modules/auth/auth.service.js'
import { setAuthCookies, ACCESS_COOKIE, REFRESH_COOKIE } from '../../src/modules/auth/auth.cookies.js'
import { env } from '../../src/config/env.js'

const USER = {
  id: 'usr_1',
  organisationId: 'org_a',
  email: 'ops@fleet.dev',
  fullName: 'Ops',
  status: 'ACTIVE' as const,
  passwordHash: '$2b$12$notcheckedhere',
}

const sha256 = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex')

const DAY_MS = 86_400_000

/** The `data` of the row the service just wrote. */
const written = (call = 0) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (prismaMock.authSession.create as any).mock.calls[call][0].data as {
    remember: boolean
    expiresAt: Date
    issuedAt: Date
    familyId: string
  }

/** Roughly how many days the row that was just written lasts. */
const lifetimeDays = (call = 0) => {
  const d = written(call)
  return (d.expiresAt.getTime() - d.issuedAt.getTime()) / DAY_MS
}

function arrangeLogin() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.user.findFirst as any).mockResolvedValue(USER)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.authSession.create as any).mockResolvedValue({ id: 'ses_1' })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.user.update as any).mockResolvedValue({ id: USER.id })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.userLoginEvent.create as any).mockResolvedValue({ id: 'ev_1' })
}

/** A live, unspent session row, remembered or not. */
const session = (over: Record<string, unknown> = {}) => ({
  id:        'ses_1',
  userId:    USER.id,
  familyId:  'fam_1',
  issuedAt:  new Date(Date.now() - 10 * 60_000),
  expiresAt: new Date(Date.now() + DAY_MS),
  rotatedAt: null,
  revokedAt: null,
  remember:  true,
  ...over,
})

function arrangeRefresh(found: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.authSession.findUnique as any).mockResolvedValue(found)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.user.findFirst as any).mockResolvedValue(USER)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.authSession.create as any).mockResolvedValue({ id: 'ses_2' })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.authSession.updateMany as any).mockResolvedValue({ count: 1 })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.user.update as any).mockResolvedValue({ id: USER.id })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(prismaMock.userLoginEvent.create as any).mockResolvedValue({ id: 'ev_1' })
}

const credentials = { email: USER.email, password: 'a-good-password' }

beforeEach(() => { vi.clearAllMocks() })

describe('the choice at the password form', () => {
  it('lasts 30 days when the box is ticked', async () => {
    arrangeLogin()
    const out = await authService.login({ ...credentials, remember: true })

    expect(written().remember).toBe(true)
    expect(lifetimeDays()).toBeCloseTo(30, 5)
    expect(out.remember).toBe(true)
  })

  it('lasts hours, not days, when it is not', async () => {
    arrangeLogin()
    const out = await authService.login({ ...credentials, remember: false })

    expect(written().remember).toBe(false)
    expect(lifetimeDays()).toBeLessThan(1)
    expect(out.remember).toBe(false)
  })

  it('reads both lifetimes from the environment rather than hard-coding them', () => {
    expect(authService.refreshTtlS(true)).toBe(env.REFRESH_TTL_S)
    expect(authService.refreshTtlS(false)).toBe(env.SESSION_TTL_S)
  })

  it('remembers by default, so a caller that predates the field is unaffected', async () => {
    arrangeLogin()
    // Exactly the body the old API took: no `remember` at all. The schema
    // defaults it, and this asserts what that default has to be — anything
    // else shortens every session opened by a client we have not shipped yet.
    await authService.login(credentials as Parameters<typeof authService.login>[0])

    expect(written().remember).toBe(true)
    expect(lifetimeDays()).toBeCloseTo(30, 5)
  })

  it('still records the login either way', async () => {
    arrangeLogin()
    await authService.login({ ...credentials, remember: false })
    // Not being remembered is not a lesser sign-in: it belongs in Login
    // Activity like any other.
    expect(prismaMock.userLoginEvent.create).toHaveBeenCalledTimes(1)
  })
})

describe('rotation carries the choice', () => {
  it('keeps a 30-day session at 30 days', async () => {
    arrangeRefresh(session({ remember: true }))
    const out = await authService.refresh('abc123')

    expect(written().remember).toBe(true)
    expect(lifetimeDays()).toBeCloseTo(30, 5)
    expect(out.remember).toBe(true)
  })

  it('does NOT quietly promote a browser session to 30 days', async () => {
    arrangeRefresh(session({ remember: false }))
    const out = await authService.refresh('abc123')

    // The whole feature rests on this line. The successor is minted fifteen
    // minutes after a sign-in that asked not to be remembered; if it is
    // written with the default rather than with what the row said, the person
    // who unticked the box has a thirty-day session and no way to know.
    expect(written().remember).toBe(false)
    expect(lifetimeDays()).toBeLessThan(1)
    expect(out.remember).toBe(false)
  })

  it('holds across a chain of rotations, not just the first', async () => {
    // Four refreshes, each on the row the last one wrote. A choice that decays
    // over a day of open tabs is no choice at all.
    for (let i = 0; i < 4; i++) {
      vi.clearAllMocks()
      arrangeRefresh(session({ remember: false, id: `ses_${i}` }))
      const out = await authService.refresh(`tok_${i}`)
      expect(written().remember).toBe(false)
      expect(out.remember).toBe(false)
    }
  })

  it('stays in the same family whichever way the box was set', async () => {
    arrangeRefresh(session({ remember: false, familyId: 'fam_shared' }))
    await authService.refresh('abc123')
    // The choice is a property of the family, so rotating must not fork it.
    expect(written().familyId).toBe('fam_shared')
  })

  it('treats a row from before the column existed as remembered', async () => {
    // A session open across the deploy, read through a client that has not
    // been regenerated: the field is simply absent. The old behaviour was 30
    // days, so absence must not sign anybody out early.
    const legacy = session()
    delete (legacy as Record<string, unknown>).remember
    arrangeRefresh(legacy)

    await authService.refresh('abc123')
    expect(written().remember).toBe(true)
    expect(lifetimeDays()).toBeCloseTo(30, 5)
  })

  it('still refuses a short session once it has actually expired', async () => {
    // The shorter lifetime has to be enforced on the SERVER, not just by a
    // cookie the browser was asked to drop: a copy of the token taken off a
    // shared machine does not come with the cookie's expiry attached.
    arrangeRefresh(session({ remember: false, expiresAt: new Date(Date.now() - 1_000) }))
    await expect(authService.refresh('abc123')).rejects.toThrow('Invalid refresh token')
    expect(prismaMock.authSession.create).not.toHaveBeenCalled()
  })

  it('stores the successor hashed, as before', async () => {
    arrangeRefresh(session({ remember: false }))
    const out = await authService.refresh('abc123')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = (prismaMock.authSession.create as any).mock.calls[0][0].data
    expect(data.tokenHash).toBe(sha256(out.refreshToken))
  })
})

describe('what the browser is told', () => {
  /** A Response that records the cookies written to it. */
  const spyRes = () => {
    const calls: Array<[string, string, Record<string, unknown>]> = []
    const res = {
      cookie: (name: string, value: string, opts: Record<string, unknown>) => {
        calls.push([name, value, opts])
      },
    }
    const opts = (name: string) => calls.find(c => c[0] === name)?.[2] ?? {}
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { res: res as any, opts, calls }
  }

  it('gives a remembered session cookies with an expiry', () => {
    const { res, opts } = spyRes()
    setAuthCookies(res, 'at', 'rt', true)

    expect(opts(REFRESH_COOKIE).maxAge).toBe(env.REFRESH_TTL_S * 1000)
    expect(opts(ACCESS_COOKIE).maxAge).toBe(env.ACCESS_TTL_S * 1000)
  })

  it('gives one that was not remembered NO expiry at all', () => {
    const { res, opts } = spyRes()
    setAuthCookies(res, 'at', 'rt', false)

    // A cookie with neither maxAge nor expires IS the session cookie: the
    // browser holds it in memory and drops it when it quits. Setting a short
    // maxAge instead would be us guessing how long a window stays open.
    expect(opts(REFRESH_COOKIE)).not.toHaveProperty('maxAge')
    expect(opts(REFRESH_COOKIE)).not.toHaveProperty('expires')
    expect(opts(ACCESS_COOKIE)).not.toHaveProperty('maxAge')
    expect(opts(ACCESS_COOKIE)).not.toHaveProperty('expires')
  })

  it('keeps httpOnly, SameSite and the narrow refresh path either way', () => {
    for (const remember of [true, false]) {
      const { res, opts } = spyRes()
      setAuthCookies(res, 'at', 'rt', remember)

      // The lifetime is the ONLY thing the choice changes. Nothing about how
      // the cookie is protected moves with it.
      expect(opts(REFRESH_COOKIE).httpOnly).toBe(true)
      expect(opts(REFRESH_COOKIE).sameSite).toBe('lax')
      expect(opts(REFRESH_COOKIE).path).toBe('/api/v1/auth')
      expect(opts(ACCESS_COOKIE).httpOnly).toBe(true)
      expect(opts(ACCESS_COOKIE).path).toBe('/api/v1')
    }
  })

  it('remembers when nobody says otherwise', () => {
    const { res, opts } = spyRes()
    setAuthCookies(res, 'at', 'rt')
    expect(opts(REFRESH_COOKIE).maxAge).toBe(env.REFRESH_TTL_S * 1000)
  })
})

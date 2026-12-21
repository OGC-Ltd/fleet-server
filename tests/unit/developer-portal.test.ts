import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/sse.js', () => ({ emitDashboardRepairChanged: vi.fn() }))
vi.mock('../../src/modules/repairs/factorysuite-workshop.runner.js', async (orig) => {
  const real = await orig<typeof import('../../src/modules/repairs/factorysuite-workshop.runner.js')>()
  return { ...real, requestWorkshopSync: vi.fn() }
})

import { prismaMock } from '../helpers/prisma.mock.js'
import { env } from '../../src/config/env.js'
import { hashToken } from '../../src/lib/tokens.js'
import {
  apiKeyAuth, developerSession, mintApiKey, requireApproved, signDeveloperSession, KEY_PREFIX,
} from '../../src/modules/developers/developer.auth.js'
import * as portal from '../../src/modules/developers/developer.controller.js'
import * as api from '../../src/modules/developers/developer.api.js'
import * as admin from '../../src/modules/developers/developer.admin.js'
import { pushDue, retryDelivery } from '../../src/modules/integration-events/integration-events.push.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

type Res = {
  statusCode: number; body: unknown; locals: Record<string, unknown>
  status(c: number): Res; json(b: unknown): Res; on(ev: string, fn: () => void): void; finish(): void
}
function makeRes(locals: Record<string, unknown> = {}): Res {
  const listeners: Array<() => void> = []
  return {
    statusCode: 200, body: undefined, locals,
    status(c) { this.statusCode = c; return this },
    json(b) { this.body = b; return this },
    on(_ev, fn) { listeners.push(fn) },
    finish() { listeners.forEach((f) => f()) },
  }
}
async function call(handler: (req: never, res: never, next: never) => unknown, req: Record<string, unknown>, locals: Record<string, unknown> = {}) {
  const res = makeRes(locals)
  const next = vi.fn()
  await handler({ params: {}, body: {}, query: {}, headers: {}, method: 'GET', originalUrl: '/x', ...req } as never, res as never, next as never)
  return { res, next }
}
const data = (res: { body: unknown }) => (res.body as { data: Record<string, unknown> }).data
const message = (res: { body: unknown }) => (res.body as { message: string }).message

const approved = { id: 'dev1', email: 'dev@acme.io', name: 'Ada', company: 'Acme', status: 'approved', organisationIds: ['org1'] }
const account = {
  ...approved, mode: 'hooks', intendedUse: null, statusNote: null, approvedAt: null, createdAt: new Date('2026-12-17T10:00:00Z'),
}

describe('portal session', () => {
  it('a developer session is accepted, and is not a fleet access token', async () => {
    const token = signDeveloperSession({ id: 'dev1', email: 'dev@acme.io' })
    expect((jwt.verify(token, env.JWT_SECRET) as { typ: string }).typ).toBe('developer')
    p.developerAccount.findUnique.mockResolvedValue(approved)
    const { res, next } = await call(developerSession, { headers: { authorization: `Bearer ${token}` } })
    expect(next).toHaveBeenCalledWith()
    expect(res.locals['developer']).toEqual(approved)
  })

  it('a fleet access token is refused', async () => {
    const fleet = jwt.sign({ sub: 'u1', email: 'x@y', typ: 'access' }, env.JWT_SECRET)
    const { res, next } = await call(developerSession, { headers: { authorization: `Bearer ${fleet}` } })
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(401)
  })

  it('keys and hooks wait for approval', async () => {
    const pending = await call(requireApproved, {}, { developer: { ...approved, status: 'pending' } })
    expect(pending.res.statusCode).toBe(403)
    expect(message(pending.res)).toMatch(/awaiting approval/)
    const ok = await call(requireApproved, {}, { developer: approved })
    expect(ok.next).toHaveBeenCalled()
  })
})

describe('sign up and sign in', () => {
  it('signs up pending, with a hashed password and a session', async () => {
    p.developerAccount.findUnique.mockResolvedValue(null)
    p.developerAccount.create.mockImplementation(async (a: { data: Record<string, unknown> }) => ({ ...account, status: 'pending', ...a.data }))
    const { res } = await call(portal.signup, { body: { email: 'Dev@Acme.io', password: 'correct-horse-1', name: 'Ada', mode: 'api' } })
    expect(res.statusCode).toBe(201)
    const created = p.developerAccount.create.mock.calls[0][0].data
    expect(created.email).toBe('dev@acme.io')
    expect(created.passwordHash).not.toContain('correct-horse')
    expect(await bcrypt.compare('correct-horse-1', created.passwordHash)).toBe(true)
    expect(data(res)['token']).toEqual(expect.any(String))
    expect((data(res)['account'] as { status: string }).status).toBe('pending')
  })

  it('signs up with only an email and password, named from the address, on API', async () => {
    p.developerAccount.findUnique.mockResolvedValue(null)
    p.developerAccount.create.mockImplementation(async (a: { data: Record<string, unknown> }) => ({ ...account, status: 'pending', ...a.data }))
    const { res } = await call(portal.signup, { body: { email: 'Dev@Acme.io', password: 'correct-horse-1' } })
    expect(res.statusCode).toBe(201)
    const created = p.developerAccount.create.mock.calls[0][0].data
    expect(created.name).toBe('dev')
    expect(created.mode).toBe('api')
  })

  it('refuses a short password and a taken email', async () => {
    const short = await call(portal.signup, { body: { email: 'a@b.io', password: 'short', name: 'Ada' } })
    expect(short.res.statusCode).toBe(400)
    p.developerAccount.findUnique.mockResolvedValue({ id: 'x' })
    const taken = await call(portal.signup, { body: { email: 'a@b.io', password: 'long-enough-1', name: 'Ada' } })
    expect(taken.res.statusCode).toBe(409)
  })

  it('signs in with the right password only', async () => {
    const passwordHash = await bcrypt.hash('correct-horse-1', 4)
    p.developerAccount.findUnique.mockResolvedValue({ ...account, passwordHash })
    p.developerAccount.update.mockResolvedValue({})
    expect((await call(portal.login, { body: { email: 'dev@acme.io', password: 'correct-horse-1' } })).res.statusCode).toBe(200)
    expect((await call(portal.login, { body: { email: 'dev@acme.io', password: 'wrong-password' } })).res.statusCode).toBe(401)
    p.developerAccount.findUnique.mockResolvedValue(null)
    expect((await call(portal.login, { body: { email: 'nobody@acme.io', password: 'x' } })).res.statusCode).toBe(401)
  })
})

describe('API keys', () => {
  it('a key is rk_live_…, stored only as its hash, shown once', async () => {
    p.developerApiKey.count.mockResolvedValue(0)
    p.developerApiKey.create.mockImplementation(async (a: { data: Record<string, string> }) => ({ id: 'k1', label: a.data['label'], prefix: a.data['prefix'], createdAt: new Date() }))
    const { res } = await call(portal.createKey, { body: { label: 'prod' } }, { developer: approved })
    expect(res.statusCode).toBe(201)
    const key = data(res)['key'] as string
    expect(key.startsWith(KEY_PREFIX)).toBe(true)
    const stored = p.developerApiKey.create.mock.calls[0][0].data
    expect(stored.keyHash).toBe(hashToken(key))
    expect(JSON.stringify(stored)).not.toContain(key)
    expect(key.startsWith(stored.prefix)).toBe(true)
  })

  it('revokes only its own key', async () => {
    p.developerApiKey.updateMany.mockResolvedValue({ count: 0 })
    const { res } = await call(portal.revokeKey, { params: { id: 'someone-elses' } }, { developer: approved })
    expect(res.statusCode).toBe(404)
    expect(p.developerApiKey.updateMany.mock.calls[0][0].where).toMatchObject({ developerId: 'dev1' })
  })
})

describe('apiKeyAuth', () => {
  const { key } = mintApiKey()
  beforeEach(() => {
    p.developerRequest.create.mockResolvedValue({})
    p.developerApiKey.updateMany.mockResolvedValue({ count: 1 })
  })

  it('lets an approved key through and logs the call', async () => {
    p.developerApiKey.findUnique.mockResolvedValue({ id: 'k1', revokedAt: null, developer: approved })
    const { res, next } = await call(apiKeyAuth, { headers: { 'x-api-key': key }, originalUrl: '/api/v1/integrations/events?after=0' })
    expect(p.developerApiKey.findUnique.mock.calls[0][0].where).toEqual({ keyHash: hashToken(key) })
    expect(next).toHaveBeenCalledWith()
    res.finish()
    await Promise.resolve()
    expect(p.developerRequest.create.mock.calls[0][0].data).toMatchObject({ developerId: 'dev1', keyId: 'k1', path: '/api/v1/integrations/events', status: 200 })
  })

  it('refuses a revoked key and says why in the log', async () => {
    p.developerApiKey.findUnique.mockResolvedValue({ id: 'k1', revokedAt: new Date(), developer: approved })
    const { res, next } = await call(apiKeyAuth, { headers: { authorization: `Bearer ${key}` } })
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(401)
    res.finish()
    await Promise.resolve()
    expect(p.developerRequest.create.mock.calls[0][0].data).toMatchObject({ status: 401, error: 'This API key was revoked' })
  })

  it('refuses a pending account, and an unknown key without logging', async () => {
    p.developerApiKey.findUnique.mockResolvedValue({ id: 'k1', revokedAt: null, developer: { ...approved, status: 'pending' } })
    expect((await call(apiKeyAuth, { headers: { 'x-api-key': key } })).res.statusCode).toBe(403)
    p.developerApiKey.findUnique.mockResolvedValue(null)
    const unknown = await call(apiKeyAuth, { headers: { 'x-api-key': key } })
    expect(unknown.res.statusCode).toBe(401)
  })
})

describe('the data API is limited to the approved organisations', () => {
  it('reads the feed for those organisations only', async () => {
    p.integrationEvent.findMany.mockResolvedValue([])
    const { res } = await call(api.events, { query: { after: '0' } }, { developer: approved })
    expect(res.statusCode).toBe(200)
    expect(p.integrationEvent.findMany.mock.calls[0][0].where.organisationId).toEqual({ in: ['org1'] })
  })

  it('acknowledges only its own events, and names itself on the ticket', async () => {
    p.integrationEvent.findFirst.mockResolvedValue({ id: 'ev1', organisationId: 'org1', repairItemId: 'item', ticketNo: 'RT-2026-00001', ackedAt: null, ackCardNumber: null })
    p.repairReportItem.findUnique.mockResolvedValue({ stage: 'forwarded', stageHistory: [] })
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(p))
    const { res } = await call(api.acknowledge, { body: { eventId: 'ev1', jobCardNumber: 'JC-2026-0001' } }, { developer: approved })
    expect(data(res)).toEqual({ result: 'acknowledged' })
    expect(p.integrationEvent.findFirst.mock.calls[0][0].where).toEqual({ id: 'ev1', organisationId: { in: ['org1'] } })
    const history = p.repairReportItem.update.mock.calls[0][0].data.stageHistory
    expect(history[history.length - 1]).toMatchObject({ byName: 'Acme', note: 'Acme acknowledged the accepted job and opened job card JC-2026-0001' })
  })

  it('an event outside its organisations is not found', async () => {
    p.integrationEvent.findFirst.mockResolvedValue(null)
    const { res } = await call(api.acknowledge, { body: { eventId: 'other-org-event' } }, { developer: approved })
    expect(res.statusCode).toBe(404)
  })
})

describe('the vehicle register', () => {
  const dev = { developer: approved }
  it('lists active vehicles of the approved organisations, identity only', async () => {
    p.organisation.findMany.mockResolvedValue([{ id: 'org1', name: 'MENENGAI', code: 'MENENGAI' }])
    p.vehicle.findMany.mockResolvedValue([
      { id: 'v1', organisationId: 'org1', registrationPlate: 'KCK 433M', name: 'KCK 433M', vehicleType: 'TRUCK', model: null, status: 'AVAILABLE', vehicleGroup: { name: 'Tankers' } },
    ])
    const { res } = await call(api.vehicles, {}, dev)
    const where = p.vehicle.findMany.mock.calls.at(-1)[0].where
    expect(where).toEqual({ organisationId: { in: ['org1'] }, isActive: true })
    expect(data(res)['vehicles']).toEqual([
      { id: 'v1', organisationId: 'org1', registrationPlate: 'KCK 433M', name: 'KCK 433M', vehicleType: 'TRUCK', model: null, status: 'AVAILABLE', group: 'Tankers' },
    ])
  })
  it('narrows to one approved organisation, and refuses another', async () => {
    p.organisation.findMany.mockResolvedValue([])
    p.vehicle.findMany.mockResolvedValue([])
    await call(api.vehicles, { query: { organisationId: 'org1' } }, dev)
    expect(p.vehicle.findMany.mock.calls.at(-1)[0].where.organisationId).toEqual({ in: ['org1'] })
    const before = p.vehicle.findMany.mock.calls.length
    const { res } = await call(api.vehicles, { query: { organisationId: 'org2' } }, dev)
    expect(res.statusCode).toBe(404)
    expect(p.vehicle.findMany.mock.calls.length).toBe(before)
  })
})

describe('the user groups', () => {
  const dev = { developer: approved }
  it('lists groups of the approved organisations with their active members, contact identity only', async () => {
    p.organisation.findMany.mockResolvedValue([{ id: 'org1', name: 'SUKARI', code: 'SUKARI' }])
    p.userGroup.findMany.mockResolvedValue([
      {
        id: 'g1', slug: 'sukari-industries', name: 'Sukari Industries', description: null,
        organisations: [{ organisationId: 'org1' }, { organisationId: 'org9' }],
        users: [
          { user: { id: 'u2', fullName: 'Peter Ouma', phone: '+254700000002', email: null } },
          { user: { id: 'u1', fullName: 'Agnes Akinyi', phone: null, email: 'agnes@example.com' } },
        ],
      },
    ])
    const { res } = await call(api.userGroups, {}, dev)
    const q = p.userGroup.findMany.mock.calls.at(-1)[0]
    expect(q.where).toEqual({ organisations: { some: { organisationId: { in: ['org1'] } } } })
    expect(q.select.users.where).toEqual({ user: { deletedAt: null, status: 'ACTIVE' } })
    expect(data(res)['groups']).toEqual([
      {
        id: 'g1', slug: 'sukari-industries', name: 'Sukari Industries', description: null, organisationIds: ['org1'],
        members: [
          { id: 'u1', fullName: 'Agnes Akinyi', phone: null, email: 'agnes@example.com' },
          { id: 'u2', fullName: 'Peter Ouma', phone: '+254700000002', email: null },
        ],
      },
    ])
  })
  it('refuses an organisation the key was not approved for', async () => {
    const before = p.userGroup.findMany.mock.calls.length
    const { res } = await call(api.userGroups, { query: { organisationId: 'org2' } }, dev)
    expect(res.statusCode).toBe(404)
    expect(p.userGroup.findMany.mock.calls.length).toBe(before)
  })
})

describe('hooks', () => {
  it('creates a hook owned by the developer and returns its secret once', async () => {
    p.eventSubscription.count.mockResolvedValue(0)
    p.eventSubscription.create.mockImplementation(async (a: { data: Record<string, unknown> }) => ({
      id: 'h1', name: null, url: a.data['url'], events: a.data['events'], active: true, createdAt: new Date(), updatedAt: new Date(),
    }))
    const { res } = await call(portal.createHook, { body: { url: 'https://hooks.acme.io/rai' } }, { developer: approved })
    expect(res.statusCode).toBe(201)
    expect(data(res)['secret']).toMatch(/^whsec_/)
    expect(p.eventSubscription.create.mock.calls[0][0].data).toMatchObject({ developerId: 'dev1', owner: 'developer:dev1' })
  })

  it('will not touch another developer\'s hook', async () => {
    p.eventSubscription.findFirst.mockResolvedValue(null)
    const { res } = await call(portal.updateHook, { params: { id: 'h2' }, body: { rotateSecret: true } }, { developer: approved })
    expect(res.statusCode).toBe(404)
    expect(p.eventSubscription.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'h2', developerId: 'dev1' })
  })
})

describe('delivery log', () => {
  const realFetch = globalThis.fetch
  const row = {
    id: 'd1', attempts: 0, createdAt: new Date(), nextAttemptAt: new Date(0),
    event: { id: 'ev1', type: 'event.probe.accepted', payload: { eventId: 'ev1' } },
    subscription: { id: 'h1', url: 'https://hooks.acme.io/rai', secret: 'whsec_x', active: true, deletedAt: null, developer: { status: 'approved' } },
  }
  beforeEach(() => {
    p.eventDelivery.findMany.mockResolvedValue([row])
    p.eventDelivery.updateMany.mockResolvedValue({ count: 1 })
    p.eventDelivery.update.mockResolvedValue({ nextAttemptAt: new Date() })
    p.deliveryAttempt.create.mockResolvedValue({})
  })
  afterEach(() => { globalThis.fetch = realFetch })

  it('writes every attempt, the failure with its status and error', async () => {
    globalThis.fetch = vi.fn(async () => new Response('nope', { status: 500 })) as unknown as typeof fetch
    await pushDue()
    expect(p.deliveryAttempt.create.mock.calls[0][0].data).toMatchObject({
      deliveryId: 'd1', subscriptionId: 'h1', eventId: 'ev1', attempt: 1, ok: false, status: 500, error: 'HTTP 500: nope', manual: false,
    })
  })

  it('does not send for an account that is no longer approved', async () => {
    p.eventDelivery.findMany.mockResolvedValue([{ ...row, subscription: { ...row.subscription, developer: { status: 'suspended' } } }])
    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch
    await pushDue()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(p.eventDelivery.update.mock.calls[0][0].data).toEqual({ nextAttemptAt: null, lastError: 'Developer account not approved' })
  })

  it('a retry sends now and is marked manual', async () => {
    p.eventDelivery.findUnique.mockResolvedValue(row)
    globalThis.fetch = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    expect(await retryDelivery('d1')).toBe('sent')
    expect(p.deliveryAttempt.create.mock.calls[0][0].data).toMatchObject({ ok: true, status: 200, manual: true })
  })

  it('lists failures for the developer\'s own hooks only', async () => {
    p.eventSubscription.findMany.mockResolvedValue([{ id: 'h1', url: 'https://hooks.acme.io/rai', name: null }])
    p.deliveryAttempt.findMany.mockResolvedValue([{
      id: 'a1', deliveryId: 'd1', subscriptionId: 'h1', eventId: 'ev1', eventType: 'event.probe.accepted', attempt: 2,
      at: new Date('2026-12-17T11:00:00Z'), ok: false, status: 502, durationMs: 120, error: 'HTTP 502', manual: false,
      delivery: { deliveredAt: null, nextAttemptAt: new Date('2026-12-17T11:01:00Z') },
    }])
    const { res } = await call(portal.deliveries, { query: { result: 'failed' } }, { developer: approved })
    const where = p.deliveryAttempt.findMany.mock.calls[0][0].where
    expect(where).toMatchObject({ subscriptionId: { in: ['h1'] }, ok: false })
    expect(p.eventSubscription.findMany.mock.calls[0][0].where).toEqual({ developerId: 'dev1' })
    const [a] = data(res)['attempts'] as Array<Record<string, unknown>>
    expect(a).toMatchObject({ at: '2026-12-17T11:00:00.000Z', status: 502, delivery: 'retrying' })
  })
})

describe('approval', () => {
  it('approves with named organisations', async () => {
    p.organisation.count.mockResolvedValue(1)
    p.developerAccount.updateMany.mockResolvedValue({ count: 1 })
    const { res } = await call(admin.approve, { params: { id: 'dev1' }, body: { organisationIds: ['org1', 'org1'] }, user: { id: 'admin' } })
    expect(res.statusCode).toBe(200)
    expect(p.developerAccount.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'approved', organisationIds: ['org1'], approvedById: 'admin' })
  })

  it('needs at least one real organisation', async () => {
    expect((await call(admin.approve, { params: { id: 'dev1' }, body: { organisationIds: [] }, user: { id: 'admin' } })).res.statusCode).toBe(400)
    p.organisation.count.mockResolvedValue(0)
    expect((await call(admin.approve, { params: { id: 'dev1' }, body: { organisationIds: ['ghost'] }, user: { id: 'admin' } })).res.statusCode).toBe(400)
  })

  it('suspending stops what was waiting to be pushed', async () => {
    p.developerAccount.updateMany.mockResolvedValue({ count: 1 })
    p.eventSubscription.findMany.mockResolvedValue([{ id: 'h1' }])
    p.eventDelivery.updateMany.mockResolvedValue({ count: 3 })
    await call(admin.suspend, { params: { id: 'dev1' }, body: {}, user: { id: 'admin' } })
    expect(p.eventDelivery.updateMany.mock.calls[0][0].where).toEqual({ subscriptionId: 'h1', nextAttemptAt: { not: null } })
  })
  it('deleting marks the account deleted, stops its pushes and names the purge date', async () => {
    p.developerAccount.updateMany.mockResolvedValue({ count: 1 })
    p.eventSubscription.findMany.mockResolvedValue([{ id: 'h1' }])
    p.eventDelivery.updateMany.mockResolvedValue({ count: 1 })
    const { res } = await call(admin.remove, { params: { id: 'dev1' }, user: { id: 'admin' } })
    expect(res.statusCode).toBe(200)
    expect(p.developerAccount.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'dev1', status: { not: 'deleted' } }, data: { status: 'deleted' } })
    expect(p.developerAccount.delete).not.toHaveBeenCalled()
    expect(p.developerAccount.deleteMany).not.toHaveBeenCalled()
    expect(p.eventDelivery.updateMany).toHaveBeenCalled()
  })

  it('the purge removes only accounts deleted more than 30 days ago', async () => {
    p.developerAccount.deleteMany.mockResolvedValue({ count: 2 })
    const now = new Date('2026-12-18T00:00:00Z')
    expect(await admin.purgeDeletedDevelopers(now)).toBe(2)
    expect(p.developerAccount.deleteMany.mock.calls[0][0].where).toEqual({ status: 'deleted', updatedAt: { lt: new Date('2026-11-18T00:00:00Z') } })
  })

  it('a deleted account cannot be approved or sign in', async () => {
    p.organisation.count.mockResolvedValue(1)
    p.developerAccount.updateMany.mockResolvedValue({ count: 0 })
    expect((await call(admin.approve, { params: { id: 'dev1' }, body: { organisationIds: ['org1'] }, user: { id: 'admin' } })).res.statusCode).toBe(404)
    const passwordHash = await bcrypt.hash('correct-horse-1', 4)
    p.developerAccount.findUnique.mockResolvedValue({ ...account, status: 'deleted', passwordHash })
    expect((await call(portal.login, { body: { email: 'dev@acme.io', password: 'correct-horse-1' } })).res.statusCode).toBe(403)
  })
})

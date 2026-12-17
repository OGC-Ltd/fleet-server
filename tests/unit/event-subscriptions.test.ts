import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import {
  createSubscription, deleteSubscription, listSubscriptions, updateSubscription, urlProblem, TEST_HOOK_URL,
} from '../../src/modules/integration-events/subscriptions.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

function call(handler: (req: never, res: never, next: never) => unknown, req: Record<string, unknown>) {
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(c: number) { this.statusCode = c; return this },
    json(b: unknown) { this.body = b; return this },
  }
  const next = vi.fn()
  return Promise.resolve(handler({ params: {}, body: {}, ...req } as never, res as never, next as never)).then(() => ({ res, next }))
}
const data = (res: { body: unknown }) => (res.body as { data: Record<string, unknown> }).data

const stored = {
  id: 'sub1', name: 'FactorySuite', url: 'https://factorysuite.org/hooks/logistics', events: ['*'], active: true,
  createdAt: new Date('2026-12-17T10:00:00Z'), updatedAt: new Date('2026-12-17T10:00:00Z'),
}

describe('urlProblem', () => {
  it('takes a public https URL', () => expect(urlProblem('https://factorysuite.org/hooks/x')).toBeNull())
  it('takes http too, and the test inbox pseudo URL, but no other scheme', () => {
    expect(urlProblem('http://factorysuite.org/x')).toBeNull()
    expect(urlProblem(TEST_HOOK_URL)).toBeNull()
    expect(urlProblem('test://elsewhere')).toBe('url must be http, https or test://inbox')
    expect(urlProblem('ftp://factorysuite.org/x')).toBe('url must be http, https or test://inbox')
  })
  it('never this box or a private network', () => {
    for (const u of ['https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://172.20.1.1/x',
      'https://192.168.1.10/x', 'https://169.254.169.254/latest', 'https://[::1]/x', 'https://redis.internal/x']) {
      expect(urlProblem(u), u).toBe('url must be a public address')
    }
  })
  it('no credentials in the URL, nothing that is not a URL', () => {
    expect(urlProblem('https://u:p@factorysuite.org/x')).toBe('url must not carry credentials')
    expect(urlProblem('factorysuite.org')).toBe('url must be an absolute URL')
  })
})

describe('the subscription endpoints', () => {
  beforeEach(() => {
    p.eventSubscription.create.mockResolvedValue(stored)
    p.eventSubscription.findFirst.mockResolvedValue({ id: 'sub1' })
    p.eventSubscription.update.mockResolvedValue(stored)
    p.eventSubscription.findMany.mockResolvedValue([stored])
    p.eventDelivery.groupBy.mockResolvedValue([{ subscriptionId: 'sub1', _count: 3 }])
  })

  it('subscribing returns a fresh signing secret, once', async () => {
    const { res } = await call(createSubscription, { body: { url: stored.url, name: 'FactorySuite' } })
    expect(res.statusCode).toBe(201)
    const d = data(res)
    expect(d['secret']).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    expect(p.eventSubscription.create.mock.calls[0][0].data).toMatchObject({ url: stored.url, events: ['*'], secret: d['secret'] })
  })

  it('refuses an unknown event type or a private URL', async () => {
    const bad = await call(createSubscription, { body: { url: stored.url, events: ['event.nope'] } })
    expect(bad.res.statusCode).toBe(400)
    const priv = await call(createSubscription, { body: { url: 'https://10.1.1.1/x' } })
    expect(priv.res.statusCode).toBe(400)
    expect(p.eventSubscription.create).not.toHaveBeenCalled()
  })

  it('the list never shows a secret, and says what is waiting', async () => {
    const { res } = await call(listSubscriptions, {})
    const subs = data(res)['subscriptions'] as Record<string, unknown>[]
    expect(subs[0]).not.toHaveProperty('secret')
    expect(subs[0]!['pendingDeliveries']).toBe(3)
  })

  it('rotating gives a new secret; pausing stops what was waiting', async () => {
    const { res } = await call(updateSubscription, { params: { id: 'sub1' }, body: { rotateSecret: true, active: false } })
    expect(data(res)['secret']).toMatch(/^whsec_/)
    expect(p.eventDelivery.updateMany.mock.calls[0][0]).toMatchObject({ where: { subscriptionId: 'sub1' }, data: { nextAttemptAt: null } })
  })

  it("another partner's or a deleted subscription is not found", async () => {
    p.eventSubscription.findFirst.mockResolvedValue(null)
    const { res } = await call(updateSubscription, { params: { id: 'x' }, body: { active: false } })
    expect(res.statusCode).toBe(404)
  })

  it('deleting keeps the row (deliveries refer to it) and stops its pushes', async () => {
    const { res } = await call(deleteSubscription, { params: { id: 'sub1' } })
    expect(data(res)).toEqual({ id: 'sub1', deleted: true })
    expect(p.eventSubscription.update.mock.calls[0][0].data).toMatchObject({ active: false, deletedAt: expect.any(Date) })
    expect(p.eventDelivery.updateMany).toHaveBeenCalled()
  })
})

/**
 * A repair escalation reaches its list by Web Push, never by mail
 * (operator, 2026-10-28).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const out = vi.hoisted(() => ({
  enqueueMail:         vi.fn(async () => ({ queued: true })),
  enqueueNotification: vi.fn(async () => undefined),
}))
const push = vi.hoisted(() => ({ sendToUsers: vi.fn(async () => undefined), usersForEmails: vi.fn() }))

vi.mock('../../src/lib/queues/outbound.js', () => out)
vi.mock('../../src/lib/notifications/notification.store.js', () => ({ publishNotificationDurable: vi.fn() }))
vi.mock('../../src/modules/notifications/notifications.service.js', () => ({ pushService: push }))
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
const db = vi.hoisted(() => ({ userGroup: { findMany: vi.fn() } }))
vi.mock('../../src/lib/logger.js', () => ({ logger: log }))
vi.mock('../../src/lib/prisma.js', () => ({ prisma: db }))

import { controltechMemberIds, reportEscalation } from '../../src/modules/repairs/repairs.notify.js'

const ref = { itemId: 'job-1', orgId: 'org-1', plate: 'KDA 001A', label: 'Fuel probe' }

beforeEach(() => {
  vi.clearAllMocks()
  push.usersForEmails.mockResolvedValue({ ids: ['u-a'], unmatched: ['nobody@x.co'] })
})

describe('a repair escalation', () => {
  it('is pushed to the accounts behind the escalation list, mailed to nobody, and kept on the feed', async () => {
    await reportEscalation(ref, { level: 2, at: '2026-10-28T08:00:00Z', reason: 'overdue' } as never, ['a@x.co', 'nobody@x.co'])

    expect(push.usersForEmails).toHaveBeenCalledWith(['a@x.co', 'nobody@x.co'])
    expect(push.sendToUsers).toHaveBeenCalledWith(['u-a'], expect.objectContaining({
      title: 'Escalation (level 2): KDA 001A',
      tag:   'repair-escalation-job-1-2',
    }))
    expect(out.enqueueMail).not.toHaveBeenCalled()
    expect(out.enqueueNotification).toHaveBeenCalledWith(expect.objectContaining({ alertType: 'repair_escalated', severity: 'critical' }))
  })
})

describe('the ControlTech group', () => {
  const group = (slug: string, ...ids: string[]) => ({ slug, users: ids.map((userId) => ({ userId })) })

  it('is every member of the group named ControlTech in any spelling, and no other group', async () => {
    db.userGroup.findMany.mockResolvedValue([
      group('controltech', 'u-1', 'u-2'), group('control-tech', 'u-2', 'u-3'), group('stores', 'u-9'),
    ])
    expect(await controltechMemberIds('org-1')).toEqual(['u-1', 'u-2', 'u-3'])
    // Groups owned by the organisation or shared into it; live members only.
    expect(db.userGroup.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { OR: [{ organisationId: 'org-1' }, { organisations: { some: { organisationId: 'org-1' } } }] },
    }))
  })

  it('is nobody, not an error, when the group cannot be read', async () => {
    db.userGroup.findMany.mockRejectedValue(new Error('pool'))
    expect(await controltechMemberIds('org-1')).toEqual([])
  })

  it('gets the escalation by account, once each, together with the list', async () => {
    await reportEscalation(ref, { level: 1, at: '2026-11-30T05:05:00Z', reason: 'overdue' } as never, ['a@x.co'], ['u-1', 'u-a'])
    expect(push.sendToUsers).toHaveBeenCalledWith(['u-1', 'u-a'], expect.objectContaining({ tag: 'repair-escalation-job-1-1' }))
  })

  it('gets it with no address list at all', async () => {
    await reportEscalation(ref, { level: 1, at: '2026-11-30T05:05:00Z', reason: 'overdue' } as never, [], ['u-1'])
    expect(push.usersForEmails).not.toHaveBeenCalled()
    expect(push.sendToUsers).toHaveBeenCalledWith(['u-1'], expect.anything())
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('is missed out loud when nobody could be pushed to', async () => {
    push.usersForEmails.mockResolvedValue({ ids: [], unmatched: ['dev@x.co'] })
    await reportEscalation(ref, { level: 1, at: '2026-11-30T05:05:00Z', reason: 'overdue' } as never, ['dev@x.co'], [])
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-1' }), expect.stringContaining('pushed to nobody'))
  })
})

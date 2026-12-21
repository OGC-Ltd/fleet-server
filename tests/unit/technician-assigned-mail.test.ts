import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
const enqueueMail = vi.hoisted(() => vi.fn(async () => ({ queued: true as const })))
vi.mock('../../src/lib/queues/outbound.js', () => ({ enqueueMail }))
vi.mock('../../src/config/env.js', () => ({ env: { APP_BASE_URL: 'https://fleet.example/' } }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { mailAssignedTechnician } from '../../src/modules/repairs/technician-assigned-mail.js'
import { technicianAssignedEmail } from '../../src/lib/mailer/templates.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

const base = {
  orgId: 'org-k', assignedById: 'u-boss', plate: 'KDA 123A', ticketNo: 'RT-0042',
  label: 'Fuel probe', stage: 'In the workshop',
}

beforeEach(() => {
  enqueueMail.mockClear()
  p.user.findUnique.mockResolvedValue({ fullName: 'Asha Control' })
  p.organisation.findUnique.mockResolvedValue({ name: 'Mufindi Paper Mills' })
})

describe('technicianAssignedEmail', () => {
  it('names the unit, ticket, fault and who assigned it, and is an allowed category', () => {
    const m = technicianAssignedEmail({ technicianName: 'Amani <Juma>', assignerName: 'Asha', orgName: 'MPM', plate: 'KDA 123A', ticketNo: 'RT-1', label: 'GPS', stage: 'Fixing' })
    expect(m.category).toBe('technician-assigned')
    expect(m.subject).toBe('Repair job assigned to you: KDA 123A · RT-1')
    expect(m.text).toContain('Unit: KDA 123A')
    expect(m.text).toContain('Ticket: RT-1')
    expect(m.text).toContain('Fault: GPS')
    expect(m.text).not.toContain('Open the job')
    expect(m.html).toContain('Amani &lt;Juma&gt;')
  })
})

describe('mailAssignedTechnician', () => {
  it('queues one mail to the FactorySuite technician, with no link when they hold no account', async () => {
    const out = await mailAssignedTechnician({ ...base, technician: { name: 'Amani Juma', email: ' amani@mpm.co.tz ', accountId: null } })
    expect(out).toEqual({ queued: true })
    expect(enqueueMail).toHaveBeenCalledTimes(1)
    const [to, name, mail] = enqueueMail.mock.calls[0] as unknown as [string, string, { subject: string; text: string; category: string }]
    expect(to).toBe('amani@mpm.co.tz')
    expect(name).toBe('Amani Juma')
    expect(mail.category).toBe('technician-assigned')
    expect(mail.text).toContain('Asha Control has assigned you a repair job at Mufindi Paper Mills.')
    expect(mail.text).not.toContain('https://fleet.example')
  })

  it('links the dashboard for a technician with an account', async () => {
    await mailAssignedTechnician({ ...base, technician: { name: 'Zawadi', email: 'z@mpm.co.tz', accountId: 'u1' } })
    const mail = (enqueueMail.mock.calls[0] as unknown as [string, string, { text: string }])[2]
    expect(mail.text).toContain('Open the job: https://fleet.example')
  })

  it('sends nothing when FactorySuite has no email for them', async () => {
    const out = await mailAssignedTechnician({ ...base, technician: { name: 'No Mail', email: null, accountId: null } })
    expect(out).toEqual({ sent: false, reason: 'no-email' })
    expect(enqueueMail).not.toHaveBeenCalled()
  })

  it('never throws when the lookup fails', async () => {
    p.user.findUnique.mockRejectedValue(new Error('db down'))
    await expect(mailAssignedTechnician({ ...base, technician: { name: 'A', email: 'a@b.c', accountId: null } }))
      .resolves.toEqual({ sent: false, reason: 'send-failed' })
  })
})

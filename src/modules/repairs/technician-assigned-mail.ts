import { env } from '../../config/env.js'
import { logger } from '../../lib/logger.js'
import { prisma } from '../../lib/prisma.js'
import { technicianAssignedEmail } from '../../lib/mailer/templates.js'
import { enqueueMail, type MailDispatch } from '../../lib/queues/outbound.js'

/** What the mail needs to know about the job and the person picked. */
export interface AssignedTechnicianMail {
  orgId:        string
  assignedById: string
  plate:        string
  ticketNo:     string | null
  label:        string
  stage:        string
  technician: {
    name:        string | null
    email:       string | null
    /** Their account here, when they hold one: only then is a link sent. */
    accountId:   string | null
  }
}

/**
 * Email the technician who was just picked (operator, 2026-12-21). Queued,
 * never awaited on the provider, and it never throws: the assignment has
 * already been written and FactorySuite told. No email on the register, no
 * mail. Returns what happened, for the log and the tests.
 */
export async function mailAssignedTechnician(m: AssignedTechnicianMail): Promise<MailDispatch | { sent: false; reason: 'no-email' }> {
  const to = m.technician.email?.trim()
  if (!to) return { sent: false, reason: 'no-email' }
  try {
    const [assigner, org] = await Promise.all([
      prisma.user.findUnique({ where: { id: m.assignedById }, select: { fullName: true } }),
      prisma.organisation.findUnique({ where: { id: m.orgId }, select: { name: true } }),
    ])
    const name = m.technician.name?.trim() || 'Technician'
    const base = env.APP_BASE_URL.replace(/\/+$/, '')
    const mail = technicianAssignedEmail({
      technicianName: name,
      assignerName: assigner?.fullName ?? 'Operations',
      orgName: org?.name ?? 'Fleet operations',
      plate: m.plate, ticketNo: m.ticketNo, label: m.label, stage: m.stage,
      ...(m.technician.accountId && base ? { link: base } : {}),
    })
    return await enqueueMail(to, name, mail)
  } catch (err) {
    logger.error({ err, to }, 'technician assigned: the email could not be queued')
    return { sent: false, reason: 'send-failed' }
  }
}

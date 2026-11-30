/**
 * Saved report drafts (operator, 30 Nov 2026: Monthly report 2 "people should be able to access a
 * saved draft so that they dont have to keep running the same thing over and over"). Anyone in the
 * organisation who may make the report may open, save over and delete its drafts. A new table
 * (report_drafts); nothing else is read or written.
 */
import type { Prisma } from '../../../generated/prisma/client.js'
import { prisma } from '../../lib/prisma.js'
import { NotFoundError } from '../../core/errors/errors.js'
import type { CreateDraftBody, ListDraftsQuery, UpdateDraftBody } from './report-drafts.schema.js'

/** A draft as listed: everything but its data. */
const LISTED = { id: true, kind: true, period: true, title: true, savedBy: true, createdAt: true, updatedAt: true } as const

export function listDrafts(orgId: string, q: ListDraftsQuery) {
  return prisma.reportDraft.findMany({
    where: { organisationId: orgId, kind: q.kind, ...(q.period ? { period: q.period } : {}) },
    select: LISTED,
    orderBy: { updatedAt: 'desc' },
    take: 50,
  })
}

export async function getDraft(orgId: string, id: string) {
  const row = await prisma.reportDraft.findFirst({ where: { id, organisationId: orgId }, select: { ...LISTED, data: true } })
  if (!row) throw new NotFoundError('That draft was not found')
  return row
}

export function createDraft(orgId: string, body: CreateDraftBody, by: { id: string | null; name: string }) {
  return prisma.reportDraft.create({
    data: { organisationId: orgId, kind: body.kind, period: body.period, title: body.title, data: body.data as Prisma.InputJsonValue, savedById: by.id, savedBy: by.name },
    select: LISTED,
  })
}

/** Saves over a draft: its data, its title if given, and who saved it last. */
export async function updateDraft(orgId: string, id: string, body: UpdateDraftBody, by: { id: string | null; name: string }) {
  const { count } = await prisma.reportDraft.updateMany({
    where: { id, organisationId: orgId },
    data: { data: body.data as Prisma.InputJsonValue, ...(body.title != null ? { title: body.title } : {}), savedById: by.id, savedBy: by.name },
  })
  if (!count) throw new NotFoundError('That draft was not found')
  return prisma.reportDraft.findUniqueOrThrow({ where: { id }, select: LISTED })
}

export async function deleteDraft(orgId: string, id: string): Promise<void> {
  const { count } = await prisma.reportDraft.deleteMany({ where: { id, organisationId: orgId } })
  if (!count) throw new NotFoundError('That draft was not found')
}

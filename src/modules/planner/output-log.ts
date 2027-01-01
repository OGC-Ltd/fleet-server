import type { RequestHandler } from 'express'
import { prisma } from '../../lib/prisma.js'
import { ForbiddenError, NotFoundError } from '../../core/errors/errors.js'
import { MACHINE_FACTORY_TO_ORG } from '../../providers/raifactorysuite/raifactorysuite.machine-sync.js'
import { inOffgridGroup } from '../site-camera/cctv-access.js'
import type { SaveOutputLog } from './planner.schema.js'

/**
 * The daily output log: what each planned machine actually produced, which
 * FactorySuite does not hold. It is kept by hand in an Excel workbook, read on
 * the site (raitrack lib/outputLogFile) and saved here for the Operations
 * performance report (user, 1 Jan 2027).
 *
 * Saving replaces the entries of each day the upload has an output for, and no
 * other day: the same growing workbook can be uploaded again with corrections,
 * and a workbook of one month leaves the others alone.
 */

const FACTORY_ORGS = new Set(Object.values(MACHINE_FACTORY_TO_ORG))

const hasFactory = async (organisationId: string) => {
  const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { code: true } })
  return Boolean(org && FACTORY_ORGS.has(org.code))
}

/** The Offgrid group only; no role stands in for it. */
export const requireOutputLogEditor: RequestHandler = async (req, _res, next) => {
  try {
    const id = req.user?.id
    if (!id || !(await inOffgridGroup(id))) {
      next(new ForbiddenError('Only the Offgrid group can upload the output log'))
      return
    }
    next()
  } catch (err) { next(err) }
}

/** The entries of days from..to, and whether this person may save the log. */
export async function outputLogFor(organisationId: string, from: string, to: string, userId: string | null) {
  if (!(await hasFactory(organisationId))) return { from, to, entries: [], lastSaved: null, maySave: false }
  const [rows, maySave] = await Promise.all([
    prisma.outputLogEntry.findMany({
      where: { organisationId, day: { gte: from, lte: to } },
      orderBy: [{ day: 'asc' }, { sheet: 'asc' }, { rowNumber: 'asc' }, { id: 'asc' }],
    }),
    userId ? inOffgridGroup(userId) : false,
  ])
  const last = rows.reduce<(typeof rows)[number] | null>((a, r) => (!a || r.savedAt > a.savedAt ? r : a), null)
  return {
    from, to, maySave,
    entries: rows.map((r) => ({
      day: r.day, machine: r.machine, department: r.department, planned: r.planned, actual: r.actual, unit: r.unit,
      sheet: r.sheet, row: r.rowNumber,
    })),
    lastSaved: last ? { fileName: last.fileName, by: last.savedByName, at: last.savedAt.toISOString() } : null,
  }
}

export async function saveOutputLogFor(organisationId: string, by: { id: string | null; name: string | null }, body: SaveOutputLog) {
  if (!(await hasFactory(organisationId))) throw new NotFoundError('Output log')
  const days = [...new Set(body.entries.map((e) => e.day))].sort()
  const savedAt = new Date()
  // Together, so a day is never left without its entries
  await prisma.$transaction([
    prisma.outputLogEntry.deleteMany({ where: { organisationId, day: { in: days } } }),
    prisma.outputLogEntry.createMany({
      data: body.entries.map((e) => ({
        organisationId, day: e.day, machine: e.machine, department: e.department ?? null, planned: e.planned ?? null,
        actual: e.actual, unit: e.unit ?? null, fileName: body.fileName, sheet: e.sheet ?? null, rowNumber: e.row ?? null,
        savedById: by.id, savedByName: by.name, savedAt,
      })),
    }),
  ])
  return { days: days.length, entries: body.entries.length, from: days[0], to: days[days.length - 1] }
}

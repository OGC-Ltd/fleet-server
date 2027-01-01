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
 * and a workbook of one month leaves the others alone. Figures typed on the
 * Daily Output page (daily-output.ts) are not uploaded ones and always stay.
 */

const FACTORY_ORGS = new Set(Object.values(MACHINE_FACTORY_TO_ORG))

export const hasFactory = async (organisationId: string) => {
  const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { code: true } })
  return Boolean(org && FACTORY_ORGS.has(org.code))
}

/** The Offgrid group only; no role stands in for it. */
export const requireOutputLogEditor: RequestHandler = async (req, _res, next) => {
  try {
    const id = req.user?.id
    if (!id || !(await inOffgridGroup(id))) {
      next(new ForbiddenError('Daily output is for the Offgrid group only'))
      return
    }
    next()
  } catch (err) { next(err) }
}

/** The entries of days from..to, and whether this person may save the log. */
export async function outputLogFor(organisationId: string, from: string, to: string, userId: string | null) {
  if (!(await hasFactory(organisationId))) return { from, to, entries: [], cleared: [], lastSaved: null, maySave: false }
  const [rows, maySave] = await Promise.all([
    prisma.outputLogEntry.findMany({
      where: { organisationId, day: { gte: from, lte: to } },
      orderBy: [{ day: 'asc' }, { sheet: 'asc' }, { rowNumber: 'asc' }, { id: 'asc' }],
    }),
    userId ? inOffgridGroup(userId) : false,
  ])
  // A figure typed on the Daily Output page names its plan line; one cleared there is listed apart, so the
  // uploaded figure it replaced does not come back
  const given = rows.filter((r) => r.actual != null)
  const last = given.reduce<(typeof given)[number] | null>((a, r) => (!a || r.savedAt > a.savedAt ? r : a), null)
  return {
    from, to, maySave,
    entries: given.map((r) => ({
      day: r.day, machine: r.machine, department: r.department, planned: r.planned, actual: r.actual, unit: r.unit,
      sheet: r.sheet, row: r.rowNumber, ...(r.lineId ? { lineId: r.lineId } : {}),
    })),
    cleared: rows.filter((r) => r.lineId && r.outputTyped && r.actual == null).map((r) => r.lineId as string),
    lastSaved: last ? { fileName: last.fileName ?? 'Daily Output page', by: last.savedByName, at: last.savedAt.toISOString() } : null,
  }
}

export async function saveOutputLogFor(organisationId: string, by: { id: string | null; name: string | null }, body: SaveOutputLog) {
  if (!(await hasFactory(organisationId))) throw new NotFoundError('Output log')
  const days = [...new Set(body.entries.map((e) => e.day))].sort()
  const savedAt = new Date()
  // Together, so a day is never left without its entries
  await prisma.$transaction([
    prisma.outputLogEntry.deleteMany({ where: { organisationId, day: { in: days }, lineId: null } }),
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

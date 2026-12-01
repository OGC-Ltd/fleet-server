/**
 * Filing an organisation's own fuel records, and taking a filing back.
 *
 * POST fuel/record-fills  { fileName, fileSha256, sheets } — the rows a
 * reconciliation sheet gave, stored beside the probe ledger so the Analytics
 * page can draw the two against each other.
 * DELETE fuel/record-fills/:uploadId — that upload's rows, and only those.
 *
 * Decisions this encodes (plan of 2026-12-01, agreed by the operator):
 *  1. an upload OWNS every (unit, day) it names and replaces what was there,
 *     so the same workbook sent twice does not double a day's litres;
 *  2. where two sheets cover one unit-day, the latest upload wins — which
 *     falls out of (1), and the row keeps the sheet it came from so it can be
 *     explained;
 *  3. a Reg No matching no unit of this organisation is stored with a null
 *     vehicle, counted in the fleet total and dropped from a filtered view;
 *  4. the right to do any of this is `fuel_record:write`, not a read;
 *  5. nothing here invents a day: a span with no rows has no rows.
 *
 * The rows arrive PARSED. The browser has already read the workbook to
 * reconcile it, and sending 4,588 parsed rows is smaller and plainer than
 * sending the file and parsing it a second time here.
 */
import { prisma } from '../../lib/prisma.js'
import { BadRequestError, NotFoundError } from '../../core/errors/errors.js'
import { plateKey } from './probe-fills.js'
import { MAX_DAYS, MAX_ROWS, coveredPairs, prepare, spanOf, type RecordSheet } from './record-fills.js'

const DAY_MS = 86_400_000

export interface FiledRecords {
  uploadId: string
  rows: number
  units: number
  unmatched: number
  from: string | null
  to: string | null
  /** The uploads this one replaced rows of, so the caller can say so. */
  replaced: number
}

/**
 * Store a sheet's rows against the organisation.
 *
 * `scope` is the caller's vehicle scope: a unit outside it is not theirs to
 * file for, so its rows are stored unmatched rather than against a vehicle
 * they cannot see.
 */
export async function fileRecords(
  orgId: string,
  input: { fileName: string; fileSha256: string; sheets: readonly RecordSheet[] },
  actor: { id: string | null; name: string },
  scope: Set<string> | null,
): Promise<FiledRecords> {
  const fills = prepare(input.sheets)
  if (!fills.length) throw new BadRequestError('no rows on the sheet carried a unit, a day and a quantity')
  if (fills.length > MAX_ROWS) throw new BadRequestError(`at most ${MAX_ROWS} rows at a time`)
  const { from, to } = spanOf(fills)
  if (from && to && (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1 > MAX_DAYS) {
    throw new BadRequestError(`at most ${MAX_DAYS} days at a time`)
  }

  // The plates this organisation holds, folded the same way the probe side
  // folds them. An active unit before a retired one on the same plate.
  const vehicles = await prisma.vehicle.findMany({
    where: { organisationId: orgId },
    select: { id: true, registrationPlate: true, isActive: true },
  })
  const byPlate = new Map<string, string>()
  for (const v of [...vehicles].sort((a, b) => Number(a.isActive) - Number(b.isActive))) {
    if (!scope || scope.has(v.id)) byPlate.set(plateKey(v.registrationPlate), v.id)
  }

  const rows = fills.map(f => ({ ...f, vehicleId: byPlate.get(f.plateKey) ?? null }))
  const unmatched = rows.filter(r => !r.vehicleId).length
  const pairs = coveredPairs(fills)
  const sheetNames = [...new Set(fills.map(f => f.sheetName))]

  return prisma.$transaction(async tx => {
    const upload = await tx.fuelRecordUpload.create({
      data: {
        organisationId: orgId,
        fileName: input.fileName,
        fileSha256: input.fileSha256,
        sheetNames,
        rowCount: rows.length,
        fromDay: from,
        toDay: to,
        unmatchedCount: unmatched,
        uploadedById: actor.id,
        uploadedBy: actor.name,
      },
      select: { id: true },
    })

    // What this upload owns, cleared before it is written. One OR per
    // unit-day: the pairs are what the sheet actually names, never a range,
    // so a day the new sheet is silent about keeps whatever filed it.
    const replaced = pairs.length
      ? await tx.fuelRecordFill.deleteMany({
          where: { organisationId: orgId, OR: pairs.map(p => ({ plateKey: p.plateKey, day: p.day })) },
        })
      : { count: 0 }

    await tx.fuelRecordFill.createMany({
      data: rows.map(r => ({
        organisationId: orgId,
        vehicleId: r.vehicleId,
        plate: r.plate,
        plateKey: r.plateKey,
        day: r.day,
        litres: r.litres,
        sheetName: r.sheetName,
        sheetRow: r.sheetRow,
        uploadId: upload.id,
      })),
    })

    return {
      uploadId: upload.id,
      rows: rows.length,
      units: new Set(rows.map(r => r.plateKey)).size,
      unmatched,
      from, to,
      replaced: replaced.count,
    }
  })
}

/**
 * Take an upload back: its rows go, the upload row stays marked removed.
 *
 * Only a whole upload, never a day or a unit — so what is stored is always
 * exactly the sum of the uploads behind it. An upload whose rows a LATER
 * upload replaced simply has fewer rows to remove; that is not an error.
 */
export async function removeUpload(orgId: string, uploadId: string, actorId: string | null): Promise<{ uploadId: string; removed: number }> {
  const upload = await prisma.fuelRecordUpload.findFirst({
    where: { id: uploadId, organisationId: orgId },
    select: { id: true, removedAt: true },
  })
  if (!upload) throw new NotFoundError('No such upload for this organisation')

  return prisma.$transaction(async tx => {
    const gone = await tx.fuelRecordFill.deleteMany({ where: { uploadId, organisationId: orgId } })
    await tx.fuelRecordUpload.update({
      where: { id: uploadId },
      data: { removedAt: upload.removedAt ?? new Date(), removedById: actorId },
    })
    return { uploadId, removed: gone.count }
  })
}

/** The uploads an organisation has filed, newest first — what the page lists. */
export async function listUploads(orgId: string, limit = 20) {
  const rows = await prisma.fuelRecordUpload.findMany({
    where: { organisationId: orgId, removedAt: null },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(limit, 1), 100),
    select: {
      id: true, fileName: true, sheetNames: true, rowCount: true, fromDay: true, toDay: true,
      unmatchedCount: true, uploadedBy: true, createdAt: true,
    },
  })
  return { uploads: rows }
}

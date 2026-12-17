import { Prisma } from '../../../generated/prisma/client.js'
import { BadRequestError, NotFoundError } from '../../core/errors/errors.js'
import { prisma } from '../../lib/prisma.js'
import { decodeBase64File, fileUrl, isXlsx, putFile, removeFile, uploadKey, XLSX_TYPE } from '../../lib/uploads.js'
import { dropWeek } from '../report-days/report-days.store.js'
import { normalisePlateKey } from './fuel-log.sums.js'
import type { SaveFuelLog } from './fuel-log.schema.js'

export const HISTORY = 20
export const MAX_FUEL_LOG_FILE_BYTES = 15 * 1024 * 1024

type Row = {
  id: string
  fileName: string
  readCount: number
  skipped: Prisma.JsonValue
  sheets: Prisma.JsonValue
  unmatchedPlateCount: number
  createdAt: Date
  uploadedByName: string | null
  fileKey: string | null
}

const version = (row: Row) => ({
  id: row.id,
  fileName: row.fileName,
  count: row.readCount,
  at: row.createdAt.getTime(),
  by: row.uploadedByName,
  skipped: row.skipped,
  sheets: row.sheets,
  unmatchedPlateCount: row.unmatchedPlateCount,
  file: Boolean(row.fileKey),
})

async function assertMenengai(organisationId: string) {
  const organisation = await prisma.organisation.findUnique({
    where: { id: organisationId },
    select: { code: true },
  })
  if (organisation?.code !== 'MENENGAI') throw new NotFoundError('Fuel log')
}

export async function current(organisationId: string) {
  await assertMenengai(organisationId)
  const history: Row[] = await prisma.fuelLogVersion.findMany({
    where: { organisationId },
    orderBy: { createdAt: 'desc' },
    take: HISTORY,
    select: {
      id: true, fileName: true, readCount: true, skipped: true, sheets: true,
      unmatchedPlateCount: true, createdAt: true, uploadedByName: true, fileKey: true,
    },
  })
  const top = history[0] ?? null
  return { current: top ? version(top) : null, history: history.map(version) }
}

export type Actor = { id: string | null; name: string | null }

export async function save(organisationId: string, actor: Actor, body: SaveFuelLog) {
  await assertMenengai(organisationId)
  const buf = decodeBase64File(body.file, MAX_FUEL_LOG_FILE_BYTES)
  if (!isXlsx(buf)) throw new BadRequestError('This is not an Excel workbook (.xlsx).')

  const vehicles = await prisma.vehicle.findMany({
    where: { organisationId, isActive: true },
    select: { registrationPlate: true },
  })
  const fleetKeys = new Set(vehicles.map(({ registrationPlate }) => normalisePlateKey(registrationPlate)))
  const unmatchedPlateCount = new Set(
    body.rows.map(({ plateKey }) => plateKey).filter((plateKey) => !fleetKeys.has(plateKey)),
  ).size
  const stored = await putFile(uploadKey('fuel-logs', organisationId, body.fileName), buf, XLSX_TYPE, {
    'organisation-id': organisationId,
    ...(actor.id ? { 'uploaded-by-id': actor.id } : {}),
  })
  try {
    await prisma.fuelLogVersion.create({
      data: {
        organisationId,
        fileName: body.fileName,
        rows: body.rows,
        readCount: body.read,
        skipped: body.skipped,
        sheets: body.sheets,
        unmatchedPlateCount,
        uploadedById: actor.id,
        uploadedByName: actor.name,
        fileKey: stored.key,
        fileSize: stored.size,
        fileType: stored.type,
        fileSha256: stored.sha256,
      },
    })
  } catch (err) {
    await removeFile(stored.key)
    throw err
  }
  await dropWeek('fuelConsumption', organisationId)
  return current(organisationId)
}

export async function fileLink(organisationId: string, id: string) {
  await assertMenengai(organisationId)
  const row = await prisma.fuelLogVersion.findFirst({
    where: { id, organisationId },
    select: { fileKey: true, fileName: true },
  })
  if (!row?.fileKey) throw new NotFoundError('Fuel log file')
  return { fileName: row.fileName, ...(await fileUrl(row.fileKey, row.fileName)) }
}

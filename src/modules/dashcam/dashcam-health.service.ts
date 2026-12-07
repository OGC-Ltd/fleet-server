/**
 * Dashcam Health Report — which units have a dashcam fitted but are not sending
 * alarm events, or have not connected to VSS in over FAULT_DAYS days.
 *
 * "Fitted" means the unit was matched to a VSS device by plate/name.
 * "Silent" means the last alarm in dashcam_alarms is older than FAULT_DAYS, or
 * there is no alarm record at all.
 * "Offline" means VSS reports accessMode = -1 (not connected to server).
 *
 * Only units that look faulty (silent OR offline for > FAULT_DAYS) are returned,
 * one row per vehicle, sorted by org then plate. Scoped to a single organisation.
 */

import { prisma } from '../../lib/prisma.js'
import { listDevices } from '../../providers/vss/index.js'
import { matchDevice } from './vss-match.js'

export const FAULT_DAYS = 3

export type DashcamFaultReason = 'NO_ALARMS' | 'OFFLINE' | 'NO_ALARMS_AND_OFFLINE'

export interface DashcamHealthRow {
  organisationId:   string
  organisationName: string
  vehicleId:        string
  plate:            string
  name:             string
  deviceId:         string
  channels:         number
  /** accessMode from VSS: >=1 online, -1 offline, 0 unknown */
  accessMode:       number
  lastAlarmAt:      Date | null
  /** Days since last alarm, or null if never */
  daysSinceAlarm:   number | null
  reason:           DashcamFaultReason
}

export interface DashcamHealthReport {
  generatedAt: Date
  faultDays:   number
  /** The organisation the report covers */
  organisationId:   string
  organisationName: string
  /** Short code (e.g. SUKARI) used in the report number; null if the org has none */
  organisationCode: string | null
  rows:        DashcamHealthRow[]
  /** Total units with a dashcam fitted in this organisation */
  totalFitted: number
}

export async function getDashcamHealthReport(orgId: string, now = new Date()): Promise<DashcamHealthReport> {
  const faultMs = FAULT_DAYS * 86_400_000
  const cutoff  = new Date(now.getTime() - faultMs)

  // All VSS devices (cached 10 min by listDevices)
  const devices = await listDevices()

  const org = await prisma.organisation.findUnique({
    where:  { id: orgId },
    select: { name: true, code: true },
  })

  // Active vehicles in this organisation only
  const vehicles = await prisma.vehicle.findMany({
    where: { isActive: true, organisationId: orgId },
    select: {
      id: true,
      name: true,
      registrationPlate: true,
      organisationId: true,
      organisation: { select: { name: true } },
    },
    orderBy: [{ organisation: { name: 'asc' } }, { registrationPlate: 'asc' }],
  })

  // Last alarm per vehicle from dashcam_alarms
  const lastAlarms = await prisma.dashcamAlarm.groupBy({
    by: ['vehicleId'],
    where: { organisationId: orgId },
    _max: { occurredAt: true },
  })
  const lastAlarmMap = new Map(lastAlarms.map((r) => [r.vehicleId, r._max.occurredAt]))

  const rows: DashcamHealthRow[] = []
  let totalFitted = 0

  for (const v of vehicles) {
    const device = matchDevice(devices, [v.registrationPlate, v.name])
    if (!device) continue
    totalFitted++

    const lastAlarmAt  = lastAlarmMap.get(v.id) ?? null
    const daysSinceAlarm = lastAlarmAt
      ? Math.floor((now.getTime() - lastAlarmAt.getTime()) / 86_400_000)
      : null

    const isOffline    = device.accessMode === -1
    const isSilent     = lastAlarmAt === null || lastAlarmAt < cutoff

    if (!isOffline && !isSilent) continue   // healthy — skip

    const reason: DashcamFaultReason =
      isOffline && isSilent ? 'NO_ALARMS_AND_OFFLINE'
      : isOffline            ? 'OFFLINE'
      :                        'NO_ALARMS'

    rows.push({
      organisationId:   v.organisationId,
      organisationName: v.organisation.name,
      vehicleId:        v.id,
      plate:            v.registrationPlate,
      name:             v.name,
      deviceId:         device.deviceId,
      channels:         device.channels.length,
      accessMode:       device.accessMode,
      lastAlarmAt,
      daysSinceAlarm,
      reason,
    })
  }

  return {
    generatedAt:      now,
    faultDays:        FAULT_DAYS,
    organisationId:   orgId,
    organisationName: org?.name ?? '',
    organisationCode: org?.code ?? null,
    rows,
    totalFitted,
  }
}

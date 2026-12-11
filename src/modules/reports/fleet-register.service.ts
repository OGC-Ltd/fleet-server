/**
 * Fleet Register — one row per active vehicle: what is fitted to it and
 * whether it is working.
 *
 * Columns, in the order the operator's FleetRegister sheet keeps them:
 * Registration Number, Vehicle Type, Company, GPS Tracker, GPS Status,
 * Dashcam, Dashcam Status, Monitoring Category.
 *
 * Every status here is the one the rest of the app already shows, not a new
 * opinion:
 *
 * - **GPS** follows the map (`fleet-state.service`): a unit is tracked when its
 *   device is a Wialon unit (`device_id LIKE 'wialon:%'`). ONLINE = a frame
 *   inside ONLINE_WINDOW_MINUTES, OFFLINE = a frame inside
 *   CONNECTED_WINDOW_HOURS, NOT_REPORTING = nothing for longer.
 * - **Dashcam** follows the Dashcam Health report: the VSS device is matched by
 *   plate (`matchDevice`). ONLINE = VSS has it connected now; WORKING = not
 *   connected (the camera is off with the ignition) but it sent an alarm
 *   within SEEN_DAYS; NOT_SEEN = neither, the camera has stopped working.
 *
 * Monitoring Category says what is FITTED, not what is working; the two
 * status columns carry that.
 *
 * VSS being down does not fail the report: the dashcam columns then read
 * UNKNOWN and `dashcamsKnown` is false, so the screen can say why.
 */

import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { listDevices, devicesFetchedAt, type VssDevice } from '../../providers/vss/index.js'
import { matchDevice } from '../dashcam/vss-match.js'
import { SEEN_DAYS } from '../dashcam/dashcam-health.service.js'
import { ONLINE_WINDOW_MINUTES, CONNECTED_WINDOW_HOURS } from '../analytics/fleet-state.service.js'

export type GpsStatus = 'ONLINE' | 'OFFLINE' | 'NOT_REPORTING' | 'NOT_FITTED'
export type DashcamStatus = 'ONLINE' | 'WORKING' | 'NOT_SEEN' | 'NOT_FITTED' | 'UNKNOWN'
export type MonitoringCategory = 'GPS_AND_DASHCAM' | 'GPS_ONLY' | 'DASHCAM_ONLY' | 'NOT_MONITORED'

export interface FleetRegisterRow {
  vehicleId:          string
  registrationNumber: string
  vehicleType:        string
  company:            string
  /** Fitted or not; the id is kept for whoever needs to chase the device. */
  gpsTracker:         boolean
  gpsUnitId:          string | null
  gpsStatus:          GpsStatus
  /** Newest frame inside CONNECTED_WINDOW_HOURS; null when older or none. */
  gpsLastSeenAt:      Date | null
  dashcam:            boolean
  dashcamDeviceId:    string | null
  dashcamStatus:      DashcamStatus
  dashcamLastAlarmAt: Date | null
  monitoringCategory: MonitoringCategory
}

export interface FleetRegisterReport {
  generatedAt:      Date
  organisationId:   string
  organisationName: string
  /** False when VSS could not be reached; dashcam columns then read UNKNOWN. */
  dashcamsKnown:    boolean
  /** When the VSS device list was fetched (it is cached up to 10 min). */
  dashcamsAt:       Date | null
  rules: { gpsOnlineMinutes: number; gpsConnectedHours: number; dashcamSeenDays: number }
  rows:             FleetRegisterRow[]
  totals: {
    vehicles: number
    gpsFitted: number; gpsOnline: number; gpsOffline: number; gpsNotReporting: number
    dashcamFitted: number; dashcamOnline: number; dashcamWorking: number; dashcamNotSeen: number
    byCategory: Record<MonitoringCategory, number>
  }
}

export function categoryOf(gps: boolean, dashcam: boolean): MonitoringCategory {
  return gps && dashcam ? 'GPS_AND_DASHCAM' : gps ? 'GPS_ONLY' : dashcam ? 'DASHCAM_ONLY' : 'NOT_MONITORED'
}

export function gpsStatusOf(fitted: boolean, lastAt: Date | null, now: Date): GpsStatus {
  if (!fitted) return 'NOT_FITTED'
  if (!lastAt) return 'NOT_REPORTING'
  const age = now.getTime() - lastAt.getTime()
  if (age <= ONLINE_WINDOW_MINUTES * 60_000) return 'ONLINE'
  if (age <= CONNECTED_WINDOW_HOURS * 3_600_000) return 'OFFLINE'
  return 'NOT_REPORTING'
}

export function dashcamStatusOf(
  device: Pick<VssDevice, 'accessMode'> | null, known: boolean, lastAlarmAt: Date | null, now: Date,
): DashcamStatus {
  if (!known) return 'UNKNOWN'
  if (!device) return 'NOT_FITTED'
  if (device.accessMode >= 1) return 'ONLINE'
  if (lastAlarmAt && now.getTime() - lastAlarmAt.getTime() <= SEEN_DAYS * 86_400_000) return 'WORKING'
  return 'NOT_SEEN'
}

export async function getFleetRegister(
  orgId: string, scope: ReadonlySet<string> | null = null, now = new Date(),
): Promise<FleetRegisterReport> {
  const connectedAt = new Date(now.getTime() - CONNECTED_WINDOW_HOURS * 3_600_000)

  const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { name: true } })

  const vehicles = await prisma.vehicle.findMany({
    where: { organisationId: orgId, isActive: true, ...(scope ? { id: { in: [...scope] } } : {}) },
    select: {
      id: true, name: true, registrationPlate: true, vehicleType: true, deviceId: true,
      organisation: { select: { name: true } },
    },
    orderBy: { registrationPlate: 'asc' },
  })
  const ids = vehicles.map((v) => v.id)

  // Newest frame per unit, inside the connected window only: older than that
  // is NOT_REPORTING whatever the exact age, and bounding the scan keeps it on
  // the current partition.
  const live = ids.length
    ? await prisma.$queryRaw<Array<{ vehicle_id: string; last_at: Date }>>`
        SELECT DISTINCT ON (t.vehicle_id) t.vehicle_id, t.captured_at AS last_at
          FROM vehicle_telemetries t
         WHERE t.vehicle_id = ANY(${ids}) AND t.captured_at >= ${connectedAt}
         ORDER BY t.vehicle_id, t.captured_at DESC`
    : []
  const lastAt = new Map(live.map((l) => [l.vehicle_id, l.last_at]))

  let devices: VssDevice[] = []
  let dashcamsKnown = true
  try {
    devices = await listDevices()
  } catch (err) {
    dashcamsKnown = false
    logger.warn({ err }, 'fleet-register: VSS device list failed')
  }

  const lastAlarms = ids.length
    ? await prisma.dashcamAlarm.groupBy({
        by: ['vehicleId'], where: { organisationId: orgId, vehicleId: { in: ids } }, _max: { occurredAt: true },
      })
    : []
  const lastAlarm = new Map(lastAlarms.map((r) => [r.vehicleId, r._max.occurredAt]))

  const rows: FleetRegisterRow[] = vehicles.map((v) => {
    const gpsTracker = v.deviceId.startsWith('wialon:')
    const gpsLastSeenAt = lastAt.get(v.id) ?? null
    const device = dashcamsKnown ? matchDevice(devices, [v.registrationPlate, v.name]) : null
    const dashcamLastAlarmAt = lastAlarm.get(v.id) ?? null
    // With VSS down, a unit that has sent alarms is still known to carry one.
    const dashcam = device != null || (!dashcamsKnown && dashcamLastAlarmAt != null)
    return {
      vehicleId:          v.id,
      registrationNumber: v.registrationPlate,
      vehicleType:        v.vehicleType,
      company:            v.organisation.name,
      gpsTracker,
      gpsUnitId:          gpsTracker ? v.deviceId.slice('wialon:'.length) : null,
      gpsStatus:          gpsStatusOf(gpsTracker, gpsLastSeenAt, now),
      gpsLastSeenAt:      gpsTracker ? gpsLastSeenAt : null,
      dashcam,
      dashcamDeviceId:    device?.deviceId ?? null,
      dashcamStatus:      dashcamStatusOf(device, dashcamsKnown, dashcamLastAlarmAt, now),
      dashcamLastAlarmAt,
      monitoringCategory: categoryOf(gpsTracker, dashcam),
    }
  })

  const count = (f: (r: FleetRegisterRow) => boolean) => rows.filter(f).length
  return {
    generatedAt: now,
    organisationId: orgId,
    organisationName: org?.name ?? '',
    dashcamsKnown,
    dashcamsAt: dashcamsKnown ? devicesFetchedAt() : null,
    rules: { gpsOnlineMinutes: ONLINE_WINDOW_MINUTES, gpsConnectedHours: CONNECTED_WINDOW_HOURS, dashcamSeenDays: SEEN_DAYS },
    rows,
    totals: {
      vehicles:        rows.length,
      gpsFitted:       count((r) => r.gpsTracker),
      gpsOnline:       count((r) => r.gpsStatus === 'ONLINE'),
      gpsOffline:      count((r) => r.gpsStatus === 'OFFLINE'),
      gpsNotReporting: count((r) => r.gpsStatus === 'NOT_REPORTING'),
      dashcamFitted:   count((r) => r.dashcam),
      dashcamOnline:   count((r) => r.dashcamStatus === 'ONLINE'),
      dashcamWorking:  count((r) => r.dashcamStatus === 'WORKING'),
      dashcamNotSeen:  count((r) => r.dashcamStatus === 'NOT_SEEN'),
      byCategory: {
        GPS_AND_DASHCAM: count((r) => r.monitoringCategory === 'GPS_AND_DASHCAM'),
        GPS_ONLY:        count((r) => r.monitoringCategory === 'GPS_ONLY'),
        DASHCAM_ONLY:    count((r) => r.monitoringCategory === 'DASHCAM_ONLY'),
        NOT_MONITORED:   count((r) => r.monitoringCategory === 'NOT_MONITORED'),
      },
    },
  }
}

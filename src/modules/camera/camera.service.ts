/**
 * A unit's dashcam: which VSS device it carries, its channels, whether it is
 * online, and the media server the dashboard's player streams from
 * (providers/vss). No VSS token leaves the server.
 *
 * ## How a unit finds its device
 *
 * VSS knows nothing of our ids. Its device record has a name and, sometimes, a
 * plate, typed by Control Tech's installers: "MUFINDI: FT 13", "MUFINDI - BUS
 * 03", "MUFINDI:FT 10". Our plate for the same truck is "MUFINDI - FT 13". So
 * both sides are reduced to letters and digits, upper-cased, and compared:
 * MUFINDIFT13 = MUFINDIFT13. The org prefix stays in the key on purpose — "FT
 * 13" alone would be ambiguous across tenants.
 *
 * Measured 2026-10-22: 129 devices, all Mufindi; 52 carry a fleet number and
 * match this way, and 77 are named only by the tail of their IMEI ("MUFINDI:
 * 26463"). Those 77 cannot be matched from anything VSS holds; they light up
 * when Control Tech names them in VSS, with no change here.
 */

import { prisma } from '../../lib/prisma.js'
import { logger } from '../../lib/logger.js'
import { NotFoundError } from '../../core/errors/errors.js'
import { listDevices, liveStatus, deviceStatus, streamUrl, vssAvailable, VssError, VSS_LOGIN_LIMITED, VSS_TOO_FREQUENT, type VssDevice } from '../../providers/vss/index.js'
import { matchDevice } from '../dashcam/vss-match.js'
import { fromVssTime } from '../dashcam/dashcam.service.js'

export type CameraState =
  /** VSS credentials are not set on this server. */
  | 'not_configured'
  /** No VSS device carries this unit's plate or name. */
  | 'no_camera'
  /** The device exists and VSS says it is not connected. */
  | 'offline'
  /** The device is connected; the player can open `streamUrl`. */
  | 'live'
  /** VSS itself did not answer. */
  | 'unavailable'

export interface VehicleCamera {
  state:    CameraState
  deviceId: string | null
  /** The device's name in VSS, so an operator can find it there. */
  deviceName: string | null
  channels: { no: number; name: string }[]
  /** Where the player connects, when `state` is live: VSS's media server. */
  streamUrl: string | null
  message:  string | null
}

// Matching lives in modules/dashcam/vss-match, shared with the dashcam alarms:
// it also pairs "SUKARI - KDR 430Q" in VSS with our plate "KDR 430Q".
export { cameraKey, matchDevice } from '../dashcam/vss-match.js'

const NOT_ANSWERING = 'The camera service is not answering. Try again in a minute.'
const LOGIN_LIMITED = 'The video server is limiting sign-ins. Try again in about five minutes.'
const BUSY = 'The video server asked us to slow down. Try again in a minute or two.'
const failure = (err: unknown) =>
  err instanceof VssError && err.status === VSS_LOGIN_LIMITED ? LOGIN_LIMITED
    : err instanceof VssError && err.status === VSS_TOO_FREQUENT ? BUSY : NOT_ANSWERING

const empty = (state: CameraState, message: string | null): VehicleCamera =>
  ({ state, deviceId: null, deviceName: null, channels: [], streamUrl: null, message })

export async function getVehicleCamera(orgId: string, vehicleId: string): Promise<VehicleCamera> {
  const vehicle = await prisma.vehicle.findFirst({
    where: { id: vehicleId, organisationId: orgId },
    select: { registrationPlate: true, name: true },
  })
  if (!vehicle) throw new NotFoundError('Vehicle not found')
  return cameraFor([vehicle.registrationPlate, vehicle.name], vehicleId)
}

/**
 * What the unit's Faults tab shows about its dashcam: whether one is fitted at
 * all, which device it is, how many cameras, when it last reached VSS and when
 * it last sent an alarm.
 *
 * The tab asks for this only when it is opened — one VSS read per click, not
 * one per vehicle panel — because VSS rate-limits and the device list is the
 * same call the live camera uses.
 */
export interface VehicleDashcam {
  /** Is a VSS device paired with this unit at all? The headline on the tab. */
  fitted:     boolean
  state:      CameraState
  deviceId:   string | null
  deviceName: string | null
  channels:   { no: number; name: string }[]
  /** accessMode from VSS: >= 1 connected, -1 not connected, 0 unknown */
  accessMode: number | null
  /** Last time VSS saw the device connect / drop, in real time (null if VSS has none). */
  lastOnlineAt:  Date | null
  lastOfflineAt: Date | null
  /** The most recent alarm we hold for this unit, from dashcam_alarms. */
  lastAlarmAt:    Date | null
  lastAlarmLabel: string | null
  message: string | null
}

export async function getVehicleDashcam(orgId: string, vehicleId: string): Promise<VehicleDashcam> {
  const vehicle = await prisma.vehicle.findFirst({
    where:  { id: vehicleId, organisationId: orgId },
    select: { registrationPlate: true, name: true },
  })
  if (!vehicle) throw new NotFoundError('Vehicle not found')

  // The last alarm is ours, not VSS's: it is there whether or not VSS answers.
  const alarm = await prisma.dashcamAlarm.findFirst({
    where:   { vehicleId, organisationId: orgId },
    orderBy: { occurredAt: 'desc' },
    select:  { occurredAt: true, label: true },
  })
  const lastAlarm = {
    lastAlarmAt:    alarm?.occurredAt ?? null,
    lastAlarmLabel: alarm?.label || null,
  }

  const blank = (state: CameraState, message: string | null): VehicleDashcam => ({
    fitted: false, state, deviceId: null, deviceName: null, channels: [],
    accessMode: null, lastOnlineAt: null, lastOfflineAt: null, ...lastAlarm, message,
  })

  if (!vssAvailable()) return blank('not_configured', 'The camera service is not set up on this server.')

  let device: VssDevice | null
  try {
    device = matchDevice(await listDevices(), [vehicle.registrationPlate, vehicle.name])
  } catch (err) {
    logger.warn({ err, vehicleId }, 'vss: device list failed')
    return blank('unavailable', failure(err))
  }
  // No device paired: nothing is fitted, and that is an answer, not a failure.
  if (!device) return blank('no_camera', null)

  const fitted = {
    fitted: true, deviceId: device.deviceId,
    deviceName: device.name || device.plate, channels: device.channels,
  }

  let status
  try {
    status = await deviceStatus(device.deviceId)
  } catch (err) {
    logger.warn({ err, vehicleId, deviceId: device.deviceId }, 'vss: status failed')
    return { ...fitted, state: 'unavailable', accessMode: null, lastOnlineAt: null, lastOfflineAt: null, ...lastAlarm, message: failure(err) }
  }

  const at = (s: string | null) => { const ms = s ? fromVssTime(s) : null; return ms == null ? null : new Date(ms) }
  return {
    ...fitted,
    state:         status.accessMode < 1 ? 'offline' : 'live',
    accessMode:    status.accessMode,
    lastOnlineAt:  at(status.lastOnlineTime),
    lastOfflineAt: at(status.lastOfflineTime),
    ...lastAlarm,
    message:       null,
  }
}

/** The camera for a unit known by these labels (its plate and name). */
export async function cameraFor(labels: (string | null)[], vehicleId: string): Promise<VehicleCamera> {
  if (!vssAvailable()) return empty('not_configured', 'The camera service is not set up on this server.')

  let device: VssDevice | null
  try {
    device = matchDevice(await listDevices(), labels)
  } catch (err) {
    logger.warn({ err, vehicleId }, 'vss: device list failed')
    return empty('unavailable', failure(err))
  }
  if (!device) return empty('no_camera', null)

  const base = { deviceId: device.deviceId, deviceName: device.name || device.plate, channels: device.channels }
  let accessMode: number
  try {
    accessMode = await liveStatus(device.deviceId)
  } catch (err) {
    logger.warn({ err, vehicleId, deviceId: device.deviceId }, 'vss: status failed')
    return { ...base, state: 'unavailable', streamUrl: null, message: failure(err) }
  }

  if (accessMode < 1) {
    return { ...base, state: 'offline', streamUrl: null, message: 'The camera is not connected to the video server.' }
  }
  return { ...base, state: 'live', streamUrl: streamUrl(), message: null }
}

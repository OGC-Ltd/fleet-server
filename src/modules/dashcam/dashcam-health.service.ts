/**
 * Dashcam Health Report — which fitted dashcams have actually stopped working.
 *
 * ## Why this is not "offline now" or "no alarms"
 *
 * It used to flag a unit whose device read `accessMode = -1`, or that had sent
 * no alarm in 3 days. Measured against the live fleet on 2026-12-07, that
 * condemned **274 of 528 fitted cameras — 52%**, and the operator disproved it
 * on the spot by streaming a flagged unit (KCS 653G) live from both cameras.
 *
 * Two things were wrong:
 *
 * 1. **`accessMode` is a reading at one instant.** Dashcams are powered from
 *    the ignition, so a parked truck's camera is offline *by design*. Of 20
 *    sampled "offline" units, 9 had connected to VSS that same day. Roughly
 *    130 of the 234 were simply switched off.
 * 2. **Alarm silence is not a fault.** An alarm fires on an event; a camera on
 *    a truck that is parked, or driven well, is silent and healthy. KCS 653G
 *    had 249 alarms on record. `dashcam_alarms` also only begins 2026-11-10,
 *    so "never sent an alarm" can only ever mean "not in the last few weeks".
 *
 * ## What it flags now
 *
 * A camera is **alive** if VSS has it connected right now, OR it sent an alarm
 * within `SEEN_DAYS` — an alarm proves the thing was working. Anything else has
 * not been heard from at all, which is a real fault: the sample's dead installs
 * were last seen 26, 51, 145, 313, 398, 408 and 451 days ago.
 *
 * Liveness this way costs no extra VSS calls. Asking VSS when it last saw each
 * device is one call per device (~2 s paced), which for 528 units would take
 * about 17 minutes — far too slow for a report. The unit's own Faults tab does
 * make that call, for one device, and shows the true last-connected time.
 *
 * `QUIET` is a note, not a fault: the camera is alive but has sent nothing
 * while the truck was working. Worth a look, not worth a call-out.
 */

import { prisma } from '../../lib/prisma.js'
import { listDevices } from '../../providers/vss/index.js'
import { matchDevice } from './vss-match.js'

/** Not connected and no alarm for this long: the camera has stopped working. */
export const SEEN_DAYS = 7
/** Alive, but nothing sent in this long while the unit drove: worth a look. */
export const QUIET_DAYS = 7

/** Kept for the report header and the clients that read it. */
export const FAULT_DAYS = SEEN_DAYS

export type DashcamFaultReason =
  /** Not connected, and no alarm within SEEN_DAYS: a real fault. */
  | 'NOT_SEEN'
  /** Alive, but silent while the unit was driving: a note, not a fault. */
  | 'QUIET'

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
  /** Days since last alarm, or null if none on record */
  daysSinceAlarm:   number | null
  reason:           DashcamFaultReason
  /** true for NOT_SEEN (a fault), false for QUIET (a note). */
  fault:            boolean
  /** Days the unit drove in the window — why a QUIET row is worth a look. */
  daysDriven:       number
}

/**
 * Where a fitted camera stands, for the report's full list (`cameras`):
 *
 *   ONLINE    VSS has it connected now.
 *   WORKING   off now (the ignition), but it sent an alarm within SEEN_DAYS.
 *   QUIET     alive, but nothing sent within QUIET_DAYS while the unit drove.
 *   NOT_SEEN  not connected and no alarm within SEEN_DAYS: stopped working.
 *
 * The first three are working cameras; NOT_SEEN is the fault.
 */
export type DashcamState = 'ONLINE' | 'WORKING' | 'QUIET' | 'NOT_SEEN'

export interface DashcamCameraRow {
  vehicleId:      string
  plate:          string
  name:           string
  deviceId:       string
  channels:       number
  accessMode:     number
  onlineNow:      boolean
  lastAlarmAt:    Date | null
  daysSinceAlarm: number | null
  daysDriven:     number
  state:          DashcamState
  /** ONLINE, WORKING or QUIET. */
  working:        boolean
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
  /** Cameras that have stopped working (NOT_SEEN) */
  totalFaults: number
  /** Cameras alive but silent while the unit drove (QUIET) */
  totalQuiet:  number
  /**
   * Every fitted camera, working or not, faults first. `rows` stays the
   * faults-and-notes list the PDF and older screens read.
   */
  cameras:      DashcamCameraRow[]
  totalWorking: number
}

export async function getDashcamHealthReport(orgId: string, now = new Date()): Promise<DashcamHealthReport> {
  const cutoff      = new Date(now.getTime() - SEEN_DAYS * 86_400_000)
  const quietCutoff = new Date(now.getTime() - QUIET_DAYS * 86_400_000)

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

  // Every fitted unit, with what we know about it so far.
  const fitted = vehicles.flatMap((v) => {
    const device = matchDevice(devices, [v.registrationPlate, v.name])
    if (!device) return []
    const lastAlarmAt = lastAlarmMap.get(v.id) ?? null
    return [{
      v, device, lastAlarmAt,
      // Connected now, or it alarmed recently: either way the camera works.
      alive: device.accessMode >= 1 || (lastAlarmAt != null && lastAlarmAt >= cutoff),
      quiet: lastAlarmAt === null || lastAlarmAt < quietCutoff,
    }]
  })
  const totalFitted = fitted.length

  // A quiet camera only means something if the truck was actually working:
  // one aggregate over the candidates, never a query per unit.
  const quietIds = fitted.filter((f) => f.alive && f.quiet).map((f) => f.v.id)
  const driven = quietIds.length
    ? await prisma.$queryRaw<{ vehicle_id: string; days: bigint }[]>`
        SELECT vehicle_id, COUNT(DISTINCT DATE(captured_at)) AS days
        FROM vehicle_telemetries
        WHERE vehicle_id = ANY(${quietIds})
          AND captured_at >= ${quietCutoff}
          AND speed_kmh > 5
        GROUP BY vehicle_id`
    : []
  const drivenMap = new Map(driven.map((r) => [r.vehicle_id, Number(r.days)]))

  const rows: DashcamHealthRow[] = []
  const cameras: DashcamCameraRow[] = []
  for (const f of fitted) {
    const { v, device, lastAlarmAt } = f
    const daysDriven = drivenMap.get(v.id) ?? 0

    // Not heard from at all: the camera has stopped working.
    // Alive but silent while the unit drove: worth a look, not a fault.
    const reason: DashcamFaultReason | null =
      !f.alive                              ? 'NOT_SEEN'
      : f.quiet && daysDriven > 0           ? 'QUIET'
      :                                       null
    const daysSinceAlarm = lastAlarmAt ? Math.floor((now.getTime() - lastAlarmAt.getTime()) / 86_400_000) : null
    const state: DashcamState =
      reason ?? (device.accessMode >= 1 ? 'ONLINE' : 'WORKING')
    cameras.push({
      vehicleId: v.id, plate: v.registrationPlate, name: v.name,
      deviceId: device.deviceId, channels: device.channels.length, accessMode: device.accessMode,
      onlineNow: device.accessMode >= 1, lastAlarmAt, daysSinceAlarm, daysDriven,
      state, working: state !== 'NOT_SEEN',
    })
    if (!reason) continue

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
      daysSinceAlarm:   lastAlarmAt ? Math.floor((now.getTime() - lastAlarmAt.getTime()) / 86_400_000) : null,
      reason,
      fault:            reason === 'NOT_SEEN',
      daysDriven,
    })
  }
  // Faults first, then the longest silent.
  rows.sort((a, b) =>
    Number(b.fault) - Number(a.fault) ||
    (b.daysSinceAlarm ?? 1e6) - (a.daysSinceAlarm ?? 1e6) ||
    a.plate.localeCompare(b.plate))

  const ORDER: Record<DashcamState, number> = { NOT_SEEN: 0, QUIET: 1, WORKING: 2, ONLINE: 3 }
  cameras.sort((a, b) =>
    ORDER[a.state] - ORDER[b.state] ||
    (b.daysSinceAlarm ?? 1e6) - (a.daysSinceAlarm ?? 1e6) ||
    a.plate.localeCompare(b.plate))

  return {
    generatedAt:      now,
    faultDays:        FAULT_DAYS,
    organisationId:   orgId,
    organisationName: org?.name ?? '',
    organisationCode: org?.code ?? null,
    rows,
    totalFitted,
    totalFaults: rows.filter((r) => r.fault).length,
    totalQuiet:  rows.filter((r) => !r.fault).length,
    cameras,
    totalWorking: cameras.filter((c) => c.working).length,
  }
}

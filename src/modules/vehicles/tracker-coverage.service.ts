/**
 * How much of an organisation's fleet has a tracker fitted.
 *
 * This answers the Live Map's fleet-size card — "644 units · 333 fitted · 311
 * no tracker" — and nothing more. It is deliberately NOT the analytics
 * fleet-state service, which answers the same question among many others:
 *
 *   - fleet-state is warm-cached and expensive (measured rebuilding in 5.6s on
 *     11 Dec 2026, while the box was already saturated). A card every map user
 *     loads must not ride on it.
 *   - its coverage counts use `device_id LIKE 'wialon:%'` for "tracked", which
 *     counts NTSA units as untracked and is wrong for Sukari by 311 units.
 *     See modules/vehicles/tracker-source for why. Correcting fleet-state (and
 *     the Fleet Register, which copied the rule) changes figures already on
 *     screen elsewhere, so it is a separate decision and NOT done here.
 *
 * One indexed count over `vehicles`, no telemetry join: "fitted" is about the
 * device on the unit, not whether it reported today. That keeps this cheap
 * enough to serve on every map load.
 *
 * Scope: a caller limited to some vehicles (req.authz.vehicleIds) is counted
 * over exactly those, so the card never tells someone about units they cannot
 * see.
 */

import { prisma } from '../../lib/prisma.js'
import { trackerSourceOf, hasGpsTracker, SOURCE_LABELS, type TrackerSource } from './tracker-source.js'

export interface TrackerCoverage {
  /** Active vehicles in the organisation (or in the caller's scope). */
  total: number
  /** Of those, how many have a telemetry provider's device fitted. */
  fitted: number
  /** The rest: on the factory register, with no tracker feed. */
  notFitted: number
  /** Per provider, largest first; only sources actually present. */
  bySource: Array<{ source: TrackerSource; label: string; count: number }>
}

export async function getTrackerCoverage(
  orgId: string,
  scope: ReadonlySet<string> | null = null,
): Promise<TrackerCoverage> {
  const vehicles = await prisma.vehicle.findMany({
    where: {
      organisationId: orgId,
      isActive: true,
      ...(scope ? { id: { in: [...scope] } } : {}),
    },
    select: { deviceId: true },
  })

  const counts = new Map<TrackerSource, number>()
  let fitted = 0
  for (const v of vehicles) {
    if (hasGpsTracker(v.deviceId)) fitted += 1
    const src = trackerSourceOf(v.deviceId)
    counts.set(src, (counts.get(src) ?? 0) + 1)
  }

  const bySource = [...counts.entries()]
    .map(([source, count]) => ({ source, label: SOURCE_LABELS[source], count }))
    .sort((a, b) => b.count - a.count)

  return { total: vehicles.length, fitted, notFitted: vehicles.length - fitted, bySource }
}

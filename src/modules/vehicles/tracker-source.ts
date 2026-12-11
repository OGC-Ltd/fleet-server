/**
 * What kind of device a vehicle's `device_id` names, and whether that device
 * is a GPS TRACKER at all.
 *
 * ## Why this is not `device_id LIKE 'wialon:%'`
 *
 * That test is written out by hand in several places (fleet-state's coverage
 * counts, the Fleet Register, the probe report, fuel sync) and it predates
 * this fleet having more than one provider. Two things have changed:
 *
 *   - RaiFactorySuite machines are vehicles too, and their `device_id` is the
 *     provider's bare UUID with no prefix at all.
 *   - gpsiot.net (NTSA) is a second TELEMETRY provider since #209, keyed
 *     `gpsiot:<IMEI>`.
 *
 * So `wialon:%` now answers "is this a ControlTech unit", which is a different
 * question from "does this unit have a tracker" — and anything counting
 * untracked units with it reports every NTSA unit as unmonitored.
 *
 * ## The rule
 *
 * A telemetry provider claims its rows with a PREFIX. A device id carrying one
 * is a tracker feed; anything else is a machine on the factory register, which
 * sends no position at all. Measured on the live database (11 Dec 2026):
 *
 *   SUKARI  644 active  333 `wialon:`  311 unprefixed
 *   every other organisation: 100% `wialon:`
 *
 * and of those 311, **310 have never written a single telemetry frame** (the
 * one that did, over 30 days ago). The split is real: they are machines the
 * factory suite knows about and no tracker reports.
 *
 * NOT empty-vs-set: not one active vehicle in any organisation has an empty
 * `device_id`, so "no device id" would count zero untracked units everywhere.
 *
 * ## Adding a provider
 *
 * Add its prefix to TELEMETRY_PREFIXES and a name to SOURCE_LABELS. The
 * fallback is deliberately the factory register rather than "unknown": an
 * unprefixed id is what the factory suite writes, and a provider that forgot
 * to register its prefix here would be counted as untracked, which is the
 * safe direction to be wrong in (it under-claims coverage rather than
 * inventing it).
 */

/** Device-id prefixes that mean "a telemetry provider sends this unit's position". */
export const TELEMETRY_PREFIXES = ['wialon:', 'gpsiot:'] as const

export type TrackerSource = 'controltech' | 'ntsa' | 'factorysuite'

/** What each source is called in a report or on screen. */
export const SOURCE_LABELS: Record<TrackerSource, string> = {
  controltech:  'ControlTech (Wialon)',
  ntsa:         'NTSA (gpsiot)',
  factorysuite: 'Factory suite',
}

/** Which provider a device id belongs to. Unprefixed = the factory register. */
export function trackerSourceOf(deviceId: string | null | undefined): TrackerSource {
  const id = (deviceId ?? '').trim()
  if (id.startsWith('wialon:')) return 'controltech'
  if (id.startsWith('gpsiot:')) return 'ntsa'
  return 'factorysuite'
}

/**
 * Does this unit have a GPS tracker fitted?
 *
 * "Fitted", not "working": a tracker that has been silent for a month is still
 * fitted. Whether it is reporting is a separate question, answered from
 * telemetry recency (see fleet-state's ONLINE_WINDOW_MINUTES).
 */
export function hasGpsTracker(deviceId: string | null | undefined): boolean {
  const id = (deviceId ?? '').trim()
  return TELEMETRY_PREFIXES.some((p) => id.startsWith(p))
}

/**
 * The tracker's own status codes, judged by the account's own labels.
 *
 * ## Why (operator, 2026-11-27)
 *
 * "Look in the errors in the messages transmitted by the trackers." The Wialon
 * alert rules that used to report probe disconnections stopped saving alerts
 * on 1 Nov 2026, but the trackers still send the codes those rules read. A
 * survey of every unit's latest message that day found status sensors the
 * installers labelled, value by value, in each sensor's `ci` map:
 *
 *   Fls Status (flls1, 423 units)       0 Off, 1 Not Ready, 2 Ready, 3 Error
 *   BLE Probe Status (io_270, 767)      0 Sensor not Paired, 1 No Fuel Error, 2 Healthy, ...
 *   BLE Probe Temperature (io_25, 768)  32765 Abnormal State, 32766 Sensor Failed, 32767 Sensor Not Found
 *   BLE Probe Battery (io_29/10, 768)   0 / 3.2 Needs Replacement, 3.3 Degrading, 3.5 Healthy
 *   GNSS Status (io_69, 768)            0 Off, 1 On with Fix, 2 On without Fix, 3 Sleep, 4 ON with fix, invalid data
 *
 * 57 units then sat on Fls "Error" (KDJ 813Z among them, reading 0 L), and the
 * fault check of 2026-11-25 (readFuelProbeFault) saw none of them: it judges
 * the level line above its calibrated range, and "0" is inside it.
 *
 * ## Judged by the label, never by the number
 *
 * The same number means different things on different sensors ("0" is Off on
 * one and Not Paired on another), so a value is judged only through the label
 * the account wrote for it. A label that names a fault is a fault, one that
 * names health is a recovery, anything else ("Off", "Sleep", a value with no
 * label) is neither: it neither opens a record nor closes one.
 *
 * Pure: the adapter keeps the clock (how long a fault has lasted).
 */

import type { WialonSensor } from './wialon.sensors.js'

/** Episode kinds these codes feed (sensor_fault_episodes.kind). */
export type TrackerStatusKind = 'fuel_probe_status' | 'fuel_probe_battery' | 'gnss_fault' | 'power_cut'

export interface TrackerStatusFault { kind: TrackerStatusKind; reason: string; raw: number }
export interface TrackerStatusRead { faults: TrackerStatusFault[]; ok: TrackerStatusKind[] }

interface Family {
  /** Which sensors, by the name the account gave them. */
  name: RegExp
  kind: TrackerStatusKind
  fault: RegExp
  healthy: RegExp
  words: (label: string, value: number) => string
}

/** Order matters only for the words: a unit with two probe faults gets both reasons, status first. */
const FAMILIES: Family[] = [
  { name: /\bfls\s*status\b/i, kind: 'fuel_probe_status',
    fault: /\berror\b/i, healthy: /^(ready|healthy)$/i, // one unit labels 2 'Healthy' (2026-11-27)
    words: (l) => `Fuel probe: Status ${l}` }, // 'Status Error': the FCR note strips 'Fuel probe: '
  { name: /\bprobe\w*\s+status\b/i, kind: 'fuel_probe_status',
    fault: /no fuel error|not paired/i, healthy: /^healthy$/i,
    words: (l) => `Fuel probe: ${l}` },
  { name: /\bprobe\w*\s+temperature\b/i, kind: 'fuel_probe_status',
    fault: /abnormal|sensor failed|not found/i, healthy: /$^/, // a plain temperature has no label: neither
    words: (l) => `Fuel probe: ${l}` },
  { name: /\bprobe\w*\s+battery\b/i, kind: 'fuel_probe_battery',
    fault: /needs replacement|degrading/i, healthy: /^(healthy|heathly)$/i, // 'Heathly' on most units, 'Healthy' on some
    words: (l, v) => `Fuel probe battery: ${l} (${v.toFixed(2)} V)` },
  { name: /\bgnss\s+status\b/i, kind: 'gnss_fault',
    fault: /without fix|invalid data/i, healthy: /^on with fix$/i,
    words: (l) => `GPS: ${l}` },
]

/**
 * A sensor's value from a message, by its Wialon formula: parameters (`io_29`), constants
 * (`const10`), `+ - * /` and brackets, as in `io_29/const10`, `(io_29)/const10` or
 * `(io_29 + const3)/const10`. Mufindi's account edited some probe-battery formulas to the bracketed
 * forms (from 2026-11-27), and the plain-only reader this replaced read those units as having no
 * battery at all, so their cases could neither open nor close. Null for anything else Wialon allows
 * (another sensor `[name]`, the previous message `#io_1`, bit operators), for a missing parameter
 * and for a division by zero. Pure.
 */
export function sensorValue(expr: string, params: Record<string, unknown>): number | null {
  const tokens = (expr ?? '').match(/const\d+(?:\.\d+)?|[A-Za-z_]\w*|[-+*/()]|\S/g)
  if (!tokens?.length) return null
  let at = 0
  let operated = false
  const fail = Symbol('fail')
  // expr := term (('+'|'-') term)* ; term := factor (('*'|'/') factor)* ; factor := '(' expr ')' | constN | parameter
  const factor = (): number | typeof fail => {
    const t = tokens[at++]
    if (t === '(') {
      const v = sum()
      if (v === fail || tokens[at++] !== ')') return fail
      return v
    }
    if (t && /^const\d+(?:\.\d+)?$/.test(t)) return Number(t.slice(5))
    if (t && /^[A-Za-z_]\w*$/.test(t)) {
      const raw = params[t]
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : fail
    }
    return fail
  }
  const product = (): number | typeof fail => {
    let v = factor()
    while (v !== fail && (tokens[at] === '*' || tokens[at] === '/')) {
      const op = tokens[at++]
      const r = factor()
      if (r === fail || (op === '/' && r === 0)) return fail
      v = op === '*' ? v * r : v / r
      operated = true
    }
    return v
  }
  const sum = (): number | typeof fail => {
    let v = product()
    while (v !== fail && (tokens[at] === '+' || tokens[at] === '-')) {
      const op = tokens[at++]
      const r = product()
      if (r === fail) return fail
      v = op === '+' ? v + r : v - r
      operated = true
    }
    return v
  }
  const v = sum()
  if (v === fail || at !== tokens.length || !Number.isFinite(v)) return null
  // Rounded: Wialon sends the probe temperature already scaled (3276.6), and 3276.6 * 10 is
  // 32765.999… in floating point, which would take the label below (Abnormal for Sensor Failed).
  return operated ? Math.round(v * 1e6) / 1e6 : v
}

/** The message parameters a sensor formula reads (`io_29` in `(io_29 + const3)/const10`), constants left out. Pure. */
export function rawParamsOf(expr: string): string[] {
  return ((expr ?? '').match(/const\d+(?:\.\d+)?|[A-Za-z_]\w*/g) ?? []).filter((t) => !/^const\d+(?:\.\d+)?$/.test(t))
}

/** The account's label for a value: the entry with the highest key at or below it. */
export function labelFor(config: string | undefined, value: number): string | null {
  if (!config) return null
  let best: { at: number; text: string } | null = null
  for (const { at, text } of labelsOf(config)) {
    if (at > value) continue
    if (!best || at > best.at) best = { at, text }
  }
  return best?.text ?? null
}

/**
 * A sensor config's labels, parsed once per distinct config string: this runs on every message of
 * every unit, and a fleet has a few dozen distinct configs, not thousands. Bounded all the same.
 */
const parsedLabels = new Map<string, Array<{ at: number; text: string }>>()
function labelsOf(config: string): Array<{ at: number; text: string }> {
  const held = parsedLabels.get(config)
  if (held) return held
  let list: Array<{ at: number; text: string }> = []
  try {
    const ci = (JSON.parse(config) as { ci?: Record<string, { t?: string }> }).ci ?? {}
    list = Object.entries(ci).flatMap(([key, entry]) => {
      const at = Number(key)
      const text = entry?.t?.trim()
      return Number.isFinite(at) && text ? [{ at, text }] : []
    })
  } catch { /* a malformed config costs the label, nothing else */ }
  if (parsedLabels.size > 5_000) parsedLabels.clear()
  parsedLabels.set(config, list)
  return list
}

/**
 * One sensor's verdict from the account's label for its value, by the same families as
 * readTrackerStatus: 'fault', 'ok', or null where the sensor is not one of them or the label says
 * neither (operator, 2026-11-27: the unit report's "Tracker status now"). Pure.
 */
export function labelVerdict(sensorName: string, label: string | null): 'fault' | 'ok' | null {
  if (!label) return null
  for (const fam of FAMILIES) {
    if (!fam.name.test(sensorName)) continue
    if (fam !== FAMILIES[0] && FAMILIES[0]!.name.test(sensorName)) continue
    if (fam.fault.test(label)) return 'fault'
    if (fam.healthy.test(label)) return 'ok'
    return null
  }
  return null
}

/** What one message says about the tracker's status sensors. */
export function readTrackerStatus(
  sensors: Record<string, WialonSensor> | undefined,
  params: Record<string, unknown> | null | undefined,
): TrackerStatusRead {
  const faults = new Map<TrackerStatusKind, TrackerStatusFault>()
  const ok = new Set<TrackerStatusKind>()
  if (!sensors || !params) return { faults: [], ok: [] }
  for (const fam of FAMILIES) {
    for (const s of Object.values(sensors)) {
      if (!s?.n || !fam.name.test(s.n)) continue
      // "Fls Status" also reads as a probe status: the first family owns it.
      if (fam !== FAMILIES[0] && FAMILIES[0]!.name.test(s.n)) continue
      const value = sensorValue(s.p, params)
      if (value == null) continue
      // The battery reads 0 when no probe answers: that is the probe's fault (temperature
      // "Sensor Not Found"), not a flat battery. Judged on the RAW parameter too: Mufindi's
      // CTR 07 and EX 25 add an offset, `(io_29 + const3)/const10`, which turned every message
      // without a battery value into 0.3 V "Needs Replacement" while the messages with one read
      // 3.6 V (Wialon, 15-23 Dec 2026).
      if (fam.kind === 'fuel_probe_battery' && (value <= 0 || rawParamsOf(s.p).some((k) => params[k] === 0))) continue
      const label = labelFor(s.c, value)
      if (!label) continue
      if (fam.fault.test(label)) {
        const words = fam.words(label, value)
        const prev = faults.get(fam.kind)
        if (!prev) faults.set(fam.kind, { kind: fam.kind, reason: words, raw: value })
        else if (!prev.reason.includes(words)) prev.reason = `${prev.reason}; ${words}`
      } else if (fam.healthy.test(label)) {
        ok.add(fam.kind)
      }
    }
  }
  // A kind with a fault on any of its sensors is not healthy, whatever another sensor says.
  for (const k of faults.keys()) ok.delete(k)
  return { faults: [...faults.values()], ok: [...ok] }
}

/**
 * The vehicle battery feeding the tracker: still there, or cut?
 *
 * Read from the external supply VOLTAGE (`pwr_ext`), not from a status code,
 * because no account labels a "power disconnected" channel. The signature is
 * the useful one: when the supply is cut the tracker keeps reporting on its
 * own internal cell, so frames continue to arrive WITH the external line at
 * or near zero. A unit abandoned with a flat battery stops reporting
 * altogether and is a different fault (signal lost), which the sweep already
 * has.
 *
 * ## Why one threshold serves a fleet running at two voltages
 *
 * Measured over the live fleet on 11 Dec 2026, supply readings are bimodal:
 * ~48,000 rows between 12 and 16 V (the 12 V units) and ~65,000 between 24
 * and 29.2 V (the 24 V units). CUT is far below both, so 6 V separates
 * "connected, whatever the system" from "not connected" without having to
 * know which family a unit belongs to. A "battery getting weak" rule would
 * need that distinction; this one does not.
 *
 * ## The threshold is not the hard part — persistence is
 *
 * On the same measurement, over six hours 73 units dipped under 6 V at least
 * once and exactly ONE stayed there; plenty report a 0.00 V minimum against a
 * healthy 28 V maximum, which is what engine cranking and momentary sensor
 * glitches look like. An instant verdict would therefore have raised ~73
 * alerts in six hours, almost all of them noise, and the feature would have
 * been switched off within a week.
 *
 * Nothing here solves that: the caller's hold does. This answers only "is
 * this frame's supply missing", and the adapter refuses to carry the fault
 * until it has held for TRACKER_STATUS_MIN_S. That is the same machinery the
 * other tracker faults use and the reason this one can be a pure function.
 *
 * A NULL reading is neither a fault nor health. Roughly 40 of the 1,043
 * reporting units send no supply voltage at all (Menengai 212 of 249), and
 * silence from a channel a unit does not have must never read as a cut wire.
 */
export const POWER_CUT_V = 6

export function readExternalPower(extVoltageV: number | null | undefined): TrackerStatusRead {
  if (typeof extVoltageV !== 'number' || !Number.isFinite(extVoltageV)) return { faults: [], ok: [] }
  if (extVoltageV < POWER_CUT_V) {
    return {
      faults: [{
        kind: 'power_cut',
        reason: `Vehicle battery disconnected (supply ${extVoltageV.toFixed(2)} V)`,
        raw: extVoltageV,
      }],
      ok: [],
    }
  }
  return { faults: [], ok: ['power_cut'] }
}

/**
 * The dot on the Unit Status report (operator, 9 Dec 2026: green online, grey
 * offline with its last-online time, red over a week).
 */

import { describe, it, expect } from 'vitest'
import { dotFor, oldestReading, onlineFromAccessMode, probeDotFor, STALE_DAYS } from '../../src/modules/dashcam/unit-status.service.js'

const now = Date.parse('2026-12-09T09:00:00+03:00')
const ago = (days: number) => new Date(now - days * 86_400_000)

describe('dotFor', () => {
  it('is green whenever it is connected now, however old the last reading', () => {
    expect(dotFor(true, ago(400), now)).toBe('online')
    expect(dotFor(true, null, now)).toBe('online')
  })

  it('is grey while it was seen within the week', () => {
    expect(dotFor(false, ago(0.5), now)).toBe('quiet')
    expect(dotFor(false, ago(6.9), now)).toBe('quiet')
  })

  it('turns red past a week', () => {
    expect(dotFor(false, ago(7.1), now)).toBe('stale')
    // The oldest on the live account on 9 Dec 2026 — dark since Sept 2025
    expect(dotFor(false, new Date(Date.parse('2025-09-11T21:35:09+03:00')), now)).toBe('stale')
    expect(STALE_DAYS).toBe(7)
  })

  it('separates "never connected" from "not connected now"', () => {
    // Offline and VSS has no last-online at all: 3 such devices on 9 Dec 2026
    expect(dotFor(false, null, now)).toBe('never')
    // Nothing known either way — a restart before the first reconcile
    expect(dotFor(null, null, now)).toBe('unknown')
  })

  it('reads a unit we have heard from but have no connection flag for', () => {
    expect(dotFor(null, ago(1), now)).toBe('quiet')
    expect(dotFor(null, ago(30), now)).toBe('stale')
  })
})

describe('onlineFromAccessMode', () => {
  // VSS §8.5. Measured on the live account 9 Dec 2026: connected cameras
  // answered 4 and 5, not 1 — the number names the link type, so anything
  // >= 1 is connected.
  it('treats any mode of 1 or more as connected', () => {
    expect(onlineFromAccessMode(1)).toBe(true)
    expect(onlineFromAccessMode(4)).toBe(true)
    expect(onlineFromAccessMode(5)).toBe(true)
  })

  it('treats -1 as not connected', () => {
    expect(onlineFromAccessMode(-1)).toBe(false)
  })

  // The bug this replaced: 0 became `false`, so the page said a camera was
  // offline when VSS had only said it did not know.
  it('treats 0 as unknown, never as offline', () => {
    expect(onlineFromAccessMode(0)).toBeNull()
  })

  it('treats a missing or unreadable mode as unknown', () => {
    expect(onlineFromAccessMode(null)).toBeNull()
    expect(onlineFromAccessMode(undefined)).toBeNull()
    expect(onlineFromAccessMode(Number.NaN)).toBeNull()
  })

  it('leaves the dot Unknown for a camera VSS cannot speak for', () => {
    expect(dotFor(onlineFromAccessMode(0), null, Date.now())).toBe('unknown')
  })
})

/*
 * What the screen says about how stale the Last connected column is. The real
 * failure this guards (9 Dec 2026): 27 cameras were stamped at 14:47 and then
 * went offline, and a "newest" rule had the page claim 14:47 while three
 * hundred other offline cameras still carried the 12:07 reading.
 */
describe('oldestReading', () => {
  const row = (deviceId: string, at: string) => ({ deviceId, checkedAt: new Date(at) })
  const seed = '2026-12-09T09:07:00Z'
  const recent = '2026-12-09T11:47:00Z'

  it('reports the oldest reading, not the newest', () => {
    const stored = [row('a', seed), row('b', recent)]
    const got = oldestReading(stored, new Set(['a', 'b']))
    expect(got?.toISOString()).toBe(new Date(seed).toISOString())
  })

  it('a camera read minutes ago does not make the column look fresh', () => {
    const stored = [row('justRead', recent), ...Array.from({ length: 300 }, (_, i) => row(`old${i}`, seed))]
    const offline = new Set(stored.map((r) => r.deviceId))
    expect(oldestReading(stored, offline)?.toISOString()).toBe(new Date(seed).toISOString())
  })

  it('ignores cameras that are online, whose rows are rewritten on every view', () => {
    const stored = [row('onlineNow', '2026-12-09T12:43:00Z'), row('offline', seed)]
    expect(oldestReading(stored, new Set(['offline']))?.toISOString()).toBe(new Date(seed).toISOString())
  })

  // VSS unreachable: nothing is known to be offline, so every row counts.
  it('falls back to every row when nothing is known to be offline', () => {
    const stored = [row('a', seed), row('b', recent)]
    expect(oldestReading(stored, new Set())?.toISOString()).toBe(new Date(seed).toISOString())
  })

  it('is null when there is nothing stored', () => {
    expect(oldestReading([], new Set(['a']))).toBeNull()
  })
})

/**
 * The fuel probe column (operator, 17 Dec 2026): "a new column of fuel probe
 * status, then we have its last date of reporting … those reported more than a
 * week should be highlighted in red".
 */
describe('probeDotFor', () => {
  it('is green while the probe is reporting now', () => {
    expect(probeDotFor(true, ago(0.1), now)).toBe('online')
    expect(probeDotFor(true, ago(0.9), now)).toBe('online')
  })

  it('goes grey after a day of silence, before it is a week old', () => {
    expect(probeDotFor(true, ago(1.1), now)).toBe('quiet')
    expect(probeDotFor(true, ago(6.9), now)).toBe('quiet')
  })

  it('turns red past a week, which is what the page is for', () => {
    expect(probeDotFor(true, ago(7.1), now)).toBe('stale')
    // KCC 386Z (Menengai), fitted and calibrated, last level 28 Oct 2026.
    expect(probeDotFor(true, new Date(Date.parse('2026-10-28T19:12:20Z')), now)).toBe('stale')
  })

  it('separates a probe that has never reported from a unit that has none', () => {
    expect(probeDotFor(true, null, now)).toBe('never')
    expect(probeDotFor(false, null, now)).toBe('unknown')
  })

  it('leaves a unit with no fuel sensor blank, however old its last level', () => {
    expect(probeDotFor(false, ago(400), now)).toBe('unknown')
  })
})

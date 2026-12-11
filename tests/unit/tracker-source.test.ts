import { describe, it, expect } from 'vitest'
import { trackerSourceOf, hasGpsTracker, SOURCE_LABELS } from '../../src/modules/vehicles/tracker-source.js'

describe('tracker source: which provider a device id names', () => {
  it('reads a ControlTech unit from its wialon prefix', () => {
    expect(trackerSourceOf('wialon:12345')).toBe('controltech')
    expect(hasGpsTracker('wialon:12345')).toBe(true)
  })

  it('reads an NTSA unit from its gpsiot prefix', () => {
    expect(trackerSourceOf('gpsiot:867273061234567')).toBe('ntsa')
    expect(hasGpsTracker('gpsiot:867273061234567')).toBe(true)
  })

  /* The whole point of this module. `device_id LIKE 'wialon:%'` — the rule
   * fleet-state and the Fleet Register still use — would call this tracked or
   * not-tracked correctly by accident, but it calls every gpsiot unit above
   * UNTRACKED, which is the bug. */
  it('treats an unprefixed id as a factory-register machine, with no tracker', () => {
    expect(trackerSourceOf('6efa8241-4512-4163-a5c1-9f0e2b7d4c33')).toBe('factorysuite')
    expect(hasGpsTracker('6efa8241-4512-4163-a5c1-9f0e2b7d4c33')).toBe(false)
  })

  /* Measured on the live database, 11 Dec 2026: not one active vehicle in any
   * organisation has an empty device_id. An empty one is still not a tracker,
   * so the card cannot count it as fitted. */
  it('counts an empty or missing device id as no tracker', () => {
    for (const id of ['', '   ', null, undefined]) {
      expect(hasGpsTracker(id)).toBe(false)
      expect(trackerSourceOf(id)).toBe('factorysuite')
    }
  })

  it('ignores surrounding whitespace', () => {
    expect(hasGpsTracker('  wialon:9 ')).toBe(true)
    expect(trackerSourceOf('  gpsiot:9 ')).toBe('ntsa')
  })

  /* A prefix that merely CONTAINS a provider's name is not that provider —
   * startsWith, not includes, so a plate or UUID with "wialon" inside it
   * cannot inflate the fitted count. */
  it('matches the prefix only at the start', () => {
    expect(hasGpsTracker('machine-wialon:7')).toBe(false)
    expect(trackerSourceOf('machine-wialon:7')).toBe('factorysuite')
  })

  it('names every source it can return', () => {
    for (const id of ['wialon:1', 'gpsiot:1', 'uuid']) {
      expect(SOURCE_LABELS[trackerSourceOf(id)]).toBeTruthy()
    }
  })

  /* The live split on 11 Dec 2026: Sukari 644 active = 333 wialon + 311
   * unprefixed, and 310 of those 311 had never sent a telemetry frame. If
   * this arithmetic ever stops matching the card, the rule changed. */
  it('splits a Sukari-shaped fleet the way the live database does', () => {
    const ids = [
      ...Array.from({ length: 333 }, (_, i) => `wialon:${i}`),
      ...Array.from({ length: 311 }, (_, i) => `6efa8241-4512-4163-a5c1-${i}`),
    ]
    const fitted = ids.filter(hasGpsTracker).length
    expect(ids.length).toBe(644)
    expect(fitted).toBe(333)
    expect(ids.length - fitted).toBe(311)
  })
})

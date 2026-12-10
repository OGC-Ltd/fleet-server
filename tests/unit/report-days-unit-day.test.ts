import { describe, it, expect } from 'vitest'
import { summariseWindows, decodeColumns } from '../../src/modules/report-days/unit-day.js'

// The same readings run through the page's own summariseWindows (new-ui
// src/lib/fleetReports.js) on 10 Dec 2026 gave these figures. If this fails,
// the copy here and the page have drifted: change both together.
describe('report days: a unit\'s sums match the page', () => {
  it('gives the page\'s figures for the same readings and windows', () => {
    const pings = []
    const t0 = Date.parse('2026-12-08T19:00:00Z')
    for (let i = 0; i < 400; i++) {
      const t = t0 + i * 30_000
      const moving = (i % 50) < 30
      pings.push({ t, lat: -0.8 + i * 0.0003 * (moving ? 1 : 0), lng: 34.4 + (moving ? i * 0.0002 : 0), speedKmh: moving ? 40 + (i % 7) : 0,
        engineOn: (i % 50) < 40, fuelLevelMl: (200 - i * 0.05 + (i > 300 ? 60 : 0)) * 1000 })
    }
    const got = summariseWindows(pings, [[t0, t0 + 3 * 3600_000], [t0 + 3 * 3600_000 + 60_000, t0 + 4 * 3600_000]])
    expect(got.km).toBeCloseTo(10.3434374112741, 9)
    expect(got).toMatchObject({
      movingMin: 118.5, engineOnMin: 158.5, idleMin: 40, fuelSeen: true, fuelSensor: true, readings: 398,
      firstMovingAt: 1796756400000, latestMovingAt: 1796767770000, nights: 2, movingNights: 2,
    })
    expect(got.usedL).toBeCloseTo(17.3, 9)
  })

  it('reads a day\'s columns as the page does', () => {
    const p = decodeColumns({ from: 1000, t: [0, 30], lat: [1, null], lng: [2, 3], spd: [10, null], eng: [1, 0], fuelMl: [5000, null] })
    expect(p).toEqual([
      { t: 1000, lat: 1, lng: 2, speedKmh: 10, engineOn: true, fuelLevelMl: 5000 },
      { t: 31000, lat: null, lng: 3, speedKmh: null, engineOn: false, fuelLevelMl: null },
    ])
  })
})

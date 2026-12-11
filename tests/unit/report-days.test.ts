import { describe, it, expect } from 'vitest'
import { windowDays, settledAt, KEEP_DAYS, SETTLE_MS, dayKey } from '../../src/modules/report-days/report-days.store.js'
import { daysToBuild } from '../../src/modules/report-days/report-days.js'
import { peakFix } from '../../src/modules/report-days/builders.js'
import { dayWindow } from '../../src/modules/dashcam/fleet-day.js'

// 10 Dec 2026, 10:00 in Nairobi
const NOW = Date.parse('2026-12-10T07:00:00Z')

describe('report days: the window', () => {
  it('holds today and the seven fleet days before it, oldest first', () => {
    const days = windowDays(NOW)
    expect(days).toHaveLength(KEEP_DAYS)
    expect(days[0]).toBe('2026-12-03')
    expect(days.at(-1)).toBe('2026-12-10')
  })

  it('moves on at fleet midnight, dropping the oldest day', () => {
    const before = windowDays(Date.parse('2026-12-10T20:59:00Z'))
    const after = windowDays(Date.parse('2026-12-10T21:00:00Z'))
    expect(before.at(-1)).toBe('2026-12-10')
    expect(after.at(-1)).toBe('2026-12-11')
    expect(after[0]).toBe('2026-12-04')
    expect(after).not.toContain('2026-12-03')
  })

  it('names each day by report, organisation and day', () => {
    expect(dayKey('overspeed', 'org1', '2026-12-10')).toBe('rday:v1:overspeed:org1:2026-12-10')
  })
})

describe('report days: what a pass builds', () => {
  const end = (d: string) => dayWindow(d).to
  const finalDays = new Map(windowDays(NOW).slice(0, -1).map((d) => [d, { final: true, through: end(d) }]))

  it('builds today on every pass, and nothing else once the past days are final', () => {
    expect(daysToBuild(finalDays, NOW)).toEqual(['2026-12-10'])
  })

  it('builds every day not held', () => {
    expect(daysToBuild(new Map(), NOW)).toEqual(windowDays(NOW))
  })

  it('builds yesterday once more after midnight, since it was last built as today', () => {
    const held = new Map(finalDays)
    held.set('2026-12-09', { final: false, through: end('2026-12-09') - 10 * 60_000 })
    expect(daysToBuild(held, NOW)).toEqual(['2026-12-09', '2026-12-10'])
  })

  it('builds a whole day that is not final again once it has settled, and not before', () => {
    const held = new Map(finalDays)
    held.set('2026-12-09', { final: false, through: end('2026-12-09') })
    const justAfter = end('2026-12-09') + 60_000
    expect(daysToBuild(held, justAfter)).toEqual(['2026-12-10'])
    expect(daysToBuild(held, end('2026-12-09') + SETTLE_MS)).toEqual(['2026-12-09', '2026-12-10'])
  })

  it('keeps building a day whose data reaches past midnight until it has all of it', () => {
    const held = new Map(finalDays)
    const reach = 4 * 3_600_000
    held.set('2026-12-09', { final: false, through: end('2026-12-09') + 60 * 60_000 })
    const at = end('2026-12-09') + 2 * 3_600_000
    expect(daysToBuild(held, at, reach)).toEqual(['2026-12-09', '2026-12-10'])
    held.set('2026-12-09', { final: false, through: end('2026-12-09') + reach })
    expect(daysToBuild(held, at + 3_600_000, reach)).toEqual(['2026-12-10'])
    expect(daysToBuild(held, end('2026-12-09') + reach + SETTLE_MS, reach)).toEqual(['2026-12-09', '2026-12-10'])
  })

  it('calls a day final only once it has settled', () => {
    expect(settledAt('2026-12-09', end('2026-12-09'))).toBe(false)
    expect(settledAt('2026-12-09', end('2026-12-09') + SETTLE_MS)).toBe(true)
  })
})

describe('report days: when an overspeed peaked', () => {
  const ep = { startedAt: 1000, endedAt: 5000, lat: 0, lng: 0 }
  it('takes the fastest reading inside the overspeed', () => {
    const pings = [
      { t: -100, speedKmh: 99, lat: 0, lng: 0 },
      { t: 2000, speedKmh: 92, lat: 0, lng: 0 },
      { t: 3000, speedKmh: 96, lat: 0, lng: 0 },
      { t: 7000, speedKmh: 120, lat: 0, lng: 0 },
    ]
    expect(peakFix(pings, ep)).toEqual({ at: 3000, kmh: 96 })
  })
  it('on a tie, the reading nearest the peak place, then the earliest', () => {
    const pings = [
      { t: 2000, speedKmh: 96, lat: 1, lng: 1 },
      { t: 3000, speedKmh: 96, lat: 0, lng: 0 },
      { t: 4000, speedKmh: 96, lat: 0, lng: 0 },
    ]
    expect(peakFix(pings, ep)).toEqual({ at: 3000, kmh: 96 })
  })
  it('is null with no reading inside', () => {
    expect(peakFix([{ t: 9000, speedKmh: 90, lat: 0, lng: 0 }], ep)).toBeNull()
  })
})

describe('report days: held weeks', () => {
  it('is the last 7 fleet days, today included, moving on at midnight', async () => {
    const { weekOf } = await import('../../src/modules/report-days/report-days.store.js')
    expect(weekOf(NOW)).toEqual({ from: '2026-12-04', to: '2026-12-10' })
    expect(weekOf(Date.parse('2026-12-10T21:00:00Z'))).toEqual({ from: '2026-12-05', to: '2026-12-11' })
  })
  it('is built again for a new day or once older than its interval', async () => {
    const { weekDue } = await import('../../src/modules/report-days/report-days.js')
    const held = { from: '2026-12-04', to: '2026-12-10', builtAt: NOW - 5 * 60_000 }
    expect(weekDue(null, NOW, 15 * 60_000)).toBe(true)
    expect(weekDue(held, NOW, 15 * 60_000)).toBe(false)
    expect(weekDue(held, NOW + 11 * 60_000, 15 * 60_000)).toBe(true)
    expect(weekDue(held, Date.parse('2026-12-10T21:01:00Z'), 24 * 3_600_000)).toBe(true)
  })
})

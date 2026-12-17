/**
 * Driver Conduct dashboard — the period the page asks for (operator, 15 Dec
 * 2026: "custom pick the dates across and multiple dates").
 */
import { describe, it, expect } from 'vitest'
import { vi } from 'vitest'

vi.mock('../../src/lib/prisma.js')

const { periodWindows, trendWindow, TREND_DAYS } = await import('../../src/modules/reports/conduct-dashboard.service.js')
const { conductDashboardQuerySchema } = await import('../../src/modules/reports/conduct-dashboard.schema.js')

// 15 Dec 2026, 16:00 in Nairobi
const NOW = new Date('2026-12-15T13:00:00.000Z')
const iso = (d: Date) => d.toISOString()

describe('periodWindows', () => {
  it('reads "the last N days" as today and the N-1 days before it, from midnight, as the Reports page does', () => {
    // 9–15 December: the days the Driver conduct report opens on, not 168 hours back from now
    const p = periodWindows(7, NOW)
    expect(p.windows).toHaveLength(1)
    expect(iso(p.windows[0].from)).toBe('2026-12-08T21:00:00.000Z')
    expect(iso(p.windows[0].to)).toBe(iso(NOW))
    expect(p.days).toBe(7)
    expect(p.dates).toBeNull()
  })

  it('reads a range as whole Nairobi days, both ends included', () => {
    const p = periodWindows({ from: '2026-12-01', to: '2026-12-03' }, NOW)
    expect(p.windows).toHaveLength(1)
    expect(iso(p.windows[0].from)).toBe('2026-11-30T21:00:00.000Z')
    expect(iso(p.windows[0].to)).toBe('2026-12-03T21:00:00.000Z')
    expect(p.days).toBe(3)
  })

  it('ends a range that takes in today at now, not at midnight', () => {
    const p = periodWindows({ from: '2026-12-14', to: '2026-12-15' }, NOW)
    expect(iso(p.windows[0].to)).toBe(iso(NOW))
  })

  it('joins separate days that touch and keeps the others apart', () => {
    const p = periodWindows({ dates: ['2026-12-10', '2026-12-02', '2026-12-03', '2026-12-03'] }, NOW)
    expect(p.dates).toEqual(['2026-12-02', '2026-12-03', '2026-12-10'])
    expect(p.days).toBe(3)
    expect(p.windows.map((w) => [iso(w.from), iso(w.to)])).toEqual([
      ['2026-12-01T21:00:00.000Z', '2026-12-03T21:00:00.000Z'],
      ['2026-12-09T21:00:00.000Z', '2026-12-10T21:00:00.000Z'],
    ])
  })
})

describe('the trend line', () => {
  it('ends yesterday for a period that runs to now, and inside the dashcam\'s reach', () => {
    const t = trendWindow(NOW, NOW)
    expect(new Date(t.to).toISOString()).toBe('2026-12-14T21:00:00.000Z')
    expect(new Date(t.from).toISOString()).toBe('2026-12-01T21:00:00.000Z')
    expect(t.from).toBeGreaterThanOrEqual(NOW.getTime() - 14 * 86_400_000)
    expect((t.to - t.from) / 86_400_000).toBe(TREND_DAYS)
  })

  it('ends on the last day of a period in the past', () => {
    const t = trendWindow(new Date('2026-12-10T21:00:00.000Z'), NOW)
    expect(new Date(t.to).toISOString()).toBe('2026-12-10T21:00:00.000Z')
  })
})

describe('the request', () => {
  const parse = (q: Record<string, string>) => conductDashboardQuerySchema.safeParse(q)

  it('still defaults to seven days', () => {
    const r = parse({})
    expect(r.success && r.data.days).toBe(7)
  })

  it('takes a range and a list of dates', () => {
    expect(parse({ from: '2026-12-01', to: '2026-12-10' }).success).toBe(true)
    const r = parse({ dates: '2026-12-04, 2026-12-01,2026-12-04' })
    expect(r.success && r.data.dates).toEqual(['2026-12-01', '2026-12-04'])
  })

  it('refuses half a range, a backwards one, one over 31 days and a day that is not one', () => {
    expect(parse({ from: '2026-12-01' }).success).toBe(false)
    expect(parse({ from: '2026-12-10', to: '2026-12-01' }).success).toBe(false)
    expect(parse({ from: '2026-10-01', to: '2026-11-15' }).success).toBe(false)
    expect(parse({ dates: '2026-02-30' }).success).toBe(false)
  })

  it('refuses days in the future', () => {
    expect(parse({ dates: '2099-01-01' }).success).toBe(false)
    expect(parse({ from: '2026-12-01', to: '2099-01-01' }).success).toBe(false)
  })
})

describe('windowDays', async () => {
  const { windowDays, periodWindows } = await import('../../src/modules/reports/conduct-dashboard.service.js')
  it('lists each fleet day of a range once, 26 Nov to 16 Dec being 21', () => {
    const { windows } = periodWindows({ from: '2026-11-26', to: '2026-12-16' }, new Date('2026-12-17T06:00:00Z'))
    const days = windowDays(windows)
    expect(days).toHaveLength(21)
    expect(days[0]).toBe('2026-11-26')
    expect(days.at(-1)).toBe('2026-12-16')
  })
  it('covers separate days and a window up to now', () => {
    const now = new Date('2026-12-17T06:00:00Z')
    expect(windowDays(periodWindows({ dates: ['2026-12-01', '2026-12-03'] }, now).windows)).toEqual(['2026-12-01', '2026-12-03'])
    expect(windowDays(periodWindows(7, now).windows)).toEqual(['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17'])
  })
})

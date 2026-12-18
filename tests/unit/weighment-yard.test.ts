/**
 * The yard at every midnight: a counted opening, rolled forward by the
 * centre's deliveries less its transfers, until a recount takes over.
 */
import { describe, it, expect } from 'vitest'
import { rollYard, daysBetween } from '../../src/modules/weighments/weighment.yard.js'

const OYANI = { code: 103, name: 'OYANI' }
const open = (day: string, netKg: number) => ({ centerCode: 103, day, netKg, note: null, setByName: 'Operator' })
const move = (day: string, category: string, tickets: number, netKg: number) => ({ centerCode: 103, day, category, tickets, netKg })

describe('rollYard', () => {
  it('opens on the counted figure and closes on it plus deliveries less transfers', () => {
    const [c] = rollYard([OYANI], [open('2026-12-17', 19_000)],
      [move('2026-12-17', 'CANE_DELIVERY', 24, 224_400), move('2026-12-17', 'CANE_TRANSFER', 6, 148_170)],
      '2026-12-17', '2026-12-17')
    expect(c!.days).toEqual([{
      day: '2026-12-17', openingKg: 19_000, counted: true,
      deliveries: { tickets: 24, netKg: 224_400 }, transfers: { tickets: 6, netKg: 148_170 },
      closingKg: 95_230,
    }])
  })

  it('carries each closing to the next midnight, a quiet day included', () => {
    const [c] = rollYard([OYANI], [open('2026-12-17', 19_000)],
      [move('2026-12-17', 'CANE_DELIVERY', 1, 10_000), move('2026-12-19', 'CANE_TRANSFER', 1, 5_000)],
      '2026-12-18', '2026-12-19')
    expect(c!.days.map((d) => [d.day, d.openingKg, d.closingKg, d.counted])).toEqual([
      ['2026-12-18', 29_000, 29_000, false],
      ['2026-12-19', 29_000, 24_000, false],
    ])
    expect(c!.since!.day).toBe('2026-12-17')
  })

  it('lets a recount take over from its day on', () => {
    const [c] = rollYard([OYANI], [open('2026-12-17', 19_000), open('2026-12-19', 40_000)],
      [move('2026-12-17', 'CANE_DELIVERY', 1, 10_000), move('2026-12-19', 'CANE_DELIVERY', 1, 1_000)],
      '2026-12-17', '2026-12-19')
    expect(c!.days.map((d) => [d.openingKg, d.counted])).toEqual([[19_000, true], [29_000, false], [40_000, true]])
    expect(c!.days[2]!.closingKg).toBe(41_000)
  })

  it('says nothing for a centre before its first counted opening, or with none', () => {
    const out = rollYard([OYANI, { code: 102, name: 'OPAPO' }], [open('2026-12-17', 19_000)], [], '2026-12-15', '2026-12-17')
    expect(out).toHaveLength(1)
    expect(out[0]!.days.map((d) => d.day)).toEqual(['2026-12-17'])
  })
})

describe('daysBetween', () => {
  it('counts both ends and crosses a month', () => {
    expect(daysBetween('2026-11-30', '2026-12-02')).toEqual(['2026-11-30', '2026-12-01', '2026-12-02'])
  })
})

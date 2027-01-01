import { describe, it, expect } from 'vitest'
import { isDeactivatedInWialon, deactivatedInWialon, notAVehicle, MAX_DEACTIVATED_SHARE } from '../../src/providers/wialon/wialon.registry-sync.js'
import { findFleet } from '../../src/providers/wialon/wialon.account.js'

describe('isDeactivatedInWialon', () => {
  it('reads act 0 as deactivated and act 1 as active, whatever the date', () => {
    expect(isDeactivatedInWialon({ act: 0, dactt: 1792156934 })).toBe(true)
    expect(isDeactivatedInWialon({ act: '0' })).toBe(true)
    expect(isDeactivatedInWialon({ act: 1, dactt: 1792156934 })).toBe(false)
  })
  it('falls back to a deactivation time; no status at all is active', () => {
    expect(isDeactivatedInWialon({ dactt: 1792156934 })).toBe(true)
    expect(isDeactivatedInWialon({ dactt: 0 })).toBe(false)
    expect(isDeactivatedInWialon({})).toBe(false)
    expect(isDeactivatedInWialon(undefined)).toBe(false)
  })
})

describe('deactivatedInWialon', () => {
  const units = Array.from({ length: 20 }, (_, i) => ({ id: i + 1 }))
  const off = (...ids: number[]) => new Map(ids.map(id => [id, { act: 0 }]))

  it("returns the fleet's deactivated units", () => {
    const r = deactivatedInWialon(units, off(3, 7, 99))   // 99 is another fleet's
    expect([...r.ids].sort((a, b) => a - b)).toEqual([3, 7])
    expect(r.refused).toBeNull()
  })

  it('hides none when over the share at once (a bad answer, not a fleet change)', () => {
    const r = deactivatedInWialon(units, off(1, 2, 3, 4, 5, 6))   // 6 of 20 = 30 %
    expect(r.ids.size).toBe(0)
    expect(r.refused).toMatch(/6 of 20/)
  })

  it('allows exactly the share, and the measured fleets sit well under it', () => {
    expect(deactivatedInWialon(units, off(1, 2, 3, 4, 5)).ids.size).toBe(5)   // 25 %
    expect(19 / 210).toBeLessThan(MAX_DEACTIVATED_SHARE)                     // Kasulu, 2026-11-20
  })

  it('a unit with no status read stays as it is', () => {
    expect(deactivatedInWialon(units, new Map()).ids.size).toBe(0)
  })
})

describe('notAVehicle (West Kenya, 2026-12-31)', () => {
  const rule = findFleet('WESTSUGAR')!.notVehicleName
  const pos = { x: 34.9, y: 0.6, t: 1798000000 } as never
  const hidden = (nm: string, p: unknown = null) => notAVehicle([{ id: 1, nm, pos: p as never }], rule).has(1)

  it('takes the ten entries named after a serial number, a letter or CMF', () => {
    for (const n of ['864022086612164', '864022086783544', '864022086794681', '864022086925376', '864022087143201',
      '864022087143250', '864022087143649', 'CMF', 'D']) expect(hidden(`WKS - ${n}`)).toBe(true)
  })
  it('keeps every real unit, one that never reported and one without a plate included', () => {
    for (const n of ['WKS - Bike - KMEJ 706U', 'WKS - Lake Agro - OLD PONTOON 322', 'WKS - KTCB 504Z', 'West Sugar-CH27112',
      'WKS - Naitiri - ZPBE02572', 'West Sugar-KHMA 919M', 'WKS - Lake Agro - D6KXPC 00668']) expect(hidden(n)).toBe(false)
  })
  it('lets an entry in once it sends a position or is given a plate', () => {
    expect(hidden('WKS - 864022086612164', pos)).toBe(false)
    expect(hidden('WKS - Naitiri - KDX 123A')).toBe(false)
  })
  it('hides nothing where the fleet has no such rule', () => {
    expect(notAVehicle([{ id: 1, nm: 'MUFINDI - 864022086612164', pos: null as never }], findFleet('KASULU')!.notVehicleName).size).toBe(0)
  })
})

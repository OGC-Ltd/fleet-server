import { describe, expect, it } from 'vitest'
import { normalisePlateKey, sumActualFills } from '../../src/modules/fuel-log/fuel-log.sums.js'

describe('fuel log actual-fill summation', () => {
  it('includes fills on both boundary fleet days and ignores rows outside the range', () => {
    const totals = sumActualFills([
      { day: '2026-12-09', plateKey: 'KCM123T', litres: 99 },
      { day: '2026-12-10', plateKey: 'KCM123T', litres: 12.5 },
      { day: '2026-12-17', plateKey: 'KCM123T', litres: 3 },
      { day: '2026-12-18', plateKey: 'KCM123T', litres: 80 },
      { day: '2026-12-17', plateKey: 'KAA001A', litres: 0 },
      { day: '2026-12-17', plateKey: 'KZZ999Z', litres: 70 },
    ], '2026-12-10', '2026-12-17', [
      { id: 'vehicle-1', plateKey: 'KCM123T' },
      { id: 'vehicle-2', plateKey: 'KAA001A' },
      { id: 'vehicle-3', plateKey: 'KDD111A' },
    ])

    expect(totals.get('vehicle-1')).toBe(15.5)
    expect(totals.get('vehicle-2')).toBe(0)
    expect(totals.has('vehicle-3')).toBe(false)
  })

  it('normalises registration plates the same way as the browser parser', () => {
    expect(normalisePlateKey('KCM 123T')).toBe('KCM123T')
    expect(normalisePlateKey('kcm-123-t')).toBe('KCM123T')
  })
})

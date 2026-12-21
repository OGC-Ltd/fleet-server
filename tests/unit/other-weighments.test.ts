/**
 * Other weighments (FactorySuite /weighment/other, 21 Dec 2026): the first
 * read reaches back to 1 December within the provider's cap, and the webhook
 * accepts the category rather than logging it as unmapped.
 */
import { describe, it, expect } from 'vitest'
import { otherCatchUpFrom, OTHER_WEIGHMENTS_SINCE } from '../../src/modules/weighments/weighment.catch-up.js'
import { raiFactorySuiteWeighmentSchema, looksLikeWeighment } from '../../src/modules/webhooks/webhooks.schema.js'
import { CANE_CATEGORIES } from '../../src/modules/weighments/weighment.categories.js'

const at = (iso: string) => Date.parse(iso)

describe('how far back the first read of other weighments goes', () => {
  it('reaches back to 1 December while the provider still serves it', () => {
    expect(OTHER_WEIGHMENTS_SINCE).toBe('2026-12-01')
    expect(otherCatchUpFrom('2026-12-19', at('2026-12-22T10:00:00+03:00'))).toBe('2026-12-01')
  })

  it('never asks further back than the provider allows', () => {
    // 28 days before 15 Jan is 18 Dec
    expect(otherCatchUpFrom('2027-01-12', at('2027-01-15T10:00:00+03:00'))).toBe('2026-12-18')
  })

  it('never starts later than the usual window', () => {
    expect(otherCatchUpFrom('2026-11-20', at('2026-12-22T10:00:00+03:00'))).toBe('2026-11-20')
  })
})

describe('the webhook takes an other weighment', () => {
  const payload = { category: 'OTHER_WEIGHMENT', tokenNumber: 108094, tokenDate: '2026-12-20T00:00:00', tokenTime: 800, vehicleNo: 'KBR 037P', driverName: 'SAMUEL NJENGA', productName: 'SUGAR' }

  it('parses it and recognises its shape', () => {
    expect(raiFactorySuiteWeighmentSchema.safeParse(payload).success).toBe(true)
    expect(looksLikeWeighment(payload)).toBe(true)
  })

  it('is not one of the cane categories every figure reads', () => {
    expect(CANE_CATEGORIES).toEqual(['CANE_DELIVERY', 'CANE_TRANSFER'])
  })
})

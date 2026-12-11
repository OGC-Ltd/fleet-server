/**
 * The vehicle battery feeding the tracker (operator, 11 Dec 2026). The rule
 * is deliberately thin — one threshold on the supply voltage — because the
 * work that makes it usable is the ADAPTER's 10-minute hold, not this.
 */
import { describe, it, expect } from 'vitest'
import { readExternalPower, POWER_CUT_V } from '../../src/providers/wialon/wialon.status-codes.js'

describe('readExternalPower', () => {
  it('calls a 12 V unit healthy', () => {
    expect(readExternalPower(13.8)).toEqual({ faults: [], ok: ['power_cut'] })
  })

  it('calls a 24 V unit healthy on the same threshold', () => {
    // The fleet runs both; CUT is far below either, so one threshold serves.
    expect(readExternalPower(27.9)).toEqual({ faults: [], ok: ['power_cut'] })
  })

  it('reports a cut supply', () => {
    const r = readExternalPower(0)
    expect(r.ok).toEqual([])
    expect(r.faults).toHaveLength(1)
    expect(r.faults[0]!.kind).toBe('power_cut')
    expect(r.faults[0]!.raw).toBe(0)
    expect(r.faults[0]!.reason).toContain('disconnected')
  })

  it('names the voltage it saw, so the record can be checked later', () => {
    expect(readExternalPower(4.1).faults[0]!.reason).toContain('4.10 V')
  })

  it('treats the threshold itself as connected', () => {
    expect(readExternalPower(POWER_CUT_V).ok).toEqual(['power_cut'])
    expect(readExternalPower(POWER_CUT_V - 0.01).faults).toHaveLength(1)
  })

  // ~40 of 1,043 reporting units send no supply voltage at all (Menengai 212
  // of 249). Silence from a channel a unit does not have is not a cut wire.
  it('says nothing at all where there is no reading', () => {
    for (const v of [null, undefined, Number.NaN, Infinity]) {
      expect(readExternalPower(v as number | null)).toEqual({ faults: [], ok: [] })
    }
  })

  it('does not treat a non-number as zero', () => {
    expect(readExternalPower('0' as unknown as number)).toEqual({ faults: [], ok: [] })
  })
})

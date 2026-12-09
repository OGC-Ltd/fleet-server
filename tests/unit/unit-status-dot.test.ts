/**
 * The dot on the Unit Status report (operator, 9 Dec 2026: green online, grey
 * offline with its last-online time, red over a week).
 */

import { describe, it, expect } from 'vitest'
import { dotFor, STALE_DAYS } from '../../src/modules/dashcam/unit-status.service.js'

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

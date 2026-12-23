import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/modules/planner/work-plans.service.js', () => ({ factoryOperatorsFor: vi.fn() }))

import { dayKeysBetween, periodDays, driverDays, dayCounts, gateTrips, holderAt, MAX_DAYS, type HeldSpan } from '../../src/modules/vehicles/driver-days.js'

const at = (s: string) => new Date(s)
const span = (o: Partial<HeldSpan>): HeldSpan => ({
  userId: 'u1', name: 'Amina Otieno', phone: null, employeeId: null,
  assignedAt: at('2026-12-01T05:00:00+03:00'), unassignedAt: null, returnedAt: null, notes: null, ...o,
})
const NOW = at('2026-12-10T12:00:00+03:00')

describe('periodDays', () => {
  it('lists every day, both ends included, and stops at today', () => {
    expect(dayKeysBetween('2026-11-29', '2026-12-02')).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'])
    expect(periodDays('2026-12-08', '2026-12-31', NOW)).toEqual(['2026-12-08', '2026-12-09', '2026-12-10'])
  })
  it('refuses a bad, reversed, future or too-long period', () => {
    expect(() => periodDays('8 Dec', '2026-12-09', NOW)).toThrow(/YYYY-MM-DD/)
    expect(() => periodDays('2026-12-09', '2026-12-08', NOW)).toThrow(/ends before/)
    expect(() => periodDays('2026-12-20', '2026-12-25', NOW)).toThrow(/future/)
    expect(() => periodDays('2026-01-01', '2026-12-10', NOW)).toThrow(String(MAX_DAYS))
  })
})

describe('driverDays', () => {
  it('gives every day a row, a gap included, clips spans to the EAT day and ends a run at its sign-in', () => {
    const out = driverDays([
      span({ userId: 'u1', name: 'Amina', assignedAt: at('2026-12-01T18:00:00+03:00'), unassignedAt: at('2026-12-02T09:00:00+03:00'), notes: 'controltech:dispatch:1', returnedAt: at('2026-12-01T23:00:00+03:00') }),
      span({ userId: 'u2', name: 'Brian', assignedAt: at('2026-12-02T09:00:00+03:00'), unassignedAt: at('2026-12-03T02:00:00+03:00'), notes: 'controltech:dispatch:2' }),
    ], [], ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'], NOW)
    // Amina was signed in at 23:00 on 1 Dec: not on 2 Dec, though her run stayed open until 09:00.
    expect(out.map((d) => [d.day, d.drivers.map((x) => x.name)])).toEqual([
      ['2026-12-01', ['Amina']], ['2026-12-02', ['Brian']], ['2026-12-03', ['Brian']], ['2026-12-04', []],
    ])
    const d1 = out[0]!.drivers[0]!
    expect(d1.source).toBe('run')
    expect(d1.from).toBe('2026-12-01T15:00:00.000Z')
    expect(d1.to).toBe('2026-12-01T20:00:00.000Z') // the sign-in
    expect(d1.returnedAt).toBe('2026-12-01T20:00:00.000Z')
    expect(d1.open).toBe(false)
    expect(out[1]!.drivers[0]!.to).toBe('2026-12-02T21:00:00.000Z') // EAT midnight
    expect(out[2]!.drivers[0]!.to).toBe('2026-12-02T23:00:00.000Z')
  })

  it('an open run signed back in is not open, and holds no later day', () => {
    const out = driverDays([
      span({ assignedAt: at('2026-12-08T08:00:00+03:00'), notes: 'controltech:dispatch:3', returnedAt: at('2026-12-08T20:00:00+03:00') }),
    ], [], ['2026-12-08', '2026-12-09'], NOW)
    expect(out[0]!.drivers[0]!.to).toBe('2026-12-08T17:00:00.000Z')
    expect(out[0]!.drivers[0]!.open).toBe(false)
    expect(out[1]!.drivers).toEqual([])
  })

  it('keeps an open posting on every day up to now, and marks it open', () => {
    const out = driverDays([span({})], [], ['2026-12-09', '2026-12-10'], NOW)
    expect(out.every((d) => d.drivers.length === 1 && d.drivers[0]!.source === 'posting')).toBe(true)
    expect(out[1]!.drivers[0]!.open).toBe(true)
    expect(out[1]!.drivers[0]!.to).toBe(NOW.toISOString())
  })

  it('joins back-to-back runs of the same driver within a day', () => {
    const out = driverDays([
      span({ assignedAt: at('2026-12-05T06:00:00+03:00'), unassignedAt: at('2026-12-05T12:00:00+03:00'), notes: 'controltech:dispatch:1' }),
      span({ assignedAt: at('2026-12-05T12:00:00+03:00'), unassignedAt: at('2026-12-05T18:00:00+03:00'), notes: 'controltech:dispatch:2' }),
    ], [], ['2026-12-05'], NOW)
    expect(out[0]!.drivers).toHaveLength(1)
    expect(out[0]!.drivers[0]!.to).toBe('2026-12-05T15:00:00.000Z')
  })

  it('adds the FactorySuite operators planned on the machine that day', () => {
    const out = driverDays([], [
      { day: '2026-12-05', name: 'EMMANUEL MTULO', role: 'EXCAVATOR OPERATOR', shiftStart: '06:00', plannedHours: 8, activity: 'Loading', seat: 1 },
      { day: '2026-12-06', name: 'JUMA', role: null, shiftStart: null, plannedHours: null, activity: 'Haul', seat: 1 },
    ], ['2026-12-05'], NOW)
    expect(out[0]!.drivers).toEqual([{ name: 'EMMANUEL MTULO', source: 'work-plan', role: 'EXCAVATOR OPERATOR', shiftStart: '06:00', plannedHours: 8, activity: 'Loading' }])
  })
})

describe('dayCounts', () => {
  const days = ['2026-12-01', '2026-12-02']
  it('counts each run once, on the EAT day it was dispatched', () => {
    const c = dayCounts([
      span({ notes: 'controltech:dispatch:1', assignedAt: at('2026-12-01T06:00:00+03:00') }),
      span({ notes: 'controltech:dispatch:1', assignedAt: at('2026-12-01T06:00:00+03:00') }),
      span({ notes: 'controltech:sale:9', assignedAt: at('2026-12-01T23:30:00+03:00') }),
      span({ notes: 'controltech:dispatch:2', assignedAt: at('2026-12-02T02:00:00+03:00') }),
      span({ notes: 'driver list', assignedAt: at('2026-12-02T08:00:00+03:00') }),
    ], [], days)
    expect(c.get('2026-12-01')!.dispatches).toBe(2)
    expect(c.get('2026-12-02')!.dispatches).toBe(1)
  })
  it('counts gate sign-outs and sign-ins, one crossing written twice counted once', () => {
    const e = (alertType: string, t: string) => ({ alertType, occurredAt: at(t) })
    const c = dayCounts([], [
      e('DISPATCH', '2026-12-01T06:00:00+03:00'), e('GATE_EXIT', '2026-12-01T06:02:00+03:00'),
      e('MOVEMENT_ENTRY', '2026-12-01T14:00:00+03:00'),
      e('SALE_DISPATCH', '2026-12-01T16:00:00+03:00'),
      e('SALE_RETURN', '2026-12-02T01:00:00+03:00'), e('ZONE_ENTRY', '2026-12-02T02:00:00+03:00'),
    ], days)
    expect(c.get('2026-12-01')).toEqual({ signOuts: 2, signIns: 1, dispatches: 0 })
    expect(c.get('2026-12-02')).toEqual({ signOuts: 0, signIns: 1, dispatches: 0 })
  })
  it('counts one sign-in between two sign-outs, the last one (KDL 249X, 21 Dec)', () => {
    const e = (alertType: string, t: string) => ({ alertType, occurredAt: at(`2026-12-21T${t}:00+03:00`) })
    const c = dayCounts([], [
      e('DISPATCH', '08:35'), e('MOVEMENT_ENTRY', '09:14'), e('MOVEMENT_ENTRY', '13:01'),
      e('DISPATCH', '13:42'), e('MOVEMENT_ENTRY', '14:05'), e('MOVEMENT_ENTRY', '17:39'),
    ], ['2026-12-21'])
    expect(c.get('2026-12-21')).toEqual({ signOuts: 2, signIns: 2, dispatches: 0 })
  })
  it('puts a trip\'s sign-in on the day it really came back', () => {
    const e = (alertType: string, t: string) => ({ alertType, occurredAt: at(t) })
    const c = dayCounts([], [
      e('DISPATCH', '2026-12-01T20:00:00+03:00'), e('MOVEMENT_ENTRY', '2026-12-01T20:30:00+03:00'),
      e('MOVEMENT_ENTRY', '2026-12-02T06:00:00+03:00'),
    ], days)
    expect(c.get('2026-12-01')).toEqual({ signOuts: 1, signIns: 0, dispatches: 0 })
    expect(c.get('2026-12-02')).toEqual({ signOuts: 0, signIns: 1, dispatches: 0 })
  })
  it('says null, not 0, when the gate log could not be read', () => {
    expect(dayCounts([], null, days).get('2026-12-01')).toEqual({ signOuts: null, signIns: null, dispatches: 0 })
  })
})

describe('gateTrips', () => {
  const e = (alertType: string, t: string) => ({ alertType, occurredAt: at(t) })
  it('counts no sign-in without a sign-out waiting (KDM 337M, 12 to 21 Dec)', () => {
    const ev = [
      e('MOVEMENT_ENTRY', '2026-12-09T05:00:00+03:00'),
      e('DISPATCH', '2026-12-09T07:00:00+03:00'), e('MOVEMENT_ENTRY', '2026-12-10T22:31:00+03:00'),
      e('DISPATCH', '2026-12-12T07:00:00+03:00'), e('MOVEMENT_ENTRY', '2026-12-12T22:23:00+03:00'),
      e('MOVEMENT_ENTRY', '2026-12-16T12:42:00+03:00'), e('MOVEMENT_ENTRY', '2026-12-18T22:01:00+03:00'),
      e('MOVEMENT_ENTRY', '2026-12-21T18:39:00+03:00'),
    ]
    const days = dayKeysBetween('2026-12-01', '2026-12-21')
    const c = dayCounts([], ev, days)
    const total = (k: 'signOuts' | 'signIns') => days.reduce((n, d) => n + (c.get(d)![k] ?? 0), 0)
    expect([total('signOuts'), total('signIns')]).toEqual([2, 2])
    expect(c.get('2026-12-09')!.signIns).toBe(0)
    expect(c.get('2026-12-10')!.signIns).toBe(1)
    expect(c.get('2026-12-21')!.signIns).toBe(0)
  })
  it('pairs a trip out before the period with its sign-in inside it', () => {
    const c = dayCounts([], [
      e('DISPATCH', '2026-11-30T15:00:00+03:00'), e('MOVEMENT_ENTRY', '2026-12-01T09:00:00+03:00'),
    ], ['2026-12-01'])
    expect(c.get('2026-12-01')).toEqual({ signOuts: 0, signIns: 1, dispatches: 0 })
  })
  it('keeps a short trip, closed by its last early sign-in', () => {
    const t = gateTrips([
      e('DISPATCH', '2026-12-01T08:00:00+03:00'), e('MOVEMENT_ENTRY', '2026-12-01T08:20:00+03:00'),
      e('MOVEMENT_ENTRY', '2026-12-01T08:45:00+03:00'), e('DISPATCH', '2026-12-01T12:00:00+03:00'),
    ])
    expect(t.map((x) => [x.in?.toISOString() ?? null, x.open])).toEqual([
      ['2026-12-01T05:45:00.000Z', false], [null, true],
    ])
  })
  it('leaves a trip with no sign-in before the next sign-out without one', () => {
    const t = gateTrips([e('DISPATCH', '2026-12-01T08:00:00+03:00'), e('DISPATCH', '2026-12-02T08:00:00+03:00'), e('MOVEMENT_ENTRY', '2026-12-02T18:00:00+03:00')])
    expect(t.map((x) => [x.in?.toISOString() ?? null, x.open])).toEqual([[null, false], ['2026-12-02T15:00:00.000Z', false]])
  })
})

describe('holderAt', () => {
  it('names who held the unit at the sign-out', () => {
    const spans = [
      span({ name: 'Amina', assignedAt: at('2026-12-01T05:00:00+03:00'), unassignedAt: at('2026-12-02T05:00:00+03:00') }),
      span({ name: 'Brian', assignedAt: at('2026-12-02T05:00:00+03:00') }),
    ]
    expect(holderAt(spans, at('2026-12-01T12:00:00+03:00'))).toBe('Amina')
    expect(holderAt(spans, at('2026-12-03T12:00:00+03:00'))).toBe('Brian')
    expect(holderAt(spans, at('2026-11-30T12:00:00+03:00'))).toBeNull()
  })

  it('names nobody after the sign-in, though the run is still open', () => {
    const spans = [span({ name: 'Amina', notes: 'controltech:dispatch:1', returnedAt: at('2026-12-01T20:00:00+03:00') })]
    expect(holderAt(spans, at('2026-12-01T12:00:00+03:00'))).toBe('Amina')
    expect(holderAt(spans, at('2026-12-02T08:00:00+03:00'))).toBeNull()
  })
})

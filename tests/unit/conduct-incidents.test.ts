/**
 * The Driver conduct report's incidents, counted on the server
 * (reports/conduct-incidents) for the Conduct dashboard. Each case is one the
 * report decides in the browser (new-ui lib/fleetReports behaviourRows): when
 * the two count differently, the dashboard and the report disagree, which is
 * what the operator asked to end (15 Dec 2026).
 */
import { describe, it, expect } from 'vitest'
import {
  unitsOf, unitFinder, countIncidents, tallyRows, plateIn, keyOf, fleetDayKey, SAME_INCIDENT_MS,
  type HarshEvent, type CameraAlarm, type LoggedEntry,
} from '../../src/modules/reports/conduct-incidents.js'

const H = 3_600_000
const DAY = 24 * H
const MIN = 60_000
/** Midnight in Nairobi at the start of 10 Dec 2026. */
const T0 = Date.parse('2026-12-10T00:00:00+03:00')
const week = [{ from: T0 - 3 * DAY, to: T0 + 4 * DAY }]
const reach = T0 - 10 * DAY

const v = (id: string, plate: string | null, name = `SUKARI - ${plate ?? id}`) => ({ id, name, registrationPlate: plate })
const none = { harsh: [] as HarshEvent[], alarms: [] as CameraAlarm[], logged: [] as LoggedEntry[], corners: null }
const harsh = (id: string, vehicleId: string, at: number, alertType = 'HARSH_ACCELERATION', plate = 'KDX 131Y'): HarshEvent =>
  ({ id, vehicleId, plate, at, alertType })
const alarm = (id: string, vehicleId: string, at: number, code: number): CameraAlarm =>
  ({ id, vehicleId, plate: 'KDX 131Y', at, code })
const entry = (id: string, vehicleId: string, at: number, kind: string): LoggedEntry =>
  ({ id, vehicleId, plate: null, at, kind })

describe('plates and units', () => {
  it('reads a plate as the report does', () => {
    expect(plateIn(null, 'SUKARI - KDX 131Y')).toBe('KDX 131Y')
    expect(plateIn('KDX131Y')).toBe('KDX 131Y')
    expect(plateIn('KTCC 100G')).toBe('KTCC 100G')
    expect(plateIn('GENSET 4', undefined)).toBeNull()
    expect(keyOf('kcs 082m')).toBe('KCS082M')
  })

  it('makes one unit of the vehicles under one plate, however it is written', () => {
    const units = unitsOf([v('a', 'KDX 131Y'), v('b', 'KDX131Y'), v('c', null, 'Tracker KDX 131Y'), v('d', 'KTCC 100G')])
    expect(units.map((u) => [u.key, u.vehicles.map((x) => x.id)])).toEqual([
      ['KDX131Y', ['a', 'b', 'c']],
      ['KTCC100G', ['d']],
    ])
  })

  it('keys a vehicle with no plate by its id', () => {
    const [u] = unitsOf([v('veh_9', '', 'GENSET 4')])
    expect(u!.key).toBe('VEH9')
  })

  it("finds an event's unit by vehicle id, then by the plate as written, then by its key", () => {
    const find = unitFinder(unitsOf([v('a', 'KDX 131Y'), v('b', 'KDX 131Y')]))
    expect(find({ vehicleId: 'a' })?.v.id).toBe('a')
    expect(find({ vehicleId: 'gone', plate: 'KDX 131Y' })?.v.id).toBe('b')
    expect(find({ plate: 'kdx-131y' })?.v.id).toBe('a')
    expect(find({ plate: 'KAA 001A' })).toBeNull()
  })
})

describe('counting incidents', () => {
  it('counts harsh acceleration and braking once each, in the period only', () => {
    const units = unitsOf([v('a', 'KDX 131Y')])
    const rows = countIncidents(units, {
      ...none,
      harsh: [
        harsh('n1', 'a', T0 + H),
        harsh('n1', 'a', T0 + H),                              // the same notification, read twice
        harsh('n2', 'a', T0 + 2 * H, 'HARSH_BRAKING'),
        harsh('n3', 'a', T0 - 5 * DAY, 'HARSH_BRAKING'),       // before the period
        harsh('n4', 'a', T0 + 3 * H, 'OVERSPEED'),             // the Overspeeding report's, not conduct's
      ],
    }, week, reach)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ accel: 1, brake: 1, corner: 0, total: 2 })
  })

  it("takes each kind from the busiest of a truck's units, never adds them", () => {
    // One truck, a tracker and a dashcam unit, both reporting the same braking
    const units = unitsOf([v('trk', 'KDX 131Y'), v('cam', 'KDX 131Y')])
    const rows = countIncidents(units, {
      ...none,
      harsh: [
        harsh('t1', 'trk', T0 + 1 * H, 'HARSH_BRAKING'),
        harsh('t2', 'trk', T0 + 2 * H, 'HARSH_BRAKING'),
        harsh('t3', 'trk', T0 - 1 * H, 'HARSH_BRAKING'),
        harsh('c1', 'cam', T0 + 1 * H, 'HARSH_BRAKING'),
        harsh('c2', 'cam', T0 + 2 * H, 'HARSH_BRAKING'),
        harsh('c3', 'cam', T0 + 5 * H),
      ],
    }, week, reach)
    expect(rows[0]).toMatchObject({ brake: 3, accel: 1, total: 4 })
    // The days come from the unit each count was taken from
    expect(Object.fromEntries(rows[0]!.days)).toEqual({ '2026-12-09': 1, '2026-12-10': 3 })
  })

  it("counts the dashcam's alarms by their code, and only from its reach", () => {
    const units = unitsOf([v('a', 'KDX 131Y')])
    const long = [{ from: T0 - 12 * DAY, to: T0 + DAY }]
    const rows = countIncidents(units, {
      ...none,
      alarms: [
        alarm('p1', 'a', T0 + 1 * H, 116), alarm('p2', 'a', T0 + 2 * H, 264),
        alarm('s1', 'a', T0 + 3 * H, 125), alarm('s2', 'a', T0 + 4 * H, 51),
        alarm('c1', 'a', T0 + 5 * H, 123), alarm('c2', 'a', T0 + 6 * H, 3),
        alarm('u1', 'a', T0 + 7 * H, 0),                       // no type from VSS: not counted
        alarm('x1', 'a', T0 + 8 * H, 1),                       // a code no kind reads
        alarm('old', 'a', T0 - 11 * DAY, 116),                 // before the dashcam's reach
      ],
    }, long, reach)
    expect(rows[0]).toMatchObject({ phone: 2, seatbelt: 2, covered: 2, total: 6 })
  })

  it("counts an operator's entry once: one near a camera alarm of its kind is that alarm", () => {
    const units = unitsOf([v('a', 'KDX 131Y')])
    const at = T0 + H
    const rows = countIncidents(units, {
      ...none,
      alarms: [alarm('s1', 'a', at, 125)],
      logged: [
        entry('e1', 'a', at + SAME_INCIDENT_MS - MIN, 'seatbelt'),   // the alarm, again
        entry('e2', 'a', at + SAME_INCIDENT_MS + MIN, 'seatbelt'),   // another one
        entry('e3', 'a', at + MIN, 'phone'),                        // another kind
        entry('e4', 'a', at + 2 * H, 'other'),                      // listed, not a kind
      ],
    }, week, reach)
    expect(rows[0]).toMatchObject({ seatbelt: 2, phone: 1, logged: 2, total: 3 })
  })

  it('keeps a row for a truck with only an operator entry, as the report lists it', () => {
    const units = unitsOf([v('a', 'KDX 131Y'), v('b', 'KDX 132Y')])
    const rows = countIncidents(units, { ...none, logged: [entry('e1', 'b', T0 + H, 'other')] }, week, reach)
    expect(rows.map((r) => [r.unit.key, r.total])).toEqual([['KDX132Y', 0]])
    expect(tallyRows(rows)).toMatchObject({ total: 0, vehicles: 1, logged: 0 })
  })

  it('counts harsh cornering only where it was read', () => {
    const units = unitsOf([v('a', 'KDX 131Y')])
    const turn = { vehicleId: 'a', plate: 'KDX 131Y', at: T0 + H }
    expect(countIncidents(units, { ...none, corners: null }, week, reach)).toEqual([])
    expect(countIncidents(units, { ...none, corners: [turn] }, week, reach)[0]).toMatchObject({ corner: 1, total: 1 })
  })

  it('places each incident on its Nairobi day', () => {
    expect(fleetDayKey(T0)).toBe('2026-12-10')
    expect(fleetDayKey(T0 - 1)).toBe('2026-12-09')
  })
})

describe('the totals', () => {
  it('gives each kind with the vehicles behind it, and the vehicles in the period', () => {
    const units = unitsOf([v('a', 'KDX 131Y'), v('b', 'KDX 132Y'), v('c', 'KDX 133Y')])
    const rows = countIncidents(units, {
      ...none,
      harsh: [harsh('1', 'a', T0 + H), harsh('2', 'a', T0 + 2 * H), harsh('3', 'b', T0 + H, 'HARSH_BRAKING')],
      logged: [entry('e1', 'c', T0 + H, 'phone')],
    }, week, reach)
    const t = tallyRows(rows)
    expect(t.total).toBe(4)
    expect(t.vehicles).toBe(3)
    expect(t.logged).toBe(1)
    expect(t.byKind.map((k) => [k.type, k.count, k.vehicles])).toEqual([
      ['Harsh acceleration', 2, 1],
      ['Harsh braking', 1, 1],
      ['Harsh cornering', 0, 0],
      ['No seatbelt', 0, 0],
      ['On phone', 1, 1],
      ['Camera covered', 0, 0],
    ])
  })
})

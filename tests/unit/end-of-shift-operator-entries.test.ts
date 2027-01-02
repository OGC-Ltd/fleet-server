/**
 * The end-of-shift report counts what operators logged by hand, as the Driver
 * conduct report does (operator, 2 Jan 2027: KCN 911F, on phone, 31 Dec 21:50,
 * was in Driver conduct's 90 and missing from End of shift's 89).
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { loggedOf } from '../../src/modules/reports/end-of-shift.data.js'
import { buildEndOfShift, type ShiftInput, type ShiftUnit } from '../../src/modules/reports/end-of-shift.js'
import { endOfShiftDoc } from '../../src/modules/reports/end-of-shift.pdf.js'

const MIN = 60_000
const from = Date.parse('2026-12-31T00:00:00+03:00')
const to = from + 24 * 60 * MIN
const at = Date.parse('2026-12-31T21:50:00+03:00')
const unit = (vehicleId: string, plate: string): ShiftUnit =>
  ({ vehicleId, plate, driver: null, zones: null, dispatch: null, lat: null, lng: null, seenAt: at })
const units = [unit('v1', 'KCN 911F'), unit('v2', 'KCN 908F')]
const entry = (o: object = {}) => ({ kind: 'phone', at, vehicleId: 'v1', plate: 'KCN 911F', ...o })
const alarm = (t: number, o: object = {}) => ({ code: 116, occurredAt: t, vehicleId: 'v1', plate: 'KCN 911F', ...o })
const build = (o: Partial<ShiftInput>) => buildEndOfShift({ from, to, units, alarms: [], ...o })
const phone = (r: ReturnType<typeof build>) => r.breaches.find((b) => b.key === 'phone')!

describe('incidents logged by operators on the end-of-shift report', () => {
  it('count with the dashcam alarms, in the kind, its units and the total', () => {
    const r = build({ alarms: [alarm(at, { vehicleId: 'v2', plate: 'KCN 908F' })], logged: [entry()] })
    expect(phone(r)).toMatchObject({ total: 2, units: 2 })
    expect(phone(r).top.map((t) => [t.plate, t.times])).toEqual([['KCN 908F', 1], ['KCN 911F', 1]])
    expect(r.breachTotal).toBe(2)
  })

  it('are one incident with an alarm of the kind within 5 minutes on the vehicle, and only then', () => {
    expect(phone(build({ alarms: [alarm(at - 5 * MIN)], logged: [entry()] })).total).toBe(1)
    expect(phone(build({ alarms: [alarm(at - 5 * MIN - 1)], logged: [entry()] })).total).toBe(2)
    expect(build({ alarms: [alarm(at, { code: 125 })], logged: [entry()] }).breachTotal).toBe(2)
    expect(phone(build({ alarms: [alarm(at, { vehicleId: 'v2', plate: 'KCN 908F' })], logged: [entry()] })).total).toBe(2)
  })

  it('match an alarm on the vehicle\'s other tracker', () => {
    const two = [...units, unit('v1b', 'KCN 911F')]
    expect(phone(build({ units: two, alarms: [alarm(at, { vehicleId: 'v1b' })], logged: [entry()] })).total).toBe(1)
  })

  it('are found by plate where the entry has no vehicle id', () => {
    expect(phone(build({ logged: [entry({ vehicleId: null, plate: 'kcn911f' })] })).top[0]).toMatchObject({ plate: 'KCN 911F', times: 1 })
  })

  it('leave out "Other", a vehicle outside the report, and a moment outside the period', () => {
    const r = build({ logged: [
      entry({ kind: 'other' }), entry({ vehicleId: 'x', plate: 'KBY 012A' }), entry({ at: from - 1 }), entry({ at: to }),
    ] })
    expect(r.breachTotal).toBe(0)
    expect(phone(build({ logged: [entry({ at: from })] })).total).toBe(1)
  })

  it('show in a fleet without dashcams, where the kinds nobody logged still say so', () => {
    const doc = JSON.stringify(endOfShiftDoc(build({ alarms: null, logged: [entry()] }), { orgName: 'X', reportNo: 'R', generatedAt: to }))
    expect(doc).toContain('KCN 911F')
    expect(doc).toContain('No dashcams in this fleet.')
  })

  it('are read for the organisation and the period only', async () => {
    prismaMock.operatorIncident.findMany.mockResolvedValueOnce([])
    await loggedOf('org1', from, to)
    expect(prismaMock.operatorIncident.findMany.mock.calls[0]![0]!.where).toEqual({
      organisationId: 'org1', at: { gte: new Date(from), lt: new Date(to) }, kind: { in: ['phone', 'seatbelt', 'covered'] },
    })
  })
})

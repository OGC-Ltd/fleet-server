/**
 * The end-of-shift report leaves out dashcam alarms marked "False alarm", as
 * the Driver conduct report does (operator, 2 Jan 2027).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/modules/dashcam/dashcam.service.js', () => ({ pairedCameraCount: vi.fn(), getAlarms: vi.fn() }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { getAlarms, pairedCameraCount } from '../../src/modules/dashcam/dashcam.service.js'
import { alarmsOf } from '../../src/modules/reports/end-of-shift.data.js'
import { buildEndOfShift } from '../../src/modules/reports/end-of-shift.js'

const from = Date.parse('2026-12-31T21:00:00Z')
const to = from + 24 * 3_600_000
const alarm = (id: string, code: number) => ({ id, code, label: '', occurredAt: new Date(from + 3_600_000).toISOString(), vehicleId: 'v1', plate: 'KCK 456G' })

beforeEach(() => {
  vi.mocked(pairedCameraCount).mockResolvedValue(1)
  vi.mocked(getAlarms).mockResolvedValue({ incidents: [alarm('a1', 116), alarm('a2', 125), alarm('a3', 123)], cameras: 1, from: '', to: '' } as never)
})

const report = async () => buildEndOfShift({ from, to, units: [], alarms: await alarmsOf('org1', null, from) })
const totals = (r: Awaited<ReturnType<typeof report>>) => Object.fromEntries(r.breaches.map((b) => [b.key, b.total]))

describe('policy breaches on the end-of-shift report', () => {
  it('leave out the alarms marked false; genuine, coached and unreviewed ones count', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ alarm_id: 'a1', verdict: 'false_alarm' }, { alarm_id: 'a2', verdict: 'coached' }] as never)
    const r = await report()
    expect(totals(r)).toMatchObject({ phone: 0, seatbelt: 1, covered: 1 })
    expect(r.breachTotal).toBe(2)
  })

  it('count every alarm when the marks cannot be read, rather than losing the dashcams', async () => {
    prismaMock.$queryRaw.mockRejectedValueOnce(new Error('down'))
    expect((await report()).breachTotal).toBe(3)
  })
})

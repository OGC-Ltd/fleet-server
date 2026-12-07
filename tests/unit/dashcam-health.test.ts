/**
 * Dashcam Health Report — which fitted units are silent or offline.
 *
 * The endpoint is mounted under /organisations/:orgId, so the report must
 * cover that organisation and no other: it is read by ordinary users with
 * telemetry:read, and every row names a plate.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')

const vss = vi.hoisted(() => ({ devices: [] as unknown[] }))
vi.mock('../../src/providers/vss/index.js', async (orig) => {
  const real = await orig<typeof import('../../src/providers/vss/index.js')>()
  return { ...real, listDevices: async () => vss.devices }
})

import { prismaMock } from '../helpers/prisma.mock.js'
const { getDashcamHealthReport, FAULT_DAYS } = await import('../../src/modules/dashcam/dashcam-health.service.js')

const ORG = 'org_sukari'
const NOW = new Date('2026-12-07T12:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000)

const device = (deviceId: string, name: string, accessMode: number) =>
  ({ deviceId, name, plate: '', accessMode, channels: ['INCAB', 'ROAD', 'DMS'] })

const vehicle = (id: string, plate: string, organisationId = ORG, orgName = 'West Kenya Sugar') =>
  ({ id, name: `SUKARI - ${plate}`, registrationPlate: plate, organisationId, organisation: { name: orgName } })

beforeEach(() => {
  vss.devices = [
    device('731', 'SUKARI - KDL 237X', -1),
    device('751', 'SUKARI - KDE 324Q', 1),
    device('796', 'SUKARI - KCX 796S', 1),
  ]
  ;(prismaMock.organisation.findUnique as any).mockResolvedValue({ name: 'West Kenya Sugar', code: 'SUKARI' })
  ;(prismaMock.vehicle.findMany as any).mockResolvedValue([])
  ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue([])
})

describe('getDashcamHealthReport — organisation scoping', () => {
  it('asks only for the requested organisation’s vehicles', async () => {
    await getDashcamHealthReport(ORG, NOW)
    const args = (prismaMock.vehicle.findMany as any).mock.calls[0][0]
    expect(args.where).toMatchObject({ isActive: true, organisationId: ORG })
  })

  it('asks only for the requested organisation’s alarms', async () => {
    await getDashcamHealthReport(ORG, NOW)
    const args = (prismaMock.dashcamAlarm.groupBy as any).mock.calls[0][0]
    expect(args.where).toMatchObject({ organisationId: ORG })
  })

  it('names the organisation it covers', async () => {
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.organisationId).toBe(ORG)
    expect(r.organisationName).toBe('West Kenya Sugar')
    expect(r.organisationCode).toBe('SUKARI')
  })

  it('still reports when the organisation has no code', async () => {
    ;(prismaMock.organisation.findUnique as any).mockResolvedValue({ name: 'Naitiri', code: null })
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.organisationCode).toBeNull()
    expect(r.organisationName).toBe('Naitiri')
  })

  it('counts only this organisation’s fitted units', async () => {
    // The query is filtered, so only this org's rows ever come back.
    ;(prismaMock.vehicle.findMany as any).mockResolvedValue([
      vehicle('v1', 'KDL 237X'), vehicle('v2', 'KDE 324Q'), vehicle('v3', 'KCX 796S'),
    ])
    ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue([
      { vehicleId: 'v2', _max: { occurredAt: daysAgo(0) } },
      { vehicleId: 'v3', _max: { occurredAt: daysAgo(0) } },
    ])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.totalFitted).toBe(3)
    expect(r.rows.map(x => x.organisationId)).toEqual([ORG])   // only KDL 237X is faulty
  })
})

describe('getDashcamHealthReport — what counts as a fault', () => {
  beforeEach(() => {
    ;(prismaMock.vehicle.findMany as any).mockResolvedValue([
      vehicle('v1', 'KDL 237X'),   // device offline
      vehicle('v2', 'KDE 324Q'),   // device online
      vehicle('v3', 'KCX 796S'),   // device online
    ])
  })

  it('flags a unit whose device is offline', async () => {
    ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue([
      { vehicleId: 'v1', _max: { occurredAt: daysAgo(0) } },
      { vehicleId: 'v2', _max: { occurredAt: daysAgo(0) } },
      { vehicleId: 'v3', _max: { occurredAt: daysAgo(0) } },
    ])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows.map(x => [x.plate, x.reason])).toEqual([['KDL 237X', 'OFFLINE']])
  })

  it('flags an online unit that has gone silent past the threshold', async () => {
    ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue([
      { vehicleId: 'v1', _max: { occurredAt: daysAgo(0) } },
      { vehicleId: 'v2', _max: { occurredAt: daysAgo(FAULT_DAYS + 2) } },
      { vehicleId: 'v3', _max: { occurredAt: daysAgo(0) } },
    ])
    const r = await getDashcamHealthReport(ORG, NOW)
    const row = r.rows.find(x => x.plate === 'KDE 324Q')
    expect(row?.reason).toBe('NO_ALARMS')
    expect(row?.daysSinceAlarm).toBe(FAULT_DAYS + 2)
  })

  it('flags a unit that is offline and has never sent an alarm', async () => {
    const r = await getDashcamHealthReport(ORG, NOW)   // no alarms at all
    const row = r.rows.find(x => x.plate === 'KDL 237X')
    expect(row?.reason).toBe('NO_ALARMS_AND_OFFLINE')
    expect(row?.lastAlarmAt).toBeNull()
    expect(row?.daysSinceAlarm).toBeNull()
  })

  it('leaves out a unit that is online and alarming', async () => {
    ;(prismaMock.dashcamAlarm.groupBy as any).mockResolvedValue([
      { vehicleId: 'v2', _max: { occurredAt: daysAgo(1) } },
    ])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.rows.map(x => x.plate)).not.toContain('KDE 324Q')
  })

  it('leaves out a vehicle with no VSS device — nothing is fitted to flag', async () => {
    ;(prismaMock.vehicle.findMany as any).mockResolvedValue([vehicle('v9', 'KBZ 000A')])
    const r = await getDashcamHealthReport(ORG, NOW)
    expect(r.totalFitted).toBe(0)
    expect(r.rows).toEqual([])
  })

  it('carries the device id and channel count for each flagged unit', async () => {
    const r = await getDashcamHealthReport(ORG, NOW)
    const row = r.rows.find(x => x.plate === 'KDL 237X')
    expect(row?.deviceId).toBe('731')
    expect(row?.channels).toBe(3)
    expect(row?.accessMode).toBe(-1)
  })
})

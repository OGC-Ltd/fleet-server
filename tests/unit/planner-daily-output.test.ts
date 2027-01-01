/** The Daily Output page's read and save: whose figures a line shows, what a changed time does, and what a save touches. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
const wp = vi.hoisted(() => ({
  factoryFuelShiftsFor: vi.fn(), measureLines: vi.fn(), machineRates: vi.fn(), machineRatesNow: vi.fn(), readEngineSpans: vi.fn(),
  eatToday: (t: number) => new Date(t + 3 * 3_600_000).toISOString().slice(0, 10),
}))
vi.mock('../../src/modules/planner/work-plans.service.js', () => wp)

import { prismaMock } from '../helpers/prisma.mock.js'
import { dailyOutputFor, hoursBetween, saveDailyOutputFor } from '../../src/modules/planner/daily-output.js'
import { foldName } from '../../src/modules/planner/work-plan-match.js'
import { outputLogFor } from '../../src/modules/planner/output-log.js'
import { saveDailyOutputSchema } from '../../src/modules/planner/planner.schema.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any
const NOW = new Date('2027-01-01T09:00:00Z')
const DAY = '2026-12-30'
const item = (lineId: string, o: object = {}, line: object = {}) => ({
  lineId, day: DAY, machine: 'MTR-19', department: 'Irrigation', shiftNo: 1, ...o,
  line: { activity: 'Hauling', operator: 'A B', shiftStart: '06:00:00', plannedHours: 12, expectedOutput: 4, outputUnit: 'Trips', litresRequested: 72, active: true, ...line },
})
const kept = (lineId: string, o: object = {}) => ({
  lineId, day: DAY, machine: 'MTR-19', vehicleId: 'v19', windowStart: new Date('2026-12-30T03:00:00Z'), hours: 6, km: 57, issuedL: 50,
  shiftFuellings: [{ litres: 30, counted: true }, { litres: 20, counted: false }], shiftStartL: 60, consumedL: 16, endL: 74, ...o,
})
const entry = (o: object = {}) => ({
  id: 'e1', day: DAY, machine: 'MTR-19', department: 'Irrigation', planned: 4, actual: null, unit: 'Trips', lineId: null, outputTyped: false,
  startTime: null, endTime: null, figures: null, measuredAt: null, fileName: null, sheet: null, rowNumber: null, savedByName: 'Ann', savedAt: NOW, ...o,
})
const use = (o: object = {}) => ({ start: '2026-12-30T04:00:00.000Z', end: '2026-12-30T13:00:00.000Z', ahead: false, hours: 4.9, km: 41, issuedL: 0, shiftStartL: 58, consumedL: 14, endL: 44, fuellings: [], lineIds: ['L1'], ...o })

beforeEach(() => {
  vi.clearAllMocks()
  p.organisation.findUnique.mockResolvedValue({ code: 'KASULU' })
  p.factorySuiteWorkPlanItem.findMany.mockResolvedValue([item('L1')])
  p.factorySuiteFuelBefore.findMany.mockResolvedValue([kept('L1')])
  p.outputLogEntry.findMany.mockResolvedValue([])
  p.outputLogEntry.updateMany.mockResolvedValue({ count: 1 })
  p.vehicle.findMany.mockResolvedValue([{ id: 'v19', equipmentReference: 'MTR-19' }])
  wp.machineRates.mockResolvedValue(new Map())
  wp.machineRatesNow.mockResolvedValue(new Map())
  wp.measureLines.mockResolvedValue(new Map([['L1', { vehicleId: 'v19', use: use() }]]))
  wp.factoryFuelShiftsFor.mockResolvedValue({ factory: 'F', machines: [{ machine: 'MTR-19', windows: [use({ hours: 2 })] }] })
})
const read = async (o: { scope?: Set<string>; from?: string; to?: string; spans?: boolean } = {}) => dailyOutputFor('org1', o.from ?? DAY, o.to ?? DAY, o.scope ?? null, o.spans, NOW)

describe('reading a day', () => {
  it('gives each approved line its plan and the kept figures of a past day', async () => {
    const out = await read()
    expect(p.factorySuiteWorkPlanItem.findMany.mock.calls[0][0].where).toMatchObject({ status: 'APPROVED', organisationId: 'org1' })
    expect(out.lines[0]).toMatchObject({
      lineId: 'L1', planned: 4, unit: 'Trips', plannedFuelL: 72, planStart: '06:00', planEnd: '18:00', start: '06:00', end: '18:00', shiftHours: 12, changed: false,
      hours: 6, km: 57, issuedL: 50, addedL: 30, tankL: 60, usedL: 16, leftL: 74, typed: false, actual: null,
    })
    expect(wp.factoryFuelShiftsFor).not.toHaveBeenCalled()
    expect(out.lines[0]).not.toHaveProperty('vehicleId')
  })
  it('measures a day that is not kept yet, and today', async () => {
    p.factorySuiteWorkPlanItem.findMany.mockResolvedValue([item('L1', { day: '2027-01-01' })])
    p.factorySuiteFuelBefore.findMany.mockResolvedValue([kept('L1', { day: '2027-01-01' })])
    const out = await read({ from: '2027-01-01', to: '2027-01-01' })
    expect(wp.factoryFuelShiftsFor).toHaveBeenCalledWith('org1', '2027-01-01', '2027-01-01')
    expect(out.lines[0]!.hours).toBe(2)
  })
  it('gives the units at once without waiting for today’s figures, and says some are still to come', async () => {
    const ready = (day: string) => dailyOutputFor('org1', day, day, null, false, NOW, true)
    expect(await ready(DAY)).toMatchObject({ complete: true, lines: [{ hours: 6 }] })
    p.factorySuiteWorkPlanItem.findMany.mockResolvedValue([item('L1', { day: '2027-01-01' })])
    p.factorySuiteFuelBefore.findMany.mockResolvedValue([])
    p.outputLogEntry.findMany.mockResolvedValue([entry({ lineId: 'L1', day: '2027-01-01', outputTyped: true, actual: 3 })])
    expect(await ready('2027-01-01')).toMatchObject({ complete: false, lines: [{ lineId: 'L1', planned: 4, actual: 3, hours: null }] })
    p.outputLogEntry.findMany.mockResolvedValue([entry({ lineId: 'L1', day: '2027-01-01', startTime: '07:00', endTime: '16:00', figures: { hours: 4.9 }, measuredAt: NOW })])
    expect(await ready('2027-01-01')).toMatchObject({ complete: false, lines: [{ start: '07:00', hours: 4.9 }] })
    expect(wp.factoryFuelShiftsFor).not.toHaveBeenCalled()
    expect(wp.measureLines).not.toHaveBeenCalled()
    expect((await read()).complete).toBe(true)
  })
  it('still lists the units when the trackers cannot be read', async () => {
    p.factorySuiteFuelBefore.findMany.mockResolvedValue([])
    wp.factoryFuelShiftsFor.mockRejectedValue(new Error('down'))
    expect((await read()).lines[0]).toMatchObject({ lineId: 'L1', planned: 4, hours: null, usedL: null })
  })
  it('shows nothing measured for a unit outside the person’s vehicles', async () => {
    expect((await read({ scope: new Set(['other']) })).lines[0]).toMatchObject({ hours: null, km: null, usedL: null, tankL: null })
    expect((await read({ scope: new Set(['v19']) })).lines[0]).toMatchObject({ hours: 6 })
  })
  it('keeps a typed figure apart from the uploaded ones, and leaves out a line taken off the plan', async () => {
    p.factorySuiteWorkPlanItem.findMany.mockResolvedValue([item('L1'), item('L2', { shiftNo: 2 }), item('L3', { machine: 'EX-01' }), item('L4', { machine: 'EX-02' }, { active: false })])
    p.outputLogEntry.findMany.mockResolvedValue([entry({ id: 'u', actual: 3, rowNumber: 9 }), entry({ id: 't', lineId: 'L2', outputTyped: true, actual: 0 })])
    const out = await read()
    expect(out.lines.map(l => [l.lineId, l.typed, l.actual])).toEqual([['L1', false, null], ['L2', true, 0], ['L3', false, null]])
    expect(out.uploaded).toEqual([{ day: DAY, machine: 'MTR-19', department: 'Irrigation', planned: 4, actual: 3, unit: 'Trips', sheet: null, row: 9 }])
  })
  it('is empty for an organisation without a factory', async () => {
    p.organisation.findUnique.mockResolvedValue({ code: 'KABRAS' })
    expect((await read()).lines).toEqual([])
  })
})

describe('a changed working time', () => {
  const changed = (o: object = {}) => entry({ lineId: 'L1', startTime: '07:00', endTime: '16:00', ...o })
  it('has its own figures, measured over that time and stored', async () => {
    p.outputLogEntry.findMany.mockResolvedValue([changed()])
    const out = await read()
    expect(wp.measureLines.mock.calls[0]![2]).toEqual(new Map([['L1', { start: '07:00', hours: 9 }]]))
    expect(out.lines[0]).toMatchObject({ changed: true, start: '07:00', end: '16:00', planStart: '06:00', planEnd: '18:00', shiftHours: 9, hours: 4.9, km: 41, usedL: 14 })
    expect(p.outputLogEntry.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'e1', startTime: '07:00', endTime: '16:00' }, data: { measuredAt: NOW } })
  })
  it('is not measured again once final, and is while the shift may still change', async () => {
    const figures = { hours: 4.9, km: 41, vehicleId: 'v19' }
    p.outputLogEntry.findMany.mockResolvedValue([changed({ figures, measuredAt: new Date('2026-12-30T17:00:00Z') })])
    expect((await read()).lines[0]!.hours).toBe(4.9)
    expect(wp.measureLines).not.toHaveBeenCalled()
    p.outputLogEntry.findMany.mockResolvedValue([changed({ figures, measuredAt: new Date('2026-12-30T12:00:00Z') })])
    await read()
    expect(wp.measureLines).toHaveBeenCalledTimes(1)
  })
  it('runs past midnight when it ends before it starts', () => {
    expect([hoursBetween('18:00', '06:00'), hoursBetween('07:00', '16:30'), hoursBetween('00:00', '00:00')]).toEqual([12, 9.5, 24])
  })
})

describe('the report’s read', () => {
  it('takes only the units filled in, with the burn rate and the engine’s first and last minute', async () => {
    p.factorySuiteWorkPlanItem.findMany.mockResolvedValue([item('L1'), item('L3', { machine: 'EX-01' })])
    p.outputLogEntry.findMany.mockResolvedValue([entry({ actual: 3, machine: 'MTR 19' })])
    wp.machineRates.mockResolvedValue(new Map([[foldName('MTR-19'), { basis: 'HOUR', rate: 6 }]]))
    wp.readEngineSpans.mockResolvedValue(new Map([['L1', { from: new Date('2026-12-30T04:45:00Z'), to: new Date('2026-12-30T14:45:00Z') }]]))
    const out = await read({ spans: true })
    expect(out.lines).toHaveLength(1)
    expect(out.lines[0]).toMatchObject({ lineId: 'L1', rate: 6, basis: 'HOUR', engineFrom: '2026-12-30T04:45:00.000Z', engineTo: '2026-12-30T14:45:00.000Z' })
    expect(out.planned).toEqual([
      { machine: 'MTR19', at: '2026-12-30T06:00', department: 'Irrigation', probe: true, rate: 6 }, { machine: 'EX1', at: '2026-12-30T06:00', department: 'Irrigation', probe: false, rate: null },
    ])
  })
})

describe('the fuel probe and the burn rate', () => {
  // the first read of the table is the lines' own figures, the other the days whose tank was read
  const tankRead = (rows: Array<{ machine: string; day: string }>) => p.factorySuiteFuelBefore.findMany.mockImplementation(async (q: { distinct?: unknown }) => (q.distinct ? rows : []))
  beforeEach(() => { p.vehicle.findMany.mockResolvedValue([]); wp.factoryFuelShiftsFor.mockResolvedValue({ factory: 'F', machines: [] }) })
  const probe = async () => (await read()).lines[0]!.probe
  it('has one when the register says so, or the tank was read in the 14 days before', async () => {
    tankRead([])
    expect(await probe()).toBe(false)
    tankRead([{ machine: 'MTR-19', day: '2026-12-16' }])
    expect(await probe()).toBe(true)
    tankRead([{ machine: 'MTR-19', day: '2026-12-15' }, { machine: 'MTR-20', day: DAY }])
    expect(await probe()).toBe(false)
    p.vehicle.findMany.mockImplementation(async (q: { where: { fuelSensorFitted?: boolean } }) => (q.where.fuelSensorFitted ? [{ equipmentReference: 'MTR-19' }] : []))
    expect(await probe()).toBe(true)
  })
  it('has one when its tank was read on the day itself', async () => {
    tankRead([])
    wp.factoryFuelShiftsFor.mockResolvedValue({ factory: 'F', machines: [{ machine: 'MTR-19', windows: [use()] }] })
    expect(await probe()).toBe(true)
  })
  it('tells no burn rate from a register that could not be read', async () => {
    wp.machineRates.mockResolvedValue(new Map([[foldName('MTR-19'), { basis: 'HOUR', rate: 6 }]]))
    expect((await read()).lines[0]).toMatchObject({ rate: 6, basis: 'HOUR' })
    wp.machineRates.mockResolvedValue(new Map())
    expect((await read()).lines[0]).toMatchObject({ rate: null })
    wp.machineRates.mockRejectedValue(new Error('down'))
    const out = await read()
    expect(out.lines[0]).not.toHaveProperty('rate')
    expect(out.complete).toBe(false)
    wp.machineRatesNow.mockResolvedValue(null)
    expect((await dailyOutputFor('org1', DAY, DAY, null, false, NOW, true)).complete).toBe(false)
  })
})

describe('saving a line', () => {
  beforeEach(() => {
    p.factorySuiteWorkPlanItem.findFirst.mockResolvedValue(item('L1'))
    p.outputLogEntry.upsert.mockImplementation(async ({ update }: { update: object }) => entry({ lineId: 'L1', ...update }))
  })
  const save = (body: object) => saveDailyOutputFor('org1', 'L1', { id: 'u1', name: 'Ann' }, body, null, NOW)
  const sent = () => p.outputLogEntry.upsert.mock.calls[0][0]
  it('saves the output alone, leaving a changed time as it is', async () => {
    const out = await save({ actual: 0 })
    expect(sent().where).toEqual({ organisationId_lineId: { organisationId: 'org1', lineId: 'L1' } })
    expect(sent().update).toMatchObject({ actual: 0, outputTyped: true, planned: 4, unit: 'Trips', savedById: 'u1', savedByName: 'Ann' })
    expect(sent().update).not.toHaveProperty('startTime')
    expect(out).toMatchObject({ typed: true, actual: 0, savedBy: 'Ann' })
  })
  it('does not wait for today’s figures to save an output, and leaves them out of the answer', async () => {
    p.factorySuiteWorkPlanItem.findFirst.mockResolvedValue(item('L1', { day: '2027-01-01' }))
    p.factorySuiteFuelBefore.findMany.mockResolvedValue([])
    p.outputLogEntry.upsert.mockResolvedValue(entry({ lineId: 'L1', day: '2027-01-01', outputTyped: true, actual: 3 }))
    const line = await save({ actual: 3 })
    expect(line).toMatchObject({ lineId: 'L1', actual: 3 })
    expect(line).not.toHaveProperty('hours')
    expect(line).not.toHaveProperty('usedL')
    expect(wp.factoryFuelShiftsFor).not.toHaveBeenCalled()
  })
  it('saves a time alone, leaving the output as it is, and answers with the new figures', async () => {
    const out = await save({ start: '07:00', end: '16:00' })
    expect(sent().update).toMatchObject({ startTime: '07:00', endTime: '16:00', measuredAt: null })
    expect(sent().update).not.toHaveProperty('outputTyped')
    expect(out).toMatchObject({ changed: true, hours: 4.9, km: 41 })
  })
  it('goes back to the plan’s time when reset or typed back in', async () => {
    await save({ start: null, end: null })
    expect(sent().update).toMatchObject({ startTime: null, endTime: null })
    p.outputLogEntry.upsert.mockClear()
    expect(await save({ start: '06:00', end: '18:00' })).toMatchObject({ changed: false, hours: 6 })
    expect(sent().update).toMatchObject({ startTime: null, endTime: null })
  })
  it('is only for a line on an approved plan', async () => {
    p.factorySuiteWorkPlanItem.findFirst.mockResolvedValue(null)
    await expect(save({ actual: 1 })).rejects.toMatchObject({ statusCode: 404 })
    expect(p.outputLogEntry.upsert).not.toHaveBeenCalled()
  })
  it('takes whole bodies only', () => {
    const ok = (b: unknown) => saveDailyOutputSchema.safeParse(b).success
    expect([{ actual: 0 }, { actual: null }, { start: '07:00', end: '16:00' }, { start: null, end: null }, { start: '06:00', end: '06:00' }, { actual: 2, start: '22:00', end: '06:00' }].every(ok)).toBe(true)
    expect([{}, { actual: -1 }, { start: '07:00' }, { start: '07:00', end: null }, { start: '7:00', end: '16:00' }, { start: '24:00', end: '16:00' }, { actual: 1, day: 'x' }].some(ok)).toBe(false)
  })
})

describe('the monthly report’s read', () => {
  it('names a typed figure’s plan line, lists the cleared ones, and skips a row that only changes the time', async () => {
    p.user.findUnique.mockResolvedValue({ groups: [] })
    p.outputLogEntry.findMany.mockResolvedValue([
      entry({ lineId: 'L1', outputTyped: true, actual: 4 }), entry({ id: 'e2', lineId: 'L2', outputTyped: true }), entry({ id: 'e3', lineId: 'L3', startTime: '07:00', endTime: '16:00' }),
    ])
    const out = await outputLogFor('org1', DAY, DAY, 'u1')
    expect(out.entries).toHaveLength(1)
    expect(out.entries[0]).toMatchObject({ lineId: 'L1', actual: 4 })
    expect(out.cleared).toEqual(['L2'])
    expect(out.lastSaved).toMatchObject({ fileName: 'Daily Output page' })
  })
})

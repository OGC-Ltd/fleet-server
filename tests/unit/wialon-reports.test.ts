import { describe, it, expect, vi } from 'vitest'
import {
  cellText, cellNumber, cellDate, columnIndex, mapFillings, mapThefts,
  distinctFillings, distinctThefts, fetchUnitFuelEvents,
  type ReportTable, type ReportRow, type FuelFillingEvent, type FuelTheftEvent,
} from '../../src/providers/wialon/wialon.reports.js'

/**
 * Headers and rows below are VERBATIM from the live account (2026-08-02),
 * captured off resource 30394506 for unit 30287348. They are the contract this
 * mapping is written against — the two templates spell their columns
 * differently and their table order shifts per unit, which is exactly what
 * these tests pin down.
 */

const FILLINGS_HEADER = [
  'Time', 'Initial fuel level', 'Filled', 'Final fuel level', 'Location', 'Mileage',
  'Custom: Distance covered', 'Custom: Fuel Consumed', 'Custom: Average Consumption',
  'Custom: Drained', 'Sensor name',
]

/** "Advanced Fuel Analysis" — carries an initial speed. */
const THEFTS_HEADER_ADVANCED = [
  'Start Time', 'Start location', 'Time', 'End location',
  'Initial fuel level', 'Initial speed', 'Stolen', 'Final fuel level', 'Mileage',
]

/** The standalone "Fuel Theft Message" template — different names, no speed,
 *  and no initial level at all. */
const THEFTS_HEADER_STANDALONE = [
  'Beginning', 'Initial location', 'Time', 'Final location',
  'Drained', 'Final fuel level', 'Sensor name', 'Count', 'Mileage',
]

const time = (unix: number, text: string) => ({ t: text, v: unix, y: -4.0317, x: 30.5464 })
const place = (text: string) => ({ t: text, y: -4.0317, x: 30.5464 })

describe('cell readers', () => {
  it('pulls the number out of a measurement cell', () => {
    expect(cellNumber('80.83 l')).toBe(80.83)
    expect(cellNumber('720.00 l')).toBe(720)
    expect(cellNumber('0.01 km')).toBe(0.01)
    expect(cellNumber('1')).toBe(1)
  })

  it('treats Wialon\'s blanks as "not measured", never as zero', () => {
    // All three appear in live filling rows for the custom columns.
    for (const blank of ['', ' ', '-----']) expect(cellNumber(blank)).toBeNull()
    expect(cellNumber(null)).toBeNull()
  })

  it('reads the unix stamp off a time cell, not the display text', () => {
    // 1785334716 is 29.07.2026 in the account's own locale — the display text
    // is dd.mm.yyyy and would parse as a different date if it were trusted.
    expect(cellDate(time(1785334716, '29.07.2026 14:18:36'))?.getTime()).toBe(1785334716_000)
    expect(cellDate('29.07.2026 14:18:36')).toBeNull()
  })

  it('reads display text from either cell form', () => {
    expect(cellText(place('Nyalulanga, Tanzania'))).toBe('Nyalulanga, Tanzania')
    expect(cellText('80.83 l')).toBe('80.83 l')
    expect(cellText(' ')).toBeNull()
  })
})

describe('columnIndex — columns are found by label, not position', () => {
  it('matches the first pattern that hits', () => {
    expect(columnIndex(FILLINGS_HEADER, [/^filled$/i])).toBe(2)
    expect(columnIndex(THEFTS_HEADER_ADVANCED, [/^drained$/i, /^stolen$/i])).toBe(6)
    expect(columnIndex(THEFTS_HEADER_STANDALONE, [/^drained$/i, /^stolen$/i])).toBe(4)
  })

  it('returns -1 for a column the template does not carry', () => {
    expect(columnIndex(THEFTS_HEADER_STANDALONE, [/^initial speed$/i])).toBe(-1)
    expect(columnIndex(undefined, [/anything/])).toBe(-1)
  })

  it('does not confuse "Custom: Drained" in the fillings table for the volume filled', () => {
    // Both columns exist in that header; the filled volume must win.
    expect(columnIndex(FILLINGS_HEADER, [/^filled$/i, /filled/i])).toBe(2)
  })
})

describe('mapFillings', () => {
  const table: ReportTable = { name: 'unit_fillings', header: FILLINGS_HEADER, rows: 2 }

  const rows: ReportRow[] = [
    { c: [
      time(1785334716, '29.07.2026 14:18:36'),
      '40.00 l', '720.00 l', '760.00 l',
      place('Nyalulanga, Tanzania, Busunzu Ward'),
      '0.01 km', ' ', '', '', '', '2.Main Tank Fuel Level (760 L)',
    ] },
    { c: [
      time(1785399174, '30.07.2026 08:12:54'),
      '672.00 l', '31.28 l', '703.28 l',
      place('Nyalulanga, Tanzania'),
      '0.01 km', ' ', '', '', '', '2.Main Tank Fuel Level (760 L)',
    ] },
  ]

  it('maps litres to millilitres and the stamp to a Date', () => {
    const [first, second] = mapFillings(table, rows)

    expect(first!.filledMl).toBe(720_000)
    expect(first!.initialFuelLevelMl).toBe(40_000)
    expect(first!.finalFuelLevelMl).toBe(760_000)
    expect(first!.filledAt.getTime()).toBe(1785334716_000)
    expect(first!.location).toBe('Nyalulanga, Tanzania, Busunzu Ward')
    expect(first!.mileageAtFillKm).toBe(0.01)

    // Fractional litres must survive the conversion.
    expect(second!.filledMl).toBe(31_280)
  })

  it('keeps the provider\'s arithmetic intact (initial + filled = final)', () => {
    for (const f of mapFillings(table, rows)) {
      expect(f.initialFuelLevelMl! + f.filledMl).toBe(f.finalFuelLevelMl)
    }
  })

  it('drops rows with no timestamp or no volume rather than defaulting them', () => {
    const junk: ReportRow[] = [
      { c: ['29.07.2026', '40.00 l', '720.00 l', '760.00 l', place('x'), '0.01 km'] },  // no unix stamp
      { c: [time(1785334716, 'x'), '40.00 l', '', '760.00 l', place('x'), '0.01 km'] },  // no volume
      { c: [time(1785334716, 'x'), '40.00 l', '0.00 l', '40.00 l', place('x'), '0 km'] }, // zero fill
    ]
    expect(mapFillings(table, junk)).toHaveLength(0)
  })
})

describe('mapThefts', () => {
  it('reads the Advanced Fuel Analysis spelling, including initial speed', () => {
    const table: ReportTable = { name: 'unit_thefts', header: THEFTS_HEADER_ADVANCED, rows: 1 }
    const rows: ReportRow[] = [{ c: [
      time(1785343991, '29.07.2026 16:53:11'),
      place('Nyalulanga, Tanzania'),
      time(1785345010, '29.07.2026 17:10:10'),
      place('Nyalulanga, Tanzania'),
      '759.92 l', '0.00 km/h', '80.83 l', '679.09 l', '0.01 km',
    ] }]

    const [t] = mapThefts(table, rows)
    expect(t!.stolenMl).toBe(80_830)
    expect(t!.initialFuelLevelMl).toBe(759_920)
    expect(t!.finalFuelLevelMl).toBe(679_090)
    expect(t!.initialSpeedKmh).toBe(0)
    expect(t!.beganAt.getTime()).toBe(1785343991_000)
    expect(t!.detectedAt.getTime()).toBe(1785345010_000)
  })

  it('reads the standalone template, reconstructing the level it omits', () => {
    const table: ReportTable = { name: 'unit_thefts', header: THEFTS_HEADER_STANDALONE, rows: 1 }
    const rows: ReportRow[] = [{ c: [
      time(1785343991, '29.07.2026 16:53:11'),
      place('Nyalulanga, Tanzania'),
      time(1785345010, '29.07.2026 17:10:10'),
      place('Nyalulanga, Tanzania'),
      '80.83 l', '679.09 l', '2.Main Tank Fuel Level (760 L)', '1', '0.01 km',
    ] }]

    const [t] = mapThefts(table, rows)
    expect(t!.stolenMl).toBe(80_830)
    expect(t!.finalFuelLevelMl).toBe(679_090)
    // Not reported by this template — final + stolen, from the provider's own
    // two numbers.
    expect(t!.initialFuelLevelMl).toBe(759_920)
    // This template has no speed column at all; null, not zero.
    expect(t!.initialSpeedKmh).toBeNull()
  })

  it('falls back to the start time when a drain is instantaneous', () => {
    const table: ReportTable = { name: 'unit_thefts', header: THEFTS_HEADER_STANDALONE, rows: 1 }
    // Observed live: t1 === t2 on row 1 of unit 30287348.
    const rows: ReportRow[] = [{ c: [
      time(1785403555, '30.07.2026 09:25:55'),
      place('Nyalulanga'),
      time(1785403555, '30.07.2026 09:25:55'),
      place('Nyalulanga'),
      '25.00 l', '600.00 l', 'sensor', '1', '0 km',
    ] }]

    const [t] = mapThefts(table, rows)
    expect(t!.detectedAt.getTime()).toBe(t!.beganAt.getTime())
  })
})

/**
 * A unit with its fuel sensor defined more than once. Display text is verbatim
 * from Timsales LOGGER 13 (unit 27657345) on 2026-12-04: three identical "Main
 * Tank (Qty 100 L)" sensors on io_270, so Advanced Fuel Analysis gave each fill
 * three rows that differ in nothing.
 */
describe('copies of one event (a fuel sensor defined more than once)', () => {
  const HEADER = [...FILLINGS_HEADER, 'Counter']
  const unix = (iso: string) => Date.parse(iso) / 1000
  const fill = (stamp: number, text: string, initial: string, filled: string, final: string, km: string): ReportRow => ({ c: [
    time(stamp, text), initial, filled, final,
    place('Elburgon, C56, Kenya, Elburgon Ward, Molo Sub County, Nakuru County'),
    km, '  ', '', '', '', 'Main Tank (Qty 100 L)', '-----',
  ] })
  const first  = fill(unix('2026-12-01T03:36:02Z'), '01.12.2026 06:36:02', '45.71 l', '29.29 l', '75.00 l', '35.32 km')
  const second = fill(unix('2026-12-02T10:58:39Z'), '02.12.2026 13:58:39', '34.98 l', '40.02 l', '75.00 l', '57.88 km')
  const rows   = [first, first, first, second, second, second]
  const table: ReportTable = { name: 'unit_fillings', header: HEADER, rows: rows.length }

  it('keeps one fill per event, in report order', () => {
    const fills = distinctFillings(mapFillings(table, rows))
    expect(fills.map(f => f.filledMl)).toEqual([29_290, 40_020])
    expect(fills.map(f => f.filledAt.toISOString())).toEqual(['2026-12-01T03:36:02.000Z', '2026-12-02T10:58:39.000Z'])
  })

  it('keeps fills that differ in time, volume or a level', () => {
    const base: FuelFillingEvent = {
      filledAt: new Date('2026-12-01T03:36:02Z'), filledMl: 29_290,
      initialFuelLevelMl: 45_710, finalFuelLevelMl: 75_000, location: null, mileageAtFillKm: null,
    }
    const fills = [
      base,
      { ...base, filledAt: new Date('2026-12-01T03:36:03Z') },
      { ...base, filledMl: 29_300 },
      { ...base, initialFuelLevelMl: 45_700 },
      { ...base, finalFuelLevelMl: null },
    ]
    expect(distinctFillings(fills)).toHaveLength(5)
  })

  it('drops copies of a drain by the same rule', () => {
    const drain: FuelTheftEvent = {
      beganAt: new Date('2026-12-03T14:24:00Z'), detectedAt: new Date('2026-12-03T14:40:00Z'),
      stolenMl: 12_000, initialFuelLevelMl: 60_000, finalFuelLevelMl: 48_000,
      initialLocation: null, initialSpeedKmh: null,
    }
    const later = { ...drain, detectedAt: new Date('2026-12-03T14:41:00Z') }
    expect(distinctThefts([drain, { ...drain }, later])).toEqual([drain, later])
  })

  it('is applied where the report is read', async () => {
    const client = {
      call: vi.fn(async (svc: string) => {
        if (svc === 'report/exec_report') return { reportResult: { tables: [table] } }
        if (svc === 'report/select_result_rows') return rows
        return {}
      }),
    }
    const events = await fetchUnitFuelEvents(client as never, {
      resourceId: 29561763, templateId: 1, unitId: 27657345,
      from: new Date('2026-11-04T00:00:00Z'), to: new Date('2026-12-04T00:00:00Z'),
    })
    expect(events.fillings.map(f => f.filledMl)).toEqual([29_290, 40_020])
    expect(events.thefts).toEqual([])
  })
})

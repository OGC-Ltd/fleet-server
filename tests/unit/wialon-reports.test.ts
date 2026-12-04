import { describe, it, expect, vi } from 'vitest'
import {
  cellText, cellNumber, cellDate, columnIndex, mapFillings, mapThefts,
  distinctFillings, distinctThefts, fetchUnitFuelEvents, SAME_REFUEL_MS, MISSED_REFUEL_ML,
  type ReportTable, type ReportRow, type FuelFillingEvent, type FuelTheftEvent,
} from '../../src/providers/wialon/wialon.reports.js'
import { fuelSensorsBuiltOn } from '../../src/providers/wialon/wialon.sensors.js'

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

  it('reads which sensor the row was measured on', () => {
    expect(mapFillings(table, rows).map(f => f.sensor)).toEqual(['2.Main Tank Fuel Level (760 L)', '2.Main Tank Fuel Level (760 L)'])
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
    const tank = { n: 'Main Tank (Qty 100 L)', t: 'fuel level', p: 'io_270' }
    const client = {
      call: vi.fn(async (svc: string) => {
        if (svc === 'core/search_item') return { item: { id: 27657345, sens: { 18: tank, 22: tank, 23: tank } } }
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

/**
 * A unit whose fuel figure is a combined sensor built from others. Sensors and
 * the figures in the rows are verbatim from AQUAMIST - KBN 043A (unit 29570587)
 * on 2026-12-04. It has a main tank on io_270, a reserve on io_273, and
 * "Virtual tank" summing the two. The report gave each fill once on the main
 * tank and again on the virtual one, with levels apart by what the reserve held.
 */
describe('a combined fuel sensor (virtual tank)', () => {
  const MAIN    = { n: 'Main Tank Fuel (Qty 100L)', t: 'fuel level', p: 'io_270' }
  const RESERVE = { n: 'Reserve Tank Fuel Level Qty (80L Tank)', t: 'fuel level', p: 'io_273' }
  const VIRTUAL = { n: 'Virtual tank', t: 'fuel level', p: '([Main Tank Fuel (Qty 100L)]+[Reserve Tank Fuel Level Qty (80L Tank)])' }
  const KBN_043A = { 15: MAIN, 21: RESERVE, 27: VIRTUAL, 3: { n: '1.IGN', t: 'engine operation', p: 'io_239' } }

  const HEADER = [...FILLINGS_HEADER, 'Counter']
  const row = (iso: string, text: string, initial: string, filled: string, final: string, sensor: string): ReportRow => ({ c: [
    time(Date.parse(iso) / 1000, text), initial, filled, final, place('Limuru'), '0.00 km', ' ', '', '', '', sensor, '-----',
  ] })
  const rows = [
    row('2026-03-26T08:06:43Z', '26.03.2026 11:06:43', '5.68 l', '10.33 l', '16.01 l', MAIN.n),
    row('2026-03-26T08:06:43Z', '26.03.2026 11:06:43', '5.78 l', '10.33 l', '16.11 l', VIRTUAL.n),
    row('2026-03-27T09:57:15Z', '27.03.2026 12:57:15', '0.15 l', '10.25 l', '10.40 l', MAIN.n),
    row('2026-03-27T09:57:15Z', '27.03.2026 12:57:15', '0.25 l', '10.25 l', '10.50 l', VIRTUAL.n),
  ]

  const client = (sens: unknown, header: string[] = HEADER, list: ReportRow[] = rows) => ({
    call: vi.fn(async (svc: string) => {
      if (svc === 'core/search_item') return { item: { id: 29570587, sens } }
      if (svc === 'report/exec_report') return { reportResult: { tables: [{ name: 'unit_fillings', header, rows: list.length }] } }
      if (svc === 'report/select_result_rows') return list
      return {}
    }),
  })
  const run = (c: { call: ReturnType<typeof vi.fn> }) => fetchUnitFuelEvents(c as never, {
    resourceId: 29561763, templateId: 1, unitId: 29570587,
    from: new Date('2026-03-26T00:00:00Z'), to: new Date('2026-03-28T00:00:00Z'),
  })

  it('names the sensors a combined one is built from', () => {
    expect(fuelSensorsBuiltOn(KBN_043A)).toEqual(new Map([[VIRTUAL.n, new Set([MAIN.n, RESERVE.n])]]))
    // Two probes in one tank, averaged and spaced as MORL KTCC 085A writes it.
    expect(fuelSensorsBuiltOn({
      1: { n: 'Probe1', t: 'fuel level', p: 'io_270' },
      2: { n: 'Probe2', t: 'fuel level', p: 'io_273' },
      3: { n: 'Fuel Tank (295L)', t: 'fuel level', p: '(([Probe1] + [Probe2])/const2)' },
    })).toEqual(new Map([['Fuel Tank (295L)', new Set(['Probe1', 'Probe2'])]]))
  })

  it('follows a formula built on another formula', () => {
    const total = { n: 'All fuel', t: 'fuel level', p: '[Virtual tank]+[Day tank]' }
    expect(fuelSensorsBuiltOn({ ...KBN_043A, 30: total }).get(total.n))
      .toEqual(new Set([VIRTUAL.n, MAIN.n, RESERVE.n, 'Day tank']))
  })

  it('finds nothing where no fuel sensor is a formula', () => {
    expect(fuelSensorsBuiltOn({ 15: MAIN, 21: RESERVE })).toEqual(new Map())
    expect(fuelSensorsBuiltOn(undefined)).toEqual(new Map())
  })

  it('counts a refuel once, on the combined sensor, when it and a part both report it', async () => {
    const events = await run(client(KBN_043A))
    expect(events.fillings.map(f => [f.sensor, f.finalFuelLevelMl])).toEqual([[VIRTUAL.n, 16_110], [VIRTUAL.n, 10_500]])
  })

  it("drops a part's small fill that the combined sensor did not report", async () => {
    const late = row('2026-03-26T08:22:43Z', '26.03.2026 11:22:43', '5.68 l', '10.33 l', '16.01 l', MAIN.n)
    const events = await run(client(KBN_043A, HEADER, [late, rows[1]!]))
    expect(events.fillings.map(f => f.sensor)).toEqual([VIRTUAL.n])
  })

  it('keeps every tank on a unit with no combined sensor', async () => {
    // Main + reserve with no formula over them: two tanks, two real fills.
    expect((await run(client({ 15: MAIN, 21: RESERVE }))).fillings).toHaveLength(4)
  })

  it('keeps every row from a template with no sensor column', async () => {
    const bare = rows.map(r => ({ c: r.c!.slice(0, 10) }))
    expect((await run(client(KBN_043A, FILLINGS_HEADER.slice(0, 10), bare))).fillings).toHaveLength(4)
  })

  it('fails, rather than storing the parts, when the unit cannot be read', async () => {
    const c = { call: vi.fn(async (svc: string) => { if (svc === 'core/search_item') throw new Error('Wialon error 7'); return {} }) }
    await expect(run(c)).rejects.toThrow('Wialon error 7')
    expect(c.call).not.toHaveBeenCalledWith('report/exec_report', expect.anything())
  })

  /**
   * Refuels a combined sensor missed because one of its parts was dead or
   * absent. Sensors and rows verbatim from the live account, read 2026-12-04.
   */
  describe('a refuel the combined sensor missed', () => {
    // AQUAMIST - KBY 767G (unit 29579022): two probes, a virtual tank averaging them.
    const MAIN_361    = { n: 'Main Fuel Tank (Qty 361L)', t: 'fuel level', p: 'io_270' }
    const RESERVE_361 = { n: 'Reserve Fuel Tank (Qty 361L)', t: 'fuel level', p: 'io_273' }
    const VIRTUAL_361 = { n: 'Virtual Fuel Tank', t: 'fuel level', p: '([Main Fuel Tank (Qty 361L)]+[Reserve Fuel Tank (Qty 361L)])/const2' }
    const KBY_767G = { 1: MAIN_361, 2: RESERVE_361, 3: VIRTUAL_361 }
    const kby767g = [
      // Main tank only: the virtual tank reported nothing for this refuel.
      row('2025-12-05T14:00:15Z', '05.12.2025 14:00:15', '97.90 l', '249.53 l', '347.43 l', MAIN_361.n),
      // Main tank only, and small: a probe's rise, not a refuel.
      row('2025-12-06T09:24:18Z', '06.12.2025 09:24:18', '245.42 l', '14.58 l', '260.00 l', MAIN_361.n),
      // One refuel, on all three sensors.
      row('2026-01-22T06:28:24Z', '22.01.2026 06:28:24', '128.31 l', '229.41 l', '357.71 l', VIRTUAL_361.n),
      row('2026-01-22T06:28:24Z', '22.01.2026 06:28:24', '148.00 l', '213.00 l', '361.00 l', RESERVE_361.n),
      row('2026-01-22T06:28:54Z', '22.01.2026 06:28:54', '106.86 l', '253.72 l', '360.59 l', MAIN_361.n),
    ]

    it(`counts it from ${MISSED_REFUEL_ML / 1000} L up, and the shared refuel once`, async () => {
      const events = await run(client(KBY_767G, HEADER, kby767g))
      expect(events.fillings.map(f => [f.sensor, f.filledMl])).toEqual([
        [MAIN_361.n, 249_530],
        [VIRTUAL_361.n, 229_410],
      ])
    })

    it(`keeps a big fill more than ${SAME_REFUEL_MS / 60_000} min from the combined one`, async () => {
      // The 22 Jan main-tank row, moved 16 min later than the virtual tank's.
      const late = row('2026-01-22T06:44:24Z', '22.01.2026 06:44:24', '106.86 l', '253.72 l', '360.59 l', MAIN_361.n)
      const events = await run(client(KBY_767G, HEADER, [kby767g[2]!, late]))
      expect(events.fillings.map(f => f.sensor)).toEqual([VIRTUAL_361.n, MAIN_361.n])
    })

    it('counts a refuel both probes saw once, at the larger', async () => {
      // AQUAMIST - KBY 768G (unit 29561885), 30 May 2026: the average missed it.
      const A = { n: 'Probe A', t: 'fuel level', p: 'io_270' }
      const B = { n: 'Probe B', t: 'fuel level', p: 'io_273' }
      const avg = { n: 'Main Tank Fuel (Qty 366L)', t: 'fuel level', p: '([Probe A]+[Probe B])/const2' }
      const events = await run(client({ 1: A, 2: B, 3: avg }, HEADER, [
        row('2026-05-30T05:20:34Z', '30.05.2026 05:20:34', '190.86 l', '175.08 l', '365.94 l', B.n),
        row('2026-05-30T05:20:34Z', '30.05.2026 05:20:34', '196.32 l', '166.62 l', '362.93 l', A.n),
      ]))
      expect(events.fillings.map(f => [f.sensor, f.filledMl])).toEqual([[B.n, 175_080]])
    })

    it("keeps a dead probe's partner's refuels", async () => {
      // Timsales - BULLDOZER 08 (unit 27696834): ProbeB reads 7000, the average reports nothing.
      const A = { n: 'ProbeA', t: 'fuel level', p: 'io_270' }
      const B = { n: 'ProbeB', t: 'fuel level', p: 'io_273' }
      const avg = { n: 'Main Tank Fuel (Qty 640L)', t: 'fuel level', p: '([ProbeA]+[ProbeB])/const2' }
      const events = await run(client({ 1: avg, 2: A, 3: B }, HEADER, [
        row('2026-10-15T08:31:19Z', '15.10.2026 08:31:19', '218.57 l', '421.61 l', '640.18 l', A.n),
        row('2026-10-16T06:29:47Z', '16.10.2026 06:29:47', '612.29 l', '20.59 l', '632.88 l', A.n),
      ]))
      expect(events.fillings.map(f => f.filledMl)).toEqual([421_610])
    })
  })
})

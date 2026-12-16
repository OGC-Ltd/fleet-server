/** The Dormant Assets, Geofence and TAT and Fuel PDFs the server draws from the page's rows. */
import { describe, it, expect } from 'vitest'
import {
  renderDormantPdf, renderGeofencePdf, renderTatFuelPdf, renderSpeedPdf, renderDeliveriesPdf, deliveriesFileName, deliveryCells, sheetStopCells, SHEET_STOP_HEADS, deliverySummary, customerCells, dormantFileName, geofenceFileName, tatFileName, tatPeriodWords, speedFileName, speedTotalsNote, speedCells, speedSummary, peakLink, SPEED_HEADS,
  sectionDays, DORMANT_SECTIONS, stampWords, visitDuration, endsNow, tripWords, tatSummary, tatCells, TAT_HEADS, templateReportNo,
} from '../../src/modules/reports/template-report.pdf.js'
import { dormantPdfBodySchema, geofencePdfBodySchema, tatFuelPdfBodySchema, speedPdfBodySchema, deliveriesPdfBodySchema } from '../../src/modules/reports/report.schema.js'

const at = (s: string) => Date.parse(`${s}+03:00`)
const isPdf = (b: Buffer) => b.subarray(0, 5).toString('latin1') === '%PDF-'
const pages = (b: Buffer) => (b.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length

const LONG_PLACE = 'Kakamega - Webuye Road, Lugari, Kakamega County, 3.42 km from the Kabras Sugar factory main gate, near Malava'

describe('Dormant Assets', () => {
  const NOW = at('2026-10-31T08:00:00')
  const row = (n: number) => ({ name: `WKS - Kabras - KBV ${100 + n}N`, lastAt: at('2026-10-30T11:42:05'), location: LONG_PLACE })
  const body = dormantPdfBodySchema.parse({
    fleet: 'West Kenya', now: NOW, total: 500, never: 1,
    sections: { yesterday: Array.from({ length: 120 }, (_, i) => row(i)), two: [row(1)], over: [] },
  })

  it('names the days each section covers', () => {
    expect(DORMANT_SECTIONS.map(s => sectionDays(s, NOW))).toEqual(['30/10/2026', '28/10/2026 – 29/10/2026', '27/10/2026 and earlier'])
  })
  it('runs onto more pages, upright or on its side', async () => {
    const up = await renderDormantPdf(body, { orgCode: 'KABRAS' })
    expect(isPdf(up)).toBe(true)
    expect(pages(up)).toBeGreaterThan(1)
    expect(isPdf(await renderDormantPdf(body, { orgCode: 'KABRAS', landscape: true }))).toBe(true)
  })
  it('draws with every section empty', async () => {
    const empty = dormantPdfBodySchema.parse({ fleet: 'Kabras Sugar', now: NOW, total: 109, sections: { yesterday: [], two: [], over: [] } })
    expect(pages(await renderDormantPdf(empty, { orgCode: 'KABRAS' }))).toBe(1)
  })
  it('is named for the fleet and the day', () => {
    expect(dormantFileName(body)).toBe('Dormant Assets Report West Kenya 2026-10-31.pdf')
  })
})

describe('Geofences', () => {
  const from = at('2026-10-30T00:00:00'), to = at('2026-10-31T00:00:00')
  const visit = { vehicle: 'WKS - Kabras - KCS 650G', vehicleId: 'a', place: 'Magut', in: at('2026-10-30T11:08:11'), out: at('2026-10-30T13:10:42'), open: false }

  it('writes a visit as the sheet does', () => {
    expect(stampWords(visit.in)).toBe('2026-10-30 11:08:11')
    expect(visitDuration(visit.out - visit.in)).toBe('2:02:31')
    expect(visitDuration(26 * 3600_000)).toBe('26:00:00')
  })
  it('says a period ending now is still running', () => {
    expect(endsNow(to, to + 60_000)).toBe(true)
    expect(endsNow(to, to + 3600_000)).toBe(false)
  })
  it('calls a period ending at midnight that one day', () => {
    expect(geofenceFileName({ fleet: 'West Kenya', from, to })).toBe('Geofence Report West Kenya 2026-10-30.pdf')
    expect(geofenceFileName({ fleet: 'West Kenya', from, to: to + 86_400_000 })).toBe('Geofence Report West Kenya 2026-10-30 to 2026-10-31.pdf')
  })
  it('draws rows, and nothing at all', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ ...visit, vehicleId: String(i), place: i % 9 ? 'Magut' : LONG_PLACE }))
    const full = await renderGeofencePdf(geofencePdfBodySchema.parse({ fleet: 'West Kenya', from, to, rows, places: 3 }), { orgCode: 'WESTSU', now: to })
    expect(pages(full)).toBeGreaterThan(1)
    const none = await renderGeofencePdf(geofencePdfBodySchema.parse({ fleet: 'West Kenya', from, to, rows: [] }), { orgCode: 'WESTSU', now: to + 3600_000 })
    expect(pages(none)).toBe(1)
  })
  it('turns away more rows than it draws', () => {
    expect(geofencePdfBodySchema.safeParse({ fleet: 'W', from, to, rows: Array(60_001).fill(visit) }).success).toBe(false)
  })
})

describe('TAT and Fuel', () => {
  const fuel = { initial: 100, topUps: 50, total: 150, consumption: 40, theft: 0, final: 110 }
  const trip = {
    vehicleId: 'a', plate: 'KDL 489D', group: 'Trucks', dispatchedAt: at('2026-11-03T06:00:00'), leftAt: at('2026-11-03T06:20:00'),
    returnedAt: at('2026-11-03T18:41:00'), station: 'Magut', fuel, km: 200, rate: 5, tankL: 300, comment: 'PROBE OK', base: 'Kabras',
  }
  const idle = { ...trip, vehicleId: 'b', plate: 'KTCC 782L', group: 'Tractors', dispatchedAt: null, leftAt: null, returnedAt: null, station: null, fuel: null, km: null, rate: null, tankL: null, comment: 'NO TRIP' }
  const body = tatFuelPdfBodySchema.parse({ fleet: 'Sukari Industries', day: '2026-11-03', rows: [trip, idle] })

  it('writes a trip as the sheet does', () => {
    expect(tripWords(trip)).toBe('3 Nov 06:20 to 3 Nov 18:41 (12 h 21 min)')
    expect(tripWords({ dispatchedAt: at('2026-11-03T06:00:00'), leftAt: null, returnedAt: null })).toBe('Dispatched 3 Nov 06:00')
    expect(tripWords({ dispatchedAt: null, leftAt: null, returnedAt: null })).toBe('')
  })
  it('counts the rate only from trips whose probe reads true', () => {
    const s = tatSummary(body.rows.concat({ ...trip, plate: 'X', comment: 'PROBE ISSUE', km: 999, fuel: { ...fuel, consumption: 1 } }))
    expect(s).toMatchObject({ trips: 2, litres: 40, km: 200, rate: 5, notUpdating: 0 })
  })
  it('fills every column', () => {
    expect(tatCells(body.rows[0]!)).toHaveLength(TAT_HEADS.length)
    expect(tatCells(body.rows[1]!)[10]).toBe('–')
  })
  it('has Expected beside Consumption, a dash where the station has none set', () => {
    expect(TAT_HEADS.slice(5, 8)).toEqual(['Consumption', 'Expected (L)', 'Variance (L)'])
    const withExpected = tatFuelPdfBodySchema.parse({ fleet: 'West Kenya', day: '2026-11-03', rows: [{ ...body.rows[0]!, expectedL: 45 }] })
    expect(tatCells(withExpected.rows[0]!)[6]).toBe('45.0')
    expect(tatCells(body.rows[0]!)[6]).toBe('–')
  })
  it('states the variance against the station’s standard, signed (operator, 8 Dec 2026)', () => {
    const of = (row: unknown) => tatCells(tatFuelPdfBodySchema.parse({ fleet: 'West Kenya', day: '2026-11-03', rows: [row] }).rows[0]!)[7]
    // The trip used 40 L
    expect(of({ ...body.rows[0]!, expectedL: 30 })).toBe('+10.0')
    expect(of({ ...body.rows[0]!, expectedL: 45 })).toBe('-5.0')
    expect(of({ ...body.rows[0]!, expectedL: 40 })).toBe('0.0')
    // No standard for the station, and a probe the report does not trust
    expect(of(body.rows[0]!)).toBe('–')
    expect(of({ ...body.rows[0]!, expectedL: 30, comment: 'INCOMPLETE TRIP' })).toBe('–')
    expect(of({ ...body.rows[1]!, expectedL: 30 })).toBe('–')
  })
  it('draws, under the day and the fleet', async () => {
    expect(isPdf(await renderTatFuelPdf(body, { orgCode: 'SUKARI' }))).toBe(true)
    expect(tatFileName(body)).toBe('TAT and Fuel Report Sukari Industries 2026-11-03.pdf')
    expect(templateReportNo('TF', 'SUKARI', at('2026-11-04T08:00:00'))).toBe('TF-SUKARI-20261104-0800')
  })
  it('draws several days, and says which', async () => {
    const days = tatFuelPdfBodySchema.parse({ fleet: 'Sukari Industries', day: '2026-11-01', to: '2026-11-03', rows: [trip, idle] })
    expect(isPdf(await renderTatFuelPdf(days, { orgCode: 'SUKARI' }))).toBe(true)
    expect(tatFileName(days)).toBe('TAT and Fuel Report Sukari Industries 2026-11-01 to 2026-11-03.pdf')
    expect(tatPeriodWords('2026-11-03')).toBe('3 November 2026')
    expect(tatPeriodWords('2026-11-01', '2026-11-03')).toBe('1 to 3 November 2026')
    expect(tatPeriodWords('2026-10-28', '2026-11-03')).toBe('28 October to 3 November 2026')
    expect(tatPeriodWords('2026-12-30', '2027-01-02')).toBe('30 December 2026 to 2 January 2027')
  })
})

describe('Speed Report', () => {
  const row = { vehicleId: 'a', name: 'WKS - Kabras - KDL 489D', group: 'Trucks', km: 212.456, maxKmh: 96.4, limitKmh: 80, overByKmh: 16.4, overKm: 3.218, occurrences: 4, peak: { lat: 0.42, lng: 34.8 } }
  const body = speedPdfBodySchema.parse({ fleet: 'West Kenya', day: '2026-10-30', rows: [row, { ...row, name: 'KTCC 782L', group: 'Tractors', peak: null }] })

  it('writes a row as the sheet does', () => {
    expect(speedCells(body.rows[0]!)).toEqual(['WKS - Kabras - KDL 489D', 'Trucks', '212.46', '96 km/h', '80 km/h', '+16 km/h', '3.22', '4'])
    expect(speedCells(body.rows[0]!)).toHaveLength(SPEED_HEADS.length)
  })
  it('links the peak to the map, when it has a fix', () => {
    expect(peakLink(body.rows[0]!)).toBe('https://www.google.com/maps?q=0.42,34.8')
    expect(peakLink(body.rows[1]!)).toBeUndefined()
  })
  it('adds up the rows', () => {
    expect(speedSummary(body.rows)).toMatchObject({ units: 2, occurrences: 8, fastest: 96.4 })
  })
  it('draws, upright or on its side, under the day and the fleet', async () => {
    expect(isPdf(await renderSpeedPdf(body, { orgCode: 'WESTSU' }))).toBe(true)
    expect(isPdf(await renderSpeedPdf(body, { orgCode: 'WESTSU', landscape: true }))).toBe(true)
    expect(pages(await renderSpeedPdf({ ...body, rows: [] }, { orgCode: 'WESTSU' }))).toBe(1)
    expect(speedFileName(body)).toBe('Speed Report West Kenya 2026-10-30.pdf')
  })

  /* A range, not just a day (operator, 16 Dec 2026). The page reads a day at a
     time and totals the units; the PDF's job is to say honestly which days it
     covers and that the figures are totals. */
  describe('over a range of days', () => {
    const range = (to?: string) => speedPdfBodySchema.parse({ fleet: 'West Kenya', day: '2026-12-01', ...(to ? { to } : {}), rows: [row] })

    it('names both ends in the file name, and only one when there is one day', () => {
      expect(speedFileName(range('2026-12-07'))).toBe('Speed Report West Kenya 2026-12-01 to 2026-12-07.pdf')
      expect(speedFileName(range('2026-12-01'))).toBe('Speed Report West Kenya 2026-12-01.pdf')
      expect(speedFileName(range())).toBe('Speed Report West Kenya 2026-12-01.pdf')
    })

    it('takes a day count on a row, and does not require one', () => {
      expect(speedPdfBodySchema.parse({ fleet: 'W', day: '2026-12-01', rows: [{ ...row, days: 3 }] }).rows[0]!.days).toBe(3)
      expect(range('2026-12-07').rows[0]!.days).toBeUndefined()
    })

    it('refuses a last day that is not a day', () => {
      expect(() => speedPdfBodySchema.parse({ fleet: 'W', day: '2026-12-01', to: 'last week', rows: [row] })).toThrow()
    })

    it('says the figures are totals, and only when they are', () => {
      expect(speedTotalsNote(range('2026-12-07'))).toMatch(/totalled over the period/)
      expect(speedTotalsNote(range('2026-12-01'))).toBeNull()
      expect(speedTotalsNote(body)).toBeNull()
    })

    it('draws the range report, and draws more than the one-day one', async () => {
      // The words themselves cannot be read back: the content streams carry
      // subset-encoded text. What this can honestly show is that the file is a
      // PDF and that the extra note put extra drawing in it.
      const made = async (b: Parameters<typeof renderSpeedPdf>[0]) => {
        const pdf = await renderSpeedPdf(b, { orgCode: 'WESTSU', now: Date.UTC(2026, 11, 8) })
        expect(isPdf(pdf)).toBe(true)
        return pdf.length
      }
      expect(await made(range('2026-12-07'))).toBeGreaterThan(await made(range('2026-12-01')))
    })
  })
})

describe('Deliveries', () => {
  const left = { plate: 'KCP 136P', leftAt: at('2026-10-30T04:05:02'), leftFrom: { short: 'MORL', label: 'MORL' }, notLeft: null, fulfilled: 1, planned: 3,
    place: LONG_PLACE, arrivedAt: null, arrivedTo: null,
    customers: [{ label: 'JOJAC INVESTMENTS', at: at('2026-10-30T06:00:00') }, { label: 'THANJU SHOP', at: null }, { label: 'GONE SHOP', at: null, missing: true }] }
  const parked = { plate: 'KDE 123E', leftAt: null, leftFrom: null, notLeft: 'At MORL, not left', fulfilled: 0, planned: 0, place: null, arrivedAt: null, arrivedTo: null, customers: [] }
  const back = { ...left, plate: 'KCB 345K', arrivedAt: at('2026-10-30T16:00:00'), arrivedTo: 'Nairobi depot', fulfilled: 3 }
  const body = deliveriesPdfBodySchema.parse({ fleet: 'Menengai Oil Refineries Ltd', from: at('2026-10-30T07:00:00'), at: at('2026-10-30T20:00:00'), rows: [left, parked, back] })

  it('writes the sheet\'s row', () => {
    expect(deliveryCells(body.rows[0]!)).toEqual(['KCP 136P', '30.10.2026 04:05:02 (MORL)', '1/3', LONG_PLACE, ''])
    expect(deliveryCells(body.rows[1]!)).toEqual(['KDE 123E', 'At MORL, not left', '0/0', '–', ''])
    expect(deliveryCells(body.rows[2]!).slice(3)).toEqual(['Nairobi depot', '30.10.2026 16:00:00'])
  })
  it('names the depot it came back to, and keeps a time when it has gone out again', () => {
    expect(deliveryCells({ ...body.rows[2]!, arrivedShort: 'STO' }).slice(3)).toEqual(['Nairobi depot', '30.10.2026 16:00:00 (STO)'])
    expect(deliveryCells({ ...body.rows[2]!, arrivedTo: null, arrivedShort: 'MORL', place: 'Fuel station' }).slice(3)).toEqual(['Fuel station', '30.10.2026 16:00:00 (MORL)'])
    expect(deliveriesPdfBodySchema.parse({ ...body, rows: [{ ...back, arrivedShort: 'STO', run: '3/3 delivered' }] }).rows[0]).toMatchObject({ arrivedShort: 'STO', run: '3/3 delivered' })
  })
  it('counts the rows as posted, typed counts included', () => {
    expect(deliverySummary(body.rows)).toEqual({ vehicles: 3, out: 1, back: 1, fulfilled: 4, planned: 6 })
  })
  it('says what became of each customer, in letters the font has', () => {
    expect(customerCells(left.customers[0]!)[1]!.text).toBe('Delivered 06:00')
    expect(customerCells(left.customers[1]!)[1]!.text).toBe('Not yet')
    expect(customerCells(left.customers[2]!)[1]!.text).toBe('Not on the platform')
    expect(customerCells({ label: 'Shop', at: null, note: 'Not reached, closest 2.2 km at 14:05' })[1]!.text).toBe('Not reached, closest 2.2 km at 14:05')
    expect(customerCells({ label: 'Shop', at: 1, note: 'Delivered 03.11 10:00' })[1]!.text).toBe('Delivered 03.11 10:00')
  })
  it('draws upright or on its side, with or without the customers', async () => {
    expect(isPdf(await renderDeliveriesPdf(body, { orgCode: 'MENENGAI' }))).toBe(true)
    expect(isPdf(await renderDeliveriesPdf(body, { orgCode: 'MENENGAI', landscape: true }))).toBe(true)
    expect(pages(await renderDeliveriesPdf({ ...body, stops: false }, { orgCode: 'MENENGAI' }))).toBe(1)
    expect(pages(await renderDeliveriesPdf({ ...body, rows: [] }, { orgCode: 'MENENGAI' }))).toBe(1)
    expect(deliveriesFileName(body)).toBe('Deliveries Report Menengai Oil Refineries Ltd 2026-10-30 2000.pdf')
  })
  it('prints a Planner sheet\'s stops in the sheet\'s columns, customer ID and name first', async () => {
    const cells = (n: string, result: string) => [n, '10000' + n, 'SAMPLE SHOP ' + n, 'NAKURU', 'INV' + n, '12,500', '1.25', result, n === '1' ? '9 min' : '', '4.2', n === '1' ? 'Full' : '', '']
    const sheetRow = { ...back, plate: 'KDE 128E', run: '1/2 delivered', runSub: 'Sheet of 09.11.2026, driver JOHN DOE',
      customers: [{ label: '100001 SAMPLE SHOP 1', at: at('2026-10-30T08:50:00'), sheet: cells('1', 'Delivered 08:50') },
        { label: '100002 SAMPLE SHOP 2', at: null, sheet: cells('2', 'Not reached, closest 1.2 km') }] }
    const sb = deliveriesPdfBodySchema.parse({ ...body, rows: [sheetRow, left] })
    expect(SHEET_STOP_HEADS.slice(0, 3)).toEqual(['No.', 'Customer ID', 'Customer'])
    const c = sheetStopCells(sb.rows[0]!.customers[0]!)
    expect(c.map(x => x.text)).toEqual(cells('1', 'Delivered 08:50'))
    expect(c[7]).toMatchObject({ bold: true })
    expect(sheetStopCells(sb.rows[0]!.customers[1]!)[7]).not.toMatchObject({ bold: true })
    expect(() => deliveriesPdfBodySchema.parse({ ...body, rows: [{ ...sheetRow, customers: [{ label: 'x', at: null, sheet: ['too', 'few'] }] }] })).toThrow()
    expect(isPdf(await renderDeliveriesPdf(sb, { orgCode: 'MENENGAI' }))).toBe(true)
    expect(isPdf(await renderDeliveriesPdf(sb, { orgCode: 'MENENGAI', landscape: true }))).toBe(true)
  })
  it('runs onto more pages for a long list', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ ...left, plate: `KDE ${100 + i}E` }))
    expect(pages(await renderDeliveriesPdf({ ...body, rows: many }, { orgCode: 'MENENGAI' }))).toBeGreaterThan(1)
  })
})

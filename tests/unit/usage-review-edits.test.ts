/**
 * The Logbook PDF edited before download (operator, 19 Dec 2026): words may
 * change, figures may not, and an edit that changes nothing is no edit.
 */
import zlib from 'node:zlib'
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/lib/prisma.js', () => ({ prisma: { geofence: { findMany: vi.fn(async () => []) } } }))
import { editFindings, pdfEditsSchema, renamePlaces, tidyEdits, COVER_DEFAULTS } from '../../src/modules/usage-review/usage-review.edits.js'
import type { Finding } from '../../src/modules/usage-review/usage-review.report.js'

const finding = (n: number): Finding => ({ title: `Title ${n}`, text: `Text ${n}`, stat: `${n}%`, statLabel: `label ${n}` })

describe('tidyEdits', () => {
  it('drops blanks, and comes back null when nothing is left', () => {
    expect(tidyEdits(undefined)).toBeNull()
    expect(tidyEdits({})).toBeNull()
    expect(tidyEdits({ title: '', notes: '', findings: [null, { title: '', text: '' }], places: { 3: '' } })).toBeNull()
  })

  it('keeps what was written, findings by position, trailing blanks cut', () => {
    expect(tidyEdits({ subject: 'Fuel use', findings: [null, { text: 'Rewritten' }, null, null], places: { 3: 'Depot', 4: '' } }))
      .toEqual({ subject: 'Fuel use', findings: [null, { text: 'Rewritten' }], places: { 3: 'Depot' } })
  })
})

describe('pdfEditsSchema', () => {
  it('trims, and refuses what the page has no room for or does not know', () => {
    expect(pdfEditsSchema.parse({ title: '  Monthly review  ' }).title).toBe('Monthly review')
    expect(pdfEditsSchema.safeParse({ title: 'x'.repeat(61) }).success).toBe(false)
    expect(pdfEditsSchema.safeParse({ findings: Array(5).fill(null) }).success).toBe(false)
    expect(pdfEditsSchema.safeParse({ places: { abc: 'Depot' } }).success).toBe(false)
    // A figure is not a word: there is no field for one.
    expect(pdfEditsSchema.safeParse({ findings: [{ stat: '99%' }] }).success).toBe(false)
    expect(pdfEditsSchema.safeParse({ km: 10 }).success).toBe(false)
  })
})

describe('renamePlaces', () => {
  it('names the places the operator renamed, a site plan name included, and leaves the rest', () => {
    const places = [{ id: 1, exactName: 'Kabras Main Gate' }, { id: 2, exactName: null }, { id: 3, exactName: 'Shell' }]
    expect(renamePlaces(places, { 1: 'Gate', 2: 'Yard' })).toEqual([
      { id: 1, exactName: 'Gate' }, { id: 2, exactName: 'Yard' }, { id: 3, exactName: 'Shell' },
    ])
    expect(renamePlaces(places, undefined)).toBe(places)
  })
})

describe('editFindings', () => {
  it('changes the words and keeps the figures', () => {
    const out = editFindings([1, 2, 3, 4].map(finding), [null, { title: 'Long days' }, { text: 'Short hops.' }])
    expect(out[0]).toEqual(finding(1))
    expect(out[1]).toEqual({ ...finding(2), title: 'Long days' })
    expect(out[2]).toEqual({ ...finding(3), text: 'Short hops.' })
    expect(out[3]).toEqual(finding(4))
  })
})

/** The words drawn in a pdfkit PDF: its streams inflated, its hex strings read. */
function pdfText(pdf: Buffer): string {
  const raw = pdf.toString('latin1')
  let out = ''
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let body: string
    try { body = zlib.inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1') } catch { continue }
    for (const h of body.matchAll(/<([0-9a-fA-F]+)>/g)) out += Buffer.from(h[1]!, 'hex').toString('latin1')
    out += '\n'
  }
  return out
}

describe('the edited PDF', () => {
  it('prints the edits, and without them prints the report as before', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))   // no map tiles
    const { buildUsageReview, dayStartMs } = await import('../../src/modules/usage-review/usage-review.compute.js')
    const { renderUsageReviewPdf } = await import('../../src/modules/usage-review/usage-review.pdf.js')
    const t0 = dayStartMs('2026-10-05') / 1000
    const msgs = Array.from({ length: 240 }, (_, i) => ({
      t: t0 + 6 * 3600 + i * 60, lat: 0.3774, lng: 34.8386 + (i > 120 ? 0.05 : 0),
      speed: i === 120 ? 40 : 0, course: null, odoM: null, ign: null, src: 'wialon' as const,
    }))
    const rv = {
      ...buildUsageReview(msgs, '2026-10-05', '2026-10-05'), siteVisits: [], builtAt: dayStartMs('2026-10-05'), incompleteDays: [], wialonError: null,
      vehicle: { vehicleId: 'v', plate: 'KDE 585S', name: null, vehicleType: null, wialonUnitId: 1, wialonName: null, organisation: 'West Kenya Sugar', kmpl: null, kmplSource: null },
    } as never

    const plain = pdfText(await renderUsageReviewPdf(rv, null, null))
    expect(plain).toContain(COVER_DEFAULTS.title.toUpperCase())
    expect(plain).toContain('Highlights')
    expect(plain).toContain('Activity Concentration')
    expect(plain).not.toContain('Notes')

    const edited = pdfText(await renderUsageReviewPdf(rv, null, 'A. Driver', {
      title: 'Monthly vehicle review', subject: 'Night runs', driver: 'Jane Wanjiku', preparedBy: 'Transport Office',
      findings: [{ title: 'Where It Waited' }], notes: 'Checked against the gate book.',
    }))
    expect(edited).toContain('MONTHLY VEHICLE REVIEW')
    expect(edited).toContain('Night runs')
    expect(edited).toContain('Jane Wanjiku')
    expect(edited).not.toContain('A. Driver')
    expect(edited).toContain('Transport Office')
    expect(edited).not.toContain('Off-Grid Consulting')
    expect(edited).toContain('Where It Waited')
    expect(edited).not.toContain('Activity Concentration')
    expect(edited).toContain('Distance Profile')
    expect(edited).toContain('Checked against the gate book.')
    vi.unstubAllGlobals()
  })
})

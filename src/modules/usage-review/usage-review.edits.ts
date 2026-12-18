/**
 * The Logbook PDF, edited before it is downloaded (operator, 19 Dec 2026:
 * "make the logbook pdf report editable"; chosen: edit before download).
 *
 * The page asks for the draft (pdf-draft: the cover, the four key findings and
 * the places, as the PDF would print them), the operator changes what they
 * want, and the download carries only those changes. Anything left out prints
 * as before, so an empty edit is the old report exactly.
 *
 * What may change is words, never figures: the cover's title, subject, driver
 * and byline; each finding's title and sentence (its figure stays the
 * computed one); any place's name, which every section then uses; and a
 * closing Notes section. A figure a reader can type over is not a report.
 */
import { z } from 'zod'
import type { ReviewPlace } from './usage-review.compute.js'
import type { Finding } from './usage-review.report.js'

/** The cover's words when nobody has changed them. */
export const COVER_DEFAULTS = {
  title: 'Vehicle tracking report',
  subject: 'Highlights',
  preparedBy: 'Off-Grid Consulting Ltd.',
} as const

/** Room on the page, in characters: a finding's sentence has two lines. */
export const EDIT_LIMITS = { title: 60, subject: 80, driver: 120, preparedBy: 80, findingTitle: 60, findingText: 170, place: 120, notes: 2000 } as const

const words = (max: number) => z.string().trim().max(max)

export const pdfEditsSchema = z.object({
  title: words(EDIT_LIMITS.title).optional(),
  subject: words(EDIT_LIMITS.subject).optional(),
  driver: words(EDIT_LIMITS.driver).optional(),
  preparedBy: words(EDIT_LIMITS.preparedBy).optional(),
  /** By position; null (or a missing entry) keeps that finding as computed. */
  findings: z.array(z.object({
    title: words(EDIT_LIMITS.findingTitle).optional(),
    text: words(EDIT_LIMITS.findingText).optional(),
  }).strict().nullable()).max(4).optional(),
  /** Place id → the name to print. */
  places: z.record(z.string().regex(/^\d{1,6}$/), words(EDIT_LIMITS.place)).optional(),
  notes: words(EDIT_LIMITS.notes).optional(),
}).strict()

export type PdfEdits = z.infer<typeof pdfEditsSchema>

/**
 * The edits with every blank dropped, or null when nothing is left: a blank
 * field means "as computed", and an edit that changes nothing must not make a
 * second kept file of the same report.
 */
export function tidyEdits(e: PdfEdits | null | undefined): PdfEdits | null {
  if (!e) return null
  const out: PdfEdits = {}
  for (const k of ['title', 'subject', 'driver', 'preparedBy', 'notes'] as const) if (e[k]) out[k] = e[k]
  const findings = (e.findings ?? []).map(f => {
    if (!f) return null
    const g: { title?: string; text?: string } = {}
    if (f.title) g.title = f.title
    if (f.text) g.text = f.text
    return Object.keys(g).length ? g : null
  })
  while (findings.length && findings[findings.length - 1] == null) findings.pop()
  if (findings.length) out.findings = findings
  const places = Object.fromEntries(Object.entries(e.places ?? {}).filter(([, v]) => v))
  if (Object.keys(places).length) out.places = places
  return Object.keys(out).length ? out : null
}

/**
 * The operator's names onto the places. They win over everything, a site
 * plan's name included: the operator typed them for this report.
 */
export function renamePlaces<P extends Pick<ReviewPlace, 'id' | 'exactName'>>(places: P[], names: PdfEdits['places']): P[] {
  if (!names || !Object.keys(names).length) return places
  return places.map(p => (names[String(p.id)] ? { ...p, exactName: names[String(p.id)]! } : p))
}

/** Each finding with the operator's words over the computed ones; figures kept. */
export function editFindings(findings: Finding[], edits: PdfEdits['findings']): Finding[] {
  if (!edits?.length) return findings
  return findings.map((f, i) => {
    const e = edits[i]
    return e ? { ...f, title: e.title || f.title, text: e.text || f.text } : f
  })
}

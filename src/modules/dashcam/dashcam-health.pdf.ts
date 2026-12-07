/**
 * Dashcam Health Report — PDF renderer.
 * One table per organisation, flagged units only (silent or offline > FAULT_DAYS).
 */

import PDFDocument from 'pdfkit'
import {
  MM, SIDE, C, F, sheetOf, drawLetterhead, ReportWriter, type Col, type Cell,
} from '../../lib/pdf/letterhead.js'
import { templateReportNo } from '../reports/template-report.pdf.js'
import type { DashcamHealthReport, DashcamHealthRow } from './dashcam-health.service.js'

const OFFSET = 3 * 3600_000
const iso = (d: Date) => new Date(d.getTime() + OFFSET).toISOString()
const dmy = (d: Date) => { const s = iso(d); return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` }

const REASON_LABEL: Record<DashcamHealthRow['reason'], string> = {
  NO_ALARMS:              'No alarms',
  OFFLINE:                'Offline',
  NO_ALARMS_AND_OFFLINE:  'Offline + no alarms',
}

function reasonColor(r: DashcamHealthRow['reason']): string {
  if (r === 'NO_ALARMS_AND_OFFLINE') return C.flag
  if (r === 'OFFLINE') return '#b45309'
  return C.mut
}

export function dashcamHealthFileName(now: Date): string {
  return `Dashcam-Health-${iso(now).slice(0, 10)}.pdf`
}

export async function renderDashcamHealthPdf(report: DashcamHealthReport): Promise<Buffer> {
  const sheet = sheetOf(false)
  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 0, bufferPages: true, info: { Title: 'Dashcam Health Report', Author: 'Off-Grid Consulting Ltd.' } })
  const chunks: Buffer[] = []
  doc.on('data', (c: Buffer) => chunks.push(c))
  const done = new Promise<Buffer>(res => doc.on('end', () => res(Buffer.concat(chunks))))
  const w = new ReportWriter(doc, sheet)

  const reportNo = templateReportNo('DCH', 'ALL', report.generatedAt.getTime())
  const date = dmy(report.generatedAt)
  const body = sheet.body

  // ── Letterhead & heading ─────────────────────────────────────────────────
  w.y = drawLetterhead(doc, sheet)
  w.line('Dashcam Health Report'.toUpperCase(), SIDE, w.y, body / 2, { font: F.bold, size: 15 })
  w.line(`Report no. ${reportNo}   ·   Date ${date}`, SIDE + body / 2, w.y + 6, body / 2, { size: 8, color: C.mut, align: 'right' })
  w.y += 19
  w.hr(SIDE, SIDE + body, w.y, C.ink, 1.2)
  w.y += 2.2 * MM

  // Summary cells
  const faultedOrgs = new Set(report.rows.map(r => r.organisationId)).size
  w.cells([
    ['Units with dashcam fitted', String(report.totalFitted)],
    ['Flagged units', String(report.rows.length)],
    ['Organisations affected', String(faultedOrgs)],
    [`Flag threshold`, `> ${report.faultDays} days`],
  ])
  w.y += 3 * MM

  w.runningHead = { title: 'Dashcam Health Report', right: reportNo }

  // ── Group by org ─────────────────────────────────────────────────────────
  const byOrg = new Map<string, { name: string; rows: DashcamHealthRow[] }>()
  for (const row of report.rows) {
    const e = byOrg.get(row.organisationId) ?? { name: row.organisationName, rows: [] }
    e.rows.push(row)
    byOrg.set(row.organisationId, e)
  }

  if (byOrg.size === 0) {
    w.none('No dashcam faults detected.')
  }

  const cols: Col[] = [
    { w: 32 * MM },              // Plate
    { w: 0, wrap: true },        // Unit name (flex)
    { w: 18 * MM, align: 'center' },  // Channels
    { w: 24 * MM, align: 'center' },  // Last alarm
    { w: 20 * MM, align: 'center' },  // Days silent
    { w: 36 * MM },              // Status
  ]
  const head = ['Plate', 'Unit', 'Channels', 'Last alarm', 'Days silent', 'Status']

  for (const { name, rows } of byOrg.values()) {
    w.h2(name, `${rows.length} unit${rows.length === 1 ? '' : 's'}`)
    const tableRows: Cell[][] = rows.map(r => [
      { text: r.plate, bold: true },
      { text: r.name },
      { text: String(r.channels), },
      { text: r.lastAlarmAt ? dmy(r.lastAlarmAt) : '—', color: r.lastAlarmAt ? C.ink : C.mut },
      { text: r.daysSinceAlarm != null ? String(r.daysSinceAlarm) : '—', color: r.daysSinceAlarm != null && r.daysSinceAlarm > report.faultDays ? C.flag : C.ink },
      { text: REASON_LABEL[r.reason], color: reasonColor(r.reason), bold: true },
    ])
    w.table(cols, head, tableRows)
    w.y += 3 * MM
  }

  // ── Footer ───────────────────────────────────────────────────────────────
  const pageCount = doc.bufferedPageRange().count
  for (let i = 0; i < pageCount; i++) {
    doc.switchToPage(i)
    doc.font(F.reg).fontSize(7).fillColor(C.mut)
      .text(
        `Page ${i + 1} of ${pageCount}   ·   ${reportNo}   ·   Generated ${date}   ·   OGC Monitoring`,
        SIDE, sheet.bottom + 3 * MM, { width: body, align: 'center', lineBreak: false },
      )
  }

  doc.end()
  return done
}

/**
 * How much a long Movements range actually costs.
 *
 * The page reads ONE request per fleet day, in order. Raising the cap from 7
 * days to 31 therefore multiplies the run, and the only honest way to say by
 * how much is to run the real service against the live database.
 *
 * READ-ONLY: it calls getMovementReport, which is a SELECT path, once per day,
 * one at a time. Nothing is written, nothing is cached, no PDF is drawn.
 * Per the local-tools guide, the service is timed directly — a browser cannot
 * show real speed through the tunnel.
 *
 * Usage (needs the read-only tunnel on 127.0.0.1:15432):
 *   DOTENV_CONFIG_PATH=.env npx tsx prisma/time-movements.ts --org=SUKARI --days=7
 */
import 'dotenv/config'
import { prisma } from '../src/lib/prisma.js'
import { getMovementReport } from '../src/modules/reports/movement-report.service.js'

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d
const ORG_CODE = arg('org', 'SUKARI').toUpperCase()
const DAYS = Number(arg('days', '7'))

const H = 3_600_000
const EAT = 3 * H
/** Midnight in Nairobi, n days back. */
const dayStart = (back: number) => {
  const key = new Date(Date.now() + EAT - back * 24 * H).toISOString().slice(0, 10)
  return Date.parse(`${key}T00:00:00Z`) - EAT
}

async function main () {
  const org = await prisma.organisation.findFirst({
    where: { OR: [{ code: ORG_CODE }, { name: { contains: ORG_CODE, mode: 'insensitive' } }] },
    select: { id: true, code: true, name: true },
  })
  if (!org) throw new Error(`No organisation matching ${ORG_CODE}`)
  console.log(`${org.name} — ${DAYS} day(s), one request each, 00:00–24:00 EAT\n`)

  const times: number[] = []
  let bytes = 0
  let rows = 0

  for (let back = DAYS; back >= 1; back--) {
    const from = dayStart(back)
    const to = Math.min(from + 24 * H, Date.now())
    const t0 = Date.now()
    const report = await getMovementReport(org.id, { from, to }, null, Date.now(), { offline: false })
    const ms = Date.now() - t0

    // What the page would hold, and post back for the PDF.
    const size = Buffer.byteLength(JSON.stringify(report))
    const n = report.groups.reduce((s: number, g: { rows: unknown[] }) => s + g.rows.length, 0)
    times.push(ms)
    bytes += size
    rows += n
    console.log(`${new Date(from + EAT).toISOString().slice(0, 10)}  ${String(ms).padStart(6)} ms  ` +
      `${String(n).padStart(4)} rows  ${(size / 1024).toFixed(0).padStart(5)} KB  ${report.groups.length} groups`)
  }

  const total = times.reduce((a, b) => a + b, 0)
  const sorted = [...times].sort((a, b) => a - b)
  console.log(`\n${DAYS} days: ${(total / 1000).toFixed(1)} s total, ` +
    `${Math.round(total / times.length)} ms median-ish avg, slowest ${sorted[sorted.length - 1]} ms`)
  console.log(`rows ${rows}, JSON ${(bytes / 1024 / 1024).toFixed(2)} MB  ` +
    `(the PDF POST body; the route's limit is what app.ts sets)`)
  console.log(`\nAt this rate a 31-day run reads about ${((total / DAYS) * 31 / 1000).toFixed(0)} s ` +
    `of report data, plus one distance-and-fuel read per day on top.`)
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1 })
  .finally(() => prisma.$disconnect())

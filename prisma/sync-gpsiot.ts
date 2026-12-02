/**
 * Register the gpsiot.net ("NTSA") devices as vehicles (operator, 2026-12-02).
 *
 *   npm run sync:gpsiot              # DRY RUN — reads, writes nothing
 *   npm run sync:gpsiot -- --apply   # writes
 *   npm run sync:gpsiot -- --apply --active     # and shows them on the map
 *   npm run sync:gpsiot -- --org=MENENGAI --group=NTSA
 *
 * Dry run is the default on purpose: this creates ~213 vehicles in a live
 * customer's fleet, which is immediately visible to them.
 *
 * ## How it stays out of Wialon's way
 *
 * Keys are namespaced, following the convention already in this codebase:
 *
 *   external_id = gpsiot:<AssetId>    the logical unit; survives a box swap
 *   device_id   = gpsiot:<IMEI>       the ingest key the poller matches on
 *
 * That is what keeps the two providers apart, and it is not decorative:
 * `wialon.registry-sync` scopes its deactivation sweep to
 * `external_id startsWith 'wialon:'`, so a Menengai Wialon sync cannot switch
 * these units off, and the poller's device cache is keyed by the namespaced
 * `device_id`, so frames can never be attributed to the wrong provider.
 *
 * ## What it refuses to do
 *
 * · It never touches a vehicle that is not its own (`gpsiot:`). A plate that
 *   already exists — under any organisation — is REPORTED AND SKIPPED, never
 *   adopted, re-keyed or overwritten. `registration_plate` is globally unique,
 *   so a collision means the truck is already tracked by something else, and
 *   deciding what that means is a person's job, not a script's.
 * · It never invents a plate. An asset named "BCE TST" has no registration in
 *   it and does not become a vehicle.
 * · It never deactivates anything. A device that disappears from gpsiot is
 *   left alone and reported, because "gone from the API" and "sold" are
 *   different things.
 */

import { readFileSync } from 'node:fs'

import { prisma } from '../src/lib/prisma.js'
import { listDevices, gpsiotAvailable } from '../src/providers/gpsiot/gpsiot.client.js'
import { plateFromName, plateKey, deviceKeyFor, externalKeyFor } from '../src/providers/gpsiot/gpsiot.normalise.js'

const argv = process.argv.slice(2)
const flag = (name: string): boolean => argv.includes(`--${name}`)
const opt = (name: string, fallback: string): string =>
  argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=') ?? fallback

const APPLY = flag('apply')
const ACTIVE = flag('active')
const ORG_CODE = opt('org', 'MENENGAI')
const GROUP_CODE = opt('group', 'NTSA')
const GROUP_NAME = opt('group-name', 'NTSA trackers')
const VEHICLE_TYPE = opt('type', 'TRUCK')
/**
 * `--only=<file>` restricts the run to the plates in that file, so a batch
 * issued by the operator is created and nothing else is swept up alongside it.
 * Any format: plates are picked out by pattern, one or many per line.
 */
const ONLY_FILE = opt('only', '')

interface Candidate {
  assetId: string
  imei: string
  name: string
  plate: string
  model: string
}

async function main(): Promise<void> {
  console.log(`\ngpsiot → vehicles   ${APPLY ? 'APPLY' : 'DRY RUN (nothing will be written)'}`)
  console.log(`organisation ${ORG_CODE} · group ${GROUP_CODE} · type ${VEHICLE_TYPE}` +
    (APPLY ? ` · created ${ACTIVE ? 'ACTIVE (visible on the map)' : 'INACTIVE (hidden until activated)'}` : ''))

  if (!gpsiotAvailable()) {
    console.error('\ngpsiot is not configured (GPSIOT_BASE_URL / GPSIOT_KEY / GPSIOT_SECRET).')
    process.exit(1)
  }

  const org = await prisma.organisation.findUnique({
    where: { code: ORG_CODE }, select: { id: true, code: true, name: true },
  })
  if (!org) {
    console.error(`\nNo organisation with code ${ORG_CODE}.`)
    process.exit(1)
  }
  console.log(`\norganisation: ${org.name} (${org.code})`)

  // ── an issued batch, where one was given ─────────────────────────────────
  let only: Set<string> | null = null
  if (ONLY_FILE) {
    const text = readFileSync(ONLY_FILE, 'utf8').toUpperCase()
    only = new Set([...text.matchAll(/\b[A-Z]{3}\s*\d{3}\s*[A-Z]\b/g)].map((m) => plateKey(m[0])))
    if (!only.size) {
      console.error(`\nNo plates found in ${ONLY_FILE}.`)
      process.exit(1)
    }
    console.log(`restricted to the ${only.size} plate(s) in ${ONLY_FILE}`)
  }

  // ── what gpsiot offers ───────────────────────────────────────────────────
  const devices = await listDevices()
  const candidates: Candidate[] = []
  const unnamed: string[] = []
  const seenPlates = new Set<string>()
  for (const d of devices) {
    const plate = plateFromName(d.name)
    if (!plate) { if (!only) unnamed.push(d.name || d.imei); continue }
    seenPlates.add(plateKey(plate))
    if (only && !only.has(plateKey(plate))) continue
    candidates.push({ assetId: d.assetId, imei: d.imei, name: d.name, plate, model: d.model })
  }
  // A plate on the issued list that gpsiot does not carry has no device to
  // register. Said plainly here rather than left as a silent shortfall.
  if (only) {
    const missing = [...only].filter((k) => !seenPlates.has(k))
    if (missing.length) {
      console.log(`
  ${missing.length} plate(s) on the list are NOT on gpsiot at all — nothing to create:`)
      console.log(`    ${missing.join('  ')}`)
    }
  }
  console.log(`gpsiot devices linked to an asset: ${devices.length}`)
  console.log(`  with a readable registration    : ${candidates.length}`)
  console.log(`  without one (never created)     : ${unnamed.length}` +
    (unnamed.length ? `  → ${unnamed.join(', ')}` : ''))

  // Two gpsiot assets sharing a plate would fight over one unique row.
  const seen = new Map<string, Candidate>()
  const dupes: Array<[Candidate, Candidate]> = []
  for (const c of candidates) {
    const k = plateKey(c.plate)
    const first = seen.get(k)
    if (first) dupes.push([first, c])
    else seen.set(k, c)
  }
  if (dupes.length) {
    console.log(`\n  ${dupes.length} plate(s) appear on more than one gpsiot asset — the later one is skipped:`)
    for (const [a, b] of dupes.slice(0, 10)) console.log(`    ${a.plate}: "${a.name}" and "${b.name}"`)
  }

  // ── what we already hold ─────────────────────────────────────────────────
  const existing = await prisma.vehicle.findMany({
    select: {
      id: true, registrationPlate: true, name: true, externalId: true, deviceId: true,
      isActive: true, organisation: { select: { code: true } },
    },
  })
  const byPlate = new Map(existing.map((v) => [plateKey(v.registrationPlate), v]))
  const byExternal = new Map(existing.filter((v) => v.externalId).map((v) => [v.externalId!, v]))

  const toCreate: Candidate[] = []
  const alreadyOurs: Array<{ c: Candidate; current: typeof existing[number] }> = []
  const collisions: Array<{ c: Candidate; held: typeof existing[number] }> = []

  for (const c of seen.values()) {
    const mine = byExternal.get(externalKeyFor(c.assetId))
    if (mine) { alreadyOurs.push({ c, current: mine }); continue }
    const held = byPlate.get(plateKey(c.plate))
    if (held) { collisions.push({ c, held }); continue }
    toCreate.push(c)
  }

  console.log('\n── what this would do ' + '─'.repeat(46))
  console.log(`  create            ${String(toCreate.length).padStart(4)}`)
  console.log(`  already registered${String(alreadyOurs.length).padStart(4)}  (external_id already gpsiot:…)`)
  console.log(`  SKIP, plate taken ${String(collisions.length).padStart(4)}`)

  if (collisions.length) {
    const byOrg = new Map<string, number>()
    const byProvider = new Map<string, number>()
    for (const { held } of collisions) {
      const code = held.organisation?.code ?? '(none)'
      byOrg.set(code, (byOrg.get(code) ?? 0) + 1)
      const p = (held.externalId ?? '').split(':')[0] || '(no external id)'
      byProvider.set(p, (byProvider.get(p) ?? 0) + 1)
    }
    console.log('\n  Plates already held, by organisation:')
    for (const [code, n] of [...byOrg].sort((a, b) => b[1] - a[1])) console.log(`    ${code.padEnd(14)} ${n}`)
    console.log('  …and by what currently tracks them:')
    for (const [p, n] of [...byProvider].sort((a, b) => b[1] - a[1])) console.log(`    ${p.padEnd(14)} ${n}`)
    console.log('\n  First 15:')
    for (const { c, held } of collisions.slice(0, 15)) {
      console.log(`    ${c.plate.padEnd(9)} wanted by "${c.name.slice(0, 22).padEnd(22)}" · ` +
        `held by ${held.organisation?.code ?? '?'} "${held.name.slice(0, 18)}" ` +
        `${held.isActive ? 'active' : 'inactive'} ${held.externalId ?? '-'}`)
    }
    console.log('\n  These are NOT created and NOT modified. A shared plate means the')
    console.log('  truck is already tracked; which source should own it is a decision.')
  }

  // Which HARDWARE collides and which does not. On the Menengai account the
  // split is the whole story: the Teltonika boxes are trucks Wialon already
  // tracks, while the speed limiters are devices we have never seen.
  const tally = (list: Candidate[]): string => {
    const m = new Map<string, number>()
    for (const c of list) m.set(c.model || '(none)', (m.get(c.model || '(none)') ?? 0) + 1)
    return [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(' · ')
  }
  console.log(`\n  device model, already held : ${tally(collisions.map((x) => x.c)) || '—'}`)
  console.log(`  device model, would create : ${tally(toCreate) || '—'}`)

  if (toCreate.length) {
    console.log('\n  First 10 that would be created:')
    for (const c of toCreate.slice(0, 10)) {
      console.log(`    ${c.plate.padEnd(9)} ${externalKeyFor(c.assetId).padEnd(20)} ` +
        `${deviceKeyFor(c.imei).padEnd(22)} ${c.model}`)
    }
  }

  if (!APPLY) {
    console.log('\nDRY RUN — nothing was written. Add --apply to create them.')
    return
  }

  // ── write ────────────────────────────────────────────────────────────────
  const group = await prisma.vehicleGroup.upsert({
    where: { organisationId_code: { organisationId: org.id, code: GROUP_CODE } },
    create: { organisationId: org.id, code: GROUP_CODE, name: GROUP_NAME },
    update: {},
    select: { id: true, code: true },
  })
  console.log(`\ngroup ${group.code} ready`)

  let created = 0
  const failed: Array<{ plate: string; error: string }> = []
  for (const c of toCreate) {
    try {
      await prisma.vehicle.create({
        data: {
          organisationId: org.id,
          vehicleGroupId: group.id,
          name: c.plate,
          registrationPlate: c.plate,
          deviceId: deviceKeyFor(c.imei),
          externalId: externalKeyFor(c.assetId),
          vehicleType: VEHICLE_TYPE,
          model: c.model || null,
          isActive: ACTIVE,
        },
      })
      created++
    } catch (err) {
      failed.push({ plate: c.plate, error: err instanceof Error ? err.message.split('\n')[0]! : String(err) })
    }
  }

  console.log(`\ncreated ${created} vehicle(s)${ACTIVE ? '' : ' (inactive — activate them to show on the map)'}`)
  if (failed.length) {
    console.log(`${failed.length} failed:`)
    for (const f of failed.slice(0, 10)) console.log(`  ${f.plate}: ${f.error}`)
  }
  console.log('\nUndo: delete the vehicles whose external_id starts with "gpsiot:".')
}

main()
  .catch((err) => { console.error('\nFAILED:', err instanceof Error ? err.message : err); process.exit(1) })
  .finally(() => { void prisma.$disconnect() })

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/modules/repairs/repairs.repository.js', () => ({ findAssignees: vi.fn() }))

import { prismaMock } from '../helpers/prisma.mock.js'
import { findAssignees } from '../../src/modules/repairs/repairs.repository.js'
import {
  factoryCodesFor, technicianChoices, factorySuiteTechnician, setTechnicianClient,
} from '../../src/modules/repairs/factorysuite-technicians.js'
import { technicianSection, technicianOf, EVENT_TYPES, PROBE_TECHNICIAN_ASSIGNED } from '../../src/modules/integration-events/integration-events.js'
import { assessmentSchema, workshopAssignSchema } from '../../src/modules/repairs/repairs.workflow.schema.js'
import { RaiFactorySuiteClient } from '../../src/providers/raifactorysuite/raifactorysuite.client.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = prismaMock as any

function fakeClient(byCode: Record<string, unknown[] | Error>) {
  const calls: string[] = []
  const c = Object.create(RaiFactorySuiteClient.prototype) as RaiFactorySuiteClient
  Object.defineProperty(c, 'isConfigured', { get: () => true })
  c.listSensorTechnicians = async (code: string) => {
    calls.push(code)
    const v = byCode[code]
    if (v instanceof Error) throw v
    return (v ?? []) as never
  }
  return { c, calls }
}

const mufindi = [
  { id: 't2', name: 'Zawadi Mrema ', email: 'Zawadi@mpm.co.tz', factoryCode: 'MUFINDI PAPER MILLS' },
  { id: 't1', name: 'Amani Juma', email: 'amani@mpm.co.tz', factoryCode: 'MUFINDI PAPER MILLS' },
]

beforeEach(() => {
  vi.mocked(findAssignees).mockResolvedValue([
    { id: 'u1', fullName: 'Zawadi Mrema', email: 'zawadi@mpm.co.tz' },
    { id: 'u2', fullName: 'Juma Office', email: 'juma@x.co' },
  ] as never)
})

describe('factoryCodesFor', () => {
  it('maps an organisation to the factories it runs, and tries its own code', () => {
    setTechnicianClient(null)
    expect(factoryCodesFor('KASULU')).toEqual(['MUFINDI PAPER MILLS', 'KASULU'])
    expect(factoryCodesFor('SUKARI')).toEqual(['NDHIWA', 'SUKARI'])
    expect(factoryCodesFor('KABRAS')).toEqual(['KABRAS'])
  })
})

describe('technicianChoices', () => {
  it('lists FactorySuite technicians by name, linked to an account by email, beside the accounts', async () => {
    const { c, calls } = fakeClient({ 'MUFINDI PAPER MILLS': mufindi, KASULU: new Error('RaiFactorySuite /sensor-technicians?factoryCode=KASULU responded 400') })
    setTechnicianClient(c)
    p.organisation.findUnique.mockResolvedValue({ code: 'KASULU' })
    const out = await technicianChoices('org-k')
    expect(calls).toEqual(['MUFINDI PAPER MILLS', 'KASULU'])
    expect(out.factorySuiteOk).toBe(true)
    expect(out.factorySuite.map((t) => [t.id, t.name, t.userId])).toEqual([['t1', 'Amani Juma', null], ['t2', 'Zawadi Mrema', 'u1']])
    expect(out.accounts).toHaveLength(2)

    // Cached, and the unknown code is not asked again.
    await technicianChoices('org-k')
    expect(calls).toEqual(['MUFINDI PAPER MILLS', 'KASULU'])
    expect(factoryCodesFor('KASULU')).toEqual(['MUFINDI PAPER MILLS'])
  })

  it('says when FactorySuite could not be read, and keeps the accounts', async () => {
    const { c } = fakeClient({ NDHIWA: new Error('RaiFactorySuite /sensor-technicians responded 502') })
    setTechnicianClient(c)
    p.organisation.findUnique.mockResolvedValue({ code: 'SUKARI' })
    const out = await technicianChoices('org-s')
    expect(out.factorySuiteOk).toBe(false)
    expect(out.factorySuite).toEqual([])
    expect(out.accounts).toHaveLength(2)
  })

  it('finds one technician only on this organisation\'s register', async () => {
    const { c } = fakeClient({ 'MUFINDI PAPER MILLS': mufindi })
    setTechnicianClient(c)
    p.organisation.findUnique.mockResolvedValue({ code: 'KASULU' })
    expect((await factorySuiteTechnician('org-k', 't1'))?.email).toBe('amani@mpm.co.tz')
    expect(await factorySuiteTechnician('org-k', 'nobody')).toBeNull()
  })
})

describe('technician picks', () => {
  it('takes a FactorySuite id, an account or a typed name, and refuses none', () => {
    expect(workshopAssignSchema.safeParse({ factorySuiteId: 't1' }).success).toBe(true)
    expect(workshopAssignSchema.safeParse({ technicianId: 'u1' }).success).toBe(true)
    expect(workshopAssignSchema.safeParse({ name: 'Baraka' }).success).toBe(true)
    expect(workshopAssignSchema.safeParse({ name: '  ' }).success).toBe(false)
    expect(workshopAssignSchema.safeParse({}).success).toBe(false)
  })
  it('lets the assessment carry the technician, and still records one without', () => {
    expect(assessmentSchema.safeParse({ roadworthy: true, intervention: 'workshop', technician: { factorySuiteId: 't1' } }).success).toBe(true)
    expect(assessmentSchema.safeParse({ roadworthy: true, intervention: 'workshop' }).success).toBe(true)
    expect(assessmentSchema.safeParse({ roadworthy: true, intervention: 'workshop', technician: {} }).success).toBe(false)
  })
})

describe('the technician in the ticket events', () => {
  const claimer = { id: 'u9', fullName: 'Support Tech', email: 'support@ct.co', phone: null, employeeId: null }
  const none = { workshopTechnicianName: null, workshopTechnicianEmail: null, workshopTechnicianFsId: null, workshopTechnician: null }
  const at = new Date('2026-12-21T10:00:00Z')

  it('names the assigned FactorySuite technician, email first', () => {
    const t = technicianSection({
      assignedTo: claimer, assignedAt: at, workshopTechnician: null,
      workshopTechnicianName: 'Amani Juma', workshopTechnicianEmail: 'amani@mpm.co.tz', workshopTechnicianFsId: 't1',
    }, at)
    expect(t).toMatchObject({ id: 't1', name: 'Amani Juma', email: 'amani@mpm.co.tz', source: 'factorysuite', assigned: true })
  })
  it('names an account holder, or a typed name with no email', () => {
    expect(technicianSection({ ...none, assignedTo: claimer, assignedAt: at, workshopTechnician: claimer, workshopTechnicianName: 'Support Tech' }, at))
      .toMatchObject({ id: 'u9', email: 'support@ct.co', source: 'account', assigned: true })
    expect(technicianSection({ ...none, assignedTo: claimer, assignedAt: at, workshopTechnicianName: 'Baraka' }, at))
      .toMatchObject({ id: null, name: 'Baraka', email: null, source: 'named' })
  })
  it('falls back to whoever accepted the job until someone is assigned', () => {
    expect(technicianSection({ ...none, assignedTo: claimer, assignedAt: at }, at)).toMatchObject({ id: 'u9', assigned: false })
    expect(technicianSection({ ...none, assignedTo: null, assignedAt: null }, at)).toBeNull()
  })
  it('reads the one who accepted from new and old payloads alike', () => {
    expect(technicianOf({ technician: { id: 't1' }, supportTechnician: { id: 'u9' } })).toBe('u9')
    expect(technicianOf({ technician: { id: 'u9' } })).toBe('u9')
    expect(technicianOf({ technician: { id: 't1' }, supportTechnician: null })).toBeNull()
  })
  it('publishes the assignment as its own event type', () => {
    expect(EVENT_TYPES).toContain(PROBE_TECHNICIAN_ASSIGNED)
  })
})

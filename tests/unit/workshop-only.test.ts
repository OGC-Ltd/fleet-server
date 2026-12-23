/**
 * Workshop only (operator, 2026-12-23): a technician whose only role is Technician, and anyone in the
 * ControlTech group, sees the Workshop page and nothing else; Technician AND another role sees what
 * the roles give. Cases from the live accounts that day.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/redis.js', () => ({
  getCacheRedis: () => null,
  getQueueRedis: () => null,
  isRedisConfigured: () => false,
  CACHE_DB: 0,
  QUEUE_DB: 1,
  disconnectRedis: async () => {},
}))

import { prismaMock } from '../helpers/prisma.mock.js'
import {
  applyPersonalGrants, can, limitToWorkshop, permissionsIn, resolveSubject, workshopOnlyKeeps,
  type OrgGrant, type PersonalGrant,
} from '../../src/lib/authz/subject.js'
import { FLAGGED_ONLY, WILDCARD } from '../../src/lib/permissions.js'

const MUFINDI = 'org_mufindi'
const SUKARI = 'org_sukari'

/** The Technician role as it stands on every organisation (2026-12-23). */
const TECHNICIAN = [
  'fleet:load_status', 'fleet:status_counts', 'fuel_theft:triage', 'map:arrivals', 'map:custom_geos', 'map:filter',
  'map:geofences', 'map:layers', 'map:read', 'map:traffic', 'map:weather', 'notification:all_events',
  'notification:read', 'notification:repair_flags', 'notification:repair_tickets', 'repair:assess', 'repair:claim',
  'repair:create', 'repair:parts_source', 'repair:read', 'repair:resolve', 'repair:take_jobs', 'sensor:read',
  'telemetry:read', 'user:read_all', FLAGGED_ONLY, 'vehicle:read',
]
const WORKSHOP_KEPT = [
  'notification:read', 'notification:repair_flags', 'notification:repair_tickets', 'repair:assess', 'repair:claim',
  'repair:create', 'repair:parts_source', 'repair:read', 'repair:resolve', 'repair:take_jobs', FLAGGED_ONLY,
].sort()
const ADMIN = ['analytics:read', 'driver:read', 'fuel_audit:read', 'fuel_filling:read', 'gate_log:read', 'map:read', 'repair:read', 'sensor:read', 'user:read', 'weighbridge:read']

const org = (...slugs: string[]): OrgGrant => ({ permissions: new Set(slugs), vehicleIds: null })
const into = (orgs: Record<string, string[]>, platform: string[] = []) => ({
  platformPermissions: new Set(platform),
  orgs: new Map(Object.entries(orgs).map(([id, s]) => [id, org(...s)])),
})
const held = (x: ReturnType<typeof into>, id: string) => [...x.orgs.get(id)!.permissions].sort()

describe('what a Workshop-only person keeps', () => {
  it('the repair workflow, the bell’s repair notices and the restriction; no page, no operations feed', () => {
    expect(TECHNICIAN.filter(workshopOnlyKeeps).sort()).toEqual(WORKSHOP_KEPT)
    for (const page of ['map:read', 'sensor:read', 'fuel_audit:read', 'alerts:read', 'analytics:read', 'driver:read', 'work_plans:read',
      'factory_fuel:read', 'gate_log:read', 'weighbridge:read', 'planner:read', 'fuel_filling:read', 'logbook:read', 'user:read',
      'dashboard:read', 'fuel_theft:read', 'notification:all_events', 'telemetry:read', 'vehicle:read']) {
      expect(workshopOnlyKeeps(page)).toBe(false)
    }
    expect(workshopOnlyKeeps('security_case:read')).toBe(true)
  })
})

describe('limitToWorkshop', () => {
  it('ControlTech (CT Support): Workshop only, in every organisation', () => {
    const x = into({ [MUFINDI]: TECHNICIAN, [SUKARI]: TECHNICIAN })
    limitToWorkshop(x, [{ organisationId: MUFINDI, slug: 'technician' }, { organisationId: SUKARI, slug: 'technician' }], ['controltech'])
    expect(held(x, MUFINDI)).toEqual(WORKSHOP_KEPT)
    expect(held(x, SUKARI)).toEqual(WORKSHOP_KEPT)
  })

  it('ControlTech with another role is still Workshop only, platform rights included', () => {
    const x = into({ [MUFINDI]: [...TECHNICIAN, ...ADMIN] }, ['report:read', 'repair:read'])
    limitToWorkshop(x, [{ organisationId: MUFINDI, slug: 'technician' }, { organisationId: MUFINDI, slug: 'admin' }, { organisationId: null, slug: 'director' }], ['controltech'])
    expect(held(x, MUFINDI)).toEqual(WORKSHOP_KEPT)
    expect([...x.platformPermissions]).toEqual(['repair:read'])
  })

  it('QA (Technician only, not ControlTech): Workshop only', () => {
    const x = into({ [MUFINDI]: TECHNICIAN })
    limitToWorkshop(x, [{ organisationId: MUFINDI, slug: 'technician' }], ['raigroup', 'offgrid'])
    expect(held(x, MUFINDI)).toEqual(WORKSHOP_KEPT)
  })

  it('the mufindi login (Admin, System Admin and Technician): keeps what its roles give', () => {
    const x = into({ [MUFINDI]: [...TECHNICIAN, ...ADMIN] })
    const before = held(x, MUFINDI)
    limitToWorkshop(x, ['admin', 'system_admin', 'technician'].map((slug) => ({ organisationId: MUFINDI, slug })), ['mufindi'])
    expect(held(x, MUFINDI)).toEqual(before)
  })

  it('Technician in one organisation, another role in the other: limited only where Technician is all they hold', () => {
    const x = into({ [MUFINDI]: TECHNICIAN, [SUKARI]: ['map:read', 'analytics:read', 'repair:read'] })
    limitToWorkshop(x, [{ organisationId: MUFINDI, slug: 'technician' }, { organisationId: SUKARI, slug: 'supervisor' }], [])
    expect(held(x, MUFINDI)).toEqual(WORKSHOP_KEPT)
    expect(held(x, SUKARI)).toEqual(['analytics:read', 'map:read', 'repair:read'])
  })

  it('a platform role is another role: a technician who also holds one is not limited', () => {
    const x = into({ [MUFINDI]: TECHNICIAN }, ['report:read'])
    limitToWorkshop(x, [{ organisationId: MUFINDI, slug: 'technician' }, { organisationId: null, slug: 'director' }], [])
    expect(held(x, MUFINDI)).toEqual([...TECHNICIAN].sort())
  })

  it('HOD (Technician only, with personal allows and denials): the allows do not widen it', () => {
    const x = { isPlatform: false, ...into({ [MUFINDI]: TECHNICIAN }) }
    applyPersonalGrants([
      ...['alerts:read', 'analytics:read', 'dashboard:read'].map((slug): PersonalGrant => ({ organisationId: null, effect: 'allow', permission: { slug } })),
      ...['repair:read', 'sensor:read'].map((slug): PersonalGrant => ({ organisationId: null, effect: 'deny', permission: { slug } })),
    ], x)
    limitToWorkshop(x, [{ organisationId: MUFINDI, slug: 'technician' }], ['mufindi', 'offgrid'])
    expect(held(x, MUFINDI)).toEqual(WORKSHOP_KEPT.filter((s) => s !== 'repair:read'))
  })

  it('never limits the holder of the wildcard', () => {
    const x = into({ [MUFINDI]: TECHNICIAN }, [WILDCARD])
    limitToWorkshop(x, [{ organisationId: MUFINDI, slug: 'technician' }], ['controltech'])
    expect(held(x, MUFINDI)).toEqual([...TECHNICIAN].sort())
  })

  it('a membership with no role is left alone', () => {
    const x = into({ [MUFINDI]: ['map:read'] })
    limitToWorkshop(x, [], [])
    expect(held(x, MUFINDI)).toEqual(['map:read'])
  })
})

describe('resolveSubject: the rule reaches every check', () => {
  const setup = (roles: Array<[string | null, string, string[]]>, groups: string[]) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const p = prismaMock as any
    p.orgMembership.findMany.mockResolvedValue([MUFINDI, SUKARI].map((organisationId) => ({ organisationId, allVehicles: true, vehicleScopes: [] })))
    p.userRole.findMany.mockResolvedValue(roles.map(([organisationId, slug, slugs]) => ({ role: { organisationId, slug, permissions: slugs.map((s) => ({ permission: { slug: s } })) } })))
    p.vehicle.findMany.mockResolvedValue([])
    p.userPermissionGrant.findMany.mockResolvedValue([])
    p.userGroupMembership.findMany.mockResolvedValue(groups.map((slug) => ({ group: { slug } })))
    p.repairReportItem.findMany.mockResolvedValue([])
  }
  beforeEach(() => { vi.clearAllMocks() })

  it('a ControlTech technician holds the Workshop and not Maintenance or the map', async () => {
    setup([[MUFINDI, 'technician', TECHNICIAN], [SUKARI, 'technician', TECHNICIAN]], ['controltech'])
    const s = await resolveSubject('ct-support')
    for (const id of [MUFINDI, SUKARI]) {
      expect(can(s, id, 'repair:read')).toBe(true)
      expect(can(s, id, 'sensor:read')).toBe(false)
      expect(can(s, id, 'map:read')).toBe(false)
      expect(can(s, id, 'notification:all_events')).toBe(false)
      expect([...permissionsIn(s, id)].sort()).toEqual(WORKSHOP_KEPT)
    }
  })

  it('Technician plus Admin keeps the admin pages', async () => {
    setup([[MUFINDI, 'technician', TECHNICIAN], [MUFINDI, 'admin', ADMIN]], ['mufindi'])
    const s = await resolveSubject('mufindi')
    expect(can(s, MUFINDI, 'sensor:read')).toBe(true)
    expect(can(s, MUFINDI, 'analytics:read')).toBe(true)
    expect(can(s, MUFINDI, 'user:read')).toBe(true)
  })
})

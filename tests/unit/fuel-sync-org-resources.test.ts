/**
 * Which organisations the fuel sync reads, and from which Wialon resource.
 *
 * An org missing from ORG_RESOURCES gets no fuel ledger at all — no fillings,
 * no drains, no feed items — however well its units are instrumented. Timsales
 * sat in exactly that state from onboarding (2026-10-07) to 2026-12-04.
 */

import { describe, it, expect, vi } from 'vitest'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { ORG_RESOURCES, resolveOrgFuelSources } from '../../src/modules/fuel/fuel-sync.service.js'
import { AQUAMIST_RESOURCE_ID, syncableOrgCodes } from '../../src/providers/wialon/wialon.account.js'

describe('the fuel sync org list', () => {
  it('covers every Wialon fleet', () => {
    const covered = new Set(ORG_RESOURCES.map(o => o.code))
    expect(syncableOrgCodes().filter(code => !covered.has(code))).toEqual([])
  })

  it("reads Timsales through Aquamist's per-unit template", async () => {
    prismaMock.organisation.findUnique.mockImplementation(
      ((q: { where: { code: string } }) => Promise.resolve({ id: `org_${q.where.code}` })) as never,
    )
    // Only Aquamist's resource answers here; the other orgs' resources come
    // back empty and are skipped.
    const client = {
      call: vi.fn(async () => ({
        items: [{
          id:  AQUAMIST_RESOURCE_ID,
          rep: { 1: { id: 1, n: 'Aquamist Advanced Fuel Analysis Report Per Vehicle', ct: 'avl_unit' } },
        }],
      })),
    }

    const sources = await resolveOrgFuelSources(client as never)

    expect(sources.filter(s => s.resourceId === AQUAMIST_RESOURCE_ID).map(s => s.code).sort())
      .toEqual(['AQUAMIST', 'TIMSALES'])
    expect(sources.find(s => s.code === 'TIMSALES')).toMatchObject({ orgId: 'org_TIMSALES', templateId: 1 })
  })
})

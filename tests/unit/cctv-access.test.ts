/**
 * The CCTV cameras are for directors and the Offgrid group only (operator,
 * 15 Dec 2026). No other role or right opens them.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/logger.js', () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }))

import { prismaMock, resetPrismaMock } from '../../src/lib/__mocks__/prisma.js'
import { maySeeCctv, isOffgridGroup, requireCctvViewer } from '../../src/modules/site-camera/cctv-access.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const person = (roles: string[], groups: { slug: string; name: string }[]) => (prismaMock.user.findUnique as any)
  .mockResolvedValue({ userRoles: roles.map((slug) => ({ role: { slug } })), groups: groups.map((group) => ({ group })) })

beforeEach(() => resetPrismaMock())

describe('who may see the CCTV cameras', () => {
  it('lets a director in', async () => {
    person(['director'], [])
    expect(await maySeeCctv('u1')).toBe(true)
  })

  it('lets anyone in the Offgrid group in, whatever the group is spelled', async () => {
    for (const g of [{ slug: 'offgrid', name: 'Offgrid' }, { slug: 'ogc-staff', name: 'Off-Grid Consulting' }, { slug: 'off-grid', name: 'Staff' }]) {
      person(['viewer'], [g])
      expect(await maySeeCctv('u1'), g.name).toBe(true)
    }
  })

  it('keeps everyone else out, administrators and other groups included', async () => {
    person(['super_admin', 'admin', 'manager'], [{ slug: 'kasulu', name: 'Kasulu staff' }, { slug: 'controltech', name: 'ControlTech' }])
    expect(await maySeeCctv('u1')).toBe(false)
  })

  it('keeps out a person it cannot find', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(prismaMock.user.findUnique as any).mockResolvedValue(null)
    expect(await maySeeCctv('gone')).toBe(false)
  })

  it('reads only live role grants', async () => {
    person([], [])
    await maySeeCctv('u1')
    const arg = prismaMock.user.findUnique.mock.calls[0]![0] as { select: { userRoles: { where: unknown } } }
    expect(arg.select.userRoles.where).toEqual({ revokedAt: null })
  })

  it('names the group by slug or name', () => {
    expect(isOffgridGroup({ slug: 'x', name: 'OFFGRID team' })).toBe(true)
    expect(isOffgridGroup({ slug: 'grid', name: 'Off' })).toBe(false)
  })

  it('answers 403 to the rest, and passes a director through', async () => {
    const next = vi.fn()
    person(['manager'], [])
    await requireCctvViewer({ user: { id: 'u1' } } as never, {} as never, next)
    expect(next.mock.calls[0]![0]).toMatchObject({ statusCode: 403 })
    next.mockReset()
    person(['director'], [])
    await requireCctvViewer({ user: { id: 'u1' } } as never, {} as never, next)
    expect(next).toHaveBeenCalledWith()
  })
})

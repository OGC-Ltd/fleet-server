/**
 * That the site-camera routes exist, at the paths the dashboard asks for, with
 * the rights they are meant to need.
 *
 * This is a cheap check and it catches the expensive mistake: a typo in a path
 * is invisible until someone opens a gate and gets the app's JSON 404, and a
 * route that reaches the handler without `requirePermission` is a hole nobody
 * sees at all. Reading the router's own stack asserts both without standing up
 * the server.
 */

import { describe, it, expect, vi } from 'vitest'

// The middleware are replaced with named no-ops so the stack can be read for
// WHICH guard was asked for, not just how many there are.
vi.mock('../../src/middleware/auth.js', () => ({
  authenticate: function authenticate() {},
  requireOrgAccess: function requireOrgAccess() {},
}))
vi.mock('../../src/middleware/authorize.js', () => ({
  requirePermission: (slug: string) => Object.assign(function requirePermission() {}, { slug }),
  requireVehicleInScope: function requireVehicleInScope() {},
}))
vi.mock('../../src/middleware/validate.js', () => ({
  validateBody: () => function validateBody() {},
  validateQuery: () => function validateQuery() {},
}))
vi.mock('../../src/modules/site-camera/cctv-access.js', () => ({
  requireCctvViewer: Object.assign(function requireCctvViewer() {}, { slug: 'cctv' }),
}))
vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))
vi.mock('../../src/config/env.js', () => ({ env: {} }))

import router from '../../src/modules/site-camera/site-camera.routes.js'

interface Layer {
  route?: {
    path: string
    methods: Record<string, boolean>
    stack: { name: string; handle: { slug?: string } }[]
  }
}

const routes = (router as unknown as { stack: Layer[] }).stack
  .filter((l) => l.route)
  .map((l) => ({
    method: Object.keys(l.route!.methods)[0],
    path: l.route!.path,
    perms: l.route!.stack.map((h) => h.handle?.slug).filter(Boolean),
  }))

const find = (method: string, path: string) =>
  routes.find((r) => r.method === method && r.path === path)

describe('site-camera routes', () => {
  it('offers exactly the five paths the dashboard knows about', () => {
    expect(routes.map((r) => `${r.method!.toUpperCase()} ${r.path}`).sort()).toEqual([
      'DELETE /site-plans/:site/cameras/:featureName',
      'GET /site-plans/:site/cameras',
      'GET /site-plans/:site/cameras/:featureName',
      'GET /site-plans/:site/cameras/:featureName/snapshot',
      'PUT /site-plans/:site/cameras/:featureName',
    ])
  })

  it('gates every read on map:layers', () => {
    for (const path of [
      '/site-plans/:site/cameras',
      '/site-plans/:site/cameras/:featureName',
      '/site-plans/:site/cameras/:featureName/snapshot',
    ]) {
      expect(find('get', path)?.perms, path).toEqual(['map:layers', 'cctv'])
    }
  })

  it('gates pairing and unpairing on organisation:update, not on a map right', () => {
    expect(find('put', '/site-plans/:site/cameras/:featureName')?.perms)
      .toEqual(['organisation:update', 'cctv'])
    expect(find('delete', '/site-plans/:site/cameras/:featureName')?.perms)
      .toEqual(['organisation:update', 'cctv'])
  })

  it('authenticates and scopes to the organisation before any handler', () => {
    for (const r of routes) {
      const layer = (router as unknown as { stack: Layer[] }).stack
        .find((l) => l.route?.path === r.path && l.route?.methods[r.method!])
      const names = layer!.route!.stack.map((h) => h.name)
      expect(names[0], `${r.method} ${r.path}`).toBe('authenticate')
      expect(names[1], `${r.method} ${r.path}`).toBe('requireOrgAccess')
    }
  })
})

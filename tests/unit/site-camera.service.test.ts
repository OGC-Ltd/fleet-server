/**
 * The camera on a site plan's gate.
 *
 * What is pinned here is the set of ways this feature could be quietly wrong
 * rather than visibly broken:
 *
 *   1. An unpaired gate is an ANSWER, not a failure. Twenty-seven of the
 *      twenty-eight survey points have no camera; if that read as an error the
 *      map would be full of them.
 *   2. A plan with many pairings reads the camera register ONCE. The whole
 *      reason the service takes a register rather than a camera at a time is
 *      that twenty-eight tiles must not become twenty-eight calls to a console
 *      sitting on a factory LAN behind a tunnel.
 *   3. `streamUrl` is NEVER an rtsps:// URL. No browser plays RTSPS, so a
 *      stream URL is handed out only when a relay is configured; the honest
 *      answer otherwise is null and a still.
 *   4. A console that does not answer must not fail the request. The plan has
 *      to keep drawing; each tile says "unavailable" on its own.
 *   5. Pairing checks the camera against the console BEFORE it writes, or a
 *      typo'd id becomes a broken tile discovered days later.
 *   6. A certificate that does not match the pin says so in its own words, and
 *      is not flattened into "not answering" — those are different problems and
 *      only one of them is a reason to call the factory.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/lib/prisma.js')
vi.mock('../../src/lib/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

const envMock = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('../../src/config/env.js', () => ({ env: new Proxy({}, {
  get: (_t, k: string) => envMock.current[k],
}) }))

// The provider has its own tests (tests/unit/unifi-provider.test.ts) and is
// mocked here on purpose: these assertions are about what the service DECIDES,
// not about how Protect is spoken to.
// Hoisted with the mock factory that uses it: vi.mock is lifted to the top of
// the file, so a class declared at module scope is not initialised yet.
const { FakeUnifiError } = vi.hoisted(() => ({
  FakeUnifiError: class FakeUnifiError extends Error {
    status: number
    site: string | undefined
    constructor(message: string, status: number, site?: string) {
      super(message)
      this.name = 'UnifiError'
      this.status = status
      this.site = site
    }
  },
}))
const unifi = vi.hoisted(() => ({
  available: true,
  listCameras: vi.fn(),
  cameraById: vi.fn(),
  snapshot:   vi.fn(),
}))
vi.mock('../../src/providers/unifi/index.js', () => ({
  UnifiError: FakeUnifiError,
  UNIFI_NOT_CONFIGURED: 1001,
  UNIFI_UNREACHABLE: 1002,
  UNIFI_TLS_PINNED: 1003,
  UNIFI_BAD_ANSWER: 1004,
  unifiAvailable: () => unifi.available,
  listCameras: (...a: unknown[]) => unifi.listCameras(...a),
  cameraById: (...a: unknown[]) => unifi.cameraById(...a),
  snapshot: (...a: unknown[]) => unifi.snapshot(...a),
}))

import { prismaMock, resetPrismaMock } from '../../src/lib/__mocks__/prisma.js'
import {
  getSiteCamera, getSitePlanCameras, getSiteCameraSnapshot,
  pairSiteCamera, unpairSiteCamera, relayStreamUrl,
} from '../../src/modules/site-camera/site-camera.service.js'

const ORG = 'org-1'

const camera = (over: Record<string, unknown> = {}) => ({
  id: 'cam-a', name: 'Main Gate North', model: 'G5 Bullet', mac: 'AA',
  state: 'CONNECTED', online: true,
  supportsHdSnapshot: true, hasPackageCamera: false,
  ...over,
})

beforeEach(() => {
  resetPrismaMock()
  envMock.current = {}
  unifi.available = true
  unifi.listCameras.mockReset()
  unifi.cameraById.mockReset()
  unifi.snapshot.mockReset()
})

describe('one gate', () => {
  it('reports no_camera with no message when nothing is paired', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue(null as never)
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.state).toBe('no_camera')
    expect(got.message).toBeNull()
    // Nothing is paired, so the console is never troubled.
    expect(unifi.cameraById).not.toHaveBeenCalled()
  })

  it('only looks for a pairing that is not disabled, and trims the name', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue(null as never)
    await getSiteCamera(ORG, 'nzoia', '  Main Gate  ')
    const where = prismaMock.siteCamera.findFirst.mock.calls[0]?.[0]?.where as Record<string, unknown>
    expect(where).toMatchObject({
      organisationId: ORG, site: 'nzoia', featureName: 'Main Gate', disabledAt: null,
    })
  })

  it('says not_configured but still names the paired camera', async () => {
    unifi.available = false
    prismaMock.siteCamera.findFirst.mockResolvedValue(
      { cameraId: 'cam-a', cameraName: 'Main Gate North' } as never)
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.state).toBe('not_configured')
    expect(got.cameraId).toBe('cam-a')
    expect(got.cameraName).toBe('Main Gate North')
  })

  it('is live with a snapshot, and NO stream url while no relay is configured', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'cam-a', cameraName: '' } as never)
    unifi.cameraById.mockResolvedValue(camera())
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.state).toBe('live')
    expect(got.hasSnapshot).toBe(true)
    expect(got.streamUrl).toBeNull()
    expect(got.model).toBe('G5 Bullet')
  })

  it('hands out the relay url, never an rtsps one, once a relay is set', async () => {
    envMock.current = { UNIFI_RELAY_URL: 'https://relay.example:1984/' }
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'cam-a', cameraName: '' } as never)
    unifi.cameraById.mockResolvedValue(camera())
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.streamUrl).toBe('https://relay.example:1984/api/ws?src=nzoia_cam-a')
    expect(got.streamUrl).not.toMatch(/^rtsps:/)
  })

  it('is offline, with no snapshot to ask for, when Protect says disconnected', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'cam-a', cameraName: '' } as never)
    unifi.cameraById.mockResolvedValue(camera({ state: 'DISCONNECTED', online: false }))
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.state).toBe('offline')
    expect(got.hasSnapshot).toBe(false)
    expect(got.streamUrl).toBeNull()
  })

  it('is unavailable when the console does not answer', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'cam-a', cameraName: '' } as never)
    unifi.cameraById.mockRejectedValue(new FakeUnifiError('boom', 1002, 'nzoia'))
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.state).toBe('unavailable')
    expect(got.message).toMatch(/not answering/i)
  })

  it('says a pinned certificate in its own words, not "not answering"', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'cam-a', cameraName: '' } as never)
    unifi.cameraById.mockRejectedValue(new FakeUnifiError('cert', 1003, 'nzoia'))
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.state).toBe('unavailable')
    expect(got.message).toMatch(/certificate/i)
    expect(got.message).not.toMatch(/not answering/i)
  })

  it('tells the operator when the paired camera has left the console', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'gone', cameraName: 'Old' } as never)
    unifi.cameraById.mockResolvedValue(null)
    const got = await getSiteCamera(ORG, 'nzoia', 'Main Gate')
    expect(got.state).toBe('no_camera')
    expect(got.message).toMatch(/no longer on this console/i)
  })
})

describe('a whole plan', () => {
  it('reads the register ONCE for many pairings', async () => {
    prismaMock.siteCamera.findMany.mockResolvedValue([
      { featureName: 'Main Gate',  cameraId: 'cam-a', cameraName: '' },
      { featureName: 'South Gate', cameraId: 'cam-b', cameraName: '' },
      { featureName: 'Cane WB',    cameraId: 'cam-c', cameraName: '' },
    ] as never)
    unifi.listCameras.mockResolvedValue([
      camera({ id: 'cam-a' }),
      camera({ id: 'cam-b', online: false, state: 'DISCONNECTED' }),
      camera({ id: 'cam-c' }),
    ])
    const got = await getSitePlanCameras(ORG, 'nzoia')
    expect(unifi.listCameras).toHaveBeenCalledTimes(1)
    expect(unifi.cameraById).not.toHaveBeenCalled()
    expect(got.cameras.map((c) => c.state)).toEqual(['live', 'offline', 'live'])
  })

  it('does not trouble the console at all when nothing is paired', async () => {
    prismaMock.siteCamera.findMany.mockResolvedValue([] as never)
    const got = await getSitePlanCameras(ORG, 'molo')
    expect(got.cameras).toEqual([])
    expect(unifi.listCameras).not.toHaveBeenCalled()
  })

  it('keeps answering when the console fails: every tile unavailable, no throw', async () => {
    prismaMock.siteCamera.findMany.mockResolvedValue([
      { featureName: 'Main Gate',  cameraId: 'cam-a', cameraName: '' },
      { featureName: 'South Gate', cameraId: 'cam-b', cameraName: '' },
    ] as never)
    unifi.listCameras.mockRejectedValue(new FakeUnifiError('down', 1002, 'nzoia'))
    const got = await getSitePlanCameras(ORG, 'nzoia')
    expect(got.cameras.map((c) => c.state)).toEqual(['unavailable', 'unavailable'])
    expect(got.message).toMatch(/not answering/i)
  })
})

describe('pairing', () => {
  it('refuses a camera the console does not have, and writes nothing', async () => {
    unifi.cameraById.mockResolvedValue(null)
    await expect(pairSiteCamera(ORG, 'nzoia', 'Main Gate', { cameraId: 'typo' }))
      .rejects.toThrow(/no camera typo/i)
    expect(prismaMock.siteCamera.upsert).not.toHaveBeenCalled()
  })

  it("stores Protect's own name over whatever was supplied", async () => {
    unifi.cameraById.mockResolvedValue(camera({ name: 'Gate 1 — North' }))
    prismaMock.siteCamera.upsert.mockResolvedValue({} as never)
    prismaMock.siteCamera.findFirst.mockResolvedValue(
      { cameraId: 'cam-a', cameraName: 'Gate 1 — North' } as never)
    await pairSiteCamera(ORG, 'nzoia', ' Main Gate ', { cameraId: 'cam-a', cameraName: 'whatever' })
    const call = prismaMock.siteCamera.upsert.mock.calls[0]?.[0] as unknown as
      { create: Record<string, unknown> }
    expect(call.create['cameraName']).toBe('Gate 1 — North')
    // Trimmed on the way in, so the key matches the geojson's own spelling.
    expect(call.create['featureName']).toBe('Main Gate')
  })

  it('stores an unchecked id when no console is configured, so pairings can be prepared', async () => {
    unifi.available = false
    prismaMock.siteCamera.upsert.mockResolvedValue({} as never)
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'cam-z', cameraName: '' } as never)
    const got = await pairSiteCamera(ORG, 'sukari', 'Main Gate', { cameraId: 'cam-z' })
    // Written without troubling a console that is not there...
    expect(prismaMock.siteCamera.upsert).toHaveBeenCalledTimes(1)
    expect(unifi.cameraById).not.toHaveBeenCalled()
    // ...and read back honestly: prepared, not working.
    expect(got.state).toBe('not_configured')
  })

  it('unpairing something unpaired is not an error', async () => {
    prismaMock.siteCamera.deleteMany.mockResolvedValue({ count: 0 } as never)
    await expect(unpairSiteCamera(ORG, 'nzoia', 'Nowhere')).resolves.toBeUndefined()
  })
})

describe('snapshots', () => {
  it('returns null when nothing is paired, and never asks Protect', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue(null as never)
    expect(await getSiteCameraSnapshot(ORG, 'nzoia', 'Main Gate')).toBeNull()
    expect(unifi.snapshot).not.toHaveBeenCalled()
  })

  it('passes the bytes and the content type straight through', async () => {
    prismaMock.siteCamera.findFirst.mockResolvedValue({ cameraId: 'cam-a', cameraName: '' } as never)
    unifi.snapshot.mockResolvedValue({ image: Buffer.from([0xff, 0xd8]), contentType: 'image/jpeg' })
    const got = await getSiteCameraSnapshot(ORG, 'nzoia', 'Main Gate')
    expect(got?.contentType).toBe('image/jpeg')
    expect(got?.image).toEqual(Buffer.from([0xff, 0xd8]))
  })
})

describe('relayStreamUrl', () => {
  it('is null with no relay, which is the state in production today', () => {
    envMock.current = {}
    expect(relayStreamUrl('nzoia', 'cam-a')).toBeNull()
  })

  it('escapes the stream name', () => {
    envMock.current = { UNIFI_RELAY_URL: 'https://r:1984' }
    expect(relayStreamUrl('nzoia', 'a b/c')).toBe('https://r:1984/api/ws?src=nzoia_a%20b%2Fc')
  })
})

/**
 * providers/unifi against Ubiquiti's documented contracts (Protect v7.3.70).
 *
 * Three things here are worth a test rather than a reading. The register is
 * typed in by installers and comes back over a tunnel, so its parsing has to
 * survive a shape nobody promised. The RTSPS URL is a credential, so it must
 * not be cached. And the certificate pin is the only thing standing between us
 * and an impostor on the tunnel, so it is exercised directly: `request` hands
 * Node a `checkServerIdentity`, and the test calls it with a matching and a
 * mismatching fingerprint.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'

const CONSOLES = [
  { site: 'nzoia',  url: 'https://10.9.0.1', apiKey: 'key-nzoia', fingerprint256: 'AA:BB:CC:DD' },
  // Neither a CA nor a fingerprint: providers/unifi will not talk to it.
  { site: 'kabras', url: 'https://10.9.1.1', apiKey: 'key-kabras' },
]

vi.mock('../../src/config/env.js', async (orig) => {
  const real = await orig<typeof import('../../src/config/env.js')>()
  return { ...real, env: { ...real.env, UNIFI_CONSOLES: CONSOLES } }
})

/** Every request the provider made, and the options it passed. */
interface Seen { method: string; path: string; headers: Record<string, unknown>; body: string; opts: any }
const seen: Seen[] = []

/** What the next request answers with. Set per test. */
let reply: { status: number; headers: Record<string, string>; body: string | Buffer } = {
  status: 200, headers: { 'content-type': 'application/json' }, body: '[]',
}

vi.mock('node:https', () => ({
  default: {
    request: (opts: any, onRes: (res: EventEmitter & { statusCode?: number; headers?: unknown }) => void) => {
      const chunks: string[] = []
      const req = new EventEmitter() as EventEmitter & { end: () => void; write: (c: unknown) => void; destroy: () => void }
      req.destroy = () => {}
      req.write = (c: unknown) => { chunks.push(String(c)) }
      req.end = () => {
        seen.push({ method: opts.method, path: opts.path, headers: opts.headers, body: chunks.join(''), opts })
        const res = new EventEmitter() as EventEmitter & { statusCode?: number; headers?: unknown }
        res.statusCode = reply.status
        res.headers = reply.headers
        onRes(res)
        res.emit('data', Buffer.isBuffer(reply.body) ? reply.body : Buffer.from(reply.body))
        res.emit('end')
      }
      return req
    },
  },
}))

const unifi = await import('../../src/providers/unifi/index.js')
const {
  unifiAvailable, unifiSites, listCameras, cameraById, rtspsUrl, snapshot,
  forgetCameras, UnifiError, UNIFI_NOT_CONFIGURED, UNIFI_TLS_PINNED, UNIFI_BAD_ANSWER,
} = unifi

/** The register as Protect's own response sample shapes it, trimmed. */
const REGISTER = [
  {
    id: 'cam-main-gate', modelKey: 'camera', state: 'CONNECTED', name: 'Main Gate North',
    type: 'G5 Bullet', mac: 'AABBCCDDEEFF', hasPackageCamera: false,
    featureFlags: { supportFullHdSnapshot: true },
  },
  // `name` is documented as an object; some firmwares ship it as one.
  {
    id: 'cam-weighbridge', modelKey: 'camera', state: 'DISCONNECTED', name: { name: 'Cane WB' },
    type: null, mac: '112233445566', hasPackageCamera: false,
    featureFlags: { supportFullHdSnapshot: false },
  },
  // No id: nothing downstream can use it.
  { modelKey: 'camera', state: 'CONNECTED', name: 'Ghost' },
]

const json = (body: unknown, status = 200) => {
  reply = { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

beforeEach(() => {
  seen.length = 0
  forgetCameras()
  json(REGISTER)
})

describe('which consoles are usable', () => {
  it('needs a pin: a console with no CA and no fingerprint is not configured', () => {
    expect(unifiAvailable('nzoia')).toBe(true)
    expect(unifiAvailable('kabras')).toBe(false)
    expect(unifiAvailable('sukari')).toBe(false)   // no row at all
    expect(unifiSites()).toEqual(['nzoia'])
  })

  it('refuses to reach an unpinned console rather than trusting it', async () => {
    await expect(listCameras('kabras')).rejects.toMatchObject({ status: UNIFI_NOT_CONFIGURED })
    await expect(listCameras('kabras')).rejects.toBeInstanceOf(UnifiError)
    expect(seen).toHaveLength(0)
  })
})

describe('the register', () => {
  it('asks the documented path with the key in a header', async () => {
    await listCameras('nzoia')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.method).toBe('GET')
    expect(seen[0]!.path).toBe('/proxy/protect/integration/v1/cameras')
    expect(seen[0]!.headers['X-API-Key']).toBe('key-nzoia')
  })

  it('reads a name whether it is a string or an object, and drops rows with no id', async () => {
    const cams = await listCameras('nzoia')
    expect(cams.map((c) => c.name)).toEqual(['Main Gate North', 'Cane WB'])
  })

  it('turns Protect state into the online flag the card asks about', async () => {
    const cams = await listCameras('nzoia')
    expect(cams[0]).toMatchObject({ state: 'CONNECTED', online: true, model: 'G5 Bullet' })
    expect(cams[1]).toMatchObject({ state: 'DISCONNECTED', online: false, model: null })
  })

  it('carries the HD-snapshot flag, which decides what snapshot may ask for', async () => {
    const cams = await listCameras('nzoia')
    expect(cams[0]!.supportsHdSnapshot).toBe(true)
    expect(cams[1]!.supportsHdSnapshot).toBe(false)
  })

  it('serves a second read from the cache, so opening a card is one call', async () => {
    await listCameras('nzoia')
    await listCameras('nzoia')
    await cameraById('nzoia', 'cam-main-gate')
    expect(seen).toHaveLength(1)
  })

  it('treats an answer that is not a list as a bad answer, not an empty site', async () => {
    json({ cameras: [] })
    await expect(listCameras('nzoia')).rejects.toMatchObject({ status: UNIFI_BAD_ANSWER })
  })

  it('passes Protect its own HTTP status up (a dead key is 401, not "no cameras")', async () => {
    json({ error: 'unauthorized' }, 401)
    await expect(listCameras('nzoia')).rejects.toMatchObject({ status: 401 })
  })
})

describe('the RTSPS URL', () => {
  it('posts the quality the design calls for and returns that URL', async () => {
    json({ low: 'rtsps://10.9.0.1:7441/abc?enableSrtp' })
    const url = await rtspsUrl('nzoia', 'cam-main-gate')
    expect(url).toBe('rtsps://10.9.0.1:7441/abc?enableSrtp')
    expect(seen[0]!.method).toBe('POST')
    expect(seen[0]!.path).toBe('/proxy/protect/integration/v1/cameras/cam-main-gate/rtsps-stream')
    expect(JSON.parse(seen[0]!.body)).toEqual({ qualities: ['low'] })
  })

  it('is never cached: it is a credential, and Protect rotates it', async () => {
    json({ low: 'rtsps://one' })
    await rtspsUrl('nzoia', 'cam-main-gate')
    json({ low: 'rtsps://two' })
    expect(await rtspsUrl('nzoia', 'cam-main-gate')).toBe('rtsps://two')
    expect(seen).toHaveLength(2)
  })

  it('reports a missing quality as no stream, not as success', async () => {
    json({ high: 'rtsps://not-what-we-asked-for' })
    expect(await rtspsUrl('nzoia', 'cam-main-gate')).toBeNull()
  })
})

describe('snapshots', () => {
  const jpeg = () => { reply = { status: 200, headers: { 'content-type': 'image/jpeg' }, body: Buffer.from([0xff, 0xd8, 0xff]) } }

  it('returns the bytes and the type the console gave', async () => {
    jpeg()
    const shot = await snapshot('nzoia', 'cam-main-gate')
    expect(shot.contentType).toBe('image/jpeg')
    expect([...shot.image]).toEqual([0xff, 0xd8, 0xff])
    expect(seen[0]!.path).toBe('/proxy/protect/integration/v1/cameras/cam-main-gate/snapshot')
  })

  it('asks for highQuality only where the camera says it works', async () => {
    await listCameras('nzoia')          // fills the flag cache for both cameras
    jpeg()
    await snapshot('nzoia', 'cam-main-gate', { highQuality: true })
    expect(seen.at(-1)!.path).toContain('highQuality=true')
    jpeg()
    await snapshot('nzoia', 'cam-weighbridge', { highQuality: true })
    expect(seen.at(-1)!.path).not.toContain('highQuality')
  })

  it('passes 503 up — the camera is booting or busy, which is an ordinary state', async () => {
    reply = { status: 503, headers: {}, body: '' }
    await expect(snapshot('nzoia', 'cam-main-gate')).rejects.toMatchObject({ status: 503 })
  })
})

describe('the certificate pin', () => {
  /** The checkServerIdentity the provider handed Node on the last request. */
  const check = async () => {
    await listCameras('nzoia')
    return seen[0]!.opts.checkServerIdentity as (h: string, c: { fingerprint256?: string }) => Error | undefined
  }

  it('accepts the configured certificate, however it is punctuated', async () => {
    const fn = await check()
    expect(fn('10.9.0.1', { fingerprint256: 'aa:bb:cc:dd' })).toBeUndefined()
    expect(fn('10.9.0.1', { fingerprint256: 'AABBCCDD' })).toBeUndefined()
  })

  it('fails the request on any other certificate', async () => {
    const fn = await check()
    const err = fn('10.9.0.1', { fingerprint256: 'FF:EE:DD:CC' })
    expect(err).toBeInstanceOf(UnifiError)
    expect(err).toMatchObject({ status: UNIFI_TLS_PINNED })
  })

  it('fails when the peer offers no fingerprint at all', async () => {
    const fn = await check()
    expect(fn('10.9.0.1', {})).toMatchObject({ status: UNIFI_TLS_PINNED })
  })
})

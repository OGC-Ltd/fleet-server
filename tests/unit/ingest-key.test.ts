import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'crypto'

vi.mock('../../src/lib/prisma.js')

import { prismaMock } from '../helpers/prisma.mock.js'
import { ingestAuth } from '../../src/middleware/ingestAuth.js'
import * as repo from '../../src/modules/api-keys/api-key.repository.js'
import { ingestKeyHashes, newIngestKey } from '../../src/lib/ingest-key.js'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

type Row = { id: string; organisationId: string; keyHash: string; isActive: boolean; expiresAt: Date | null }
let rows: Row[]

// The ingest_api_keys table, as far as ingestAuth reads it.
function serveRows() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  prismaMock.ingestApiKey.findFirst.mockImplementation((async (args: any) => {
    const wanted: string[] = args.where.keyHash.in
    const row = rows.find((r) => wanted.includes(r.keyHash))
    return row ? { id: row.id, organisationId: row.organisationId, isActive: row.isActive, expiresAt: row.expiresAt } : null
  }) as never)
  prismaMock.ingestApiKey.update.mockResolvedValue({} as never)
}

async function present(key: string) {
  const req = { headers: { authorization: `Bearer ${key}` } } as Record<string, unknown>
  const next = vi.fn()
  await ingestAuth(req as never, {} as never, next)
  const err = next.mock.calls[0]?.[0] as { statusCode?: number; message?: string } | undefined
  return { err, org: req['ingestOrg'] as { id: string; apiKeyId: string } | undefined }
}

beforeEach(() => {
  rows = []
  serveRows()
})

describe('newIngestKey', () => {
  it('hands out flt_ + 64 hex and stores the hash of that whole string', () => {
    const { rawKey, keyHash } = newIngestKey()
    expect(rawKey).toMatch(/^flt_[0-9a-f]{64}$/)
    expect(keyHash).toBe(sha256(rawKey))
  })
})

describe('ingestKeyHashes', () => {
  it('tries the hex part as well for a flt_ key, and only the string itself otherwise', () => {
    expect(ingestKeyHashes('flt_abc')).toEqual([sha256('flt_abc'), sha256('abc')])
    expect(ingestKeyHashes('abc')).toEqual([sha256('abc')])
    expect(ingestKeyHashes('flt_')).toEqual([sha256('flt_')])
  })
})

describe('a key created through the API', () => {
  it('is accepted exactly as it was returned', async () => {
    let stored = ''
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    prismaMock.ingestApiKey.create.mockImplementation((async (args: any) => {
      stored = args.data.keyHash
      return { id: 'key_new', organisationId: 'org_1', label: 'Gate tablet', isActive: true,
        createdAt: new Date(), expiresAt: null, lastUsedAt: null, createdById: 'usr_1' }
    }) as never)

    const created = await repo.create('org_1', 'usr_1', { label: 'Gate tablet' })
    rows.push({ id: 'key_new', organisationId: 'org_1', keyHash: stored, isActive: true, expiresAt: null })

    expect(created.rawKey).toMatch(/^flt_[0-9a-f]{64}$/)
    expect(stored).toBe(sha256(created.rawKey))
    const { err, org } = await present(created.rawKey)
    expect(err).toBeUndefined()
    expect(org).toEqual({ id: 'org_1', apiKeyId: 'key_new' })
  })
})

describe('keys made before the fix', () => {
  const hex = 'a'.repeat(64)
  beforeEach(() => {
    // stored as the hash of the hex part, while the caller was given flt_<hex>
    rows.push({ id: 'key_old', organisationId: 'org_1', keyHash: sha256(hex), isActive: true, expiresAt: null })
  })

  it('are accepted with the prefix they were handed out with', async () => {
    const { err, org } = await present(`flt_${hex}`)
    expect(err).toBeUndefined()
    expect(org?.apiKeyId).toBe('key_old')
  })

  it('are still accepted without it, as devices were told to send them', async () => {
    const { err, org } = await present(hex)
    expect(err).toBeUndefined()
    expect(org?.apiKeyId).toBe('key_old')
  })
})

describe('seeded keys', () => {
  it('are still accepted: their hash covers the whole string', async () => {
    const key = 'flt_sukari_001_secret_1'
    rows.push({ id: 'key_seed', organisationId: 'org_s', keyHash: sha256(key), isActive: true, expiresAt: null })
    const { err, org } = await present(key)
    expect(err).toBeUndefined()
    expect(org?.id).toBe('org_s')
  })
})

describe('refusals', () => {
  it('refuses an unknown key', async () => {
    const { err, org } = await present(`flt_${'b'.repeat(64)}`)
    expect(err?.statusCode).toBe(401)
    expect(err?.message).toBe('Invalid or inactive API key')
    expect(org).toBeUndefined()
  })

  it('refuses a revoked key in either form', async () => {
    const hex = 'c'.repeat(64)
    rows.push({ id: 'key_off', organisationId: 'org_1', keyHash: sha256(hex), isActive: false, expiresAt: null })
    expect((await present(`flt_${hex}`)).err?.statusCode).toBe(401)
    expect((await present(hex)).err?.statusCode).toBe(401)
  })

  it('refuses an expired key', async () => {
    const key = `flt_${'d'.repeat(64)}`
    rows.push({ id: 'key_exp', organisationId: 'org_1', keyHash: sha256(key), isActive: true, expiresAt: new Date('2026-01-01') })
    const { err } = await present(key)
    expect(err?.message).toBe('API key expired')
  })

  it('refuses a request without a Bearer key', async () => {
    const req = { headers: {} } as Record<string, unknown>
    const next = vi.fn()
    await ingestAuth(req as never, {} as never, next)
    expect((next.mock.calls[0][0] as { statusCode: number }).statusCode).toBe(401)
  })
})

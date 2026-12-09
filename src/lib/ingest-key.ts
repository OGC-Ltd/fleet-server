/**
 * Device ingest keys: what is handed out, what is stored, what is accepted.
 *
 * A key is `flt_` followed by 64 hex characters. It is shown once, when it is
 * created; the database keeps only the SHA-256 of the whole string, prefix
 * included, the same way the seed scripts store theirs (`flt_sukari_001_...`).
 *
 * Until 9 Dec 2026 the API hashed the hex part alone but handed out the string
 * with its prefix, so a key used exactly as returned was refused with 401
 * ("Invalid or inactive API key") and worked only with `flt_` cut off. Keys
 * made then are still stored that way, so a presented `flt_` key is also looked
 * up by the hash of what follows the prefix. That accepts nothing new: both
 * forms need the same 64 secret characters.
 */
import { createHash, randomBytes } from 'crypto'

export const INGEST_KEY_PREFIX = 'flt_'

export function hashIngestKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

/** A fresh key and the hash to store for it. */
export function newIngestKey(): { rawKey: string; keyHash: string } {
  const rawKey = `${INGEST_KEY_PREFIX}${randomBytes(32).toString('hex')}`
  return { rawKey, keyHash: hashIngestKey(rawKey) }
}

/** Every stored hash the presented key may match: the whole string, then the
 *  hex part of a `flt_` key made by the API before the fix. */
export function ingestKeyHashes(presented: string): string[] {
  const hashes = [hashIngestKey(presented)]
  if (presented.startsWith(INGEST_KEY_PREFIX) && presented.length > INGEST_KEY_PREFIX.length) {
    hashes.push(hashIngestKey(presented.slice(INGEST_KEY_PREFIX.length)))
  }
  return hashes
}

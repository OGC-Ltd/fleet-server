import { describe, it, expect } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { fetchErrorText } from '../../src/lib/fetch-error.js'

// Real failures, the same way a hook delivery fails, not hand-built errors
const fail = (url: string, timeoutMs = 3000) =>
  fetch(url, { method: 'POST', body: '{}', signal: AbortSignal.timeout(timeoutMs) }).then(
    () => { throw new Error('expected a failure') },
    (err: unknown) => fetchErrorText(err, timeoutMs),
  )

describe('fetchErrorText', () => {
  it('names an address that does not exist', async () => {
    // .invalid never resolves (RFC 2606), like a shut-down tunnel's name
    expect(await fail('https://no-such-hook.invalid/hook')).toBe('address not found: no-such-hook.invalid does not resolve (ENOTFOUND)')
  })

  it('names a port nothing listens on', async () => {
    const srv = http.createServer().listen(0, '127.0.0.1')
    await new Promise((r) => srv.once('listening', r))
    const { port } = srv.address() as AddressInfo
    await new Promise((r) => srv.close(r))
    expect(await fail(`http://127.0.0.1:${port}/hook`)).toBe(`connection refused by 127.0.0.1:${port}: nothing is listening there (ECONNREFUSED)`)
  })

  it('says when the server never answers', async () => {
    const srv = http.createServer(() => { /* never answers */ }).listen(0, '127.0.0.1')
    await new Promise((r) => srv.once('listening', r))
    const { port } = srv.address() as AddressInfo
    try {
      expect(await fail(`http://127.0.0.1:${port}/hook`, 300)).toBe('no answer within 300 ms (timeout)')
    } finally { srv.closeAllConnections(); srv.close() }
  })

  it('keeps a plain error and a non-error as they are', () => {
    expect(fetchErrorText(new Error('boom'))).toBe('boom')
    expect(fetchErrorText('odd')).toBe('odd')
  })

  it('adds the cause and its code to anything else', () => {
    const err = new TypeError('fetch failed', { cause: Object.assign(new Error('other side hung up'), { code: 'EPIPE' }) })
    expect(fetchErrorText(err)).toBe('fetch failed: other side hung up (EPIPE)')
  })
})

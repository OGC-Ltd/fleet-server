/**
 * Why a fetch() threw, in words a developer can act on.
 *
 * Node's fetch throws `TypeError: fetch failed` for every network fault and
 * keeps the reason on `err.cause` (a system error with a `code`, or an undici
 * error). Logging only `err.message` left the portal saying "fetch failed" for
 * a dead address, a refused port and a bad certificate alike.
 *
 *   address not found: passion-…trycloudflare.com does not resolve (ENOTFOUND)
 */

type Cause = { code?: string; message?: string; hostname?: string; address?: string; port?: number; cause?: unknown }

const TLS = /^(CERT_|ERR_TLS|ERR_SSL|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(GET|VERIFY)_|HOSTNAME_MISMATCH)/

export function fetchErrorText(err: unknown, timeoutMs?: number): string {
  if (!(err instanceof Error)) return String(err)
  // AbortSignal.timeout() rejects with a DOMException named TimeoutError
  if (err.name === 'TimeoutError') return `no answer within ${!timeoutMs ? 'the time limit' : timeoutMs < 1000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} s`} (timeout)`
  const c = deepest(err.cause)
  if (!c) return err.message
  const code = c.code
  const where = c.hostname ?? (c.address ? `${c.address}${c.port ? `:${c.port}` : ''}` : null)
  switch (code) {
    case 'ENOTFOUND':
      return `address not found: ${where ?? 'the host'} does not resolve (ENOTFOUND)`
    case 'EAI_AGAIN':
      return `address lookup failed for ${where ?? 'the host'}, try again later (EAI_AGAIN)`
    case 'ECONNREFUSED':
      return `connection refused${where ? ` by ${where}` : ''}: nothing is listening there (ECONNREFUSED)`
    case 'ECONNRESET':
      return 'connection reset by the server (ECONNRESET)'
    case 'EHOSTUNREACH': case 'ENETUNREACH':
      return `host unreachable${where ? `: ${where}` : ''} (${code})`
    case 'ETIMEDOUT': case 'UND_ERR_CONNECT_TIMEOUT':
      return `could not connect in time${where ? ` to ${where}` : ''} (${code})`
    case 'UND_ERR_HEADERS_TIMEOUT': case 'UND_ERR_BODY_TIMEOUT':
      return `the server connected but did not answer in time (${code})`
    case 'UND_ERR_SOCKET':
      return `the connection closed unexpectedly (${code})`
  }
  if (code && TLS.test(code)) return `certificate problem: ${c.message ?? code} (${code})`
  const why = c.message && c.message !== err.message ? c.message : null
  return [err.message, why].filter(Boolean).join(': ') + (code ? ` (${code})` : '')
}

/** The innermost cause that says something: undici wraps system errors once more at times. */
function deepest(cause: unknown): Cause | null {
  let c = cause as Cause | undefined
  for (let i = 0; i < 4 && c && typeof c === 'object'; i++) {
    if (c.code) return c
    if (!c.cause) return c
    c = c.cause as Cause
  }
  return c && typeof c === 'object' ? c : null
}

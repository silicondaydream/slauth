import { fromBase64Url, safeEqual } from '../util.js'

const KEYS_MS = 60 * 60 * 1000
const CLOCK_SKEW_SECONDS = 60
const RS256 = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }

/**
 * Checks an OpenID Connect ID token (OpenID Connect Core 1.0, §3.1.3.7): the signature
 * against the issuer's published keys, then who made it, who it's for, that it's current,
 * and that it answers the sign-in we started (the nonce). RS256 only.
 *
 * @param {{ issuer: string, audience: string, jwksUrl: string }} options
 * @returns {(token: unknown, expect: { nonce: string, fetch: typeof fetch }) => Promise<Record<string, any>>}  its claims; throws when anything is off
 */
export function idTokenChecker({ issuer, audience, jwksUrl }) {
  /** @type {{ keys: JsonWebKey[], at: number } | null} */
  let cached = null

  async function keyFor(kid, doFetch) {
    const find = () => cached?.keys.find((k) => k.kid === kid && k.kty === 'RSA')
    // An unknown key usually means they've changed keys: look again.
    if (!cached || Date.now() - cached.at > KEYS_MS || !find()) {
      const res = await doFetch(jwksUrl, { headers: { Accept: 'application/json' } })
      if (!res.ok) throw new Error(`slauth: ${new URL(jwksUrl).host} said ${res.status} when asked for its keys.`)
      cached = { keys: (await res.json()).keys ?? [], at: Date.now() }
    }
    const jwk = find()
    if (!jwk) throw bad('is signed with an unknown key')
    return crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, RS256, false, ['verify'])
  }

  return async function check(token, { nonce, fetch: doFetch }) {
    const [head, body, signature, extra] = String(token ?? '').split('.')
    if (!signature || extra !== undefined) throw bad('is missing or malformed')
    const header = read(head)
    if (header.alg !== 'RS256') throw bad('has the wrong algorithm')
    const key = await keyFor(header.kid, doFetch)
    if (!(await crypto.subtle.verify(RS256, key, fromBase64Url(signature), new TextEncoder().encode(`${head}.${body}`)))) throw bad('has a bad signature')

    const claims = read(body)
    const now = Math.floor(Date.now() / 1000)
    if (claims.iss !== issuer) throw bad('is from someone else')
    if (![claims.aud].flat().includes(audience)) throw bad('is for another app')
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS < now) throw bad('has expired')
    if (!nonce || typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, nonce)) throw bad('is for another sign-in')
    if (typeof claims.sub !== 'string' || !claims.sub) throw bad("doesn't say who it's about")
    return claims
  }
}

const bad = (why) => new Error(`slauth: the ID token ${why}.`)

function read(part) {
  try {
    const value = JSON.parse(new TextDecoder().decode(fromBase64Url(part)))
    if (value && typeof value === 'object') return value
  } catch {
    // Falls through.
  }
  throw bad('is missing or malformed')
}

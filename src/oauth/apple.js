import { base64Url, fromBase64Url } from '../util.js'
import { idTokenChecker } from './id-token.js'
import { oauth2 } from './providers.js'

const ISSUER = 'https://appleid.apple.com'
const SECRET_SECONDS = 5 * 60

/**
 * Sign in with Apple. Make a Services ID and a key at developer.apple.com/account/resources.
 *
 *   apple({ clientId: 'dev.myapp.web', teamId: 'ABCDE12345', keyId: 'FGHIJ67890', privateKey: env.APPLE_KEY })
 *
 * Different from the others in three ways, all handled here and in flow.js:
 *
 * - There's no fixed client secret: it's a JWT signed with your .p8 key, made fresh each time.
 * - There's no profile endpoint: who it is comes in an ID token, checked against Apple's keys,
 *   with a nonce that ties it to this sign-in.
 * - Asking for a name or email means Apple POSTs the answer back from its own site (see
 *   `formPost` in routes/oauth.js), with the name only the first time someone signs in.
 *
 * https://developer.apple.com/documentation/signinwithapplerestapi
 *
 * @param {{ clientId: string, teamId: string, keyId: string, privateKey: string, scope?: string, params?: Record<string, string>, keepTokens?: boolean }} options
 */
export function apple({ clientId, teamId, keyId, privateKey, scope = 'name email', ...rest }) {
  for (const [name, value] of Object.entries({ teamId, keyId, privateKey })) {
    if (typeof value !== 'string' || !value) throw new Error(`slauth: the apple provider needs \`${name}\`.`)
  }
  const check = idTokenChecker({ issuer: ISSUER, audience: clientId, jwksUrl: `${ISSUER}/auth/keys` })
  return oauth2({
    id: 'apple',
    name: 'Apple',
    clientId,
    clientSecret: () => clientSecret({ clientId, teamId, keyId, privateKey }),
    scope,
    authorization: `${ISSUER}/auth/authorize`,
    token: `${ISSUER}/auth/token`,
    // Apple doesn't do PKCE; the nonce does its job here.
    pkce: false,
    nonce: true,
    formPost: true,
    async profile(tokens, doFetch, { nonce, name }) {
      const claims = await check(tokens.id_token, { nonce, fetch: doFetch })
      return {
        id: claims.sub,
        email: claims.email ?? null,
        // Apple sends a boolean or a string, depending on the day.
        emailVerified: claims.email_verified === true || claims.email_verified === 'true',
        name: name ?? null,
        image: null,
      }
    },
    ...rest,
  })
}

/** The client secret: an ES256 JWT (RFC 7523) that lives five minutes. */
async function clientSecret({ clientId, teamId, keyId, privateKey }) {
  const now = Math.floor(Date.now() / 1000)
  const part = (value) => base64Url(new TextEncoder().encode(JSON.stringify(value)))
  const signed = `${part({ alg: 'ES256', kid: keyId })}.${part({ iss: teamId, iat: now, exp: now + SECRET_SECONDS, aud: ISSUER, sub: clientId })}`
  const key = await importKey(privateKey)
  return `${signed}.${base64Url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(signed)))}`
}

/** The .p8 file's text. Environment variables often hold its line breaks as "\n". */
async function importKey(pem) {
  try {
    const der = fromBase64Url(pem.replace(/-----[^-]+-----/g, '').replace(/\\n|\s/g, '').replace(/=+$/, ''))
    return await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  } catch {
    // Not the cause: it could quote the key.
    throw new Error("slauth: Apple's privateKey should be the text of the .p8 file you downloaded.")
  }
}

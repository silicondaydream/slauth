import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { setup, signIn } from '../../test/helpers.js'
import { apple } from './apple.js'

const b64 = (data) => Buffer.from(data).toString('base64url')
const RSA = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256' }
const CLIENT = 'dev.myapp.web'
let teamKey, pem, appleKey, otherKey

beforeAll(async () => {
  teamKey = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', teamKey.privateKey)).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END PRIVATE KEY-----\n`
  appleKey = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify'])
  otherKey = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify'])
})
let logged
beforeEach(() => (logged = vi.spyOn(console, 'error').mockImplementation(() => {})))
afterEach(() => logged.mockRestore())

/** Apple's token and keys endpoints. `claims` and `sign` bend the ID token. */
function fakeApple({ claims = {}, header = {}, sign = () => appleKey, privateKey = pem } = {}) {
  const state = { nonce: null, forms: [], claims, kid: 'apple-1', keyRequests: 0 }
  async function fetch(url, init) {
    const { pathname } = new URL(url)
    if (pathname === '/auth/keys') {
      state.keyRequests++
      return Response.json({ keys: [{ ...(await crypto.subtle.exportKey('jwk', appleKey.publicKey)), kid: state.kid, use: 'sig' }] })
    }
    state.forms.push(Object.fromEntries(new URLSearchParams(String(init.body))))
    const now = Math.floor(Date.now() / 1000)
    const payload = { iss: 'https://appleid.apple.com', aud: CLIENT, sub: '001.abc', iat: now, exp: now + 600, nonce: state.nonce, email: 'me@example.com', email_verified: 'true', ...state.claims }
    const signed = `${b64(JSON.stringify({ alg: 'RS256', kid: state.kid, ...header }))}.${b64(JSON.stringify(payload))}`
    const signature = b64(await crypto.subtle.sign(RSA.name, sign().privateKey, Buffer.from(signed)))
    return Response.json({ access_token: 'at', id_token: `${signed}.${signature}` })
  }
  return { state, fetch, provider: apple({ clientId: CLIENT, teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey }) }
}

function world(options, config = {}) {
  const fake = fakeApple(options)
  return { fake, ...setup({ providers: [fake.provider], fetch: fake.fetch, ...config }) }
}

/** Apple's page posts back from appleid.apple.com: no Lax cookies, a foreign Origin, a form. */
const post = (auth, fields, headers = {}) =>
  auth.handle(new Request('https://app.example/auth/oauth/apple/callback', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://appleid.apple.com', 'sec-fetch-site': 'cross-site', ...headers }, body: new URLSearchParams(fields) }))

async function begin(b, fake, start = '/auth/oauth/apple?redirect=/home') {
  const to = new URL((await b.call('GET', start)).res.headers.get('location'))
  fake.state.nonce = to.searchParams.get('nonce')
  return to
}

async function appleSignIn({ auth, fake }, b, extra = {}) {
  const to = await begin(b, fake)
  const bounced = await post(auth, { state: to.searchParams.get('state'), code: 'c1', ...extra })
  expect(bounced.status).toBe(303)
  return b.call('GET', bounced.headers.get('location'))
}

describe('Sign in with Apple', () => {
  it('asks for a form post, with a nonce', async () => {
    const { fake, browser } = world()
    const to = await begin(browser(), fake)
    expect(to.origin + to.pathname).toBe('https://appleid.apple.com/auth/authorize')
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ response_mode: 'form_post', response_type: 'code', scope: 'name email', client_id: CLIENT, redirect_uri: 'https://app.example/auth/oauth/apple/callback' })
    expect(to.searchParams.get('nonce')).toBeTruthy()
    expect(to.searchParams.has('code_challenge')).toBe(false)
  })

  it('signs someone in, with the name Apple sends the first time', async () => {
    const ctx = world()
    const b = ctx.browser()
    const done = await appleSignIn(ctx, b, { user: JSON.stringify({ name: { firstName: 'Sam', lastName: 'Sloth' }, email: 'someone-else@example.com' }) })
    expect(done.res.headers.get('location')).toBe('/home')
    // The email in `user` isn't signed, so it's the ID token's that counts.
    expect(await b.user()).toMatchObject({ email: 'me@example.com', name: 'Sam Sloth' })
    const again = ctx.browser()
    ctx.fake.state.claims = { email: undefined }
    await appleSignIn(ctx, again)
    expect((await again.user()).id).toBe((await b.user()).id)
    expect(ctx.fake.state.keyRequests).toBe(1)
  })

  it('makes a client secret Apple can check', async () => {
    // As it often looks in an environment variable.
    const ctx = world({ privateKey: pem.replace(/\n/g, '\\n') })
    await appleSignIn(ctx, ctx.browser())
    const [form] = ctx.fake.state.forms
    const [head, body, signature] = form.client_secret.split('.')
    expect(JSON.parse(Buffer.from(head, 'base64url'))).toEqual({ alg: 'ES256', kid: 'KEY1234567' })
    const claims = JSON.parse(Buffer.from(body, 'base64url'))
    expect(claims).toMatchObject({ iss: 'TEAM123456', sub: CLIENT, aud: 'https://appleid.apple.com' })
    expect(claims.exp - claims.iat).toBe(300)
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, teamKey.publicKey, Buffer.from(signature, 'base64url'), Buffer.from(`${head}.${body}`))).toBe(true)
  })

  it('notices when Apple changes its keys', async () => {
    const ctx = world()
    await appleSignIn(ctx, ctx.browser())
    ctx.fake.state.kid = 'apple-2'
    const b = ctx.browser()
    await appleSignIn(ctx, b)
    expect(await b.user()).not.toBeNull()
  })

  const now = () => Math.floor(Date.now() / 1000)
  for (const [what, options] of Object.entries({
    'signed with another key': { sign: () => otherKey },
    'for another app': { claims: { aud: 'dev.someone.else' } },
    'from another issuer': { claims: { iss: 'https://evil.example' } },
    expired: { claims: { exp: now() - 3600 } },
    'for another sign-in': { claims: { nonce: 'replayed' } },
    'without a nonce': { claims: { nonce: undefined } },
    'about nobody': { claims: { sub: undefined } },
    unsigned: { header: { alg: 'none' } },
  })) {
    it(`refuses an ID token ${what}`, async () => {
      const ctx = world(options)
      const b = ctx.browser()
      expect((await appleSignIn(ctx, b)).res.headers.get('location')).toContain('slauth_error=oauth-failed')
      expect(await b.user()).toBeNull()
    })
  }

  it("won't sign in by an email Apple hasn't verified", async () => {
    const ctx = world({ claims: { email_verified: false } })
    expect((await appleSignIn(ctx, ctx.browser())).res.headers.get('location')).toContain('email-not-verified')
  })

  it('refuses a callback this browser did not start, and a state used twice', async () => {
    const { auth, fake, browser } = world()
    const attacker = browser()
    const state = (await begin(attacker, fake)).searchParams.get('state')
    const callback = (await post(auth, { state, code: 'c1' })).headers.get('location')
    const victim = browser()
    expect((await victim.call('GET', callback)).res.headers.get('location')).toContain('oauth-state')
    expect(await victim.user()).toBeNull()
    expect((await attacker.call('GET', callback)).res.headers.get('location')).toContain('oauth-state')
  })

  it('the post itself signs nobody in and only leads back here', async () => {
    const { auth } = world()
    const res = await post(auth, { state: 'https://evil.example', code: '//evil.example', redirect: 'https://evil.example' })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toMatch(/^\/auth\/oauth\/apple\/callback\?/)
    expect(res.headers.getSetCookie()).toEqual([])
  })

  it('says so when they cancel', async () => {
    const { auth, fake, browser } = world()
    const b = browser()
    const state = (await begin(b, fake)).searchParams.get('state')
    const bounced = await post(auth, { state, error: 'user_cancelled_authorize' })
    expect((await b.call('GET', bounced.headers.get('location'))).res.headers.get('location')).toContain('oauth-cancelled')
  })

  it('opens forms to that one route only', async () => {
    const { auth } = world()
    const form = (path) => auth.handle(new Request(`https://app.example/auth/${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' }))
    for (const path of ['oauth/apple', 'oauth/google/callback', 'email/start', 'signout']) expect((await form(path)).status, path).toBe(415)
    expect((await post(auth, { a: '1' }, { 'content-type': 'text/plain' })).status).toBe(415)
  })

  it('links to a signed-in account', async () => {
    const { auth, fake, browser, mailbox } = world()
    const b = browser()
    await signIn(b, mailbox, 'other@example.com')
    const state = (await begin(b, fake, '/auth/oauth/apple?link=1&redirect=/settings')).searchParams.get('state')
    const bounced = await post(auth, { state, code: 'c1' })
    expect((await b.call('GET', bounced.headers.get('location'))).res.headers.get('location')).toBe('/settings?slauth_linked=apple')
  })

  it('says what is wrong with the setup, without quoting the key', async () => {
    expect(() => apple({ clientId: CLIENT, teamId: 'T', privateKey: pem })).toThrow('keyId')
    const ctx = world({ privateKey: 'not-a-key-SECRETPART' })
    expect((await appleSignIn(ctx, ctx.browser())).res.headers.get('location')).toContain('oauth-failed')
    expect(logged.mock.calls.flat().join(' ')).toContain('.p8')
    expect(logged.mock.calls.flat().join(' ')).not.toContain('SECRETPART')
  })
})

// Regressions from the 2.1 security review, with the legitimate use next to each where it matters.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAuthenticator } from '../test/authenticator.js'
import { fakeProvider, setup, signIn } from '../test/helpers.js'
import { toRequest } from './node.js'
import { oauth2 } from './oauth/providers.js'
import { visitor } from './rate-limit.js'
import { memory } from './stores/memory.js'
import { totp } from './two-factor.js'
import { sitePath } from './ui.js'
import { safeRedirect, withParams } from './util.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const email = 'me@example.com'
const passwords = { iterations: 1000 }
const codeFor = (mailbox) => mailbox.findLast((m) => m.code).code

describe('password sign-up', () => {
  it("doesn't save a password someone else chose for your address", async () => {
    const { mailbox, browser, auth } = setup({ passwords })
    const me = browser()
    const other = browser()
    await other.call('POST', '/auth/password/signup', { email, password: 'theirs-not-mine' })
    const verified = await me.call('POST', '/auth/email/verify', { email, code: codeFor(mailbox) })
    expect(verified.status).toBe(200)
    expect(await auth.passwords.has(verified.body.user.id)).toBe(false)
    expect((await other.call('POST', '/auth/password/signin', { email, password: 'theirs-not-mine' })).body.code).toBe('bad-password')
  })

  it('nor through a magic link', async () => {
    const { mailbox, browser, auth } = setup({ passwords, magicLinks: true })
    await browser().call('POST', '/auth/password/signup', { email, password: 'theirs-not-mine' })
    const token = new URL(mailbox[0].link).searchParams.get('token')
    const linked = await browser().call('POST', '/auth/email/link', { token })
    expect(await auth.passwords.has(linked.body.user.id)).toBe(false)
  })

  it('saves it for the browser that chose it, and for apps without cookies', async () => {
    const { mailbox, browser, auth } = setup({ passwords })
    const b = browser()
    await b.call('POST', '/auth/password/signup', { email, password: 'my-own-password' })
    await b.call('POST', '/auth/email/verify', { email, code: codeFor(mailbox) })
    expect(b.jar.has('slauth_signup')).toBe(false)
    expect((await browser().call('POST', '/auth/password/signin', { email, password: 'my-own-password' })).status).toBe(200)

    const app = browser()
    const bearer = { 'x-slauth-transport': 'bearer' }
    const { signupToken } = (await app.call('POST', '/auth/password/signup', { email: 'app@example.com', password: 'my-own-password' }, bearer)).body
    const { user } = (await app.call('POST', '/auth/email/verify', { email: 'app@example.com', code: codeFor(mailbox), signupToken }, bearer)).body
    expect(await auth.passwords.has(user.id)).toBe(true)
  })
})

describe('guessing', () => {
  it('counts guesses sent all at once', async () => {
    const { mailbox, browser } = setup()
    const b = browser()
    await b.call('POST', '/auth/email/start', { email })
    const wrong = codeFor(mailbox) === '000000' ? '000001' : '000000'
    const replies = await Promise.all(Array.from({ length: 50 }, () => b.call('POST', '/auth/email/verify', { email, code: wrong })))
    expect(replies.filter((r) => r.body.code === 'bad-code')).toHaveLength(4)
  })

  it('stops sending codes to an address after 20 wrong guesses in an hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'))
    const { mailbox, browser } = setup()
    const b = browser()
    for (let round = 0; round < 4; round++) {
      expect((await b.call('POST', '/auth/email/start', { email })).status).toBe(200)
      const wrong = codeFor(mailbox) === '000000' ? '000001' : '000000'
      for (let i = 0; i < 5; i++) await b.call('POST', '/auth/email/verify', { email, code: wrong })
      vi.setSystemTime(Date.now() + 61_000)
    }
    const refused = await b.call('POST', '/auth/email/start', { email })
    expect(refused.body.code).toBe('slow-down')
    vi.setSystemTime(Date.now() + refused.body.retryAfter * 1000)
    expect((await b.call('POST', '/auth/email/start', { email })).status).toBe(200)
  })

  it('limits two-factor codes per person, wherever they are asked for', async () => {
    const { mailbox, browser } = setup({ twoFactor: true })
    const b = browser()
    await signIn(b, mailbox, email)
    const { secret } = (await b.call('POST', '/auth/two-factor/setup', {})).body
    await b.call('POST', '/auth/two-factor/enable', { code: await totp(secret) })
    const wrong = async (route) => (await b.call('POST', `/auth/two-factor/${route}`, { code: 'nope' })).body.code
    for (let i = 0; i < 5; i++) expect(await wrong('disable')).toBe('bad-code')
    for (let i = 0; i < 5; i++) expect(await wrong('recovery-codes')).toBe('bad-code')
    expect(await wrong('disable')).toBe('too-many-tries')
    // Even the right one, until the 15 minutes are up.
    expect((await b.call('POST', '/auth/two-factor/disable', { code: await totp(secret, Math.floor(Date.now() / 30_000) + 1) })).body.code).toBe('too-many-tries')
  })

  it('limits guesses at the current password when changing it', async () => {
    const { mailbox, browser, auth } = setup({ passwords })
    const b = browser()
    const { user } = (await signIn(b, mailbox, email)).body
    await auth.passwords.set(user.id, 'the-real-one')
    const change = (current) => b.call('POST', '/auth/password/set', { password: 'something-new', current })
    for (let i = 0; i < 10; i++) expect((await change('wrong')).body.code).toBe('bad-password')
    expect((await change('the-real-one')).body.code).toBe('too-many-tries')
  })

  it('counts wrong PINs in the lock settings too', async () => {
    const { mailbox, browser } = setup({ lock: true })
    const b = browser()
    await signIn(b, mailbox, email)
    await b.call('POST', '/auth/lock/setup', { pin: '1234', policy: 'daily' })
    for (let i = 0; i < 4; i++) expect((await b.call('POST', '/auth/lock/policy', { policy: 'never', pin: '0000' })).status).toBe(403)
    expect((await b.call('POST', '/auth/lock/pin', { current: '0000', next: '1111' })).status).toBe(429)
    expect((await b.call('POST', '/auth/lock/policy', { policy: 'never', pin: '1234' })).status).toBe(429)
  })

  it('works, if less strictly, with a store that has no increment()', async () => {
    const { increment, ...plain } = memory()
    const { mailbox, browser } = setup({ store: plain })
    const b = browser()
    await b.call('POST', '/auth/email/start', { email })
    const codes = []
    for (let i = 0; i < 6; i++) codes.push((await b.call('POST', '/auth/email/verify', { email, code: 'nope' })).body.code)
    expect(codes).toEqual(['bad-code', 'bad-code', 'bad-code', 'bad-code', 'too-many-tries', 'too-many-tries'])
    expect(mailbox).toHaveLength(1)
  })

  it('counts an IPv6 network as one visitor', () => {
    expect(visitor('2001:db8:1:2:aaaa::1')).toBe(visitor('2001:0DB8:0001:0002:bbbb:cccc:dddd:eeee'))
    expect(visitor('2001:db8:1:3::1')).not.toBe(visitor('2001:db8:1:2::1'))
    expect(visitor('::1')).toBe('0:0:0:0::/64')
    expect(visitor('203.0.113.7')).toBe('203.0.113.7')
  })
})

describe('redirects stay on the site', () => {
  const elsewhere = ['//evil.example', '/\\evil.example', '/\t/evil.example', '/.//evil.example', '/x/..//evil.example', 'https://evil.example', 'javascript:alert(1)', '']

  it('on the server', () => {
    for (const path of elsewhere) expect(safeRedirect(path), JSON.stringify(path)).toBe('/')
    expect(safeRedirect('/a?b=1#c')).toBe('/a?b=1#c')
    expect(withParams('/.//evil.example', { a: 1 })).toBe('/evil.example?a=1')
  })

  it('and in <slauth-sign-in>, where ?redirect= is anyone\'s to write', () => {
    vi.stubGlobal('window', { location: { origin: 'https://app.example' } })
    for (const path of elsewhere) {
      expect(new URL(sitePath(path) ?? '/', 'https://app.example').origin, JSON.stringify(path)).toBe('https://app.example')
    }
    expect(sitePath('javascript:alert(1)')).toBeNull()
    expect(sitePath('/home?tab=1#x')).toBe('/home?tab=1#x')
  })
})

describe('on plain Node', () => {
  const nodeRequest = (over = {}) => toRequest({ method: 'POST', url: '/auth/email/start', headers: { host: 'app.example', 'content-type': 'application/json', ...over.headers }, body: { email }, ...(over.url ? { url: over.url } : {}) })

  it("a request path can't change the host", async () => {
    expect(new URL((await nodeRequest({ url: '//evil.example/auth/email/start' })).url).host).toBe('app.example')
    expect(new URL((await nodeRequest({ url: 'http://evil.example/auth' })).url).host).toBe('app.example')
  })

  it('no magic link is sent to an address the visitor could have made up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { auth, mailbox } = setup({ magicLinks: true })
    expect((await auth.handle(await nodeRequest({ headers: { 'x-forwarded-host': 'evil.example' } }))).status).toBe(200)
    expect(mailbox[0].code).toMatch(/^\d{6}$/)
    expect(mailbox[0].link).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('baseUrl'))

    const fixed = setup({ magicLinks: true, baseUrl: 'https://app.example' })
    await fixed.auth.handle(await nodeRequest({ headers: { 'x-forwarded-host': 'evil.example' } }))
    expect(new URL(fixed.mailbox[0].link).origin).toBe('https://app.example')
    warn.mockRestore()
  })

  it('reads forms that Express has already parsed', async () => {
    const request = await toRequest({ method: 'POST', url: '/x', headers: { host: 'a.example', 'content-type': 'application/x-www-form-urlencoded' }, body: { a: '1 2' } })
    expect(await request.text()).toBe('a=1+2')
  })
})

describe('the rest', () => {
  it('a passkey without a face, fingerprint or PIN check still needs the two-factor code', async () => {
    const { mailbox, browser } = setup({ twoFactor: true })
    const b = browser()
    await signIn(b, mailbox, email)
    const key = await createAuthenticator()
    const made = await key.register((await b.call('POST', '/auth/passkey/register/options', {})).body)
    await b.call('POST', '/auth/passkey/register/verify', { credential: made })
    const { secret } = (await b.call('POST', '/auth/two-factor/setup', {})).body
    await b.call('POST', '/auth/two-factor/enable', { code: await totp(secret) })
    const passkeySignIn = async (flags) => {
      const fresh = browser()
      const options = (await fresh.call('POST', '/auth/passkey/login/options', {})).body
      return (await fresh.call('POST', '/auth/passkey/login/verify', { credential: await key.signIn(options, { flags }) })).body
    }
    expect((await passkeySignIn(0x05)).user.email).toBe(email)
    expect(await passkeySignIn(0x01)).toEqual({ twoFactor: true })
  })

  it("support staff signed in as someone can't add ways into their account, or delete it", async () => {
    const { auth, browser } = setup()
    const { id } = await auth.users.create({ email })
    const { token } = await auth.sessions.create(id, new Request('https://app.example/'), { impersonatorId: 'usr_staff' })
    const b = browser()
    b.jar.set('slauth_session', token)
    expect((await b.user()).email).toBe(email)
    for (const route of ['user/delete', 'passkey/register/options']) expect((await b.call('POST', `/auth/${route}`, {})).body.code).toBe('reauth-required')
  })

  it("another site can't start linking a provider", async () => {
    const fake = await fakeProvider(oauth2, { id: 'u1', email, emailVerified: true })
    const { mailbox, browser } = setup({ providers: [fake.provider], fetch: fake.fetch })
    const b = browser()
    await signIn(b, mailbox, email)
    expect((await b.call('GET', '/auth/oauth/fake?link=1', undefined, { 'sec-fetch-site': 'cross-site' })).body.code).toBe('cross-site')
    expect((await b.call('GET', '/auth/oauth/fake?link=1', undefined, { 'sec-fetch-site': 'same-origin' })).status).toBe(302)
  })

  it('invitations are limited per person, and names cannot break out of the subject', async () => {
    const { mailbox, browser } = setup({ organizations: true, rateLimit: { limits: { 'orgs/invite': [2, 3600] } } })
    const b = browser()
    await signIn(b, mailbox, email)
    const { org } = (await b.call('POST', '/auth/orgs', { name: 'Us\r\nBcc: everyone@example.com' })).body
    const invite = (n, role) => b.call('POST', `/auth/orgs/${org.id}/invite`, { email: `pal${n}@example.com`, role })
    expect((await invite(0, ['owner'])).status).toBe(400)
    expect((await invite(1)).status).toBe(200)
    expect(mailbox.at(-1).subject).not.toMatch(/[\r\n]/)
    await invite(2)
    expect((await invite(3)).body.code).toBe('slow-down')
  })
})

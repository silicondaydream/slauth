import { afterEach, describe, expect, it, vi } from 'vitest'
import { setup, signIn } from '../test/helpers.js'

afterEach(() => vi.useRealTimers())

const email = 'me@example.com'
const withKey = (secret, headers = {}) => new Request('https://app.example/api/notes', { headers: { authorization: `Bearer ${secret}`, ...headers } })

async function signedIn(config = {}) {
  const ctx = setup({ apiKeys: { scopes: ['notes:read', 'notes:write'] }, ...config })
  const b = ctx.browser()
  const { user } = (await signIn(b, ctx.mailbox, email)).body
  return { ...ctx, b, user }
}

describe('API keys', () => {
  it('are off until turned on', async () => {
    const { browser, auth } = setup()
    expect((await browser().call('GET', '/auth/api-keys')).status).toBe(404)
    expect(auth.apiKeys).toBeNull()
  })

  it('open the routes that ask for their scope, as the person who made them', async () => {
    const { auth, b, user } = await signedIn()
    const made = await b.call('POST', '/auth/api-keys', { name: ' Backup ', scopes: ['notes:read'], expiresInDays: 30 })
    expect(made.body.secret).toMatch(/^sk_[\w-]{43}$/)
    expect(made.body.key).toMatchObject({ name: 'Backup', scopes: ['notes:read'], lastUsedAt: null })
    const { secret } = made.body

    expect(await auth.requireUser(withKey(secret), { apiKey: 'notes:read' })).toMatchObject({ id: user.id, email })
    expect(await auth.requireUser(withKey(secret), { apiKey: true })).toMatchObject({ id: user.id })
    const refused = await auth.requireUser(withKey(secret), { apiKey: 'notes:write' })
    expect(refused.status).toBe(403)
    expect((await refused.json()).code).toBe('missing-scope')
    expect((await auth.requireUser(withKey(secret), { apiKey: true, role: 'admin' })).status).toBe(403)
    // Signed-in people still get in, scopes or not.
    expect(await auth.requireUser(b.request('GET', '/api/notes'), { apiKey: 'notes:write' })).toMatchObject({ id: user.id })
    expect((await b.call('GET', '/auth/api-keys')).body.keys[0].lastUsedAt).toEqual(expect.any(Number))
  })

  it("open nothing that didn't ask for one, and no slauth route", async () => {
    const { auth, b, browser } = await signedIn()
    const { secret } = (await b.call('POST', '/auth/api-keys', { name: 'x', scopes: ['notes:read'] })).body
    expect(await auth.user(withKey(secret))).toBeNull()
    expect(await auth.session(withKey(secret))).toBeNull()
    expect((await auth.requireUser(withKey(secret))).status).toBe(401)
    const script = browser()
    const header = { authorization: `Bearer ${secret}` }
    for (const path of ['api-keys', 'sessions', 'accounts']) expect((await script.call('GET', `/auth/${path}`, undefined, header)).status).toBe(401)
    expect((await script.call('POST', '/auth/api-keys', { name: 'more', scopes: ['notes:write'] }, header)).status).toBe(401)
  })

  it('are never stored or listed in the clear', async () => {
    const { auth, b } = await signedIn()
    const { secret } = (await b.call('POST', '/auth/api-keys', { name: 'x', scopes: ['notes:read'] })).body
    const everything = JSON.stringify((await auth.store.list('', { limit: 1000 })).items)
    expect(everything).not.toContain(secret)
    expect(JSON.stringify((await b.call('GET', '/auth/api-keys')).body)).not.toContain(secret)
  })

  it('stop when revoked, by their owner only', async () => {
    const { auth, b, browser, mailbox } = await signedIn()
    const { secret, key } = (await b.call('POST', '/auth/api-keys', { name: 'x', scopes: ['notes:read'] })).body
    const other = browser()
    await signIn(other, mailbox, 'them@example.com')
    expect((await other.call('POST', '/auth/api-keys/revoke', { id: key.id })).status).toBe(404)
    expect(await auth.apiKeys.read(withKey(secret))).toMatchObject({ key: { name: 'x' } })
    expect((await b.call('POST', '/auth/api-keys/revoke', { id: key.id })).status).toBe(200)
    expect(await auth.apiKeys.read(withKey(secret))).toBeNull()
    expect((await b.call('GET', '/auth/api-keys')).body.keys).toEqual([])
  })

  it('stop when they expire', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { auth, b } = await signedIn()
    const { secret } = (await b.call('POST', '/auth/api-keys', { name: 'x', scopes: ['notes:read'], expiresInDays: 1 })).body
    expect(await auth.apiKeys.read(withKey(secret))).not.toBeNull()
    vi.setSystemTime(Date.now() + 86_400_000)
    expect(await auth.apiKeys.read(withKey(secret))).toBeNull()
    expect((await b.call('GET', '/auth/api-keys')).body.keys).toEqual([])
  })

  it('stop when the person is banned, off the list, or deleted', async () => {
    let allowed = true
    const { auth, user } = await signedIn({ allow: () => allowed })
    const { secret } = await auth.apiKeys.create(user.id, { name: 'x', scopes: ['notes:read'] })
    const works = async () => Boolean(await auth.apiKeys.read(withKey(secret)))
    expect(await works()).toBe(true)
    allowed = false
    expect(await works()).toBe(false)
    allowed = true
    await auth.users.ban(user.id)
    expect(await works()).toBe(false)
    await auth.users.unban(user.id)
    await auth.users.delete(user.id)
    expect(await works()).toBe(false)
    expect((await auth.store.list('apikey')).items).toEqual([])
  })

  it('need a recent sign-in, a name and scopes that exist', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { b } = await signedIn()
    const bad = [{}, { name: 'x' }, { name: 'x', scopes: ['admin'] }, { name: 'x', scopes: 'notes:read' }, { name: 'x', scopes: ['notes:read'], expiresInDays: 0.5 }]
    for (const body of bad) expect((await b.call('POST', '/auth/api-keys', body)).body.code, JSON.stringify(body)).toBe('bad-request')
    vi.setSystemTime(Date.now() + 16 * 60_000)
    expect((await b.call('POST', '/auth/api-keys', { name: 'x', scopes: ['notes:read'] })).body.code).toBe('reauth-required')
  })

  it('stop at 25 each', async () => {
    const { auth, user } = await signedIn({ apiKeys: true })
    for (let i = 0; i < 25; i++) await auth.apiKeys.create(user.id, { name: `k${i}` })
    await expect(auth.apiKeys.create(user.id, { name: 'one more' })).rejects.toThrow('25')
  })

  it("aren't stopped by the PIN lock, which guards a device", async () => {
    const { auth, b, user } = await signedIn({ lock: true })
    await b.call('POST', '/auth/lock/setup', { pin: '1234', policy: 'daily' })
    b.jar.delete('slauth_lock')
    expect((await b.requireUser()).status).toBe(401)
    const { secret } = await auth.apiKeys.create(user.id, { name: 'x', scopes: ['notes:read'] })
    expect(await auth.requireUser(withKey(secret), { apiKey: true })).toMatchObject({ email })
  })
})

import { base64Url, randomToken, sha256 } from './util.js'

const PREFIX = 'sk_'
const MAX_KEYS = 25
const MAX_DAYS = 3650
const HOUR = 60 * 60 * 1000

/**
 * Personal API keys, when `apiKeys` is on: for someone's scripts, CLIs and agents to call
 * your app as them. Shown once; only a SHA-256 is stored, like sessions.
 *
 *   apikey:<id>        { userId, name, scopes, hint, createdAt, expiresAt }
 *   apikeys:<userId>   [id, ...]
 *   apikey-used:<id>   when it was last used   (written at most once an hour)
 *
 * The id is the hash, which is safe to show: it can't be turned back into the key.
 *
 * @param {{ store: import('./index.js').Store, scopes?: string[] }} options
 */
export function createApiKeys({ store, scopes: known = [] }) {
  if (!Array.isArray(known) || known.some((s) => typeof s !== 'string' || !s)) throw new Error('slauth: `apiKeys.scopes` is a list of names, e.g. ["notes:read", "notes:write"].')
  const idsOf = async (userId) => (await store.get(`apikeys:${userId}`)) ?? []

  async function save(userId, ids) {
    if (ids.length) await store.put(`apikeys:${userId}`, ids)
    else await store.delete(`apikeys:${userId}`)
  }

  async function forget(id) {
    await store.delete(`apikey:${id}`)
    await store.delete(`apikey-used:${id}`)
  }

  async function list(userId) {
    const ids = await idsOf(userId)
    const out = []
    for (const id of ids) {
      const doc = await store.get(`apikey:${id}`)
      if (doc?.userId === userId) out.push({ id, name: doc.name, scopes: doc.scopes, hint: doc.hint, createdAt: doc.createdAt, expiresAt: doc.expiresAt, lastUsedAt: (await store.get(`apikey-used:${id}`)) ?? null })
    }
    // Expired ones have gone from the store: drop them from the list too.
    if (out.length !== ids.length) await save(userId, out.map((k) => k.id))
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }

  return {
    scopes: known,
    list,

    /**
     * Makes a key. `secret` is the only copy: it can't be read back later.
     * Throws an ApiKeyError with a message for people when the details won't do.
     * @param {string} userId
     * @param {{ name: string, scopes?: string[], expiresInDays?: number | null }} details
     */
    async create(userId, { name, scopes = [], expiresInDays = null } = {}) {
      if (typeof name !== 'string' || !name.trim()) throw new ApiKeyError('Give the key a name.')
      if (!Array.isArray(scopes) || scopes.some((s) => !known.includes(s))) throw new ApiKeyError('Unknown scope.')
      // Rather than guess whether "no scopes" means everything or nothing.
      if (known.length && !scopes.length) throw new ApiKeyError('Choose what the key may do.')
      if (expiresInDays !== null && !(Number.isInteger(expiresInDays) && expiresInDays > 0 && expiresInDays <= MAX_DAYS)) throw new ApiKeyError(`Keys last from 1 to ${MAX_DAYS} days.`)
      if ((await list(userId)).length >= MAX_KEYS) throw new ApiKeyError(`That's ${MAX_KEYS} keys already. Revoke one first.`)

      const secret = PREFIX + randomToken()
      const id = base64Url(await sha256(secret))
      const now = Date.now()
      const ttl = expiresInDays === null ? null : expiresInDays * 86_400
      const doc = { userId, name: name.trim().slice(0, 60), scopes: [...new Set(scopes)], hint: `${secret.slice(0, 7)}…`, createdAt: now, expiresAt: ttl ? now + ttl * 1000 : null }
      await store.put(`apikey:${id}`, doc, ttl ? { ttl } : undefined)
      await save(userId, [...(await idsOf(userId)), id])
      const { userId: _, ...shown } = doc
      return { secret, key: { id, ...shown, lastUsedAt: null } }
    },

    /** The key a request carries as `Authorization: Bearer sk_…`, or null. */
    async read(request) {
      const header = request.headers.get('authorization')
      const secret = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
      if (!secret.startsWith(PREFIX) || secret.length > 128) return null
      const id = base64Url(await sha256(secret))
      const doc = await store.get(`apikey:${id}`)
      if (!doc || (doc.expiresAt && doc.expiresAt <= Date.now())) return null
      // Kept apart from the key itself, so noting its use can't bring back one just revoked.
      const used = await store.get(`apikey-used:${id}`)
      if (!used || Date.now() - used > HOUR) await store.put(`apikey-used:${id}`, Date.now(), doc.expiresAt ? { ttl: Math.ceil((doc.expiresAt - Date.now()) / 1000) } : undefined)
      return { id, ...doc }
    },

    /** Ends one of someone's keys. Returns false when there was no such key. */
    async revoke(userId, id) {
      const doc = typeof id === 'string' ? await store.get(`apikey:${id}`) : null
      if (doc?.userId !== userId) return false
      await forget(id)
      await save(userId, (await idsOf(userId)).filter((x) => x !== id))
      return true
    },

    async revokeAll(userId) {
      for (const id of await idsOf(userId)) await forget(id)
      await store.delete(`apikeys:${userId}`)
    },
  }
}

export class ApiKeyError extends Error {}

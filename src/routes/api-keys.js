import { ApiKeyError } from '../api-keys.js'
import { json } from '../util.js'

/**
 * Personal API keys, when `apiKeys` is on. For signed-in people: a key can't list, make or
 * revoke keys (or use any other slauth route).
 *
 *   GET  api-keys                                      → { keys, scopes }
 *   POST api-keys          { name, scopes?, expiresInDays? } → { key, secret }   (recent sign-in)
 *   POST api-keys/revoke   { id }
 *
 * @param {object} app  the shared context from core.js
 */
export function apiKeyRoutes(app) {
  const { apiKeys } = app

  return async function route({ route, method, request, body }) {
    if (route !== 'api-keys' && route !== 'api-keys/revoke') return
    if (!apiKeys) return json({ error: 'API keys are turned off.', code: 'not-found' }, 404)
    const me = await app.signedIn(request)
    if (me instanceof Response) return me

    if (route === 'api-keys' && method === 'GET') return json({ keys: await apiKeys.list(me.user.id), scopes: apiKeys.scopes })

    if (route === 'api-keys' && method === 'POST') {
      // A key outlives the session that made it, so it counts as a way back in.
      if (!app.fresh(me.session)) return app.reauth()
      const { name, scopes, expiresInDays } = await body()
      try {
        return json(await apiKeys.create(me.user.id, { name, scopes, expiresInDays }))
      } catch (error) {
        if (error instanceof ApiKeyError) return json({ error: error.message, code: 'bad-request' }, 400)
        throw error
      }
    }

    if (route === 'api-keys/revoke' && method === 'POST') {
      const { id } = await body()
      if (!(await apiKeys.revoke(me.user.id, id))) return json({ error: 'No such key.', code: 'not-found' }, 404)
      return json({ ok: true })
    }
  }
}

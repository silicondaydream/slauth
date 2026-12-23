import { clientIp } from './util.js'

/** Per-IP limits on the routes that send email or check a guess: [requests, per seconds]. */
export const DEFAULT_LIMITS = {
  'email/start': [10, 600],
  'email/verify': [30, 600],
  'password/signin': [20, 600],
  'password/signup': [10, 600],
  'two-factor/verify': [20, 600],
  // Counted per signed-in person, not per IP: each one emails someone else.
  'orgs/invite': [30, 3600],
}

/**
 * Adds one to a counter and returns the new count. It starts again at 1 once `ttl` seconds
 * have passed since its first. Stores with their own `increment` (all the built-in ones but
 * KV) do it in one step, so a burst of parallel guesses can't all read the same count.
 *
 * @param {import('./index.js').Store} store
 * @param {string} key
 * @param {number} ttl
 * @returns {Promise<number>}
 */
export async function increment(store, key, ttl) {
  if (typeof store.increment === 'function') return store.increment(key, { ttl })
  const now = Date.now()
  const old = await store.get(key)
  const next = old?.until > now ? { count: old.count + 1, until: old.until } : { count: 1, until: now + ttl * 1000 }
  await store.put(key, next, { ttl: Math.ceil((next.until - now) / 1000) })
  return next.count
}

/** What a counter stands at, without adding to it. */
export async function countOf(store, key) {
  const value = await store.get(key)
  return typeof value === 'number' ? value : value?.until > Date.now() ? value.count : 0
}

/** IPv6 visitors usually hold a whole /64, so that's what counts as one visitor. */
export function visitor(ip) {
  if (!ip.includes(':') || ip.includes('.')) return ip
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const all = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return `${all.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

/**
 * A fixed-window counter per IP and route, kept in the store.
 *
 *   rate:<route>:<ip or user id>:<window>  count
 *
 * Off when no IP can be trusted (see `ip` in the config): the per-email and per-code
 * limits still apply then.
 *
 * @param {import('./index.js').Store} store
 * @param {false | { limits?: Record<string, [number, number]>, ip?: (request: Request) => string | null }} [options]
 */
export function createRateLimit(store, options = {}) {
  if (options === false) return { check: async () => null }
  const limits = { ...DEFAULT_LIMITS, ...options.limits }
  const ipOf = options.ip ?? clientIp

  return {
    /** Null when it's fine, or how many seconds to wait. `who` counts by user id instead of IP. */
    async check(route, request, who) {
      const limit = limits[route]
      const ip = limit && (who ? null : ipOf(request))
      if (!limit || !(who || ip)) return null
      const [max, seconds] = limit
      const window = Math.floor(Date.now() / 1000 / seconds)
      const count = await increment(store, `rate:${route}:${who ?? visitor(ip)}:${window}`, seconds)
      return count > max ? (window + 1) * seconds - Math.floor(Date.now() / 1000) : null
    },
  }
}

import { defaultMessage } from './email/message.js'
import { countOf, increment } from './rate-limit.js'
import { hmac, safeEqual } from './util.js'

export const CODE_MINUTES = 10
const MAX_TRIES = 5
const RESEND_SECONDS = 60
// Each code allows few tries, but new codes keep coming: this caps wrong guesses across them.
const MAX_WRONG_AN_HOUR = 20
const HOUR = 60 * 60

/**
 * 6-digit codes sent by email: for signing in, and for confirming a new address.
 *
 *   code:<email>              { hash, expiresAt, sentAt, ... }  (lives 10 minutes)
 *   code-change:<userId>      the same, for a new email address
 *   tries:<that key>:<sentAt> count   guesses at that code
 *   wrong:<that key>:<hour>   count   wrong guesses this hour, across codes
 *
 * Only an HMAC of the code is stored. Each code allows 5 tries, and a new code can be
 * asked for once a minute per address, until 20 wrong guesses in an hour.
 *
 * @param {{ store: import('./index.js').Store, secret: string, sender: import('./index.js').EmailSender, appName: string, message?: import('./index.js').SlauthConfig['emails'] }} options
 */
export function createEmailCodes({ store, secret, sender, appName, message }) {
  const hashOf = (email, code) => hmac(secret, `code:${email}:${code}`)

  const hour = () => Math.floor(Date.now() / 1000 / HOUR)

  return {
    /**
     * @param {string} email
     * @param {{ key?: string, kind?: 'sign-in' | 'email-change', link?: string, data?: object }} [options]
     * @returns {Promise<{ ok: true } | { ok: false, code: 'slow-down', retryAfter: number }>}
     */
    async start(email, { key = `code:${email}`, kind = 'sign-in', link, data = {} } = {}) {
      const existing = await store.get(key)
      const wait = existing ? Math.ceil((existing.sentAt + RESEND_SECONDS * 1000 - Date.now()) / 1000) : 0
      if (wait > 0) return { ok: false, code: 'slow-down', retryAfter: wait }
      if ((await countOf(store, `wrong:${key}:${hour()}`)) >= MAX_WRONG_AN_HOUR) {
        return { ok: false, code: 'slow-down', retryAfter: (hour() + 1) * HOUR - Math.floor(Date.now() / 1000) }
      }

      const code = randomCode()
      const now = Date.now()
      await store.put(key, { ...data, email, hash: await hashOf(email, code), expiresAt: now + CODE_MINUTES * 60_000, sentAt: now }, { ttl: CODE_MINUTES * 60 })
      await send({ kind, to: email, code, link, minutes: CODE_MINUTES })
      return { ok: true }
    },

    /** @returns {Promise<{ ok: true, entry: object } | { ok: false, code: 'expired' | 'too-many-tries' | 'bad-code', triesLeft?: number }>} */
    async verify(email, code, { key = `code:${email}` } = {}) {
      const entry = await store.get(key)
      if (!entry || entry.expiresAt <= Date.now() || (entry.email && entry.email !== email)) return { ok: false, code: 'expired' }
      // Counted before the guess is judged, so guesses sent all at once are still five. (2.0 kept
      // the count in the entry.)
      const ttl = Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000))
      const tries = (entry.tries ?? 0) + (await increment(store, `tries:${key}:${entry.sentAt}`, ttl))
      if (tries > MAX_TRIES) return { ok: false, code: 'too-many-tries' }

      const guess = String(code ?? '').replace(/\D/g, '')
      if (guess.length === 6 && safeEqual(await hashOf(email, guess), entry.hash)) {
        await store.delete(key)
        await store.delete(`wrong:${key}:${hour()}`)
        return { ok: true, entry }
      }
      await increment(store, `wrong:${key}:${hour()}`, HOUR)
      return tries >= MAX_TRIES ? { ok: false, code: 'too-many-tries' } : { ok: false, code: 'bad-code', triesLeft: MAX_TRIES - tries }
    },

    send,
  }

  /** Builds an email (yours, if you passed `emails`) and hands it to the sender. */
  async function send({ kind, to, code, link, ...details }) {
    const data = { code, link, appName, ...details }
    const built = (message && (await message(kind, data))) || defaultMessage(kind, data)
    // New-sign-in emails also tell your sender which device it was.
    const about = kind === 'new-sign-in' ? { device: details.device, method: details.method, when: details.when } : {}
    // Names people chose end up in subjects: no line breaks, which some senders would read as new headers.
    await sender.send({ to, code, link, appName, kind, ...about, ...built, subject: String(built.subject).replace(/[\x00-\x1f\x7f]+/g, ' ') })
  }
}

/** Six uniformly random digits (rejection sampling, so no digit is likelier than another). */
function randomCode() {
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    if (buf[0] < 4_294_000_000) return String(buf[0] % 1_000_000).padStart(6, '0')
  }
}

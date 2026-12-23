# Changelog

## 2.1.0

### Security

From a review of all of `src/`. **Please upgrade**: 2.0.0 has every one of these.

- **Password sign-up**: a password is now saved only for the browser (or app) that chose it.
  Before, someone else could start a sign-up with your address and have their password saved
  when you used the emailed code. Affects apps with `passwords` on.
- **`<slauth-sign-in>`** only follows `?redirect=` in the page address to a path on your site.
  Affects pages that don't set the element's `redirect` attribute.
- **Redirects**: `redirect` parameters with tabs or dot segments could still lead off the site.
- **Magic links on plain Node** need [`baseUrl`](https://slauth.dev/docs/configuration/#baseurl)
  (or `origins`): the address in a request can be made up. Without it, emails have the code only.
- **Guessing limits** now count guesses sent in parallel (stores can do this in one step with
  the new optional `increment()`), and cover more places: `email/verify` per IP, 20 wrong
  codes per address an hour, 10 wrong two-factor codes per person in 15 minutes wherever
  they're asked for, the current password when changing it, and the current PIN in lock settings.
- **Passkeys and two-factor**: a passkey used without a face, fingerprint or PIN check no
  longer skips the two-factor code.
- Impersonated sessions (`impersonatorId`) can't add ways into an account or delete it, other
  sites can't start linking a provider, invitations are limited to 30 an hour per person,
  names can't add lines to an email's subject, and IPv6 visitors are limited by network (/64).

### New

- **Sign in with Apple** (`apple({ clientId, teamId, keyId, privateKey })` from
  `slauthjs/providers`). The signed client secret, Apple's cross-site form post and the
  ID-token checks are taken care of. Custom providers get the same with `clientSecret` as a
  function, `formPost` and `nonce`.
- **Personal API keys** (`apiKeys`): named, scoped, expiring `sk_…` keys for people's scripts
  and agents, made and revoked in `<slauth-account>`. A key only opens routes that ask for one:
  `auth.requireUser(request, { apiKey: 'notes:read' })`. New routes `api-keys` and
  `api-keys/revoke`, error code `missing-scope`, `allow` method `api-key`, server API
  `auth.apiKeys`, and storage keys `apikey:<id>`, `apikeys:<userId>` and `apikey-used:<id>`.
- **Postgres store** (`slauthjs/stores/postgres`): Neon, Supabase, Hyperdrive or any
  Postgres. Takes a node-postgres `Pool`/`Client`, PGlite, Neon's serverless driver,
  postgres.js, or a `(text, params) => rows` function. Makes its own `slauth_kv` table.
- **Bot checks** (`challenge`): Turnstile, hCaptcha or your own check on `email/start`,
  `password/signup` and `password/signin`. `turnstile({ secret })` and
  `hcaptcha({ secret })` come from `slauthjs/challenge`. A missing or failed token gets a
  403 with the new error code `challenge-failed`, and a check that throws counts as failed.
  `<slauth-sign-in>` shows a widget put in its `challenge` slot and sends the token
  along; `GET /auth/config` has a new `challenge` field.
- **QR code for two-factor setup** in `<slauth-account>`: scan instead of typing the key.
  The encoder (about 2 kB gzipped, no dependencies) loads only on that screen; style it
  with `::part(qr)`.
- **New sign-in emails** (`newSignInEmails`): an email when an account signs in from a
  browser and OS family it hasn't used before ("Safari on iOS"). Opt-in; brand-new
  accounts aren't emailed, and a failed email never fails the sign-in. Pass
  `{ accountPage: '/account' }` to link to the device list. New email kind `new-sign-in`
  (your `emails()` and sender get `device`, `method` and `when`), new storage key
  `devices:<userId>`.
- **Active organization** (with `organizations` on): `POST /auth/orgs/active { orgId }`
  (or `client.orgs.setActive(id)`) picks the organization a session works in.
  `GET /auth/session` and `auth.session()` return it as `org: { id, name, role }`, JWTs
  carry `org_id` and `org_role`, and `auth.orgs.require(request)` without an id checks
  the active one (new error code `no-active-org`). Membership is checked every time, so
  removing someone or deleting the org takes effect at once.
- **libSQL store** (`slauthjs/stores/libsql`): Turso and other libSQL databases through
  `@libsql/client`.

### Changed

- `<slauth-account>` without a bundler needs `device.js` next to it, or it won't load, and `qr.js`
  for the two-factor QR code.
- A provider that can't be reached, or answers with something that doesn't check out, now
  sends people back with `oauth-failed` instead of showing a JSON error.
- Storage keys: guess counters moved to `tries:…` and `wrong:…` (from `pwfail:<email>` and a
  field in `code:<email>`), and `signup:` is keyed by a token. They all live an hour at most, so
  there's nothing to migrate. Someone halfway through a password sign-up during the upgrade
  is signed in without a password, and can set one.
- Your own password sign-up form on `X-Slauth-Transport: bearer` without `createClient()`: send
  the `signupToken` from `password/signup` along to `email/verify`.

## 2.0.0

slauth keeps its five-minute start and now goes as deep as a project needs. Everything
new is opt-in and still dependency-free.

### New

- **Sign in with providers** (`providers`): `github()`, `google()`, `discord()`, `gitlab()`,
  `microsoft()`, any OpenID Connect issuer with `oidc()`, or your own with `oauth2()`, from
  `slauthjs/providers`. PKCE, browser-bound state, account linking and unlinking, and
  sign-in by email only when the provider says it's verified.
- **Magic links** (`magicLinks`): a one-tap link in the code email, behind a click so mail
  scanners don't use it up.
- **Passwords** (`passwords`): PBKDF2-SHA256, email-verified sign-up, per-email lockout.
- **Two-factor** (`twoFactor`): TOTP with one-time recovery codes.
- **Tokens** (`tokens`): ES256 JWTs at `GET /auth/token`, public keys at `/auth/jwks.json`,
  `auth.createToken` / `auth.verifyToken`; `auth.user()` accepts them as bearer tokens.
- **Organizations** (`organizations`): owners, admins and custom roles, email invitations,
  `auth.orgs.require()`.
- **Users**: `name`, `image`, `roles`, `metadata` (public) and `privateMetadata`;
  `requireUser(request, { role })`; email change with a code; self-service deletion.
- **Admin API**: `auth.users.get/byEmail/list/create/update/delete/ban/unban`,
  `auth.sessions.list/revoke/revokeAll/create` (with `impersonatorId`), `auth.accounts.list`,
  `auth.session(request)`.
- **Sessions**: list your devices, sign one or all others out. Bearer session tokens for
  apps without cookies (`X-Slauth-Transport: bearer`, `createClient({ token })`).
- **Events** (`on`): `signUp`, `signIn`, `signOut`, `userUpdated`, `userDeleted`.
- **Custom emails** (`emails`), and senders now get `kind` and `link`.
- **Per-IP rate limits** (`rateLimit`) on code, password and two-factor routes.
- `allow(email, context)` now gets the sign-in method, provider and profile.
- `GET /auth/config` tells sign-in screens what's turned on.
- `<slauth-sign-in>` offers providers, passwords, sign-up (`mode="sign-up"`) and the
  two-factor step, and shows provider errors.
- `<slauth-account>` (`slauthjs/account`): profile, email, passkeys, password, providers,
  two-factor, devices, invitations, sign out and delete.
- `Store.list()` (optional) on every built-in store, for `auth.users.list()`.
- `baseUrl`, `signInPage`, `freshMinutes`, `allowDeletion` options.

### Changed

- **Adding a passkey now needs a recent sign-in** (15 minutes by default, `freshMinutes`),
  like setting a password, changing email, turning on two-factor, linking a provider and
  deleting the account. The sign-in box's passkey offer comes straight after sign-in, so
  it's unaffected; a settings-page "Add passkey" button may now get `reauth-required`.
  Set `freshMinutes: false` for the 1.x behaviour.
- Users carry more fields. Users stored by 1.x are read with defaults; nothing to migrate.
- `<slauth-sign-in>` without a bundler needs `ui.js` next to `element.js` and `client.js`.

### Upgrading from 1.x

No data migration: users and sessions saved by 1.x keep working (old sessions join the
new per-user index the first time they're used). Check these:

1. **A settings-page "Add passkey" button** may now answer `reauth-required` for people
   who signed in over 15 minutes ago. Ask them to sign in again, or set `freshMinutes`.
2. **Serving the element without a bundler?** Copy `ui.js` next to `element.js` and
   `client.js`, or the element won't load.
3. **Per-IP rate limits are on** where the host sets `CF-Connecting-IP`, `Fly-Client-IP`
   or `X-Real-IP`: 10 code requests per IP per 10 minutes. Many people behind one office
   IP could hit it; raise it with `rateLimit.limits` or set `rateLimit: false`.
4. **A few more store writes**: each sign-in also updates the person's session list, and
   rate limiting keeps counters. Fine for D1 and SQLite; on Workers KV's free tier
   (1,000 writes a day), consider `rateLimit: false`.
5. `auth.user()` returns more fields (`name`, `image`, `roles`, `metadata`). Code that
   compared the whole object, or stored it, sees the new keys.

## 1.0.0

Email codes, passkeys, sessions, stores (D1, SQLite, KV, memory), Resend and Cloudflare
Email senders, the client, `<slauth-sign-in>`, Cloudflare Access support and the PIN app lock.

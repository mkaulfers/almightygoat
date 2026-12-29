import { describe, expect, test } from 'bun:test'
import {
  chunkDiffsIntoFrames,
  electHost,
  encodeBoundedFrame,
  MAX_FRAME_BYTES,
} from '../src/net/protocol'
import { TileId, type TileDiff } from '../src/game/types'
import { takeDiscordSessionToken } from '../src/sdk/discord'
import { createWorkerApp, type WorkerEnv } from '../src/worker/index'
import { REALTIME_PATH, RealtimeHub } from '../src/server/realtime'
import {
  FREEBUFF_GAME_TOKEN_ISSUER,
  FREEBUFF_GAME_TOKEN_TYP,
  type PublicRsaJwk,
} from '../src/worker/verify-game-token'
import { createSqliteD1 } from './support/sqlite-d1'

// Real SQL on an in-memory SQLite database (see tests/support/sqlite-d1.ts)
function createTestD1(): D1Database {
  return createSqliteD1().db
}

describe('Worker Bearer Auth, Framing Headers, D1 Chunk Persistence & Realtime Protocol', () => {
  test('Worker enforces Bearer auth, omits X-Frame-Options, sets CSP frame-ancestors, and persists D1 chunk diffs', async () => {
    const app = createWorkerApp()
    const published: Array<{ room: string; event: string; data: unknown }> = []
    const env: WorkerEnv = {
      APP_ORIGIN: 'http://127.0.0.1:5189',
      DB: createTestD1(),
      ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
      REALTIME: {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async (req: Request) => {
            const url = new URL(req.url)
            const body = (await req.json()) as Record<string, unknown>
            if (url.pathname === '/publish') {
              published.push(body as { room: string; event: string; data: unknown })
              return Response.json({ ok: true })
            }
            return Response.json({
              ticket: 'a'.repeat(64),
              expiresAt: Date.now() + 30_000,
              websocketUrl: 'ws://127.0.0.1:8788/.well-known/freebuff/realtime?ticket=' + 'a'.repeat(64),
            })
          },
        }),
      } as unknown as DurableObjectNamespace,
    }

    // 1. Health check, static asset immutable headers & Framing headers
    const healthRes = await app.fetch(new Request('http://127.0.0.1:5189/healthz'), env)
    expect(healthRes.status).toBe(200)
    expect(healthRes.headers.get('X-Frame-Options')).toBeNull()
    expect(healthRes.headers.get('Content-Security-Policy')).toContain('frame-ancestors')
    expect(healthRes.headers.get('Content-Security-Policy')).toContain('https://freebuff.com')

    // Simulate Cloudflare ASSETS.fetch returning immutable Headers
    const immutableAssetsEnv: WorkerEnv = {
      ...env,
      ASSETS: {
        fetch: async () => {
          const r = new Response('<html></html>', {
            headers: { 'Content-Type': 'text/html', 'X-Frame-Options': 'SAMEORIGIN' },
          })
          Object.defineProperty(r, 'headers', {
            value: new Proxy(r.headers, {
              get(target, prop, receiver) {
                if (prop === 'set' || prop === 'delete' || prop === 'append') {
                  return () => {
                    throw new TypeError("Can't modify immutable headers.")
                  }
                }
                const v = Reflect.get(target, prop, receiver)
                return typeof v === 'function' ? v.bind(target) : v
              },
            }),
          })
          return r
        },
      } as unknown as Fetcher,
    }
    const pageRes = await app.fetch(new Request('http://127.0.0.1:5189/'), immutableAssetsEnv)
    expect(pageRes.status).toBe(200)
    expect(pageRes.headers.get('X-Frame-Options')).toBeNull()
    expect(pageRes.headers.get('Content-Security-Policy')).toContain('frame-ancestors')

    // 2. Unauthenticated write refused (401)
    const unauth = await app.fetch(
      new Request('http://127.0.0.1:5189/api/world/world-main/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5189' },
        body: JSON.stringify({ diffs: [{ plane: 0, tx: 64, ty: 64, tile: TileId.LADDER_UP }] }),
      }),
      env,
    )
    expect(unauth.status).toBe(401)

    // 3. Mint Bearer session token (zero cookies!)
    const sessRes = await app.fetch(
      new Request('http://127.0.0.1:5189/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5189' },
        body: JSON.stringify({ handle: 'ladder_hero', displayName: 'Ladder Hero' }),
      }),
      env,
    )
    expect(sessRes.status).toBe(200)
    const sess = (await sessRes.json()) as { token: string; playerId: string; authenticated: boolean }
    expect(sess.token.startsWith('fbs_')).toBe(true)
    expect(sess.playerId.startsWith('guest:')).toBe(true)
    expect(sess.authenticated).toBe(false)

    // 4. Commit vertical ladder chunk diffs to D1 & verify Realtime publish!
    const editRes = await app.fetch(
      new Request('http://127.0.0.1:5189/api/world/world-main/edit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5189',
          Authorization: `Bearer ${sess.token}`,
        },
        body: JSON.stringify({
          diffs: [
            { plane: 0, tx: 60, ty: 62, tile: TileId.LADDER_UP },
            { plane: 1, tx: 60, ty: 62, tile: TileId.LADDER_DOWN },
            { plane: 1, tx: 61, ty: 62, tile: TileId.WOOD_FLOOR },
          ],
        }),
      }),
      env,
    )
    expect(editRes.status).toBe(200)
    expect(published.length).toBe(1)
    expect(published[0].room).toBe('world-main')
    expect(published[0].event).toBe('tile_diff')

    // 5. Fetch persisted world chunk snapshot & verify all 3 vertical diffs persisted!
    const snapRes = await app.fetch(
      new Request('http://127.0.0.1:5189/api/world/world-main'),
      env,
    )
    const snap = (await snapRes.json()) as { revision: number; diffs: TileDiff[] }
    expect(snap.revision).toBe(1)
    expect(snap.diffs.length).toBe(3)
    expect(snap.diffs.some((d) => d.plane === 1 && d.tile === TileId.LADDER_DOWN)).toBe(true)

    // 6. Realtime ticket issuance with Bearer auth rewrites loopback websocket URL cleanly
    const tickRes = await app.fetch(
      new Request('http://127.0.0.1:5189/api/realtime/ticket', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5189',
          Authorization: `Bearer ${sess.token}`,
        },
        body: JSON.stringify({ room: 'room-K7M2' }),
      }),
      env,
    )
    expect(tickRes.status).toBe(200)
    const ticket = (await tickRes.json()) as { websocketUrl: string }
    expect(ticket.websocketUrl).toContain('ws://127.0.0.1:5189/.well-known/freebuff/realtime')

    // 7. Submit score & feedback -> verify leaderboard & admin metrics
    const scoreRes = await app.fetch(
      new Request('http://127.0.0.1:5189/api/leaderboard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5189',
          Authorization: `Bearer ${sess.token}`,
        },
        body: JSON.stringify({ board: 'global', score: 9999 }),
      }),
      env,
    )
    expect(scoreRes.status).toBe(200)

    const lbRes = await app.fetch(
      new Request('http://127.0.0.1:5189/api/leaderboard?board=global'),
      env,
    )
    const lb = (await lbRes.json()) as { entries: Array<{ handle: string; score: number }> }
    expect(lb.entries[0].handle).toBe('ladder_hero')
    expect(lb.entries[0].score).toBe(9999)
  })

  test('GET /api/admin/metrics answers only when ADMIN_METRICS_SECRET is set and x-admin-secret matches it', async () => {
    const app = createWorkerApp()
    const read = (env: WorkerEnv, secret?: string) =>
      app.fetch(
        new Request('http://127.0.0.1:5189/api/admin/metrics', {
          headers: secret ? { 'x-admin-secret': secret } : {},
        }),
        env,
      )
    const unset: WorkerEnv = {
      APP_ORIGIN: 'http://127.0.0.1:5189',
      DB: createTestD1(),
      ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    }
    expect((await read(unset)).status).toBe(401)
    expect((await read(unset, 'anything')).status).toBe(401)

    const env: WorkerEnv = { ...unset, ADMIN_METRICS_SECRET: 'metrics-secret' }
    expect((await read(env)).status).toBe(401)
    expect((await read(env, 'wrong-secret')).status).toBe(401)
    expect((await read(env, 'metrics-secre')).status).toBe(401)
    const ok = await read(env, 'metrics-secret')
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { worlds: number }).worlds).toBe(0)
  })

  test('Realtime frames strictly respect <=12 KiB budget and deterministic host migration works', () => {
    // Huge batch splits into <=12 KiB chunks cleanly
    const manyDiffs: TileDiff[] = Array.from({ length: 400 }, (_, i) => ({
      plane: 0,
      tx: i % 128,
      ty: Math.floor(i / 128),
      tile: TileId.WOOD_FLOOR,
    }))
    const batches = chunkDiffsIntoFrames(manyDiffs, 42)
    expect(batches.length).toBeGreaterThan(1)
    for (const batch of batches) {
      const encoded = encodeBoundedFrame('tile_diff', { kind: 'tile_diff', diffs: batch, rev: 42 })
      expect(encoded).not.toBeNull()
      expect(new TextEncoder().encode(encoded!).length).toBeLessThanOrEqual(MAX_FRAME_BYTES)
    }

    // Host election picks earliest joinedAt, tiebreaks lexicographically, and migrates when host leaves
    const m1 = { connectionId: 'conn_b', userId: 'u1', data: { id: 'u1', handle: 'a', displayName: 'a', joinedAt: 1000, plane: 0 as const, score: 0 } }
    const m2 = { connectionId: 'conn_a', userId: 'u2', data: { id: 'u2', handle: 'b', displayName: 'b', joinedAt: 1000, plane: 0 as const, score: 0 } }
    const m3 = { connectionId: 'conn_c', userId: 'u3', data: { id: 'u3', handle: 'c', displayName: 'c', joinedAt: 2000, plane: 0 as const, score: 0 } }
    expect(electHost([m1, m2, m3])).toBe('conn_a')
    // Host disconnects -> instant deterministic migration to conn_b!
    expect(electHost([m1, m3])).toBe('conn_b')
  })

  test('takeDiscordSessionToken reads and removes the Discord web login token from the URL fragment', () => {
    const holder = globalThis as unknown as { window?: unknown }
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const replaced: string[] = []
    const stubWindow = (hash: string) => ({
      location: { hash, pathname: '/', search: '?room=ABCD' },
      history: {
        replaceState: (_data: unknown, _unused: string, url: string) => {
          replaced.push(url)
        },
      },
    })
    const setWindow = (value: unknown) => {
      Object.defineProperty(globalThis, 'window', {
        value,
        configurable: true,
        writable: true,
      })
    }
    try {
      const token = `fbs_${'a'.repeat(32)}`
      setWindow(stubWindow(`#discord_session=${token}`))
      expect(takeDiscordSessionToken()).toBe(token)
      expect(replaced).toEqual(['/?room=ABCD'])

      replaced.length = 0
      setWindow(stubWindow('#discord_session=not-a-session'))
      expect(takeDiscordSessionToken()).toBeNull()
      expect(replaced).toEqual(['/?room=ABCD'])

      replaced.length = 0
      setWindow(stubWindow(''))
      expect(takeDiscordSessionToken()).toBeNull()
      expect(replaced).toEqual([])
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'window', descriptor)
      else delete holder.window
    }
  })

  test('Discord OAuth: /api/discord/login installs the app to a server; callback signs the browser in with the Discord name', async () => {
    const CLIENT_ID = '1585867497284968541'
    const SITE = 'https://95.179.178.176'
    const tokenRequests: URLSearchParams[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://discord.com/api/oauth2/token') {
        const form = new URLSearchParams(String(init?.body ?? ''))
        tokenRequests.push(form)
        if (init?.method === 'POST' && form.get('code') === 'web-code') {
          return Response.json({ access_token: 'web-access-token', token_type: 'Bearer' })
        }
        return Response.json({ error: 'invalid_grant' }, { status: 400 })
      }
      if (url === 'https://discord.com/api/users/@me') {
        const auth = new Headers(init?.headers).get('authorization')
        if (auth === 'Bearer web-access-token') {
          return Response.json({ id: '424242', username: 'webgoat', global_name: 'Web Goat' })
        }
        return Response.json({ message: '401: Unauthorized' }, { status: 401 })
      }
      return Response.json({ message: 'unexpected url' }, { status: 500 })
    }) as typeof fetch
    const app = createWorkerApp({ fetchImpl })
    const env: WorkerEnv = {
      APP_ORIGIN: SITE,
      DISCORD_CLIENT_ID: CLIENT_ID,
      DISCORD_CLIENT_SECRET: 'secret',
      DB: createTestD1(),
      ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    }

    // 1. Login sends the browser to Discord with the server-install scope and a CSRF state cookie.
    const loginRes = await app.fetch(new Request(`${SITE}/api/discord/login`), env)
    expect(loginRes.status).toBe(302)
    const loginUrl = new URL(loginRes.headers.get('location') ?? '')
    expect(loginUrl.origin + loginUrl.pathname).toBe('https://discord.com/oauth2/authorize')
    expect(loginUrl.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(loginUrl.searchParams.get('response_type')).toBe('code')
    expect(loginUrl.searchParams.get('redirect_uri')).toBe(`${SITE}/api/discord/callback`)
    expect(loginUrl.searchParams.get('scope')).toBe('identify applications.commands bot')
    expect(loginUrl.searchParams.get('integration_type')).toBe('0')
    expect(loginUrl.searchParams.get('prompt')).toBe('consent')
    const state = loginUrl.searchParams.get('state') ?? ''
    expect(state).toMatch(/^[0-9a-f]{32}$/)
    const loginCookie = loginRes.headers.get('set-cookie') ?? ''
    expect(loginCookie).toContain(`discord_oauth_state=${state}`)
    expect(loginCookie).toContain('HttpOnly')
    expect(loginCookie).toContain('SameSite=Lax')
    expect(loginCookie).toContain('Secure')

    // 2. Callback refuses a missing cookie, a wrong state, a cancelled consent and a missing code,
    //    and sends an authorize link built outside the game (no state) to /api/discord/login.
    const callback = (query: string, cookie?: string) =>
      app.fetch(
        new Request(`${SITE}/api/discord/callback?${query}`, {
          headers: cookie ? { Cookie: cookie } : {},
        }),
        env,
      )
    const missingState = await callback(`code=web-code&state=${state}`)
    expect(missingState.status).toBe(400)
    expect(missingState.headers.get('set-cookie') ?? '').toContain('Max-Age=0')
    expect(await missingState.text()).toContain(`${SITE}/api/discord/login`)
    expect((await callback(`code=web-code&state=${state}`, 'discord_oauth_state=other')).status).toBe(400)
    const denied = await callback(`error=access_denied&state=${state}`, `discord_oauth_state=${state}`)
    expect(denied.status).toBe(400)
    expect(denied.headers.get('set-cookie') ?? '').toContain('Max-Age=0')
    expect(await denied.text()).toContain('Try Discord sign-in again')
    const setCookies = (res: Response) =>
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie().join('\n')
        : (res.headers.get('set-cookie') ?? '')
    const noState = await callback('code=web-code')
    expect(noState.status).toBe(302)
    expect(noState.headers.get('location')).toBe(`${SITE}/api/discord/login`)
    expect(setCookies(noState)).toContain('discord_oauth_state=; ')
    expect(setCookies(noState)).toContain('discord_oauth_retry=1; ')
    const bare = await callback('')
    expect(bare.status).toBe(302)
    expect(bare.headers.get('location')).toBe(`${SITE}/api/discord/login`)
    // A second stateless callback with the retry marker stops instead of looping.
    const looped = await callback('code=web-code', 'discord_oauth_retry=1')
    expect(looped.status).toBe(400)
    expect(await looped.text()).toContain('Try Discord sign-in again')
    expect(setCookies(looped)).toContain('discord_oauth_retry=; ')
    const noCode = await callback(`state=${state}`, `discord_oauth_state=${state}`)
    expect(noCode.status).toBe(400)
    expect(noCode.headers.get('set-cookie') ?? '').toContain('Max-Age=0')

    // 3. A valid callback swaps the code with the matching redirect URI and returns signed in.
    const okRes = await callback(`code=web-code&state=${state}`, `discord_oauth_state=${state}`)
    expect(okRes.status).toBe(302)
    const returnUrl = okRes.headers.get('location') ?? ''
    expect(returnUrl.startsWith(`${SITE}/#discord_session=fbs_`)).toBe(true)
    expect(okRes.headers.get('set-cookie') ?? '').toContain('Max-Age=0')
    const exchanged = tokenRequests.at(-1)
    expect(exchanged?.get('redirect_uri')).toBe(`${SITE}/api/discord/callback`)
    expect(exchanged?.get('client_secret')).toBe('secret')
    expect(exchanged?.get('grant_type')).toBe('authorization_code')
    const sessionToken = decodeURIComponent(returnUrl.split('#discord_session=')[1] ?? '')

    // 4. Guest progress from this browser merges into the Discord account; the page renews the
    //    session at /api/session: the player stays the Discord account and name.
    const guestRes = await app.fetch(
      new Request(`${SITE}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: SITE },
        body: JSON.stringify({ handle: 'guestweb', displayName: 'Guest Web' }),
      }),
      env,
    )
    expect(guestRes.status).toBe(200)
    const guest = (await guestRes.json()) as { token: string }
    const adoptRes = await app.fetch(
      new Request(`${SITE}/api/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE,
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          handle: 'chosen',
          displayName: 'Chosen Name',
          mergeGuestToken: guest.token,
        }),
      }),
      env,
    )
    expect(adoptRes.status).toBe(200)
    const player = (await adoptRes.json()) as {
      playerId: string
      displayName: string
      handle: string
      authenticated: boolean
      mergedGuest: boolean
    }
    expect(player.playerId).toBe('discord:424242')
    expect(player.displayName).toBe('Web Goat')
    expect(player.handle).toBe('webgoat')
    expect(player.authenticated).toBe(true)
    expect(player.mergedGuest).toBe(true)

    // 5. A code Discord refuses gives a failed-login page, not a session.
    const badRes = await callback('code=bad-code&state=' + state, `discord_oauth_state=${state}`)
    expect(badRes.status).toBe(502)

    // 6. Without Discord credentials the route explains the setup instead of redirecting.
    const unconfigured = await app.fetch(new Request(`${SITE}/api/discord/login`), {
      ...env,
      DISCORD_CLIENT_SECRET: '',
    })
    expect(unconfigured.status).toBe(503)
  })

  test('Discord Activity: server binds session to the Discord user and name; proxy origin gets writes and realtime', async () => {
    const CLIENT_ID = '1585867497284968541'
    const SITE = 'https://95.179.178.176'
    const DISCORD_ORIGIN = `https://${CLIENT_ID}.discordsays.com`
    const discordCalls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://discord.com/api/users/@me') {
        const auth = new Headers(init?.headers).get('authorization') ?? ''
        discordCalls.push(auth)
        if (auth === 'Bearer good-discord-token') {
          return Response.json({
            id: CLIENT_ID,
            username: 'goatlord',
            global_name: 'Goat Lord',
            avatar: 'a_abcdef123456',
          })
        }
        return Response.json({ message: '401: Unauthorized' }, { status: 401 })
      }
      return Response.json({ message: 'unexpected url' }, { status: 500 })
    }) as typeof fetch
    const app = createWorkerApp({ fetchImpl })
    const ticketRequests: Array<Record<string, unknown>> = []
    const env: WorkerEnv = {
      APP_ORIGIN: SITE,
      DISCORD_CLIENT_ID: CLIENT_ID,
      DISCORD_CLIENT_SECRET: 'secret',
      DB: createTestD1(),
      ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
      REALTIME: {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async (req: Request) => {
            const url = new URL(req.url)
            const body = (await req.json()) as Record<string, unknown>
            if (url.pathname === '/ticket') {
              ticketRequests.push(body)
              const origin = String(body.origin)
              return Response.json({
                ticket: 'b'.repeat(64),
                expiresAt: Date.now() + 30_000,
                websocketUrl: `${origin.replace(/^http/, 'ws')}/.well-known/freebuff/realtime?ticket=${'b'.repeat(64)}`,
              })
            }
            return Response.json({ ok: true })
          },
        }),
      } as unknown as DurableObjectNamespace,
    }
    const postSession = (origin: string, body: Record<string, unknown>, token?: string) =>
      app.fetch(
        new Request(`${SITE}/api/session`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: origin,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        }),
        env,
      )

    // 0. A browser that played as a guest before (stored guest session).
    const guestRes = await postSession(DISCORD_ORIGIN, { handle: 'guestguy', displayName: 'Guest Guy' })
    expect(guestRes.status).toBe(200)
    const guest = (await guestRes.json()) as { token: string }

    // 1. Discord sign-in: the access token is checked with Discord, and the Discord account
    //    decides the player id, handle and game name. Client-sent names are ignored.
    const sessRes = await postSession(DISCORD_ORIGIN, {
      discordAccessToken: 'good-discord-token',
      handle: 'chosen',
      displayName: 'Chosen Name',
      mergeGuestToken: guest.token,
    })
    expect(sessRes.status).toBe(200)
    const sess = (await sessRes.json()) as {
      token: string
      playerId: string
      handle: string
      displayName: string
      authenticated: boolean
      mergedGuest: boolean
    }
    expect(sess.playerId).toBe(`discord:${CLIENT_ID}`)
    expect(sess.displayName).toBe('Goat Lord')
    expect(sess.handle).toBe('goatlord')
    expect(sess.authenticated).toBe(true)
    expect(sess.mergedGuest).toBe(true)
    expect(discordCalls).toEqual(['Bearer good-discord-token'])
    const auth = { Authorization: `Bearer ${sess.token}`, 'Content-Type': 'application/json' }

    // 2. A Discord session cannot be renamed, even when a new token is minted.
    const renameRes = await postSession(
      DISCORD_ORIGIN,
      { handle: 'hacker', displayName: 'Hacker' },
      sess.token,
    )
    expect(renameRes.status).toBe(200)
    const renamed = (await renameRes.json()) as { playerId: string; handle: string; displayName: string }
    expect(renamed.playerId).toBe(`discord:${CLIENT_ID}`)
    expect(renamed.handle).toBe('goatlord')
    expect(renamed.displayName).toBe('Goat Lord')

    // 3. A refused Discord token and a Discord token sent outside the Activity are rejected.
    const badToken = await postSession(DISCORD_ORIGIN, { discordAccessToken: 'bad-discord-token' })
    expect(badToken.status).toBe(401)
    const wrongOrigin = await postSession(SITE, { discordAccessToken: 'good-discord-token' })
    expect(wrongOrigin.status).toBe(403)

    // 4. Writes through the Discord proxy are accepted; other origins are refused.
    const editRes = await app.fetch(
      new Request(`${SITE}/api/world/world-main/edit`, {
        method: 'POST',
        headers: { ...auth, Origin: DISCORD_ORIGIN },
        body: JSON.stringify({ diffs: [{ plane: 0, tx: 16, ty: 16, tile: TileId.WOOD_FLOOR }] }),
      }),
      env,
    )
    expect(editRes.status).toBe(200)
    const otherDiscordRes = await app.fetch(
      new Request(`${SITE}/api/world/world-main/edit`, {
        method: 'POST',
        headers: { ...auth, Origin: 'https://999999999999999999.discordsays.com' },
        body: JSON.stringify({ diffs: [{ plane: 0, tx: 17, ty: 16, tile: TileId.WOOD_FLOOR }] }),
      }),
      env,
    )
    expect(otherDiscordRes.status).toBe(403)
    const evilRes = await postSession('https://evil.example', { displayName: 'Mallory' })
    expect(evilRes.status).toBe(403)

    // 5. The realtime ticket is bound to the Discord proxy origin, so the WebSocket
    //    reconnects through the proxy instead of straight to the site origin.
    const tickRes = await app.fetch(
      new Request(`${SITE}/api/realtime/ticket`, {
        method: 'POST',
        headers: { ...auth, Origin: DISCORD_ORIGIN },
        body: JSON.stringify({ room: 'room-GOAT1' }),
      }),
      env,
    )
    expect(tickRes.status).toBe(200)
    expect(ticketRequests.length).toBe(1)
    expect(ticketRequests[0]!.origin).toBe(DISCORD_ORIGIN)
    expect(ticketRequests[0]!.userId).toBe(sess.playerId)
    const ticket = (await tickRes.json()) as { websocketUrl: string }
    expect(
      ticket.websocketUrl.startsWith(
        `wss://${CLIENT_ID}.discordsays.com/.well-known/freebuff/realtime?ticket=`,
      ),
    ).toBe(true)

    // 6. Without a configured Discord client id the proxy origin is just another origin.
    const noDiscord = await app.fetch(
      new Request(`${SITE}/api/realtime/ticket`, {
        method: 'POST',
        headers: { ...auth, Origin: DISCORD_ORIGIN },
        body: JSON.stringify({ room: 'room-GOAT1' }),
      }),
      { ...env, DISCORD_CLIENT_ID: undefined },
    )
    expect(noDiscord.status).toBe(403)
  })

  test('self-hosted realtime hub accepts the ticket origin on WebSocket upgrade (Discord proxy path)', async () => {
    const hub = new RealtimeHub()
    const CLIENT_ID = '123456789012345678'
    const SITE = 'https://95.179.178.176'
    const DISCORD_ORIGIN = `https://${CLIENT_ID}.discordsays.com`
    const ns = hub.namespace()

    // The worker asks the hub for a ticket bound to the Discord proxy origin.
    const res = await ns.get().fetch(
      new Request('https://realtime/ticket', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room: 'room-GOAT1',
          userId: 'guest:goatlord',
          origin: DISCORD_ORIGIN,
          publish: true,
          presence: true,
        }),
      }),
    )
    expect(res.status).toBe(200)
    const { ticket, websocketUrl } = (await res.json()) as { ticket: string; websocketUrl: string }
    expect(websocketUrl.startsWith(`wss://${CLIENT_ID}.discordsays.com${REALTIME_PATH}?ticket=`)).toBe(true)
    expect(websocketUrl).not.toContain(SITE)

    // The browser connects through the Discord proxy, so only the Discord origin may upgrade.
    let upgraded = false
    const fakeServer = {
      upgrade: () => {
        upgraded = true
        return true
      },
    }
    const upgradeUrl = websocketUrl.replace(/^wss:/, 'https:')
    const wrongOrigin = await hub.upgrade(
      new Request(upgradeUrl, { headers: { upgrade: 'websocket', origin: SITE } }),
      fakeServer,
    )
    expect(wrongOrigin?.status).toBe(403)
    expect(upgraded).toBe(false)

    const ok = await hub.upgrade(
      new Request(upgradeUrl, { headers: { upgrade: 'websocket', origin: DISCORD_ORIGIN } }),
      fakeServer,
    )
    expect(ok).toBeUndefined()
    expect(upgraded).toBe(true)
    expect(ticket.length).toBe(64)
    hub.stop()
  })

  test('verifies RS256 bridge JWTs locked strictly to minicraft-skyward origin and rejects forged/other-site tokens', async () => {
    const SITE_ORIGIN = 'https://minicraft-skyward.freebuff.site'
    const OTHER_ORIGIN = 'https://knightfall.freebuff.site'
    const toB64Url = (bytes: Uint8Array) => {
      let s = ''
      for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!)
      return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    }
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )
    const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as PublicRsaJwk
    const publicJwk: PublicRsaJwk = { kty: 'RSA', kid: 'mc-k1', use: 'sig', alg: 'RS256', n: pub.n, e: pub.e }

    const signForAud = async (aud: string) => {
      const nowSec = Math.floor(Date.now() / 1000)
      const head = toB64Url(
        new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: FREEBUFF_GAME_TOKEN_TYP, kid: 'mc-k1' })),
      )
      const body = toB64Url(
        new TextEncoder().encode(
          JSON.stringify({
            iss: FREEBUFF_GAME_TOKEN_ISSUER,
            aud,
            sub: 'pairwiseSub_Mini001',
            postId: '33333333-3333-4333-8333-333333333333',
            handle: 'sky_victor',
            name: 'Sky Victor',
            iat: nowSec - 10,
            exp: nowSec + 890,
          }),
        ),
      )
      const input = new TextEncoder().encode(`${head}.${body}`)
      const buf = new Uint8Array(new ArrayBuffer(input.byteLength))
      buf.set(input)
      const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, buf)
      return `${head}.${body}.${toB64Url(new Uint8Array(sig))}`
    }

    const app = createWorkerApp({ jwks: { keys: [publicJwk] } })
    const env: WorkerEnv = {
      APP_ORIGIN: SITE_ORIGIN,
      DB: createTestD1(),
      ASSETS: { fetch: async () => new Response('ok') } as unknown as Fetcher,
    }

    const validToken = await signForAud(SITE_ORIGIN)
    const wrongSiteToken = await signForAud(OTHER_ORIGIN)

    const okRes = await app.fetch(
      new Request(`${SITE_ORIGIN}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: SITE_ORIGIN },
        body: JSON.stringify({ bridgeToken: validToken }),
      }),
      env,
    )
    expect(okRes.status).toBe(200)
    const ok = (await okRes.json()) as { playerId: string; authenticated: boolean; token: string }
    expect(ok.playerId).toBe('fb:pairwiseSub_Mini001')
    expect(ok.authenticated).toBe(true)
    expect(ok.token.startsWith('fbs_')).toBe(true)

    const wrongRes = await app.fetch(
      new Request(`${SITE_ORIGIN}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: SITE_ORIGIN },
        body: JSON.stringify({ bridgeToken: wrongSiteToken }),
      }),
      env,
    )
    expect(wrongRes.status).toBe(401)

    const forgedRes = await app.fetch(
      new Request(`${SITE_ORIGIN}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: SITE_ORIGIN },
        body: JSON.stringify({ bridgeToken: 'a'.repeat(30) }),
      }),
      env,
    )
    expect(forgedRes.status).toBe(401)
  })
})

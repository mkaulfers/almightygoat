import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  createRealtimeTicket,
  publishRealtime,
} from '../../freebuff-realtime/server.js'
import { checkBoardValue, isBoardId, type BoardId } from '../game/leaderboards'
import { mergeProfiles, normalizeProfile, SLOT_RE } from '../game/profile'
import { findMergedAccount, MAX_SAVES_PER_PLAYER, mergeGuestIntoAccount } from './merge-guest'
import {
  answerDiscordInteraction,
  verifyDiscordInteractionSignature,
} from './discord-interactions'
import {
  FREEBUFF_FRAME_ANCESTORS_CSP,
  createGameSessionStore,
  isLoopbackRequest,
  isSameOriginWrite,
  resolveExpectedOrigin,
  type JwkSet,
} from './verify-game-token'

export interface WorkerEnv {
  ASSETS: Fetcher
  DB?: D1Database
  REALTIME?: DurableObjectNamespace
  APP_ORIGIN?: string
  ADMIN_METRICS_SECRET?: string
  /** Discord application id; set together with DISCORD_CLIENT_SECRET to enable Discord Activity login. */
  DISCORD_CLIENT_ID?: string
  DISCORD_CLIENT_SECRET?: string
  /** Bot token; the Bun server uses it at startup to register the App Launcher entry point and /goat. */
  DISCORD_BOT_TOKEN?: string
  /** App Public Key (hex) from the Developer Portal; verifies signed /api/discord/interactions requests. */
  DISCORD_PUBLIC_KEY?: string
}

export interface SessionPlayer {
  playerId: string
  handle: string
  displayName: string
  authenticated: boolean
}

type AppContext = {
  Bindings: WorkerEnv
  Variables: { player: SessionPlayer | null }
}

const REALTIME_PATH = '/.well-known/freebuff/realtime'
const ROOM_RE = /^(public-[1-8]|room-[A-Z0-9]{4,8}|world-[a-z0-9-]{2,24})$/
// Discord Activities embed the game from https://<client id>.discordsays.com inside discord.com.
const CSP_FRAME_ANCESTORS = `${FREEBUFF_FRAME_ANCESTORS_CSP} https://discord.com https://*.discordsays.com`

/** The Discord Activity origin when the request comes through this app's Discord proxy, else null. */
function discordActivityOrigin(request: Request, clientId: string | undefined): string | null {
  const id = clientId?.trim()
  const origin = request.headers.get('origin')
  if (!id || !origin) return null
  try {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null
    return url.hostname === `${id}.discordsays.com` ? url.origin : null
  } catch {
    return null
  }
}

interface DiscordProfile {
  id: string
  username: string
  globalName: string | null
  avatarUrl: string | null
}

/** Asks Discord who owns an Activity access token. Returns null when Discord refuses it. */
async function fetchDiscordProfile(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<DiscordProfile | null> {
  if (!accessToken || accessToken.length > 256) return null
  try {
    const res = await fetchImpl('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return null
    const user = (await res.json()) as {
      id?: unknown
      username?: unknown
      global_name?: unknown
      avatar?: unknown
    }
    if (typeof user.id !== 'string' || !/^\d{5,32}$/.test(user.id)) return null
    if (typeof user.username !== 'string' || !user.username.trim()) return null
    const globalName =
      typeof user.global_name === 'string' && user.global_name.trim()
        ? user.global_name.trim()
        : null
    const avatarUrl =
      typeof user.avatar === 'string' && /^[A-Za-z0-9_]+$/.test(user.avatar)
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`
        : null
    return { id: user.id, username: user.username, globalName, avatarUrl }
  } catch {
    return null
  }
}

const DISCORD_OAUTH_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize'
const DISCORD_OAUTH_TOKEN_URL = 'https://discord.com/api/oauth2/token'
const DISCORD_OAUTH_STATE_COOKIE = 'discord_oauth_state'
/** Short-lived marker set when a stateless callback is sent to /api/discord/login (loop guard). */
const DISCORD_OAUTH_RETRY_COOKIE = 'discord_oauth_retry'
// identify = who the player is; applications.commands = lets Discord install the app to a
// server (guild install), which is what makes the Activity available there; bot = also adds
// the app's bot user to the server's member list.
const DISCORD_OAUTH_SCOPES = 'identify applications.commands bot'

function randomOAuthState(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Swaps a Discord OAuth code for an access token (client secret stays on the server). */
async function exchangeDiscordCode(opts: {
  clientId: string
  clientSecret: string
  code: string
  redirectUri?: string
  fetchImpl: typeof fetch
}): Promise<string | null> {
  try {
    const res = await opts.fetchImpl(DISCORD_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: opts.clientId,
        client_secret: opts.clientSecret,
        grant_type: 'authorization_code',
        code: opts.code,
        ...(opts.redirectUri ? { redirect_uri: opts.redirectUri } : {}),
      }).toString(),
    })
    if (!res.ok) return null
    const data = (await res.json().catch(() => null)) as { access_token?: unknown } | null
    return typeof data?.access_token === 'string' && data.access_token ? data.access_token : null
  } catch {
    return null
  }
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== name) continue
    try {
      return decodeURIComponent(part.slice(eq + 1).trim())
    } catch {
      return null
    }
  }
  return null
}

/** Cookie attributes for the OAuth cookies (all live under /api/discord). */
function oauthCookieAttrs(origin: string | null, maxAgeSec: number): string {
  const secure = origin?.startsWith('https://') ? '; Secure' : ''
  return `Path=/api/discord; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`
}

/** Small self-contained page for the browser redirect flow (errors and setup hints). */
function oauthMessagePage(page: {
  title: string
  message: string
  origin: string | null
  status: number
  /** Set-Cookie headers to send (for example to clear the sign-in cookie). */
  cookies?: string[]
  /** Show a "Try Discord sign-in again" link to /api/discord/login. */
  retry?: boolean
}): Response {
  const links = page.origin
    ? `${page.retry ? `<p><a href="${page.origin}/api/discord/login">Try Discord sign-in again</a></p>` : ''}<p><a href="${page.origin}/">Back to the game</a></p>`
    : ''
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${page.title}</title><style>body{font-family:system-ui,sans-serif;background:#141a12;color:#e8f0dd;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}a{color:#ffe156}main{max-width:460px;text-align:center;line-height:1.5}</style></head><body><main><h1>${page.title}</h1><p>${page.message}</p>${links}</main></body></html>`
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  for (const cookie of page.cookies ?? []) headers.append('Set-Cookie', cookie)
  return new Response(html, { status: page.status, headers })
}

/** Biggest world save the worker keeps (packed tiles for a heavily built world). */
const MAX_SAVE_BYTES = 600_000
const MAX_PROFILE_BYTES = 16_384
/** Score submissions a player may make per minute, across boards. */
const SCORE_SUBMITS_PER_MINUTE = 30

const initializedDbs = new WeakMap<D1Database, Promise<unknown>>()

export function ensureSchema(db: D1Database): Promise<unknown> {
  let pending = initializedDbs.get(db)
  if (!pending) {
    pending = db
      .batch([
        db.prepare(
          'CREATE TABLE IF NOT EXISTS worlds (id TEXT PRIMARY KEY, seed INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT \'survival\', revision INTEGER NOT NULL DEFAULT 0, players_online INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS world_chunks (world_id TEXT NOT NULL, plane INTEGER NOT NULL, chunk_x INTEGER NOT NULL, chunk_y INTEGER NOT NULL, patches TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (world_id, plane, chunk_x, chunk_y))',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS scores (id TEXT PRIMARY KEY, player_id TEXT NOT NULL, handle TEXT NOT NULL, display_name TEXT NOT NULL, board TEXT NOT NULL, score INTEGER NOT NULL, meta TEXT, created_at INTEGER NOT NULL)',
        ),
        db.prepare(
          'CREATE INDEX IF NOT EXISTS scores_board_idx ON scores(board, score DESC, created_at DESC)',
        ),
        db.prepare(
          'CREATE INDEX IF NOT EXISTS scores_player_idx ON scores(player_id, board)',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS world_saves (player_id TEXT NOT NULL, slot TEXT NOT NULL, data TEXT NOT NULL, play_sec INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (player_id, slot))',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS guest_merges (guest_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, account_handle TEXT NOT NULL, account_name TEXT NOT NULL, merged_at INTEGER NOT NULL)',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS player_profiles (player_id TEXT PRIMARY KEY, handle TEXT NOT NULL, display_name TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, player_id TEXT NOT NULL, context TEXT NOT NULL, vote TEXT NOT NULL, tags TEXT, note TEXT, created_at INTEGER NOT NULL)',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS telemetry_events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, player_id TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL)',
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS bot_stats (id TEXT PRIMARY KEY, world_id TEXT NOT NULL, handle TEXT NOT NULL, role TEXT NOT NULL, metrics TEXT NOT NULL, created_at INTEGER NOT NULL)',
        ),
      ])
      .catch((err) => {
        initializedDbs.delete(db)
        throw err
      })
    initializedDbs.set(db, pending)
  }
  return pending
}

function seedFromRoom(room: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < room.length; i++) {
    h ^= room.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) || 4205
}

function withFramingHeaders(res: Response): Response {
  if (res.status === 101) return res
  const headers = new Headers(res.headers)
  headers.delete('X-Frame-Options')
  headers.set('Content-Security-Policy', CSP_FRAME_ANCESTORS)
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

/** Who a player's scores belong to: themselves, or the account a guest was merged into. */
async function scoreIdentity(
  db: D1Database,
  player: SessionPlayer | null,
): Promise<SessionPlayer | null> {
  if (!player || player.authenticated) return player
  const account = await findMergedAccount(db, player.playerId)
  return account ? { ...account, authenticated: true } : player
}

/** False unless the secret is set and matches; compared as SHA-256 digests, in constant time. */
async function metricsSecretMatches(
  provided: string | null | undefined,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret || !provided) return false
  const encoder = new TextEncoder()
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(secret)),
  ])
  const x = new Uint8Array(a)
  const y = new Uint8Array(b)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!
  return diff === 0
}

export interface CreateWorkerAppOptions {
  jwks?: JwkSet
  fetchImpl?: typeof fetch
  nowMs?: () => number
}

export function createWorkerApp(options?: CreateWorkerAppOptions) {
  const app = new Hono<AppContext>()
  // Renewed on every visit, so a guest keeps the same player id (and their saves) between visits.
  const sessionTtlMs = 30 * 24 * 60 * 60_000
  const now = () => options?.nowMs?.() ?? Date.now()
  const scoreSubmits = new Map<string, number[]>()
  const allowScoreSubmit = (playerId: string): boolean => {
    const t = now()
    const recent = (scoreSubmits.get(playerId) ?? []).filter((at) => t - at < 60_000)
    if (recent.length >= SCORE_SUBMITS_PER_MINUTE) {
      scoreSubmits.set(playerId, recent)
      return false
    }
    recent.push(t)
    if (scoreSubmits.size > 5000) scoreSubmits.clear()
    scoreSubmits.set(playerId, recent)
    return true
  }
  const sessionStore = createGameSessionStore({
    ttlMs: sessionTtlMs,
    guestPrefix: 'crafter',
    jwks: options?.jwks,
    fetchImpl: options?.fetchImpl,
    nowMs: options?.nowMs,
  })

  // CRITICAL Framing Headers Rule: NEVER send X-Frame-Options! Always allow Freebuff Community iframe!
  app.use('*', async (c, next) => {
    await next()
    c.res = withFramingHeaders(c.res)
  })

  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      gameId: 'minicraft-skyward',
      version: '1.0.0',
      realtime: !!c.env.REALTIME,
      db: !!c.env.DB,
    }),
  )

  // Local WebSocket proxy for loopback Freebuff Realtime preview
  app.get(REALTIME_PATH, (c) => {
    if (
      isLoopbackRequest(c.req.raw) &&
      c.env.REALTIME &&
      c.req.header('upgrade')?.toLowerCase() === 'websocket'
    ) {
      return c.env.REALTIME.get(c.env.REALTIME.idFromName('hub')).fetch(c.req.raw)
    }
    return c.json({ error: 'Not found.' }, 404)
  })

  const smallBodies = bodyLimit({
    maxSize: 32_768,
    onError: (c) => c.json({ error: 'Request too large.' }, 413),
  })
  const saveBodies = bodyLimit({
    maxSize: MAX_SAVE_BYTES + 1024,
    onError: (c) => c.json({ error: 'World save too large.' }, 413),
  })
  // Discord adds resolved users, roles and channels to interaction payloads; allow more than 32 KB.
  const interactionBodies = bodyLimit({
    maxSize: 262_144,
    onError: (c) => c.json({ error: 'Interaction too large.' }, 413),
  })
  app.use('/api/*', (c, next) =>
    c.req.path === '/api/discord/interactions'
      ? interactionBodies(c, next)
      : c.req.path.startsWith('/api/save/')
        ? saveBodies(c, next)
        : smallBodies(c, next),
  )

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    const expectedOrigin = resolveExpectedOrigin(c.req.raw, c.env)
    if (
      // Discord posts interactions server-to-server with no Origin header; the route checks
      // the Ed25519 signature instead of the origin.
      c.req.path !== '/api/discord/interactions' &&
      c.req.method !== 'GET' &&
      !isSameOriginWrite(c.req.raw, expectedOrigin) &&
      !discordActivityOrigin(c.req.raw, c.env.DISCORD_CLIENT_ID)
    ) {
      return c.json({ error: 'Cross-origin request refused.' }, 403)
    }

    if (c.env.DB) {
      await ensureSchema(c.env.DB)
    }

    // Authenticate exclusively via Authorization: Bearer <token> (zero cookies in cross-origin iframes!)
    const user = await sessionStore.authenticateRequest(c.req.raw, expectedOrigin, c.env.DB)
    c.set(
      'player',
      user
        ? {
            playerId: user.playerId,
            handle: user.handle,
            displayName: user.displayName,
            authenticated: user.authenticated,
          }
        : null,
    )
    await next()
  })

  app.post('/api/session', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      bridgeToken?: string
      /** Discord Activity OAuth access token: the server checks it with Discord. */
      discordAccessToken?: string
      handle?: string
      displayName?: string
      /** The guest session this browser played under before signing in. */
      mergeGuestToken?: string
    }
    const expectedOrigin = resolveExpectedOrigin(c.req.raw, c.env)
    const fetchImpl = options?.fetchImpl ?? fetch
    // Discord Activity sign-in: the Discord account decides the player id, handle and
    // game name. A client cannot pick another name for a Discord session.
    let discord: DiscordProfile | null = null
    const hasBridgeToken = typeof body.bridgeToken === 'string' && body.bridgeToken.trim().length > 0
    if (typeof body.discordAccessToken === 'string' && body.discordAccessToken && !hasBridgeToken) {
      if (!discordActivityOrigin(c.req.raw, c.env.DISCORD_CLIENT_ID)) {
        return c.json({ error: 'Discord login is only accepted inside the Discord Activity.' }, 403)
      }
      discord = await fetchDiscordProfile(body.discordAccessToken, fetchImpl)
      if (!discord) return c.json({ error: 'Invalid Discord access token.' }, 401)
    }
    // A valid session token renews the same player instead of minting a new guest each load.
    const current = c.get('player')
    const issued = await sessionStore.issueSession(
      {
        bridgeToken: typeof body.bridgeToken === 'string' ? body.bridgeToken : undefined,
        discord,
        handle: typeof body.handle === 'string' ? body.handle : undefined,
        displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
        renew: current
          ? {
              playerId: current.playerId,
              handle: current.handle,
              displayName: current.displayName,
              authenticated: current.authenticated,
            }
          : null,
      },
      expectedOrigin,
      c.env.DB,
    )
    if (!issued.ok) {
      return c.json({ error: issued.error }, issued.status)
    }

    // First signed-in play on a browser that played as a guest: bring the guest's progress along.
    let mergedGuest = false
    if (
      issued.user.authenticated &&
      c.env.DB &&
      expectedOrigin &&
      typeof body.mergeGuestToken === 'string' &&
      body.mergeGuestToken.startsWith('fbs_')
    ) {
      const guest = await sessionStore.authenticateRequest(
        new Request(c.req.url, { headers: { authorization: `Bearer ${body.mergeGuestToken}` } }),
        expectedOrigin,
        c.env.DB,
      )
      if (guest && !guest.authenticated) {
        mergedGuest = await mergeGuestIntoAccount(c.env.DB, guest.playerId, issued.user, now())
      }
    }

    const exp = now() + sessionTtlMs
    return c.json({
      playerId: issued.user.playerId,
      handle: issued.user.handle,
      displayName: issued.user.displayName,
      authenticated: issued.user.authenticated,
      token: issued.token,
      expiresAt: exp,
      realtime: !!c.env.REALTIME,
      mergedGuest,
    })
  })

  // Discord OAuth2 from the website (outside the Discord Activity):
  //   GET /api/discord/login    -> Discord consent + server picker, adds the app to that server
  //   GET /api/discord/callback -> swaps the code, signs the browser in as the Discord user
  // The OAuth2 redirect URI to allow in the Discord Developer Portal is
  // <APP_ORIGIN>/api/discord/callback.
  app.get('/api/discord/login', (c) => {
    const clientId = c.env.DISCORD_CLIENT_ID?.trim()
    const clientSecret = c.env.DISCORD_CLIENT_SECRET?.trim()
    const origin = resolveExpectedOrigin(c.req.raw, c.env)
    if (!clientId || !clientSecret || !origin) {
      return oauthMessagePage({
        title: 'Discord login is not set up',
        message: 'Set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and APP_ORIGIN on the server, then try again.',
        origin,
        status: 503,
      })
    }
    const state = randomOAuthState()
    const url = new URL(DISCORD_OAUTH_AUTHORIZE_URL)
    url.searchParams.set('client_id', clientId)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('redirect_uri', `${origin}/api/discord/callback`)
    url.searchParams.set('scope', DISCORD_OAUTH_SCOPES)
    // integration_type=0 is a guild install: the user picks a server and the app is added to it.
    url.searchParams.set('integration_type', '0')
    url.searchParams.set('prompt', 'consent')
    url.searchParams.set('state', state)
    c.header('Set-Cookie', `${DISCORD_OAUTH_STATE_COOKIE}=${state}; ${oauthCookieAttrs(origin, 600)}`)
    c.header('Cache-Control', 'no-store')
    return c.redirect(url.toString(), 302)
  })

  app.get('/api/discord/callback', async (c) => {
    const clientId = c.env.DISCORD_CLIENT_ID?.trim()
    const clientSecret = c.env.DISCORD_CLIENT_SECRET?.trim()
    const origin = resolveExpectedOrigin(c.req.raw, c.env)
    const clearStateCookie = `${DISCORD_OAUTH_STATE_COOKIE}=; ${oauthCookieAttrs(origin, 0)}`
    const retryCookie = `${DISCORD_OAUTH_RETRY_COOKIE}=1; ${oauthCookieAttrs(origin, 120)}`
    const clearRetryCookie = `${DISCORD_OAUTH_RETRY_COOKIE}=; ${oauthCookieAttrs(origin, 0)}`
    if (!clientId || !clientSecret || !origin) {
      return oauthMessagePage({
        title: 'Discord login is not set up',
        message: 'Set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and APP_ORIGIN on the server, then try again.',
        origin,
        status: 503,
        cookies: [clearStateCookie],
      })
    }
    const fail = (
      reason: string,
      title: string,
      message: string,
      status: number,
      cookies: string[] = [clearStateCookie],
    ) => {
      console.warn(`[discord-oauth] callback: ${reason}`)
      return oauthMessagePage({ title, message, origin, status, cookies, retry: true })
    }
    const query = new URL(c.req.url).searchParams
    const rawError = (query.get('error') ?? '').trim()
    if (rawError) {
      const safeError = rawError.replace(/[^a-z0-9_]/gi, '').slice(0, 40) || 'unknown'
      return fail(
        `Discord returned error ${safeError}`,
        safeError === 'access_denied' ? 'Discord login cancelled' : 'Discord login failed',
        'Discord did not finish the sign-in. Start the sign-in again.',
        400,
      )
    }
    const code = (query.get('code') ?? '').trim()
    const state = (query.get('state') ?? '').trim()
    const cookieState = readCookie(c.req.raw, DISCORD_OAUTH_STATE_COOKIE)
    if (!state) {
      // No state means the authorize link was built outside the game (for example with the
      // Developer Portal URL tool), so this browser has no sign-in cookie. Run the proper
      // flow: /api/discord/login sets the cookie and sends the browser back to Discord.
      // A short-lived retry cookie stops a second stateless callback from looping.
      if (readCookie(c.req.raw, DISCORD_OAUTH_RETRY_COOKIE)) {
        return fail(
          'no state again after redirecting to /api/discord/login; stopping',
          'Discord login failed',
          'Discord did not send the sign-in state back to the game. Open the game and start the sign-in again.',
          400,
          [clearStateCookie, clearRetryCookie],
        )
      }
      console.warn('[discord-oauth] callback: no state parameter; redirecting to /api/discord/login')
      c.header('Set-Cookie', clearStateCookie)
      c.header('Set-Cookie', retryCookie, { append: true })
      c.header('Cache-Control', 'no-store')
      return c.redirect(`${origin}/api/discord/login`, 302)
    }
    if (!cookieState) {
      return fail(
        'state present but the sign-in cookie is missing',
        'Discord login could not finish',
        'Your browser did not send the sign-in cookie. Allow cookies for this site, then start the sign-in again. If you opened the callback link in another browser, use the same browser for the whole sign-in.',
        400,
      )
    }
    if (state !== cookieState) {
      return fail(
        'state mismatch (older tab, reused link or over 10 minutes)',
        'Discord login expired',
        'This sign-in link was already used, came from an older tab, or took longer than 10 minutes. Start the sign-in again.',
        400,
      )
    }
    if (!code || code.length > 1024) {
      return fail(
        'no usable code',
        'Discord login failed',
        'Discord did not send an approval code. Start the sign-in again.',
        400,
      )
    }
    const fetchImpl = options?.fetchImpl ?? fetch
    const accessToken = await exchangeDiscordCode({
      clientId,
      clientSecret,
      code,
      redirectUri: `${origin}/api/discord/callback`,
      fetchImpl,
    })
    const profile = accessToken ? await fetchDiscordProfile(accessToken, fetchImpl) : null
    if (!profile) {
      return fail(
        'token exchange or /users/@me failed',
        'Discord login failed',
        'Discord did not confirm the sign-in. Start the sign-in again.',
        502,
      )
    }
    const issued = await sessionStore.issueSession({ discord: profile }, origin, c.env.DB)
    if (!issued.ok) {
      return fail(
        'could not create a game session',
        'Discord login failed',
        'The game could not create a session. Start the sign-in again.',
        502,
      )
    }
    // The token travels in the URL fragment (not sent to servers or logs); the page
    // adopts it into the game session and removes it from the address bar.
    c.header('Set-Cookie', clearStateCookie)
    c.header('Set-Cookie', clearRetryCookie, { append: true })
    c.header('Cache-Control', 'no-store')
    return c.redirect(`${origin}/#discord_session=${encodeURIComponent(issued.token)}`, 302)
  })

  // Discord Activity login: swap the OAuth code for an access token (the client secret stays here).
  app.post('/api/discord/token', async (c) => {
    const clientId = c.env.DISCORD_CLIENT_ID?.trim()
    const clientSecret = c.env.DISCORD_CLIENT_SECRET?.trim()
    if (!clientId || !clientSecret) {
      return c.json({ error: 'Discord login is not configured.' }, 503)
    }
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown }
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (!code || code.length > 1024) return c.json({ error: 'Missing code.' }, 400)
    const fetchImpl = options?.fetchImpl ?? fetch
    const accessToken = await exchangeDiscordCode({ clientId, clientSecret, code, fetchImpl })
    if (!accessToken) return c.json({ error: 'Discord login failed.' }, 502)
    return c.json({ access_token: accessToken })
  })

  // Discord interactions (the App Launcher entry point and /goat). Discord signs each request
  // with Ed25519; unsigned or altered requests get 401. PING is answered with PONG; /goat is
  // answered with LAUNCH_ACTIVITY (type 12), which tells Discord to open the Activity for that
  // user in the channel where they used the command.
  app.post('/api/discord/interactions', async (c) => {
    const publicKey = c.env.DISCORD_PUBLIC_KEY?.trim()
    if (!publicKey) return c.json({ error: 'Discord interactions are not configured.' }, 503)
    const signature = c.req.header('x-signature-ed25519') ?? ''
    const timestamp = c.req.header('x-signature-timestamp') ?? ''
    const body = await c.req.text()
    const valid = await verifyDiscordInteractionSignature({
      publicKeyHex: publicKey,
      signatureHex: signature,
      timestamp,
      body,
    })
    if (!valid) return c.text('invalid request signature', 401)
    let payload: unknown
    try {
      payload = JSON.parse(body)
    } catch {
      return c.json({ error: 'Invalid JSON.' }, 400)
    }
    const answer = answerDiscordInteraction(payload)
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' },
    })
  })

  app.post('/api/realtime/ticket', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    if (!c.env.REALTIME) return c.json({ error: 'Realtime unavailable.' }, 503)

    const body = (await c.req.json().catch(() => null)) as { room?: string } | null
    if (!body || typeof body.room !== 'string' || !ROOM_RE.test(body.room)) {
      return c.json({ error: 'Invalid room name.' }, 400)
    }

    // Inside a Discord Activity the ticket belongs to the Discord proxy origin, so the
    // WebSocket reconnects through https://<client id>.discordsays.com like every other call.
    const origin =
      discordActivityOrigin(c.req.raw, c.env.DISCORD_CLIENT_ID) ??
      resolveExpectedOrigin(c.req.raw, c.env)
    if (!origin) return c.json({ error: 'Untrusted site origin.' }, 403)

    let ticket
    try {
      ticket = await createRealtimeTicket(c.env, {
        room: body.room,
        userId: player.playerId,
        origin,
        publish: true,
        presence: true,
      })
    } catch {
      return c.json({ error: 'Realtime temporarily unavailable.' }, 503)
    }

    if (isLoopbackRequest(c.req.raw)) {
      const socket = new URL(ticket.websocketUrl)
      const appUrl = new URL(origin)
      socket.protocol = appUrl.protocol === 'https:' ? 'wss:' : 'ws:'
      socket.host = appUrl.host
      ticket.websocketUrl = socket.href
    }
    return c.json(ticket)
  })

  app.get('/api/world/:id', async (c) => {
    const worldId = c.req.param('id')
    if (!ROOM_RE.test(worldId)) return c.json({ error: 'Invalid world id.' }, 400)
    const seed = seedFromRoom(worldId)
    if (!c.env.DB) {
      return c.json({ worldId, seed, revision: 0, diffs: [] })
    }
    let world = await c.env.DB.prepare(
      'SELECT id, seed, revision FROM worlds WHERE id = ?',
    )
      .bind(worldId)
      .first<{ id: string; seed: number; revision: number }>()
    if (!world) {
      await c.env.DB.prepare(
        'INSERT OR IGNORE INTO worlds (id, seed, mode, revision, players_online, updated_at) VALUES (?, ?, ?, 0, 1, ?)',
      )
        .bind(worldId, seed, 'survival', Date.now())
        .run()
      world = { id: worldId, seed, revision: 0 }
    }

    const chunks = await c.env.DB.prepare(
      'SELECT plane, chunk_x, chunk_y, patches FROM world_chunks WHERE world_id = ? LIMIT 256',
    )
      .bind(worldId)
      .all<{ plane: number; chunk_x: number; chunk_y: number; patches: string }>()

    const diffs: Array<{ plane: number; tx: number; ty: number; tile: number }> = []
    for (const row of chunks.results) {
      const map = JSON.parse(row.patches) as Record<string, number>
      for (const [localIdxStr, tile] of Object.entries(map)) {
        const localIdx = Number(localIdxStr)
        diffs.push({
          plane: row.plane,
          tx: row.chunk_x * 16 + (localIdx % 16),
          ty: row.chunk_y * 16 + Math.floor(localIdx / 16),
          tile,
        })
      }
    }
    return c.json({ worldId, seed: world.seed, revision: world.revision, diffs })
  })

  app.post('/api/world/:id/edit', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    const worldId = c.req.param('id')
    if (!ROOM_RE.test(worldId)) return c.json({ error: 'Invalid world id.' }, 400)

    const body = (await c.req.json().catch(() => null)) as {
      diffs?: Array<{ plane: number; tx: number; ty: number; tile: number }>
    } | null
    if (!body || !Array.isArray(body.diffs) || body.diffs.length === 0 || body.diffs.length > 32) {
      return c.json({ error: 'Provide 1..32 tile diffs.' }, 400)
    }

    const cleanDiffs: Array<{ plane: number; tx: number; ty: number; tile: number }> = []
    for (const d of body.diffs) {
      if (
        !Number.isInteger(d.plane) ||
        d.plane < -5 ||
        d.plane > 3 ||
        !Number.isInteger(d.tx) ||
        d.tx < 0 ||
        d.tx >= 128 ||
        !Number.isInteger(d.ty) ||
        d.ty < 0 ||
        d.ty >= 128 ||
        !Number.isInteger(d.tile) ||
        d.tile < 0 ||
        d.tile > 60
      ) {
        return c.json({ error: 'Tile edit out of bounds.' }, 400)
      }
      cleanDiffs.push({ plane: d.plane, tx: d.tx, ty: d.ty, tile: d.tile })
    }

    let nextRevision = 1
    if (c.env.DB) {
      const now = Date.now()
      await c.env.DB.prepare(
        'INSERT OR IGNORE INTO worlds (id, seed, mode, revision, players_online, updated_at) VALUES (?, ?, ?, 0, 1, ?)',
      )
        .bind(worldId, seedFromRoom(worldId), 'survival', now)
        .run()

      // Group edits by (plane, chunkX, chunkY) to keep D1 chunk storage ultra-compact
      const grouped = new Map<
        string,
        { plane: number; cx: number; cy: number; entries: Array<[number, number]> }
      >()
      for (const d of cleanDiffs) {
        const cx = Math.floor(d.tx / 16)
        const cy = Math.floor(d.ty / 16)
        const key = `${d.plane}:${cx}:${cy}`
        const localIdx = (d.ty % 16) * 16 + (d.tx % 16)
        let bucket = grouped.get(key)
        if (!bucket) {
          bucket = { plane: d.plane, cx, cy, entries: [] }
          grouped.set(key, bucket)
        }
        bucket.entries.push([localIdx, d.tile])
      }

      for (const g of grouped.values()) {
        const existing = await c.env.DB.prepare(
          'SELECT patches FROM world_chunks WHERE world_id = ? AND plane = ? AND chunk_x = ? AND chunk_y = ?',
        )
          .bind(worldId, g.plane, g.cx, g.cy)
          .first<{ patches: string }>()
        const patches: Record<string, number> = existing ? JSON.parse(existing.patches) : {}
        for (const [idx, tile] of g.entries) patches[String(idx)] = tile
        await c.env.DB.prepare(
          'INSERT INTO world_chunks (world_id, plane, chunk_x, chunk_y, patches, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(world_id, plane, chunk_x, chunk_y) DO UPDATE SET patches = excluded.patches, updated_at = excluded.updated_at',
        )
          .bind(worldId, g.plane, g.cx, g.cy, JSON.stringify(patches), now)
          .run()
      }

      await c.env.DB.prepare(
        'UPDATE worlds SET revision = revision + 1, updated_at = ? WHERE id = ?',
      )
        .bind(now, worldId)
        .run()
      const updated = await c.env.DB.prepare(
        'SELECT revision FROM worlds WHERE id = ?',
      )
        .bind(worldId)
        .first<{ revision: number }>()
      nextRevision = updated?.revision ?? 1
    }

    if (c.env.REALTIME) {
      try {
        await publishRealtime(c.env, {
          room: worldId,
          event: 'tile_diff',
          data: { diffs: cleanDiffs, rev: nextRevision },
        })
      } catch {
        // Non-fatal if hub offline
      }
    }

    return c.json({ ok: true, revision: nextRevision, applied: cleanDiffs.length })
  })

  app.get('/api/leaderboard', async (c) => {
    const boardParam = c.req.query('board') ?? 'global'
    if (!isBoardId(boardParam)) return c.json({ error: 'Unknown board.' }, 400)
    const board: BoardId = boardParam
    const limit = Math.max(1, Math.min(50, Number(c.req.query('limit')) || 10))
    if (!c.env.DB) return c.json({ board, entries: [], self: null })
    const player = await scoreIdentity(c.env.DB, c.get('player'))

    // Real players only: one row per player (their best), earliest to reach it first on ties.
    const rows = await c.env.DB.prepare(
      'SELECT player_id, handle, MAX(score) AS score, created_at FROM scores WHERE board = ? GROUP BY player_id ORDER BY score DESC, created_at ASC LIMIT ?',
    )
      .bind(board, limit)
      .all<{ player_id: string; handle: string; score: number; created_at: number }>()
    const entries = rows.results.map((r, i) => ({
      rank: i + 1,
      handle: r.handle,
      score: r.score,
      isYou: player ? r.player_id === player.playerId : false,
    }))

    let self: { rank: number; score: number } | null = null
    if (player) {
      const mine = await c.env.DB.prepare(
        'SELECT MAX(score) AS score FROM scores WHERE board = ? AND player_id = ?',
      )
        .bind(board, player.playerId)
        .first<{ score: number | null }>()
      if (mine?.score) {
        const ahead = await c.env.DB.prepare(
          'SELECT COUNT(*) AS n FROM (SELECT player_id FROM scores WHERE board = ? GROUP BY player_id HAVING MAX(score) > ?)',
        )
          .bind(board, mine.score)
          .first<{ n: number }>()
        self = { rank: (ahead?.n ?? 0) + 1, score: mine.score }
      }
    }
    return c.json({ board, entries, self })
  })

  app.post('/api/leaderboard', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    const body = (await c.req.json().catch(() => null)) as {
      board?: unknown
      score?: unknown
    } | null
    if (!body || !isBoardId(body.board)) return c.json({ error: 'Unknown board.' }, 400)
    const board = body.board
    const score = checkBoardValue(board, body.score)
    if (score === null) return c.json({ error: 'Score out of range for this board.' }, 400)
    if (!allowScoreSubmit(player.playerId)) {
      return c.json({ error: 'Too many score submissions. Try again in a minute.' }, 429)
    }
    if (!c.env.DB) return c.json({ ok: true, board, best: score, improved: true })
    // A guest merged into an account posts for that account.
    const owner = (await scoreIdentity(c.env.DB, player)) ?? player

    // One row per player per board holding their best; a lower score only refreshes the handle.
    const t = now()
    await c.env.DB.prepare(
      'INSERT INTO scores (id, player_id, handle, display_name, board, score, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET handle = excluded.handle, display_name = excluded.display_name, created_at = CASE WHEN excluded.score > scores.score THEN excluded.created_at ELSE scores.created_at END, score = MAX(scores.score, excluded.score)',
    )
      .bind(`best:${board}:${owner.playerId}`, owner.playerId, owner.handle, owner.displayName, board, score, '{}', t)
      .run()
    const best = await c.env.DB.prepare(
      'SELECT MAX(score) AS score FROM scores WHERE board = ? AND player_id = ?',
    )
      .bind(board, owner.playerId)
      .first<{ score: number }>()
    const bestScore = best?.score ?? score
    return c.json({ ok: true, board, best: bestScore, improved: bestScore === score })
  })

  app.get('/api/profile', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    if (!c.env.DB) return c.json({ profile: null })
    const row = await c.env.DB.prepare(
      'SELECT data FROM player_profiles WHERE player_id = ?',
    )
      .bind(player.playerId)
      .first<{ data: string }>()
    let profile: unknown = null
    try {
      profile = row ? normalizeProfile(JSON.parse(row.data)) : null
    } catch {
      profile = null
    }
    return c.json({ profile })
  })

  app.post('/api/profile', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    const text = await c.req.text()
    if (text.length > MAX_PROFILE_BYTES) return c.json({ error: 'Profile too large.' }, 413)
    let incoming: unknown
    try {
      incoming = JSON.parse(text)
    } catch {
      return c.json({ error: 'JSON body required.' }, 400)
    }
    if (!incoming || typeof incoming !== 'object') return c.json({ error: 'JSON body required.' }, 400)
    if (!c.env.DB) return c.json({ ok: true, profile: normalizeProfile(incoming) })

    // Merge with what is stored: a stale tab or device can add progress but never remove it.
    const row = await c.env.DB.prepare('SELECT data FROM player_profiles WHERE player_id = ?')
      .bind(player.playerId)
      .first<{ data: string }>()
    let stored: unknown = null
    try {
      stored = row ? JSON.parse(row.data) : null
    } catch {
      stored = null
    }
    const merged = mergeProfiles(stored, incoming)
    merged.updatedAt = now()
    await c.env.DB.prepare(
      'INSERT INTO player_profiles (player_id, handle, display_name, data, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(player_id) DO UPDATE SET handle = excluded.handle, display_name = excluded.display_name, data = excluded.data, updated_at = excluded.updated_at',
    )
      .bind(player.playerId, player.handle, player.displayName, JSON.stringify(merged), merged.updatedAt)
      .run()
    return c.json({ ok: true, profile: merged })
  })

  app.get('/api/save/:slot', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    const slot = c.req.param('slot')
    if (!SLOT_RE.test(slot)) return c.json({ error: 'Invalid save slot.' }, 400)
    if (!c.env.DB) return c.json({ save: null })
    const row = await c.env.DB.prepare(
      'SELECT data FROM world_saves WHERE player_id = ? AND slot = ?',
    )
      .bind(player.playerId, slot)
      .first<{ data: string }>()
    let save: unknown = null
    try {
      save = row ? JSON.parse(row.data) : null
    } catch {
      save = null
    }
    return c.json({ save })
  })

  app.put('/api/save/:slot', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    const slot = c.req.param('slot')
    if (!SLOT_RE.test(slot)) return c.json({ error: 'Invalid save slot.' }, 400)
    const text = await c.req.text()
    if (text.length > MAX_SAVE_BYTES) return c.json({ error: 'World save too large.' }, 413)
    let save: Record<string, unknown>
    try {
      save = JSON.parse(text) as Record<string, unknown>
    } catch {
      return c.json({ error: 'JSON body required.' }, 400)
    }
    const playSec = save?.playSec
    if (
      !save ||
      typeof save !== 'object' ||
      save.slot !== slot ||
      typeof playSec !== 'number' ||
      !Number.isFinite(playSec) ||
      playSec < 0
    ) {
      return c.json({ error: 'Not a world save for this slot.' }, 400)
    }
    if (!c.env.DB) return c.json({ ok: true, stored: true })

    // The longer-played copy wins, so an old tab cannot roll a world back.
    const t = now()
    const result = await c.env.DB.prepare(
      'INSERT INTO world_saves (player_id, slot, data, play_sec, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(player_id, slot) DO UPDATE SET data = excluded.data, play_sec = excluded.play_sec, updated_at = excluded.updated_at WHERE excluded.play_sec >= world_saves.play_sec',
    )
      .bind(player.playerId, slot, text, Math.floor(playSec), t)
      .run()
    const stored = ((result as { meta?: { changes?: number } }).meta?.changes ?? 1) > 0
    await c.env.DB.prepare(
      'DELETE FROM world_saves WHERE player_id = ? AND slot NOT IN (SELECT slot FROM world_saves WHERE player_id = ? ORDER BY updated_at DESC LIMIT ?)',
    )
      .bind(player.playerId, player.playerId, MAX_SAVES_PER_PLAYER)
      .run()
    return c.json({ ok: true, stored })
  })

  app.delete('/api/save/:slot', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    const slot = c.req.param('slot')
    if (!SLOT_RE.test(slot)) return c.json({ error: 'Invalid save slot.' }, 400)
    if (!c.env.DB) return c.json({ ok: true })
    await c.env.DB.prepare('DELETE FROM world_saves WHERE player_id = ? AND slot = ?')
      .bind(player.playerId, slot)
      .run()
    // Drop the world's summary too, so the profile merge does not bring it back.
    const row = await c.env.DB.prepare('SELECT data FROM player_profiles WHERE player_id = ?')
      .bind(player.playerId)
      .first<{ data: string }>()
    if (row) {
      let profile
      try {
        profile = normalizeProfile(JSON.parse(row.data))
      } catch {
        profile = null
      }
      if (profile && profile.worlds[slot]) {
        delete profile.worlds[slot]
        await c.env.DB.prepare('UPDATE player_profiles SET data = ?, updated_at = ? WHERE player_id = ?')
          .bind(JSON.stringify(profile), now(), player.playerId)
          .run()
      }
    }
    return c.json({ ok: true })
  })

  app.post('/api/feedback', async (c) => {
    const player = c.get('player')
    if (!player) return c.json({ error: 'Bearer token required.' }, 401)
    const body = (await c.req.json().catch(() => null)) as {
      context?: string
      vote?: string
      tags?: string[]
      note?: string
    } | null
    if (!body || (body.vote !== 'up' && body.vote !== 'down')) {
      return c.json({ error: 'Valid vote required.' }, 400)
    }
    if (c.env.DB) {
      await c.env.DB.prepare(
        'INSERT INTO feedback (id, player_id, context, vote, tags, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
        .bind(
          crypto.randomUUID(),
          player.playerId,
          String(body.context ?? 'general').slice(0, 64),
          body.vote,
          JSON.stringify(Array.isArray(body.tags) ? body.tags.slice(0, 6) : []),
          String(body.note ?? '').slice(0, 240),
          Date.now(),
        )
        .run()
    }
    return c.json({ ok: true })
  })

  app.post('/api/telemetry', async (c) => {
    const player = c.get('player')
    const body = (await c.req.json().catch(() => null)) as {
      sessionId?: string
      events?: Array<{ name: string; at?: number; data?: Record<string, unknown> }>
      botStats?: Array<{ handle: string; role: string; [k: string]: unknown }>
    } | null
    if (!body) return c.json({ error: 'Invalid telemetry payload.' }, 400)

    if (c.env.DB) {
      const stmts: D1PreparedStatement[] = []
      const now = Date.now()
      const sid = String(body.sessionId ?? 'anon').slice(0, 48)
      const pid = player?.playerId ?? 'anon'
      for (const ev of (body.events ?? []).slice(0, 40)) {
        stmts.push(
          c.env.DB.prepare(
            'INSERT INTO telemetry_events (id, session_id, player_id, name, data, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).bind(
            crypto.randomUUID(),
            sid,
            pid,
            String(ev.name ?? 'event').slice(0, 32),
            JSON.stringify(ev.data ?? {}).slice(0, 1024),
            ev.at ?? now,
          ),
        )
      }
      for (const bs of (body.botStats ?? []).slice(0, 12)) {
        stmts.push(
          c.env.DB.prepare(
            'INSERT INTO bot_stats (id, world_id, handle, role, metrics, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).bind(
            crypto.randomUUID(),
            'world-main',
            String(bs.handle ?? 'bot').slice(0, 24),
            String(bs.role ?? 'bot').slice(0, 24),
            JSON.stringify(bs).slice(0, 1024),
            now,
          ),
        )
      }
      if (stmts.length > 0) await c.env.DB.batch(stmts)
    }
    return c.json({ ok: true })
  })

  app.get('/api/admin/metrics', async (c) => {
    if (!(await metricsSecretMatches(c.req.header('x-admin-secret'), c.env.ADMIN_METRICS_SECRET))) {
      return c.json({ error: 'Unauthorized.' }, 401)
    }
    if (!c.env.DB) {
      return c.json({ plays24h: 0, uniquePlayers24h: 0, feedbackUp: 0, feedbackDown: 0, worlds: 0 })
    }
    const since = Date.now() - 86_400_000
    const [plays, fb, worlds] = await Promise.all([
      c.env.DB.prepare(
        'SELECT COUNT(*) as events, COUNT(DISTINCT player_id) as uniquePlayers FROM telemetry_events WHERE created_at >= ?',
      )
        .bind(since)
        .first<{ events: number; uniquePlayers: number }>(),
      c.env.DB.prepare(
        "SELECT SUM(CASE WHEN vote = 'up' THEN 1 ELSE 0 END) as upVotes, SUM(CASE WHEN vote = 'down' THEN 1 ELSE 0 END) as downVotes FROM feedback WHERE created_at >= ?",
      )
        .bind(since)
        .first<{ upVotes: number | null; downVotes: number | null }>(),
      c.env.DB.prepare('SELECT COUNT(*) as total FROM worlds').first<{ total: number }>(),
    ])
    return c.json({
      plays24h: plays?.events ?? 0,
      uniquePlayers24h: plays?.uniquePlayers ?? 0,
      feedbackUp: fb?.upVotes ?? 0,
      feedbackDown: fb?.downVotes ?? 0,
      worlds: worlds?.total ?? 0,
    })
  })

  app.notFound(async (c) => {
    if (c.req.path.startsWith('/api/')) {
      return withFramingHeaders(c.json({ error: 'Not found.' }, 404))
    }
    return withFramingHeaders(await c.env.ASSETS.fetch(c.req.raw))
  })

  return app
}

const app = createWorkerApp()

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx)
  },
}

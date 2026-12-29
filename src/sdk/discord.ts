// Discord Embedded App SDK bridge.
// Connects only when the game runs inside a Discord Activity (Discord adds a `frame_id` query param).
// Outside Discord every call returns null and the game keeps its normal Freebuff / guest identity.
import type { DiscordSDK } from '@discord/embedded-app-sdk'
import { discordClientId } from '../config'

export interface DiscordIdentity {
  /** Discord user id. */
  id: string
  /** Name shown in the game (Discord global name or username). */
  name: string
  /** Lowercase handle for chat and scores. */
  handle: string
  avatarUrl: string | null
  /** The voice/text channel the Activity was opened in. */
  channelId: string | null
  /** OAuth access token: the game server checks it with Discord before making a session. */
  accessToken: string
}

/** How long the Discord handshake may take before the game falls back to a guest. */
const CONNECT_TIMEOUT_MS = 12_000

/** True when the page is loaded inside Discord (the SDK adds `frame_id` to the URL). */
export function isInDiscordActivity(): boolean {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).has('frame_id')
}

/**
 * Reads the session token that /api/discord/callback returns in the URL fragment
 * (`#discord_session=...`) and removes it from the address bar. Returns null when absent.
 */
export function takeDiscordSessionToken(): string | null {
  if (typeof window === 'undefined' || !window.location.hash) return null
  const hash = new URLSearchParams(window.location.hash.slice(1))
  const token = hash.get('discord_session')
  if (!token) return null
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search)
  } catch {
    // History API blocked (rare): the token still gets adopted; most browsers allow this.
  }
  return /^fbs_[A-Za-z0-9_-]{20,128}$/.test(token) ? token : null
}

/** A room code derived from the Discord channel, so friends in one voice channel share a world. */
export function discordRoomCode(channelId: string | null | undefined): string | null {
  if (!channelId) return null
  const digits = channelId.replace(/\D/g, '')
  if (digits.length < 4) return null
  return digits.slice(-6).toUpperCase()
}

let connectPromise: Promise<DiscordIdentity | null> | null = null

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

async function connectDiscordInner(clientId: string): Promise<DiscordIdentity | null> {
  try {
    const { DiscordSDK: SDK } = await import('@discord/embedded-app-sdk')
    const sdk: DiscordSDK = new SDK(clientId)
    await sdk.ready()

    const { code } = await sdk.commands.authorize({
      client_id: clientId,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify'],
    })

    // The client secret must stay on the server, so the code is swapped there.
    const res = await fetch('/api/discord/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { access_token?: string }
    if (!body.access_token) return null
    const accessToken = body.access_token

    const auth = await sdk.commands.authenticate({ access_token: accessToken })
    const user = auth.user
    const rawName = (user.global_name || user.username || '').trim()
    const name = (rawName || `Goat_${user.id.slice(-4)}`).slice(0, 32)
    const handle =
      user.username
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 18) || `discord_${user.id.slice(-4)}`
    const avatarUrl = user.avatar
      ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`
      : null

    return {
      id: user.id,
      name,
      handle,
      avatarUrl,
      channelId: sdk.channelId ?? null,
      accessToken,
    }
  } catch {
    return null
  }
}

/**
 * Connects to Discord, signs the player in with the `identify` scope and returns who they are.
 * Resolves to null outside Discord, when VITE_DISCORD_CLIENT_ID is missing, on any failure,
 * or when Discord does not answer within 12 seconds.
 * Set the Client ID in `.env` (see `.env.example`).
 */
export function connectDiscord(): Promise<DiscordIdentity | null> {
  if (connectPromise) return connectPromise
  connectPromise = (async () => {
    if (!isInDiscordActivity()) return null
    const clientId = discordClientId()
    if (!clientId) return null
    return withTimeout(connectDiscordInner(clientId), CONNECT_TIMEOUT_MS)
  })()
  return connectPromise
}

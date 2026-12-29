// In-process realtime room hub for the self-hosted server. It gives the Worker the
// same ticket/publish calls it makes to Cloudflare Durable Objects, and handles the
// WebSocket upgrade itself. Rooms live in the memory of this one process.

import type { ServerWebSocket } from 'bun'

export const REALTIME_PATH = '/.well-known/freebuff/realtime'

const MAX_ROOM_CONNECTIONS = 32
const MAX_MESSAGE = 16_384
const MAX_TICKETS = 256
const TICKET_MS = 30_000
const SESSION_MS = 300_000

interface SocketMeta {
  room: string
  userId: string
  connectionId: string
  publish: boolean
  presence: boolean
  expiresAt: number
  data: unknown
  rate: { tokens: number; at: number }
}

interface Ticket {
  room: string
  userId: string
  origin: string
  canPublish: boolean
  canPresence: boolean
  expiresAt: number
  sessionExpiresAt: number
}

interface Bucket {
  tokens: number
  at: number
}

const encoder = new TextEncoder()

const validName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_:./-]{0,95}$/.test(value)

const validUser = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  encoder.encode(value).length <= 256 &&
  !/[\u0000-\u001f\u007f]/.test(value)

const validOrigin = (value: unknown): value is string => {
  try {
    const url = new URL(String(value))
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
  } catch {
    return false
  }
}

const json = (value: unknown, status = 200): Response =>
  Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })

const reject = (code: string, status = 400): Response => json({ error: code }, status)

const bucket = (capacity: number): Bucket => ({ tokens: capacity, at: Date.now() })

function spend(bucket: Bucket, amount: number, rate: number, capacity: number): boolean {
  const now = Date.now()
  bucket.tokens = Math.min(capacity, bucket.tokens + (Math.max(0, now - bucket.at) * rate) / 1000)
  bucket.at = now
  if (bucket.tokens < amount) return false
  bucket.tokens -= amount
  return true
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

function randomToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

export class RealtimeHub {
  private readonly tickets = new Map<string, Ticket>()
  private readonly rooms = new Map<string, Set<ServerWebSocket<SocketMeta>>>()
  private readonly deliveries = bucket(1024)
  private readonly bytes = bucket(2 * 1024 * 1024)
  private readonly ticketBucket = bucket(20)
  private timer: ReturnType<typeof setInterval> | null = null

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      const now = Date.now()
      for (const [hash, ticket] of this.tickets) {
        if (ticket.expiresAt <= now) this.tickets.delete(hash)
      }
      for (const set of this.rooms.values()) {
        for (const ws of set) {
          if (ws.data.expiresAt <= now) this.closeSocket(ws, 4001, 'Authorization expired')
        }
      }
    }, 5_000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Same shape as the Cloudflare namespace: env.REALTIME.get(env.REALTIME.idFromName('hub')).fetch(...) */
  namespace() {
    return {
      idFromName: () => 'hub',
      get: () => ({
        fetch: (request: Request) => this.handleInternal(request),
      }),
    }
  }

  private async handleInternal(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== 'POST' || (url.pathname !== '/ticket' && url.pathname !== '/publish')) {
      return reject('not_found', 404)
    }
    if (!spend(this.ticketBucket, 1, 10, 20)) return reject('rate_limited', 429)

    let body: Record<string, unknown> | null = null
    try {
      const value = (await request.json()) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        body = value as Record<string, unknown>
      }
    } catch {
      body = null
    }
    if (!body || !validName(body.room)) return reject('invalid_request')

    const now = Date.now()
    for (const [hash, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(hash)
    }

    if (url.pathname === '/publish') {
      if (!validName(body.event) || !Object.hasOwn(body, 'data')) return reject('invalid_event')
      const sent = this.fanout(body.room, {
        type: 'broadcast',
        event: body.event,
        data: body.data,
        userId: null,
        connectionId: null,
      })
      return sent ? json({ ok: true }) : reject('rate_limited', 429)
    }

    if (
      !validUser(body.userId) ||
      !validOrigin(body.origin) ||
      (body.publish !== undefined && typeof body.publish !== 'boolean') ||
      (body.presence !== undefined && typeof body.presence !== 'boolean')
    ) {
      return reject('invalid_authorization', 403)
    }
    if (this.tickets.size >= MAX_TICKETS) return reject('too_many_tickets', 429)

    const raw = randomToken()
    const hash = await sha256Hex(raw)
    const expiresAt = now + TICKET_MS
    const sessionExpiresAt = now + SESSION_MS
    this.tickets.set(hash, {
      room: body.room,
      userId: body.userId,
      origin: body.origin,
      canPublish: body.publish === true,
      canPresence: body.presence === true,
      expiresAt: Math.min(expiresAt, sessionExpiresAt),
      sessionExpiresAt,
    })

    const socketUrl = new URL(body.origin)
    socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    socketUrl.pathname = REALTIME_PATH
    socketUrl.search = ''
    socketUrl.searchParams.set('ticket', raw)
    return json({
      ticket: raw,
      expiresAt: Math.min(expiresAt, sessionExpiresAt),
      websocketUrl: socketUrl.href,
    })
  }

  private sockets(room: string): ServerWebSocket<SocketMeta>[] {
    const set = this.rooms.get(room)
    if (!set) return []
    return [...set].filter((ws) => ws.readyState === 1)
  }

  private fanout(room: string, value: unknown): boolean {
    const encoded = JSON.stringify(value)
    const sockets = this.sockets(room)
    const bytes = encoder.encode(encoded).length * sockets.length
    if (!spend(this.deliveries, sockets.length, 512, 1024)) return false
    if (!spend(this.bytes, bytes, 1024 * 1024, 2 * 1024 * 1024)) return false
    for (const ws of sockets) {
      try {
        ws.send(encoded)
      } catch {
        this.closeSocket(ws, 1011, 'Delivery failed')
      }
    }
    return true
  }

  private sendPresence(room: string): void {
    const sent = this.fanout(room, {
      type: 'presence',
      members: this.sockets(room).map((ws) => ({
        connectionId: ws.data.connectionId,
        userId: ws.data.userId,
        data: ws.data.data,
      })),
    })
    if (!sent) for (const ws of this.sockets(room)) this.closeSocket(ws, 1013, 'Presence resync required')
  }

  private closeSocket(ws: ServerWebSocket<SocketMeta>, code: number, reason: string): void {
    try {
      ws.close(code, reason)
    } catch {
      // Already closed.
    }
  }

  /** Accepts the WebSocket upgrade on the realtime path, or returns an error Response. */
  async upgrade(
    request: Request,
    server: { upgrade(req: Request, options: { data: SocketMeta }): boolean },
  ): Promise<Response | undefined> {
    const url = new URL(request.url)
    if (url.pathname !== REALTIME_PATH) return reject('not_found', 404)
    if (
      request.method !== 'GET' ||
      request.headers.get('upgrade')?.toLowerCase() !== 'websocket'
    ) {
      return reject('websocket_required', 426)
    }
    const raw = url.searchParams.get('ticket')
    if (!raw || !/^[a-f0-9]{64}$/.test(raw)) return reject('invalid_ticket', 401)

    const hash = await sha256Hex(raw)
    const saved = this.tickets.get(hash)
    if (!saved || saved.expiresAt <= Date.now()) return reject('invalid_ticket', 401)
    if (request.headers.get('origin') !== saved.origin) return reject('origin_denied', 403)
    if (this.sockets(saved.room).length >= MAX_ROOM_CONNECTIONS) {
      return reject('room_capacity', 429)
    }
    if (this.rooms.size >= 32 && !this.rooms.has(saved.room)) return reject('room_capacity', 429)

    this.tickets.delete(hash)
    const meta: SocketMeta = {
      room: saved.room,
      userId: saved.userId,
      connectionId: crypto.randomUUID(),
      publish: saved.canPublish,
      presence: saved.canPresence,
      expiresAt: saved.sessionExpiresAt,
      data: null,
      rate: bucket(40),
    }
    const ok = server.upgrade(request, { data: meta })
    if (!ok) return reject('upgrade_failed', 500)
    return undefined
  }

  readonly websocket = {
    maxPayloadLength: MAX_MESSAGE,
    idleTimeout: 120,
    open: (ws: ServerWebSocket<SocketMeta>) => {
      const meta = ws.data
      let set = this.rooms.get(meta.room)
      if (!set) {
        set = new Set()
        this.rooms.set(meta.room, set)
      }
      set.add(ws)
      ws.send(
        JSON.stringify({
          type: 'ready',
          room: meta.room,
          userId: meta.userId,
          connectionId: meta.connectionId,
          expiresAt: meta.expiresAt,
          expiresInMs: Math.max(0, meta.expiresAt - Date.now()),
        }),
      )
      this.sendPresence(meta.room)
    },
    message: (ws: ServerWebSocket<SocketMeta>, message: string | Buffer) => {
      const meta = ws.data
      if (meta.expiresAt <= Date.now()) {
        this.closeSocket(ws, 4001, 'Authorization expired')
        return
      }
      if (typeof message !== 'string' || encoder.encode(message).length > MAX_MESSAGE) {
        this.closeSocket(ws, 1009, 'Message too large')
        return
      }
      if (!spend(meta.rate, 1, 20, 40)) {
        this.closeSocket(ws, 1008, 'Rate limited')
        return
      }
      let value: Record<string, unknown>
      try {
        const parsed = JSON.parse(message) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
        value = parsed as Record<string, unknown>
      } catch {
        this.closeSocket(ws, 1008, 'Invalid message')
        return
      }
      if (ws.readyState !== 1) return

      if (
        value.type === 'broadcast' &&
        meta.publish &&
        validName(value.event) &&
        Object.hasOwn(value, 'data')
      ) {
        if (
          !this.fanout(meta.room, {
            type: 'broadcast',
            event: value.event,
            data: value.data,
            userId: meta.userId,
            connectionId: meta.connectionId,
          })
        ) {
          this.closeSocket(ws, 1013, 'Room rate limited')
        }
      } else if (
        value.type === 'presence' &&
        meta.presence &&
        Object.hasOwn(value, 'data') &&
        encoder.encode(JSON.stringify(value.data)).length <= 1024
      ) {
        meta.data = value.data
        this.fanout(meta.room, {
          type: 'presence_update',
          member: { connectionId: meta.connectionId, userId: meta.userId, data: meta.data },
        })
      } else {
        this.closeSocket(ws, 1008, 'Message not permitted')
      }
    },
    close: (ws: ServerWebSocket<SocketMeta>) => {
      const meta = ws.data
      const set = this.rooms.get(meta.room)
      if (!set) return
      set.delete(ws)
      if (set.size === 0) {
        this.rooms.delete(meta.room)
        return
      }
      this.sendPresence(meta.room)
    },
  }
}

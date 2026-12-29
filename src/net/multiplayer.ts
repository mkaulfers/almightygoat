import {
  connectRealtime,
  type RealtimeClientHandle,
  type RealtimeInboundMessage,
} from '../../freebuff-realtime/browser.js'
import type { GameEngine } from '../game/engine'
import type { ChatMessage, TileDiff } from '../game/types'
import type { FreebuffGameSDK } from '../sdk/freebuff-game-sdk'
import {
  decodeCompactActor,
  electHost,
  encodeBoundedFrame,
  parsePresenceData,
  SYNC_INTERVAL_MS,
  type CompactActorWire,
  type PresenceMemberInfo,
} from './protocol'

export type ConnectionStatus =
  | 'offline'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'unauthorized'

export class MultiplayerClient {
  private handle: RealtimeClientHandle | null = null
  private syncTimer: ReturnType<typeof setInterval> | null = null
  private keyframeTimer: ReturnType<typeof setInterval> | null = null
  private pendingDiffs: TileDiff[] = []
  private commitTimer: ReturnType<typeof setTimeout> | null = null
  private selfConnId: string | null = null
  private joinedAt = Date.now()
  private isHost = false
  private members: PresenceMemberInfo[] = []
  status: ConnectionStatus = 'offline'
  onStatusChange?: (status: ConnectionStatus, isHost: boolean) => void

  constructor(
    private engine: GameEngine,
    private sdk: FreebuffGameSDK,
    readonly room: string,
  ) {}

  async start(): Promise<void> {
    // 1. Hydrate existing chunk diffs from D1 so persistent buildings & ladders load immediately!
    await this.fetchWorldSnapshot()

    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return

    // 2. Connect to Freebuff Sites Realtime using Bearer token auth (safe in cross-origin iframes!)
    this.handle = connectRealtime({
      ticketUrl: '/api/realtime/ticket',
      room: this.room,
      getHeaders: () => this.sdk.getAuthHeaders(),
      onStatus: (st) => {
        this.status = st === 'closed' ? 'offline' : st
        this.onStatusChange?.(this.status, this.isHost)
      },
      onMessage: (msg) => this.onRealtimeMessage(msg),
    })

    // 3. Broadcast compact actor state at 10 Hz (strictly <= 12 KiB, never empty keepalives!)
    this.syncTimer = setInterval(() => {
      if (this.status !== 'connected' || !this.handle) return
      const p = this.engine.player
      const wire: CompactActorWire = {
        id: p.id,
        h: p.handle,
        n: p.displayName,
        p: p.plane,
        x: Math.round(p.x),
        y: Math.round(p.y),
        d: p.dir,
        hp: p.hp,
        mhp: p.maxHp,
        sc: p.score,
        ar: p.armor,
        tc: p.tunicColor,
        hc: p.hairColor,
        sw: p.swingTimer > 0,
        bt: p.inBoat,
      }
      if (encodeBoundedFrame('actor', wire)) {
        this.handle.broadcast('actor', wire)
      }
      // Prune stale remote peers
      const now = Date.now()
      for (const [id, peer] of this.engine.remotePeers) {
        if (now - peer.updatedAt > 12_000) {
          this.engine.remotePeers.delete(id)
        }
      }
    }, SYNC_INTERVAL_MS)

    // 4. Elected Host sends lightweight world keyframes every 2.5s for boss/daytime sync & seamless host migration
    this.keyframeTimer = setInterval(() => {
      if (this.status !== 'connected' || !this.isHost || !this.handle) return
      const kf = {
        rev: this.engine.world.revision,
        day: Number(this.engine.dayTime01.toFixed(4)),
        bosses: this.engine.bosses.map((b) => ({
          id: b.id,
          hp: b.hp,
          x: Math.round(b.x),
          y: Math.round(b.y),
          def: b.defeated,
        })),
      }
      if (encodeBoundedFrame('keyframe', kf)) {
        this.handle.broadcast('keyframe', kf)
      }
    }, 2500)
  }

  private onRealtimeMessage(msg: RealtimeInboundMessage): void {
    if (msg.type === 'ready') {
      // Seamless 5-minute ticket renewal: preserve match/world state and re-announce presence!
      this.selfConnId = msg.connectionId
      this.announcePresence()
      void this.fetchWorldSnapshot()
      return
    }
    if (msg.type === 'presence') {
      this.members = msg.members.map((m) => ({
        connectionId: m.connectionId,
        userId: m.userId,
        data: parsePresenceData(m.data),
      }))
      const hostConn = electHost(this.members)
      const nextIsHost = hostConn !== null && hostConn === this.selfConnId
      if (nextIsHost !== this.isHost) {
        this.isHost = nextIsHost
        this.onStatusChange?.(this.status, this.isHost)
      }
      return
    }
    if (msg.type === 'broadcast') {
      if (msg.connectionId && msg.connectionId === this.selfConnId) return
      if (msg.event === 'actor' && msg.data && typeof msg.data === 'object') {
        const peer = decodeCompactActor(msg.data as CompactActorWire)
        if (peer.id !== this.engine.player.id) {
          this.engine.remotePeers.set(peer.id, peer)
        }
      } else if (msg.event === 'tile_diff' && msg.data && typeof msg.data === 'object') {
        const payload = msg.data as { diffs?: TileDiff[] }
        if (Array.isArray(payload.diffs)) {
          this.engine.world.applyDiffs(payload.diffs)
        }
      } else if (msg.event === 'chat' && msg.data && typeof msg.data === 'object') {
        const c = msg.data as ChatMessage
        if (typeof c.text === 'string' && typeof c.sender === 'string') {
          this.engine.pushChat(
            {
              id: c.id || `rm_${Date.now()}`,
              sender: c.sender.slice(0, 24),
              senderId: c.senderId || 'peer',
              text: c.text.slice(0, 140),
              plane: c.plane,
              at: c.at || Date.now(),
              isBot: false,
            },
            false,
          )
        }
      } else if (msg.event === 'keyframe' && !this.isHost && msg.data && typeof msg.data === 'object') {
        const kf = msg.data as {
          day?: number
          bosses?: Array<{ id: string; hp: number; x: number; y: number; def: boolean }>
        }
        if (typeof kf.day === 'number') this.engine.dayTime01 = kf.day
        if (Array.isArray(kf.bosses)) {
          for (const bWire of kf.bosses) {
            const b = this.engine.bosses.find((x) => x.id === bWire.id)
            if (b) {
              b.hp = bWire.hp
              b.defeated = bWire.def
              b.x = bWire.x
              b.y = bWire.y
            }
          }
        }
      }
    }
  }

  private announcePresence(): void {
    if (!this.handle) return
    const p = this.engine.player
    this.handle.presence({
      id: p.id,
      handle: p.handle,
      displayName: p.displayName,
      joinedAt: this.joinedAt,
      plane: p.plane,
      score: p.score,
    })
  }

  queueTileDiff(diff: TileDiff): void {
    this.pendingDiffs.push(diff)
    if (!this.commitTimer) {
      this.commitTimer = setTimeout(() => {
        this.commitTimer = null
        void this.flushTileDiffs()
      }, 140)
    }
  }

  private async flushTileDiffs(): Promise<void> {
    if (this.pendingDiffs.length === 0) return
    const batch = this.pendingDiffs.splice(0, 32)
    try {
      await fetch(`/api/world/${encodeURIComponent(this.room)}/edit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.sdk.getAuthHeaders(),
        },
        body: JSON.stringify({
          diffs: batch,
          baseRevision: this.engine.world.revision,
        }),
      })
    } catch {
      // Fallback: broadcast over realtime directly if D1 offline
      if (this.status === 'connected' && this.handle) {
        this.handle.broadcast('tile_diff', { diffs: batch })
      }
    }
  }

  broadcastChat(msg: ChatMessage): void {
    if (this.status !== 'connected' || !this.handle) return
    if (encodeBoundedFrame('chat', msg)) {
      this.handle.broadcast('chat', msg)
    }
  }

  async fetchWorldSnapshot(): Promise<void> {
    if (typeof fetch === 'undefined') return
    try {
      const res = await fetch(`/api/world/${encodeURIComponent(this.room)}`, {
        headers: this.sdk.getAuthHeaders(),
      })
      if (!res.ok) return
      const data = (await res.json()) as { diffs?: TileDiff[]; revision?: number }
      if (Array.isArray(data.diffs) && data.diffs.length > 0) {
        this.engine.world.applyDiffs(data.diffs)
      }
    } catch {
      // Local/offline mode runs deterministically without blocking
    }
  }

  stop(): void {
    if (this.syncTimer) clearInterval(this.syncTimer)
    if (this.keyframeTimer) clearInterval(this.keyframeTimer)
    if (this.commitTimer) clearTimeout(this.commitTimer)
    this.handle?.close()
    this.handle = null
    this.status = 'offline'
  }
}

export interface RealtimePresenceMember {
  connectionId: string
  userId: string
  data: unknown
}

export type RealtimeInboundMessage =
  | {
      type: 'ready'
      room: string
      userId: string
      connectionId: string
      expiresAt: number
      expiresInMs: number
    }
  | { type: 'presence'; members: RealtimePresenceMember[] }
  | {
      type: 'broadcast'
      event: string
      data: unknown
      userId: string | null
      connectionId: string | null
    }

export interface RealtimeClientHandle {
  broadcast(event: string, data: unknown): boolean
  presence(data: unknown): boolean
  close(): void
}

export function connectRealtime(options: {
  ticketUrl?: string
  room: string
  getHeaders?: () => Record<string, string>
  onMessage?: (message: RealtimeInboundMessage) => void
  onStatus?: (
    status:
      | 'connecting'
      | 'connected'
      | 'disconnected'
      | 'unauthorized'
      | 'closed',
  ) => void
  websocketUrl?: (url: string) => string
}): RealtimeClientHandle

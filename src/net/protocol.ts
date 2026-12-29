import type {
  ArmorTier,
  Direction,
  PlaneId,
  RemotePeerSnapshot,
  TileDiff,
} from '../game/types'

export const MAX_FRAME_BYTES = 12_000
export const SYNC_INTERVAL_MS = 100 // 10 Hz — safely under Realtime's 20 fps cap!

export interface PresencePayload {
  id: string
  handle: string
  displayName: string
  joinedAt: number
  plane: PlaneId
  score: number
}

export interface PresenceMemberInfo {
  connectionId: string
  userId: string
  data: PresencePayload | null
}

export interface CompactActorWire {
  id: string
  h: string // handle
  n: string // displayName
  p: PlaneId
  x: number
  y: number
  d: Direction
  hp: number
  mhp: number
  sc: number
  ar: ArmorTier | null
  tc: string
  hc: string
  sw: boolean
  bt: boolean
}

export interface WorldKeyframeWire {
  rev: number
  day: number
  bosses: Array<{ id: string; hp: number; x: number; y: number; def: boolean }>
}

export type RealtimeEventPayload =
  | { kind: 'actor'; actor: CompactActorWire }
  | { kind: 'tile_diff'; diffs: TileDiff[]; rev: number }
  | { kind: 'chat'; id: string; sender: string; text: string; plane: PlaneId; at: number }
  | { kind: 'keyframe'; kf: WorldKeyframeWire }

export function electHost(members: PresenceMemberInfo[]): string | null {
  const valid = members
    .filter((m) => m.data && typeof m.data.joinedAt === 'number')
    .sort((a, b) => {
      const diff = (a.data?.joinedAt ?? Infinity) - (b.data?.joinedAt ?? Infinity)
      if (diff !== 0) return diff
      return a.connectionId.localeCompare(b.connectionId)
    })
  return valid[0]?.connectionId ?? null
}

export function encodeBoundedFrame(event: string, data: unknown): string | null {
  const payload = JSON.stringify({ type: 'broadcast', event, data })
  const bytes = new TextEncoder().encode(payload).length
  if (bytes > MAX_FRAME_BYTES) return null
  return payload
}

export function chunkDiffsIntoFrames(diffs: TileDiff[], rev: number): TileDiff[][] {
  const batches: TileDiff[][] = []
  let current: TileDiff[] = []
  for (const diff of diffs) {
    const candidate = [...current, diff]
    if (encodeBoundedFrame('tile_diff', { kind: 'tile_diff', diffs: candidate, rev })) {
      current = candidate
    } else {
      if (current.length > 0) batches.push(current)
      current = [diff]
    }
  }
  if (current.length > 0) batches.push(current)
  return batches
}

export function decodeCompactActor(wire: CompactActorWire): RemotePeerSnapshot {
  return {
    id: wire.id,
    handle: wire.h,
    displayName: wire.n,
    plane: wire.p,
    x: wire.x,
    y: wire.y,
    dir: wire.d,
    hp: wire.hp,
    maxHp: wire.mhp,
    score: wire.sc,
    armor: wire.ar,
    tunicColor: wire.tc,
    hairColor: wire.hc,
    swinging: wire.sw,
    inBoat: wire.bt,
    updatedAt: Date.now(),
  }
}

export function parsePresenceData(raw: unknown): PresencePayload | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  if (
    typeof d.id !== 'string' ||
    typeof d.handle !== 'string' ||
    typeof d.joinedAt !== 'number'
  ) {
    return null
  }
  return {
    id: d.id.slice(0, 40),
    handle: d.handle.slice(0, 20),
    displayName: typeof d.displayName === 'string' ? d.displayName.slice(0, 24) : d.handle.slice(0, 20),
    joinedAt: d.joinedAt,
    plane: (typeof d.plane === 'number' ? d.plane : 0) as PlaneId,
    score: typeof d.score === 'number' ? d.score : 0,
  }
}

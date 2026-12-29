import { audio } from '../assets/audio'
import { createInitialBosses, getBossDrops, updateBossAI } from './bosses'
import {
  createBots,
  stepBotAI,
  TRADER_OFFERS,
  type BotBrain,
} from './bots'
import { getItemDef } from './items'
import { createInitialQuests } from './quests'
import {
  addItemToInventory,
  canCraft,
  countItem,
  craftRecipe,
  RECIPES,
  removeItemFromInventory,
} from './recipes'
import {
  PLANE_META,
  TileId,
  WORLD_SIZE,
  type ActorState,
  type BossEntity,
  type BotKPIs,
  type ChatMessage,
  type Direction,
  type DroppedItem,
  type FurnitureEntity,
  type GameMode,
  type HumanTelemetryProfile,
  type MobEntity,
  type MobKind,
  type Particle,
  type PlaneId,
  type ProjectileEntity,
  type QuestChapter,
  type RemotePeerSnapshot,
  type SlashArc,
  type StationType,
  type TileDiff,
} from './types'
import {
  getTileMineInfo,
  isSolidTile,
  isWaterTile,
  MultiPlaneWorld,
} from './world'
import { createRng } from './worldgen'

export interface InputState {
  up: boolean
  down: boolean
  left: boolean
  right: boolean
  sprint: boolean
  action: boolean
  interact: boolean
  targetTile?: { tx: number; ty: number } | null
}

export interface EngineCallbacks {
  onTileDiff?: (diff: TileDiff) => void
  onChatSent?: (msg: ChatMessage) => void
  onQuestCompleted?: (chapter: QuestChapter) => void
  onBossDefeated?: (boss: BossEntity) => void
  onScoreRushFinished?: (score: number) => void
  onOpenStation?: (station: StationType, furniture?: FurnitureEntity) => void
  onOpenChest?: (chest: FurnitureEntity) => void
  onOpenTrader?: () => void
  onToast?: (text: string) => void
}

const SCORE_RUSH_DURATION_SEC = 600

export class GameEngine {
  readonly world: MultiPlaneWorld
  readonly mode: GameMode
  readonly worldId: string
  readonly includeBots: boolean
  private rng: () => number
  private seq = 1

  player: ActorState
  bots: ActorState[] = []
  botBrains = new Map<string, BotBrain>()
  remotePeers = new Map<string, RemotePeerSnapshot>()
  mobs: MobEntity[] = []
  bosses: BossEntity[] = []
  projectiles: ProjectileEntity[] = []
  drops: DroppedItem[] = []
  particles: Particle[] = []
  slashes: SlashArc[] = []
  chat: ChatMessage[] = []
  quests: QuestChapter[] = createInitialQuests()
  telemetry: HumanTelemetryProfile

  timeSec = 0
  /** 0.0..1.0 repeating over 180s; starts at bright sunlit morning 0.16! */
  dayTime01 = 0.16
  /** Whole days this world has run (a day is one 180 s cycle); saved with the world. */
  day = 0
  /** Seconds played in this world before this session (restored from a save). */
  playSecBase = 0
  scoreRushRemainingSec = SCORE_RUSH_DURATION_SEC
  scoreRushDone = false
  screenShake = 0
  hitStopTimer = 0
  cropGrowTimer = 0
  mobSpawnTimer = 0
  frostTitanRespawnTimer = 0
  callbacks: EngineCallbacks

  constructor(options: {
    seed?: string | number
    worldId?: string
    mode?: GameMode
    playerId?: string
    handle?: string
    displayName?: string
    includeBots?: boolean
    callbacks?: EngineCallbacks
  } = {}) {
    this.worldId = options.worldId ?? 'world-main'
    this.mode = options.mode ?? 'survival'
    const isTutorial = this.mode === 'tutorial'
    this.includeBots = isTutorial ? false : (options.includeBots ?? false)
    this.world = new MultiPlaneWorld(options.seed ?? this.worldId, isTutorial)
    this.rng = createRng(this.world.seed ^ 0x9e3779b9)
    this.callbacks = options.callbacks ?? {}

    const sx = this.world.generated.landmarks.spawnX
    const sy = this.world.generated.landmarks.spawnY
    const starterInventory = isTutorial
      ? [
          { id: 'wood_axe', count: 1, durability: 60, maxDurability: 60 },
          { id: 'wood_pickaxe', count: 1, durability: 60, maxDurability: 60 },
          { id: 'apple', count: 3 },
        ]
      : [
          { id: 'wood_sword', count: 1, durability: 45, maxDurability: 45 },
          { id: 'wood_pickaxe', count: 1, durability: 45, maxDurability: 45 },
          { id: 'wood_axe', count: 1, durability: 45, maxDurability: 45 },
          { id: 'apple', count: 4 },
          { id: 'lantern', count: 1 },
          { id: 'wood_bow', count: 1, durability: 45, maxDurability: 45 },
          { id: 'arrow', count: 16 },
          { id: 'power_glove', count: 1 },
        ]
    this.player = {
      id: options.playerId ?? 'local_hero',
      handle: options.handle ?? 'sky_crafter',
      displayName: options.displayName ?? 'Sky Crafter',
      isBot: false,
      isLocal: true,
      plane: 0,
      x: sx,
      y: sy,
      prevX: sx,
      prevY: sy,
      prevPlane: 0,
      vx: 0,
      vy: 0,
      dir: 'down',
      hp: 20,
      maxHp: 20,
      stamina: 10,
      maxStamina: 10,
      staminaRegenDelay: 0,
      hunger: 10,
      maxHunger: 10,
      hungerTick: 0,
      score: 0,
      armor: null,
      tunicColor: '#4e6e3a',
      hairColor: '#3d2415',
      inBoat: false,
      swimming: false,
      carryingFurniture: null,
      inventory: starterInventory,
      hotbarIndex: 0,
      spawnPlane: 0,
      spawnX: sx,
      spawnY: sy,
      hurtTimer: 0,
      swingTimer: 0,
      attackCooldown: 0,
      animTimer: 0,
      walkFrame: 0,
      buffs: { speedUntil: 0, lightUntil: 0, lavaResistUntil: 0, strengthUntil: 0 },
      alive: true,
      respawnTimer: 0,
    }

    if (this.mode === 'creative') {
      addItemToInventory(this.player.inventory, 'starsteel_pickaxe', 1)
      addItemToInventory(this.player.inventory, 'starsteel_sword', 1)
      addItemToInventory(this.player.inventory, 'wood_floor_item', 20)
      addItemToInventory(this.player.inventory, 'wood_wall_item', 20)
      addItemToInventory(this.player.inventory, 'ladder_item', 4)
      addItemToInventory(this.player.inventory, 'railing_item', 20)
      addItemToInventory(this.player.inventory, 'boat_item', 2)
    }

    if (this.includeBots) {
      const { actors, brains } = createBots(this.world)
      this.bots = actors
      this.botBrains = brains
    }

    this.bosses = isTutorial ? [] : createInitialBosses(this.world)
    this.seedInitialMobs()

    this.telemetry = {
      startedAt: Date.now(),
      timeToWorkbenchSec: null,
      deepestPlaneReached: 0,
      highestPlaneReached: 0,
      laddersBuilt: 0,
      tilesMined: 0,
      tilesPlaced: 0,
      distanceMoved: 0,
      openedCraft: false,
      itemsCrafted: 0,
      swings: 0,
      hitsLanded: 0,
      bossesSlain: [],
      causeOfDeath: null,
      chaptersCompleted: 0,
    }

    this.pushChat({
      id: `sys_${this.seq++}`,
      sender: 'Realm',
      senderId: 'system',
      text: 'Welcome to Adventures of the Almighty! Chop trees, climb ladders to Roof +1, or dive into Cave -1!',
      at: Date.now(),
      system: true,
    })
  }

  /** Seconds played in this world, across sessions. */
  get playSec(): number {
    return this.playSecBase + this.timeSec
  }

  get allActors(): ActorState[] {
    return [this.player, ...this.bots]
  }

  setIdentity(id: string, handle: string, displayName: string): void {
    this.player.id = id
    this.player.handle = handle
    this.player.displayName = displayName
  }

  private seedInitialMobs(): void {
    const cx = Math.floor(this.world.generated.landmarks.spawnX / 16)
    const cy = Math.floor(this.world.generated.landmarks.spawnY / 16)

    // Peaceful Tutorial Island: only friendly meadow animals, zero hostile ambushes!
    if (this.mode === 'tutorial') {
      this.spawnMobEntity('sheep', 0, (cx - 4) * 16 + 8, (cy + 3) * 16 + 8, false)
      this.spawnMobEntity('pig', 0, (cx + 4) * 16 + 8, (cy + 3) * 16 + 8, false)
      return
    }

    // Friendly surface animals & iconic early hostiles (Zombie + Slime right near edges!)
    const spawns: Array<{ kind: MobKind; plane: PlaneId; tx: number; ty: number; hostile: boolean }> = [
      { kind: 'sheep', plane: 0, tx: cx - 3, ty: cy + 7, hostile: false },
      { kind: 'cow', plane: 0, tx: cx + 6, ty: cy + 7, hostile: false },
      { kind: 'pig', plane: 0, tx: cx - 9, ty: cy + 6, hostile: false },
      { kind: 'slime', plane: 0, tx: cx + 9, ty: cy - 6, hostile: true },
      { kind: 'zombie', plane: 0, tx: cx - 9, ty: cy - 8, hostile: true },
      { kind: 'zombie', plane: 0, tx: cx + 12, ty: cy + 9, hostile: true },
      // Cave -1
      { kind: 'slime', plane: -1, tx: cx + 3, ty: cy + 2, hostile: true },
      { kind: 'zombie', plane: -1, tx: cx - 1, ty: cy + 5, hostile: true },
      // Cave -2
      { kind: 'skeleton', plane: -2, tx: cx + 2, ty: cy + 6, hostile: true },
      { kind: 'snake', plane: -2, tx: cx - 2, ty: cy + 4, hostile: true },
      // Depths -3
      { kind: 'creeper', plane: -3, tx: cx + 5, ty: cy + 8, hostile: true },
      { kind: 'knight', plane: -3, tx: cx + 1, ty: cy + 10, hostile: true },
      // Dungeon -4
      { kind: 'knight', plane: -4, tx: cx - 6, ty: cy + 2, hostile: true },
      { kind: 'skeleton', plane: -4, tx: cx + 6, ty: cy + 2, hostile: true },
      // Sky +2
      { kind: 'slime', plane: 2, tx: cx - 5, ty: cy - 5, hostile: true },
    ]
    for (const s of spawns) {
      this.spawnMobEntity(s.kind, s.plane, s.tx * 16 + 8, s.ty * 16 + 8, s.hostile)
    }
  }

  private spawnMobEntity(
    kind: MobKind,
    plane: PlaneId,
    x: number,
    y: number,
    hostile: boolean,
  ): MobEntity {
    const level = Math.max(1, Math.abs(plane) + 1)
    const baseHp: Record<MobKind, number> = {
      sheep: 8,
      cow: 10,
      pig: 8,
      slime: 10,
      zombie: 14,
      skeleton: 14,
      creeper: 16,
      snake: 16,
      knight: 24,
    }
    const maxHp = baseHp[kind] + (hostile ? level * 3 : 0)
    const mob: MobEntity = {
      id: `mob_${this.seq++}`,
      kind,
      plane,
      x,
      y,
      vx: 0,
      vy: 0,
      dir: 'down',
      hp: maxHp,
      maxHp,
      level,
      hostile,
      hurtTimer: 0,
      attackCooldown: 0.8,
      aiTimer: 0.4 + this.rng() * 1.2,
      moveDirX: 0,
      moveDirY: 0,
      animFrame: 0,
    }
    this.mobs.push(mob)
    return mob
  }

  getEquippedItem(actor: ActorState) {
    return actor.inventory[actor.hotbarIndex] ?? null
  }

  facingTile(actor: ActorState): { tx: number; ty: number } {
    const tx = Math.floor(actor.x / 16)
    const ty = Math.floor(actor.y / 16)
    if (actor.dir === 'up') return { tx, ty: ty - 1 }
    if (actor.dir === 'down') return { tx, ty: ty + 1 }
    if (actor.dir === 'left') return { tx: tx - 1, ty }
    return { tx: tx + 1, ty }
  }

  /** Resolves player target tile: hovered tile when within 2.6-tile reach, else facing tile. */
  getPlayerTargetTile(hoverTile?: { tx: number; ty: number } | null): { tx: number; ty: number } {
    if (hoverTile && this.world.inBounds(hoverTile.tx, hoverTile.ty)) {
      const dist = Math.hypot(
        hoverTile.tx * 16 + 8 - this.player.x,
        hoverTile.ty * 16 + 8 - this.player.y,
      )
      if (dist <= 46) return hoverTile
    }
    return this.facingTile(this.player)
  }

  /** Evaluates whether the player's currently equipped item can be placed at (tx, ty) for ghost preview. */
  getPlacementPreviewAt(tx: number, ty: number): {
    placeable: boolean
    valid: boolean
    kind: 'tile' | 'furniture' | 'boat' | 'wheat' | null
    tileId?: TileId
    furnitureType?: FurnitureEntity['type']
    reason?: string
  } {
    if (!this.world.inBounds(tx, ty)) {
      return { placeable: false, valid: false, kind: null }
    }
    const actor = this.player
    if (actor.carryingFurniture) {
      const tile = this.world.getTile(actor.plane, tx, ty)
      const valid =
        !isSolidTile(tile, false, false) &&
        tile !== TileId.STAIRS_DOWN &&
        tile !== TileId.STAIRS_UP &&
        tile !== TileId.LADDER_DOWN &&
        tile !== TileId.LADDER_UP &&
        !this.world.getFurnitureAt(actor.plane, tx, ty)
      return {
        placeable: true,
        valid,
        kind: 'furniture',
        furnitureType: actor.carryingFurniture.type,
        reason: valid ? undefined : 'Clear ground required',
      }
    }
    const eq = this.getEquippedItem(actor)
    const def = eq ? getItemDef(eq.id) : null
    if (!def) return { placeable: false, valid: false, kind: null }

    if (def.placesTile !== undefined) {
      const valid = this.world.canPlaceTileAt(actor.plane, tx, ty, def.placesTile)
      let reason: string | undefined
      if (!valid) {
        const cur = this.world.getTile(actor.plane, tx, ty)
        if (actor.plane >= 1 && cur === TileId.VOID) {
          reason = 'Connect to an adjacent floor'
        } else if (def.placesTile === TileId.BRIDGE) {
          reason = 'Place bridges over water'
        } else {
          reason = 'Clear tree or rock first'
        }
      }
      return { placeable: true, valid, kind: 'tile', tileId: def.placesTile, reason }
    }
    if (def.placesFurniture) {
      const tile = this.world.getTile(actor.plane, tx, ty)
      const valid = !isSolidTile(tile, false, false) && !this.world.getFurnitureAt(actor.plane, tx, ty)
      return {
        placeable: true,
        valid,
        kind: 'furniture',
        furnitureType: def.placesFurniture,
        reason: valid ? undefined : 'Tile is blocked',
      }
    }
    if (def.id === 'boat_item') {
      const valid = isWaterTile(this.world.getTile(actor.plane, tx, ty))
      return { placeable: true, valid, kind: 'boat', reason: valid ? undefined : 'Aim at water' }
    }
    if (def.id === 'wheat') {
      const valid = this.world.getTile(actor.plane, tx, ty) === TileId.FARMLAND
      return { placeable: true, valid, kind: 'wheat', tileId: TileId.WHEAT_1, reason: valid ? undefined : 'Till grass with Hoe first' }
    }
    return { placeable: false, valid: false, kind: null }
  }

  /** Finds a nearby interactable station/ladder/stairs/door/trader for crisp in-world [E] prompt. */
  getNearbyInteractHint(
    hoverTile?: { tx: number; ty: number } | null,
  ): { tx: number; ty: number; label: string } | null {
    const p = this.player
    if (!p.alive) return null

    // Check Wandering Trader nearby
    const trader = this.bots.find(
      (b) => b.alive && b.botRole === 'trader' && b.plane === p.plane && Math.hypot(b.x - p.x, b.y - p.y) < 38,
    )
    if (trader) {
      return { tx: Math.floor(trader.x / 16), ty: Math.floor(trader.y / 16), label: '[E] Trade' }
    }

    const candidates: Array<{ tx: number; ty: number }> = []
    if (hoverTile) {
      const dist = Math.hypot(hoverTile.tx * 16 + 8 - p.x, hoverTile.ty * 16 + 8 - p.y)
      if (dist <= 46) candidates.push(hoverTile)
    }
    const own = { tx: Math.floor(p.x / 16), ty: Math.floor(p.y / 16) }
    const face = this.facingTile(p)
    candidates.push(own, face)

    for (const c of candidates) {
      if (!this.world.inBounds(c.tx, c.ty)) continue
      if (!this.hasClearLineToTile(p, c.tx, c.ty)) continue
      const tile = this.world.getTile(p.plane, c.tx, c.ty)
      const isAdj = Math.abs(c.tx - own.tx) + Math.abs(c.ty - own.ty) <= 1
      if (isAdj && tile === TileId.LADDER_UP) return { tx: c.tx, ty: c.ty, label: '[E] Climb up' }
      if (isAdj && tile === TileId.LADDER_DOWN) return { tx: c.tx, ty: c.ty, label: '[E] Climb down' }
      if (isAdj && tile === TileId.STAIRS_UP) {
        return {
          tx: c.tx,
          ty: c.ty,
          label: p.plane === -1 ? '[E] Surface 0' : p.plane < 0 ? `[E] Cave ${p.plane + 1}` : '[E] Sky +2',
        }
      }
      if (isAdj && tile === TileId.STAIRS_DOWN) {
        return {
          tx: c.tx,
          ty: c.ty,
          label: p.plane === 2 ? '[E] Surface 0' : p.plane === 0 ? '[E] Cave -1' : '[E] Descend',
        }
      }
      if (tile === TileId.DOOR_CLOSED) return { tx: c.tx, ty: c.ty, label: '[E] Open door' }
      if (tile === TileId.DOOR_OPEN) return { tx: c.tx, ty: c.ty, label: '[E] Close door' }
      const furn = this.world.getFurnitureAt(p.plane, c.tx, c.ty)
      if (furn) {
        const names: Record<string, string> = {
          workbench: '[E] Workbench',
          furnace: '[E] Furnace',
          oven: '[E] Oven',
          anvil: '[E] Anvil',
          enchanter: '[E] Enchanter',
          loom: '[E] Loom',
          chest: '[E] Chest',
          bed: '[E] Sleep / Spawn',
        }
        if (names[furn.type]) return { tx: c.tx, ty: c.ty, label: names[furn.type] }
      }
    }
    return null
  }

  /** Checks line-of-sight between actor and target tile so you can never reach/interact THROUGH solid walls! */
  hasClearLineToTile(actor: ActorState, tx: number, ty: number): boolean {
    const ax = Math.floor(actor.x / 16)
    const ay = Math.floor(actor.y / 16)
    const steps = Math.max(Math.abs(tx - ax), Math.abs(ty - ay))
    if (steps <= 1) return true
    for (let i = 1; i < steps; i++) {
      const ix = Math.round(ax + ((tx - ax) * i) / steps)
      const iy = Math.round(ay + ((ty - ay) * i) / steps)
      if (ix === tx && iy === ty) continue
      const midTile = this.world.getTile(actor.plane, ix, iy)
      if (isSolidTile(midTile, true, true) && midTile !== TileId.RAILING) {
        return false
      }
    }
    return true
  }

  /** Handles direct world clicks with authentic Minecraft rules: Left = Break/Attack (or place block), Right = Place/Use! */
  handleWorldClick(tx: number, ty: number, button: 'left' | 'right'): boolean {
    if (!this.player.alive || !this.world.inBounds(tx, ty)) return false
    const dx = tx * 16 + 8 - this.player.x
    const dy = ty * 16 + 8 - this.player.y
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
      this.player.dir =
        Math.abs(dx) >= Math.abs(dy)
          ? dx >= 0
            ? 'right'
            : 'left'
          : dy >= 0
            ? 'down'
            : 'up'
    }

    const dist = Math.hypot(dx, dy)
    const inReach = dist <= 40 && this.hasClearLineToTile(this.player, tx, ty)
    const target = inReach ? { tx, ty } : this.facingTile(this.player)

    const eq = this.getEquippedItem(this.player)
    const def = eq ? getItemDef(eq.id) : null
    const holdingPlaceable = Boolean(
      def?.placesTile !== undefined ||
        def?.placesFurniture ||
        def?.id === 'boat_item' ||
        this.player.carryingFurniture,
    )

    // Minecraft Right-Click: Interact with station/stairs/door/trader first, else Place held block/furniture!
    if (button === 'right') {
      if (this.performInteract(this.player, target)) return true
      if (holdingPlaceable) {
        return this.performPrimaryAction(this.player, target)
      }
      return false
    }

    // Left-click smart interact on stations, chests, beds, doors, ladders, stairs, or Trader when not placing/gloving!
    const holdingGlove = def?.toolKind === 'glove'

    if (!holdingPlaceable && !holdingGlove && inReach) {
      const trader = this.bots.find(
        (b) =>
          b.alive &&
          b.botRole === 'trader' &&
          b.plane === this.player.plane &&
          Math.hypot(b.x - (tx * 16 + 8), b.y - (ty * 16 + 8)) < 20 &&
          Math.hypot(b.x - this.player.x, b.y - this.player.y) < 48,
      )
      if (trader) {
        this.callbacks.onOpenTrader?.()
        return true
      }

      const clickedFurn = this.world.getFurnitureAt(this.player.plane, target.tx, target.ty)
      if (clickedFurn && clickedFurn.type !== 'lantern' && clickedFurn.type !== 'turret' && clickedFurn.type !== 'spawner') {
        return this.interactAt(this.player, target.tx, target.ty)
      }

      const clickedTile = this.world.getTile(this.player.plane, target.tx, target.ty)
      if (
        clickedTile === TileId.STAIRS_DOWN ||
        clickedTile === TileId.STAIRS_UP ||
        clickedTile === TileId.LADDER_DOWN ||
        (clickedTile === TileId.LADDER_UP && def?.toolKind !== 'axe')
      ) {
        return this.tryPlaneTransitionAt(this.player, target.tx, target.ty)
      }
      if ((clickedTile === TileId.DOOR_CLOSED || clickedTile === TileId.DOOR_OPEN) && def?.toolKind !== 'axe') {
        return this.interactAt(this.player, target.tx, target.ty)
      }
    }

    return this.performPrimaryAction(this.player, target)
  }

  /** Finds a world tile to gently highlight during the Tutorial Island campaign or starter guide. */
  getTutorialBeacon(stepId: string): { tx: number; ty: number; label: string } | null {
    const p = this.player
    const ptx = Math.floor(p.x / 16)
    const pty = Math.floor(p.y / 16)

    const findNearest = (
      match: (t: TileId) => boolean,
      radius = 16,
    ): { tx: number; ty: number } | null => {
      let best: { tx: number; ty: number; d: number } | null = null
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const tx = ptx + dx
          const ty = pty + dy
          if (!this.world.inBounds(tx, ty)) continue
          if (match(this.world.getTile(p.plane, tx, ty))) {
            const d = dx * dx + dy * dy
            if (!best || d < best.d) best = { tx, ty, d }
          }
        }
      }
      return best ? { tx: best.tx, ty: best.ty } : null
    }

    if (stepId === 'chop_wood' || stepId === 'gather') {
      const tree = findNearest((t) => t === TileId.TREE_OAK || t === TileId.TREE_PINE)
      return tree ? { ...tree, label: 'Oak Tree' } : null
    }

    if (stepId === 'craft_planks' || stepId === 'craft') {
      const wb = this.world.furniture.find((f) => f.plane === p.plane && f.type === 'workbench')
      return wb ? { tx: wb.tx, ty: wb.ty, label: 'Workbench [E]' } : null
    }

    if (stepId === 'place_blocks') {
      return { tx: 60, ty: 64, label: 'Build here' }
    }

    if (stepId === 'mine_stone') {
      const stone = countItem(p.inventory, 'stone')
      const wood = countItem(p.inventory, 'wood')
      if (stone >= 5 && wood >= 3) {
        const wb = this.world.furniture.find((f) => f.plane === p.plane && f.type === 'workbench')
        return wb ? { tx: wb.tx, ty: wb.ty, label: 'Workbench [E]' } : null
      }
      if (stone >= 5 && wood < 3) {
        const tree = findNearest((t) => t === TileId.TREE_OAK || t === TileId.TREE_PINE)
        return tree ? { ...tree, label: 'Oak Tree' } : null
      }
      const rock = findNearest((t) => t === TileId.ROCK)
      return rock ? { ...rock, label: 'Stone Boulder' } : null
    }

    if (stepId === 'smelt_iron') {
      const hasOre =
        countItem(p.inventory, 'iron_ore') >= 2 && countItem(p.inventory, 'coal') >= 1
      if (p.plane === 0) {
        if (hasOre) {
          const fn = this.world.furniture.find((f) => f.plane === 0 && f.type === 'furnace')
          return fn ? { tx: fn.tx, ty: fn.ty, label: 'Furnace [E]' } : null
        }
        const cs = this.world.generated.landmarks.caveStairs
        return { tx: cs.tx, ty: cs.ty, label: 'Iron Mine [E]' }
      }
      if (p.plane === -1) {
        if (hasOre) {
          const up = findNearest((t) => t === TileId.STAIRS_UP, 20)
          return up ? { ...up, label: 'Surface [E]' } : null
        }
        const needCoal = countItem(p.inventory, 'coal') < 1
        const ore = findNearest((t) => (needCoal ? t === TileId.COAL_ORE : t === TileId.IRON_ORE), 14)
        return ore ? { ...ore, label: needCoal ? 'Coal Ore' : 'Iron Ore' } : null
      }
    }

    if ((stepId === 'climb_roof' || stepId === 'climb') && p.plane === 0) {
      const lad = findNearest((t) => t === TileId.LADDER_UP)
      if (lad) return { ...lad, label: 'Climb [E]' }
      return { tx: 60, ty: 64, label: 'Place Ladder' }
    }

    return null
  }

  private snapshotPrevPositions(): void {
    this.player.prevX = this.player.x
    this.player.prevY = this.player.y
    this.player.prevPlane = this.player.plane
    for (const bot of this.bots) {
      bot.prevX = bot.x
      bot.prevY = bot.y
      bot.prevPlane = bot.plane
    }
    for (const mob of this.mobs) {
      mob.prevX = mob.x
      mob.prevY = mob.y
      mob.prevPlane = mob.plane
    }
    for (const boss of this.bosses) {
      boss.prevX = boss.x
      boss.prevY = boss.y
      boss.prevPlane = boss.plane
    }
    for (const p of this.projectiles) {
      p.prevX = p.x
      p.prevY = p.y
    }
    for (const d of this.drops) {
      d.prevX = d.x
      d.prevY = d.y
    }
  }

  /** When the last "Low stamina" popup was shown (ms). */
  private lowStaminaShownAt = 0

  step(dtRaw: number, input: InputState): void {
    const dt = Math.min(0.05, Math.max(0.001, dtRaw))
    this.snapshotPrevPositions()
    this.timeSec += dt
    if (this.mode === 'tutorial') {
      this.dayTime01 = 0.2 // Keep Tutorial Island bright, sunlit, and calm
    } else {
      const next = this.dayTime01 + dt / 180
      if (next >= 1) this.day++
      this.dayTime01 = next % 1
    }

    if (this.screenShake > 0) this.screenShake = Math.max(0, this.screenShake - dt * 20)
    if (this.hitStopTimer > 0) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - dt)
      return
    }

    // Score Rush countdown
    if (this.mode === 'score_rush' && !this.scoreRushDone) {
      this.scoreRushRemainingSec = Math.max(0, this.scoreRushRemainingSec - dt)
      if (this.scoreRushRemainingSec <= 0) {
        this.scoreRushDone = true
        this.callbacks.onScoreRushFinished?.(this.player.score)
      }
    }

    // Update human player
    this.updateActorVitals(this.player, dt)
    if (this.player.alive) {
      let mx = (input.right ? 1 : 0) - (input.left ? 1 : 0)
      let my = (input.down ? 1 : 0) - (input.up ? 1 : 0)
      if (mx !== 0 || my !== 0) {
        const len = Math.hypot(mx, my)
        mx /= len
        my /= len
        if (Math.abs(mx) >= Math.abs(my)) {
          this.player.dir = mx > 0 ? 'right' : 'left'
        } else {
          this.player.dir = my > 0 ? 'down' : 'up'
        }
        const beforeX = this.player.x
        const beforeY = this.player.y
        this.moveActor(this.player, mx, my, dt, input.sprint)
        this.telemetry.distanceMoved += Math.hypot(this.player.x - beforeX, this.player.y - beforeY)
      } else {
        this.player.walkFrame = 0
      }
      if (input.action) {
        this.performPrimaryAction(this.player, input.targetTile ?? null)
      }
      if (input.interact) {
        this.performInteract(this.player, input.targetTile ?? null)
      }
    }

    // Update lifelike bots
    const peers = this.allActors
    for (const bot of this.bots) {
      this.updateActorVitals(bot, dt)
      const brain = this.botBrains.get(bot.id)
      if (brain && bot.alive) {
        stepBotAI(bot, brain, dt, {
          world: this.world,
          human: this.player,
          peers,
          moveActor: (a, dx, dy, stepDt, sprint) => this.moveActor(a, dx, dy, stepDt, sprint),
          performSwing: (a, targetTile) => this.performPrimaryAction(a, targetTile ?? null),
          interactAtTile: (a, ttx, tty) => this.interactAt(a, ttx, tty),
          placeTileAsActor: (a, itemId, ttx, tty) => this.placeTileItem(a, itemId, ttx, tty),
          placeFurnitureAsActor: (a, itemId, ttx, tty) => this.placeFurnitureItem(a, itemId, ttx, tty),
          useFoodOrPotion: (a, itemId) => this.consumeItem(a, itemId),
          climbTransition: (a, ttx, tty) => this.tryPlaneTransitionAt(a, ttx, tty),
          findNearestHostile: (plane, x, y, range) => this.findNearestHostileFor(plane, x, y, range),
          findNearbyDrop: (plane, x, y, range) => this.findNearbyDropFor(plane, x, y, range),
          postChat: (sender, senderId, text, plane, isBot) =>
            this.pushChat({
              id: `c_${this.seq++}`,
              sender,
              senderId,
              text,
              plane,
              at: Date.now(),
              isBot,
            }),
          rng: () => this.rng(),
        })
      }
    }

    // Update mobs, bosses, turrets, projectiles, drops, crops, particles
    this.updateMobs(dt)
    this.updateBosses(dt)
    this.updateTurrets(dt)
    this.updateProjectiles(dt)
    this.updateDrops(dt)
    this.updateCropsAndSpawns(dt)
    this.updateEffects(dt)
    this.updateMusicTheme()
  }

  private updateActorVitals(actor: ActorState, dt: number): void {
    if (!actor.alive) {
      actor.respawnTimer -= dt
      if (actor.respawnTimer <= 0) {
        actor.alive = true
        actor.hp = actor.maxHp
        actor.stamina = actor.maxStamina
        actor.hunger = actor.maxHunger
        actor.plane = actor.spawnPlane
        actor.x = actor.spawnX
        actor.y = actor.spawnY
        actor.inBoat = false
        actor.swimming = false
      }
      return
    }

    if (actor.hurtTimer > 0) actor.hurtTimer = Math.max(0, actor.hurtTimer - dt)
    if (actor.swingTimer > 0) actor.swingTimer = Math.max(0, actor.swingTimer - dt)
    if (actor.attackCooldown > 0) actor.attackCooldown = Math.max(0, actor.attackCooldown - dt)

    // Fast Minicraft stamina regeneration when resting!
    if (actor.staminaRegenDelay > 0) {
      actor.staminaRegenDelay = Math.max(0, actor.staminaRegenDelay - dt)
    } else if (actor.stamina < actor.maxStamina) {
      const rate = actor.hunger > 3 ? 4.2 : 2.1
      actor.stamina = Math.min(actor.maxStamina, actor.stamina + rate * dt)
    }

    // Gentle hunger drain & health regen when well-fed
    if (this.mode !== 'creative') {
      actor.hungerTick += dt
      if (actor.hungerTick >= 26) {
        actor.hungerTick = 0
        if (actor.hunger > 0) actor.hunger = Math.max(0, actor.hunger - 0.5)
        if (actor.hunger >= 7 && actor.hp < actor.maxHp) {
          actor.hp = Math.min(actor.maxHp, actor.hp + 1)
        }
      }
    } else {
      actor.stamina = actor.maxStamina
      actor.hunger = actor.maxHunger
      actor.hp = actor.maxHp
    }

    // Lava hazard check
    const tile = this.world.getTile(actor.plane, Math.floor(actor.x / 16), Math.floor(actor.y / 16))
    if (tile === TileId.LAVA && actor.buffs.lavaResistUntil < this.timeSec && actor.hurtTimer <= 0) {
      this.damageActor(actor, 3, 'Lava', 0, 0)
    }

    // Disembark boat automatically when stepping onto dry land; track swimming state in water
    if (actor.inBoat && !isWaterTile(tile)) {
      actor.inBoat = false
    }
    const wasSwimming = actor.swimming
    actor.swimming = isWaterTile(tile) && !actor.inBoat
    if (actor.swimming && !wasSwimming && actor.isLocal) {
      audio.play('chop')
      this.emitBurst(actor.plane, actor.x, actor.y + 4, '#bce8ff', 6)
    }

    // Update music & altitude telemetry for local player
    if (actor.isLocal) {
      if (actor.plane < this.telemetry.deepestPlaneReached) {
        this.telemetry.deepestPlaneReached = actor.plane
      }
      if (actor.plane > this.telemetry.highestPlaneReached) {
        this.telemetry.highestPlaneReached = actor.plane
      }
    }
  }

  moveActor(
    actor: ActorState,
    dx: number,
    dy: number,
    dt: number,
    sprint = false,
  ): void {
    const curTile = this.world.getTile(
      actor.plane,
      Math.floor(actor.x / 16),
      Math.floor(actor.y / 16),
    )
    const inWaterNow = isWaterTile(curTile) && !actor.inBoat
    actor.swimming = inWaterNow

    // Calm, authentic Minecraft/Minicraft movement pace (human can freely swim in water!)
    let speed = actor.isBot
      ? actor.inBoat
        ? 58
        : 42
      : actor.inBoat
        ? 84
        : inWaterNow
          ? curTile === TileId.DEEP_WATER
            ? 30
            : 35
          : 58
    if (actor.buffs.speedUntil > this.timeSec) speed *= 1.32
    if (sprint && actor.stamina > 0.6 && this.mode !== 'creative') {
      speed *= actor.isBot ? 1.32 : inWaterNow ? 1.42 : 1.4
      actor.stamina = Math.max(0, actor.stamina - (inWaterNow ? 1.8 : 2.2) * dt)
      actor.staminaRegenDelay = 0.35
    } else if (sprint && this.mode === 'creative') {
      speed *= 1.45
    }

    const canTraverseWater = !actor.isBot || actor.inBoat
    const lavaResist = actor.buffs.lavaResistUntil > this.timeSec || this.mode === 'creative'
    const radius = 4.5
    const stepX = dx * speed * dt
    const stepY = dy * speed * dt
    const nextX = actor.x + stepX
    const nextY = actor.y + stepY

    let movedX = false
    if (Math.abs(stepX) > 0.0001) {
      if (!this.world.isBlockedAtPixel(actor.plane, nextX, actor.y, radius, canTraverseWater, lavaResist)) {
        actor.x = Math.max(12, Math.min(WORLD_SIZE * 16 - 12, nextX))
        movedX = true
      } else if (Math.abs(stepY) < 0.0001) {
        // Gentle corner-slide assist so you glide smoothly past tree & doorway corners
        const slide = Math.min(5, speed * dt * 0.9)
        if (!this.world.isBlockedAtPixel(actor.plane, nextX, actor.y - 5, radius, canTraverseWater, lavaResist)) {
          actor.y = Math.max(12, actor.y - slide)
        } else if (!this.world.isBlockedAtPixel(actor.plane, nextX, actor.y + 5, radius, canTraverseWater, lavaResist)) {
          actor.y = Math.min(WORLD_SIZE * 16 - 12, actor.y + slide)
        }
      }
    }

    if (Math.abs(stepY) > 0.0001) {
      if (!this.world.isBlockedAtPixel(actor.plane, actor.x, nextY, radius, canTraverseWater, lavaResist)) {
        actor.y = Math.max(12, Math.min(WORLD_SIZE * 16 - 12, nextY))
      } else if (!movedX && Math.abs(stepX) < 0.0001) {
        const slide = Math.min(5, speed * dt * 0.9)
        if (!this.world.isBlockedAtPixel(actor.plane, actor.x - 5, nextY, radius, canTraverseWater, lavaResist)) {
          actor.x = Math.max(12, actor.x - slide)
        } else if (!this.world.isBlockedAtPixel(actor.plane, actor.x + 5, nextY, radius, canTraverseWater, lavaResist)) {
          actor.x = Math.min(WORLD_SIZE * 16 - 12, actor.x + slide)
        }
      }
    }

    const postTile = this.world.getTile(
      actor.plane,
      Math.floor(actor.x / 16),
      Math.floor(actor.y / 16),
    )
    const nowSwimming = isWaterTile(postTile) && !actor.inBoat
    if (nowSwimming && !actor.swimming && actor.isLocal) {
      audio.play('chop')
      this.emitBurst(actor.plane, actor.x, actor.y + 4, '#d9f4ff', 6)
    }
    actor.swimming = nowSwimming
    if (nowSwimming && actor.isLocal && this.rng() < dt * 5.5) {
      this.particles.push({
        plane: actor.plane,
        x: actor.x + (this.rng() - 0.5) * 8,
        y: actor.y + 2 + (this.rng() - 0.5) * 3,
        vx: -dx * 8 + (this.rng() - 0.5) * 6,
        vy: -dy * 8 + (this.rng() - 0.5) * 6,
        color: this.rng() > 0.4 ? '#e6f8ff' : '#7ec9ff',
        size: 2,
        life: 0.32,
        maxLife: 0.32,
      })
    }

    actor.animTimer += dt * (sprint ? 12 : nowSwimming ? 7 : 9)
    actor.walkFrame = Math.floor(actor.animTimer) % 4
  }

  performPrimaryAction(
    actor: ActorState,
    targetOverride?: { tx: number; ty: number } | null,
  ): boolean {
    if (!actor.alive || actor.attackCooldown > 0) return false

    const target =
      targetOverride && this.world.inBounds(targetOverride.tx, targetOverride.ty)
        ? targetOverride
        : this.facingTile(actor)

    // If carrying furniture with Power Glove, drop it on target tile!
    if (actor.carryingFurniture) {
      return this.dropCarriedFurniture(actor, target)
    }

    const equipped = this.getEquippedItem(actor)
    const def = equipped ? getItemDef(equipped.id) : null

    // Food / Potion / Armor consumption
    if (def && (def.category === 'food' || def.category === 'potion' || def.category === 'armor')) {
      if (def.id === 'wheat') {
        const { tx, ty } = target
        if (this.world.getTile(actor.plane, tx, ty) === TileId.FARMLAND) {
          this.applyTileChange(actor.plane, tx, ty, TileId.WHEAT_1, actor.id)
          if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, 'wheat', 1)
          actor.attackCooldown = 0.25
          if (actor.isLocal) audio.play('place')
          return true
        }
      }
      if (def.id === 'air_totem' && actor.plane >= 2) {
        const aw = this.bosses.find((b) => b.kind === 'air_wizard')
        if (aw && aw.defeated) {
          aw.defeated = false
          aw.hp = aw.maxHp
          aw.plane = actor.plane
          aw.x = actor.x + 48
          aw.y = actor.y
          if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, 'air_totem', 1)
          if (actor.isLocal) audio.play('boss_roar')
          this.callbacks.onToast?.('Air Wizard re-summoned!')
          return true
        }
      }
      return this.consumeItem(actor, def.id)
    }

    // Placeable tile / Boat / Furniture
    if (def?.id === 'boat_item') {
      const { tx, ty } = target
      if (isWaterTile(this.world.getTile(actor.plane, tx, ty))) {
        actor.inBoat = true
        actor.swimming = false
        actor.x = tx * 16 + 8
        actor.y = ty * 16 + 8
        actor.attackCooldown = 0.3
        if (actor.isLocal) {
          audio.play('place')
          this.callbacks.onToast?.('Sailing! Walk onto shore to disembark.')
        }
        return true
      } else if (actor.swimming) {
        actor.inBoat = true
        actor.swimming = false
        actor.attackCooldown = 0.3
        if (actor.isLocal) {
          audio.play('place')
          this.callbacks.onToast?.('Sailing! Walk onto shore to disembark.')
        }
        return true
      }
    }

    if (def?.placesTile !== undefined) {
      const { tx, ty } = target
      const placed = this.placeTileItem(actor, def.id, tx, ty)
      if (!placed && actor.isLocal) {
        const preview = this.getPlacementPreviewAt(tx, ty)
        if (preview.reason) {
          this.spawnPopup(actor.plane, tx * 16 + 8, ty * 16, preview.reason, '#ff9c9c')
          actor.attackCooldown = 0.3
        }
      }
      return placed
    }

    if (def?.placesFurniture) {
      const { tx, ty } = target
      const placed = this.placeFurnitureItem(actor, def.id, tx, ty)
      if (!placed && actor.isLocal) {
        this.spawnPopup(actor.plane, tx * 16 + 8, ty * 16, 'Clear tile first', '#ff9c9c')
        actor.attackCooldown = 0.3
      }
      return placed
    }

    // Power Glove pickup!
    if (def?.toolKind === 'glove') {
      const { tx, ty } = target
      const furn = this.world.getFurnitureAt(actor.plane, tx, ty)
      if (furn && furn.type !== 'spawner') {
        const removed = this.world.removeFurniture(furn.id)
        if (removed) {
          actor.carryingFurniture = removed
          actor.attackCooldown = 0.3
          if (actor.isLocal) {
            audio.play('pickup')
            this.callbacks.onToast?.(`Carrying ${removed.type} — click or press Space to place`)
          }
          return true
        }
      }
    }

    // Grapple Ladder tool — instantly deploys a ladder up!
    if (def?.toolKind === 'grapple_ladder') {
      const { tx, ty } = target
      if (actor.plane >= 0 && actor.plane <= 2 && this.world.canPlaceTileAt(actor.plane, tx, ty, TileId.LADDER_UP)) {
        const diffs = this.world.placeVerticalLadder(actor.plane, tx, ty)
        for (const d of diffs) this.callbacks.onTileDiff?.(d)
        this.damageToolDurability(actor)
        actor.attackCooldown = 0.35
        if (actor.isLocal) {
          audio.play('ladder')
          this.telemetry.laddersBuilt++
          this.telemetry.tilesPlaced++
        }
        return true
      }
    }

    // Fishing Rod
    if (def?.toolKind === 'fishing_rod') {
      const { tx, ty } = target
      if (isWaterTile(this.world.getTile(actor.plane, tx, ty))) {
        addItemToInventory(actor.inventory, 'fish', 1)
        actor.score += 18
        actor.attackCooldown = 0.7
        if (actor.isLocal) {
          audio.play('pickup')
          this.spawnPopup(actor.plane, tx * 16 + 8, ty * 16, '+1 Fish', '#85d6ff')
        }
        return true
      }
    }

    // Stamina check for combat / mining / archery
    const stamCost = this.mode === 'creative' ? 0 : (def?.staminaCost ?? 1)
    if (actor.stamina < stamCost) {
      // Once a second at most: holding the button used to stack a popup every frame.
      if (actor.isLocal && Date.now() - this.lowStaminaShownAt > 1000) {
        this.lowStaminaShownAt = Date.now()
        this.spawnPopup(actor.plane, actor.x, actor.y - 10, 'Low stamina', '#f7df38')
      }
      return false
    }

    // Bow & Arrow (with Elevated Vertical Battlement Sniping onto plane below!)
    if (def?.toolKind === 'bow') {
      if (this.mode !== 'creative' && countItem(actor.inventory, 'arrow') <= 0) {
        if (actor.isLocal) this.callbacks.onToast?.('Out of arrows — craft more at a workbench')
        return false
      }
      if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, 'arrow', 1)
      actor.stamina = Math.max(0, actor.stamina - stamCost)
      actor.staminaRegenDelay = 0.45
      actor.attackCooldown = 0.32
      actor.swingTimer = 0.16

      let vxDir = this.dirVector(actor.dir).x
      let vyDir = this.dirVector(actor.dir).y
      if (targetOverride) {
        const adx = targetOverride.tx * 16 + 8 - actor.x
        const ady = targetOverride.ty * 16 + 8 - actor.y
        const alen = Math.hypot(adx, ady)
        if (alen > 4) {
          vxDir = adx / alen
          vyDir = ady / alen
        }
      }
      const { tx, ty } = this.facingTile(actor)
      const frontTile = this.world.getTile(actor.plane, tx, ty)
      const targetTileFront = this.world.getTile(actor.plane, target.tx, target.ty)
      // Elevated shooting! Firing over a Railing or VOID edge on Plane +1/+2/+3 targets Plane - 1 below!
      const shootingDown =
        actor.plane >= 1 &&
        (frontTile === TileId.RAILING ||
          frontTile === TileId.VOID ||
          targetTileFront === TileId.RAILING ||
          targetTileFront === TileId.VOID)
      const targetPlane = (shootingDown ? actor.plane - 1 : actor.plane) as PlaneId
      const mult = actor.buffs.strengthUntil > this.timeSec ? 1.5 : 1
      const px = actor.x + vxDir * 10
      const py = actor.y + vyDir * 10
      this.projectiles.push({
        id: `p_${this.seq++}`,
        kind: 'arrow',
        ownerId: actor.id,
        ownerTeam: actor.botRole === 'scavenger' ? 'rival' : 'player',
        plane: actor.plane,
        targetPlane,
        x: px,
        y: py,
        prevX: px,
        prevY: py,
        vx: vxDir * 215,
        vy: vyDir * 215,
        damage: Math.round((def.damage ?? 5) * mult),
        life: 1.5,
        color: shootingDown ? '#ffe97d' : '#f2eee4',
      })
      this.damageToolDurability(actor)
      if (actor.isLocal) {
        audio.play('arrow')
        this.telemetry.swings++
        if (shootingDown) {
          this.spawnPopup(actor.plane, actor.x, actor.y - 12, 'Elevated shot', '#ffe97d')
        }
      }
      return true
    }

    // Melee Swing / Hoe Till / Tree Chop / Ore Mine!
    actor.stamina = Math.max(0, actor.stamina - stamCost)
    actor.staminaRegenDelay = 0.45
    actor.attackCooldown = 0.22
    actor.swingTimer = 0.16
    if (actor.isLocal) this.telemetry.swings++

    const dirVec = this.dirVector(actor.dir)
    const hitX = targetOverride ? target.tx * 16 + 8 : actor.x + dirVec.x * 16
    const hitY = targetOverride ? target.ty * 16 + 8 : actor.y + dirVec.y * 16

    // Crisp white Minicraft crescent slash arc!
    this.slashes.push({
      plane: actor.plane,
      x: actor.x + dirVec.x * 14,
      y: actor.y + dirVec.y * 14,
      dir: actor.dir,
      color: '#ffffff',
      life: 0.14,
      maxLife: 0.14,
    })

    // 1. Check Boss hits first
    const baseDmg = def?.damage ?? 2
    const dmgMult = actor.buffs.strengthUntil > this.timeSec ? 1.5 : 1
    const dmg = Math.max(1, Math.round(baseDmg * dmgMult))

    let hitEntity = false
    for (const boss of this.bosses) {
      if (boss.defeated || boss.plane !== actor.plane) continue
      if (Math.hypot(boss.x - hitX, boss.y - hitY) < 28) {
        this.damageBoss(boss, dmg, actor)
        hitEntity = true
      }
    }

    // 2. Check Mob hits
    for (let i = this.mobs.length - 1; i >= 0; i--) {
      const mob = this.mobs[i]
      if (mob.plane !== actor.plane) continue
      if (Math.hypot(mob.x - hitX, mob.y - hitY) < 22) {
        this.damageMob(mob, dmg, actor, dirVec.x * 110, dirVec.y * 110)
        hitEntity = true
      }
    }

    if (hitEntity) {
      this.damageToolDurability(actor)
      if (actor.isLocal) {
        audio.play('hit')
        this.screenShake = Math.max(this.screenShake, 2.5)
        this.hitStopTimer = 0.02
        this.telemetry.hitsLanded++
      }
      return true
    }

    // 3. Hoe tilling or Tile mining/chopping at target tile
    const { tx, ty } = target
    const targetTile = this.world.getTile(actor.plane, tx, ty)

    if (def?.toolKind === 'hoe' && (targetTile === TileId.GRASS || targetTile === TileId.DIRT)) {
      this.applyTileChange(actor.plane, tx, ty, TileId.FARMLAND, actor.id)
      this.damageToolDurability(actor)
      if (actor.isLocal) audio.play('chop')
      return true
    }

    if (def?.toolKind === 'shovel' && targetTile === TileId.GRASS) {
      this.applyTileChange(actor.plane, tx, ty, TileId.PATH, actor.id)
      this.damageToolDurability(actor)
      if (actor.isLocal) audio.play('chop')
      return true
    }

    const mineInfo = getTileMineInfo(targetTile, actor.plane)
    if (mineInfo) {
      // Smart auto-tool for human players: swinging a sword/hands at a tree or rock auto-uses their best Axe/Pickaxe!
      let activeDef = def
      if (
        actor.isLocal &&
        mineInfo.toolPreferred !== 'any' &&
        activeDef?.toolKind !== mineInfo.toolPreferred
      ) {
        let bestIdx = -1
        let bestTier = -1
        const maxScan = Math.min(9, actor.inventory.length)
        for (let i = 0; i < maxScan; i++) {
          const cand = getItemDef(actor.inventory[i].id)
          if (cand.toolKind === mineInfo.toolPreferred && (cand.tierLevel ?? 0) > bestTier) {
            bestTier = cand.tierLevel ?? 0
            bestIdx = i
          }
        }
        if (bestIdx >= 0) {
          actor.hotbarIndex = bestIdx
          activeDef = getItemDef(actor.inventory[bestIdx].id)
        }
      }

      const toolTier = activeDef?.tierLevel ?? 0
      const matchingTool =
        mineInfo.toolPreferred === 'any' || activeDef?.toolKind === mineInfo.toolPreferred
      if (this.mode !== 'creative' && toolTier < mineInfo.minTier) {
        if (actor.isLocal) {
          audio.play('mine')
          const tierNames = ['Hand', 'Wood', 'Rock', 'Iron', 'Gold', 'Gem', 'Obsidian']
          const needed = tierNames[mineInfo.minTier] ?? `Tier ${mineInfo.minTier}`
          this.spawnPopup(actor.plane, tx * 16 + 8, ty * 16, `Need ${needed} Pickaxe`, '#ff9c9c')
        }
        return true
      }
      const power =
        this.mode === 'creative'
          ? 999
          : matchingTool
            ? (activeDef?.minePower ?? 2) * 2
            : Math.max(1, activeDef?.minePower ?? 1)

      const res = this.world.damageTile(actor.plane, tx, ty, power, mineInfo.hp)
      this.emitBurst(actor.plane, tx * 16 + 8, ty * 16 + 8, mineInfo.toolPreferred === 'axe' ? '#a67442' : '#cfd6e0', 5)
      if (actor.isLocal) {
        audio.play(mineInfo.toolPreferred === 'axe' ? 'chop' : 'mine')
        this.screenShake = Math.max(this.screenShake, 1.5)
      }
      if (res.broken) {
        this.applyTileChange(actor.plane, tx, ty, mineInfo.becomes, actor.id)
        this.spawnDrop(actor.plane, tx * 16 + 8, ty * 16 + 8, mineInfo.dropId, mineInfo.dropCount)
        if (mineInfo.bonusDropId && this.rng() < (mineInfo.bonusChance ?? 0)) {
          this.spawnDrop(actor.plane, tx * 16 + 8, ty * 16 + 8, mineInfo.bonusDropId, 1)
        }
        actor.score += mineInfo.score
        this.damageToolDurability(actor)
        if (actor.isLocal) {
          this.telemetry.tilesMined++
          this.advanceQuestForMine(targetTile, mineInfo.dropId)
        }
      }
      return true
    }

    if (actor.isLocal) audio.play('swing')
    return true
  }

  performInteract(
    actor: ActorState,
    targetOverride?: { tx: number; ty: number } | null,
  ): boolean {
    if (targetOverride && this.world.inBounds(targetOverride.tx, targetOverride.ty)) {
      if (this.tryPlaneTransitionAt(actor, targetOverride.tx, targetOverride.ty)) return true
      return this.interactAt(actor, targetOverride.tx, targetOverride.ty)
    }

    const ownTx = Math.floor(actor.x / 16)
    const ownTy = Math.floor(actor.y / 16)
    // 1. Check standing directly on stairs or ladder
    if (this.tryPlaneTransitionAt(actor, ownTx, ownTy)) return true

    // 2. Check tile directly in front
    const { tx, ty } = this.facingTile(actor)
    if (this.tryPlaneTransitionAt(actor, tx, ty)) return true

    return this.interactAt(actor, tx, ty)
  }

  interactAt(actor: ActorState, tx: number, ty: number): boolean {
    // Check Wandering Trader bot nearby!
    if (actor.isLocal) {
      const trader = this.bots.find(
        (b) =>
          b.botRole === 'trader' &&
          b.plane === actor.plane &&
          Math.hypot(b.x - actor.x, b.y - actor.y) < 34,
      )
      if (trader) {
        this.callbacks.onOpenTrader?.()
        return true
      }
    }

    // Check Door toggle
    const tile = this.world.getTile(actor.plane, tx, ty)
    if (tile === TileId.DOOR_CLOSED) {
      this.applyTileChange(actor.plane, tx, ty, TileId.DOOR_OPEN, actor.id)
      if (actor.isLocal) audio.play('chest')
      return true
    }
    if (tile === TileId.DOOR_OPEN) {
      this.applyTileChange(actor.plane, tx, ty, TileId.DOOR_CLOSED, actor.id)
      if (actor.isLocal) audio.play('chest')
      return true
    }

    // Check Furniture stations / chests / beds!
    const furn =
      this.world.getFurnitureAt(actor.plane, tx, ty) ??
      this.world.getFurnitureAt(actor.plane, Math.floor(actor.x / 16), Math.floor(actor.y / 16))
    if (!furn) return false

    if (furn.type === 'bed') {
      actor.spawnPlane = actor.plane
      actor.spawnX = furn.tx * 16 + 8
      actor.spawnY = furn.ty * 16 + 8
      actor.hp = actor.maxHp
      if (this.dayTime01 >= 0.58) {
        this.dayTime01 = 0.12 // Skip night to sunlit morning!
      }
      if (actor.isLocal) {
        audio.play('quest')
        this.callbacks.onToast?.('Spawn point saved! Rested until morning.')
      }
      return true
    }

    if (furn.type === 'chest') {
      if (actor.isLocal) {
        audio.play('chest')
        this.callbacks.onOpenChest?.(furn)
      }
      return true
    }

    if (
      furn.type === 'workbench' ||
      furn.type === 'furnace' ||
      furn.type === 'oven' ||
      furn.type === 'anvil' ||
      furn.type === 'enchanter' ||
      furn.type === 'loom'
    ) {
      if (actor.isLocal) {
        audio.play('click')
        this.callbacks.onOpenStation?.(furn.type, furn)
      }
      return true
    }

    return false
  }

  tryPlaneTransitionAt(actor: ActorState, tx: number, ty: number): boolean {
    const tile = this.world.getTile(actor.plane, tx, ty)
    if (
      tile !== TileId.LADDER_UP &&
      tile !== TileId.STAIRS_UP &&
      tile !== TileId.LADDER_DOWN &&
      tile !== TileId.STAIRS_DOWN
    ) {
      return false
    }

    // Enforce line-of-sight and reach (cannot reach across solid walls or Hard Rock!)
    const ownTx = Math.floor(actor.x / 16)
    const ownTy = Math.floor(actor.y / 16)
    const manhattan = Math.abs(tx - ownTx) + Math.abs(ty - ownTy)
    const tileDist = Math.hypot(tx - ownTx, ty - ownTy)
    if (tileDist > 2.25 || !this.hasClearLineToTile(actor, tx, ty)) {
      if (actor.isLocal && tile === TileId.STAIRS_UP && actor.plane === 0) {
        this.callbacks.onToast?.('Sky Arena is sealed by Hard Rock — mine through with a Gem Pickaxe.')
      }
      return false
    }

    if (tile === TileId.LADDER_UP || tile === TileId.STAIRS_UP) {
      // Authentic Minicraft+ Sky Arena gate: STAIRS_UP on Surface 0 stays sealed until Hard Rock ring is breached & player stands adjacent!
      if (tile === TileId.STAIRS_UP && actor.plane === 0 && this.mode !== 'creative') {
        const hasOpenEntry =
          !isSolidTile(this.world.getTile(0, tx + 1, ty)) ||
          !isSolidTile(this.world.getTile(0, tx - 1, ty)) ||
          !isSolidTile(this.world.getTile(0, tx, ty + 1)) ||
          !isSolidTile(this.world.getTile(0, tx, ty - 1))
        if (manhattan > 1 || !hasOpenEntry) {
          if (actor.isLocal) {
            this.callbacks.onToast?.('Sky Arena is sealed by Hard Rock — forge a Gem Pickaxe in Depths -3.')
          }
          return false
        }
      }
      const targetPlane = (
        tile === TileId.STAIRS_UP && actor.plane === 0 ? 2 : actor.plane + 1
      ) as PlaneId
      if (targetPlane > 3) return false
      actor.plane = targetPlane
      actor.x = tx * 16 + 8
      actor.y = ty * 16 + 8
      actor.attackCooldown = 0.3
      if (actor.isLocal) {
        audio.play('ladder')
        this.telemetry.highestPlaneReached = Math.max(this.telemetry.highestPlaneReached, targetPlane) as PlaneId
        this.callbacks.onToast?.(`Ascended to ${PLANE_META[targetPlane].code} — ${PLANE_META[targetPlane].name}`)
        this.advanceQuestForPlane(targetPlane)
      }
      return true
    }
    if (tile === TileId.LADDER_DOWN || tile === TileId.STAIRS_DOWN) {
      const targetPlane = (
        tile === TileId.STAIRS_DOWN && actor.plane === 2 ? 0 : actor.plane - 1
      ) as PlaneId
      if (targetPlane < -5) return false
      actor.plane = targetPlane
      actor.x = tx * 16 + 8
      actor.y = ty * 16 + 8
      actor.attackCooldown = 0.3
      if (actor.isLocal) {
        audio.play('ladder')
        this.telemetry.deepestPlaneReached = Math.min(this.telemetry.deepestPlaneReached, targetPlane) as PlaneId
        this.callbacks.onToast?.(`Descended to ${PLANE_META[targetPlane].code} — ${PLANE_META[targetPlane].name}`)
        this.advanceQuestForPlane(targetPlane)
      }
      return true
    }
    return false
  }

  placeTileItem(actor: ActorState, itemId: string, tx: number, ty: number): boolean {
    const def = getItemDef(itemId)
    if (def.placesTile === undefined) return false
    if (this.mode !== 'creative' && countItem(actor.inventory, itemId) <= 0) return false
    if (!this.world.canPlaceTileAt(actor.plane, tx, ty, def.placesTile)) return false

    if (def.placesTile === TileId.LADDER_UP) {
      const diffs = this.world.placeVerticalLadder(actor.plane, tx, ty)
      if (diffs.length === 0) return false
      for (const d of diffs) this.callbacks.onTileDiff?.({ ...d, by: actor.id })
      if (actor.isLocal) {
        audio.play('ladder')
        this.telemetry.laddersBuilt++
        this.callbacks.onToast?.('Sky Ladder placed! Press E on it to climb up!')
      }
    } else {
      this.applyTileChange(actor.plane, tx, ty, def.placesTile, actor.id)
      if (actor.isLocal) audio.play('place')
    }

    if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, itemId, 1)
    actor.score += 6
    actor.attackCooldown = 0.22

    if (actor.isLocal) {
      this.telemetry.tilesPlaced++
      if (def.placesTile === TileId.WOOD_FLOOR && actor.plane === 0) {
        this.advanceQuest('ch1_shelter', 1)
      }
      if (
        actor.plane >= 1 &&
        (def.placesTile === TileId.WOOD_FLOOR ||
          def.placesTile === TileId.STONE_FLOOR ||
          def.placesTile === TileId.RAILING)
      ) {
        this.advanceQuest('ch3_ladder_fort', 1)
      }
    }
    return true
  }

  placeFurnitureItem(actor: ActorState, itemId: string, tx: number, ty: number): boolean {
    const def = getItemDef(itemId)
    if (!def.placesFurniture) return false
    if (this.mode !== 'creative' && countItem(actor.inventory, itemId) <= 0) return false
    const tile = this.world.getTile(actor.plane, tx, ty)
    if (isSolidTile(tile, false, false) || this.world.getFurnitureAt(actor.plane, tx, ty)) {
      return false
    }
    const furn: FurnitureEntity = {
      id: `f_${this.seq++}`,
      type: def.placesFurniture,
      plane: actor.plane,
      tx,
      ty,
      ownerId: actor.id,
      hp: 40,
      maxHp: 40,
      chestItems: def.placesFurniture === 'chest' ? [] : undefined,
    }
    this.world.addFurniture(furn)
    if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, itemId, 1)
    actor.score += 15
    actor.attackCooldown = 0.25
    if (actor.isLocal) {
      audio.play('place')
      this.telemetry.tilesPlaced++
      if (def.placesFurniture === 'workbench' && this.telemetry.timeToWorkbenchSec === null) {
        this.telemetry.timeToWorkbenchSec = Math.round(this.timeSec)
      }
    }
    return true
  }

  dropCarriedFurniture(
    actor: ActorState,
    targetOverride?: { tx: number; ty: number } | null,
  ): boolean {
    const carried = actor.carryingFurniture
    if (!carried) return false
    const { tx, ty } =
      targetOverride && this.world.inBounds(targetOverride.tx, targetOverride.ty)
        ? targetOverride
        : this.facingTile(actor)
    const tile = this.world.getTile(actor.plane, tx, ty)
    if (
      isSolidTile(tile, false, false) ||
      tile === TileId.STAIRS_DOWN ||
      tile === TileId.STAIRS_UP ||
      tile === TileId.LADDER_DOWN ||
      tile === TileId.LADDER_UP ||
      this.world.getFurnitureAt(actor.plane, tx, ty)
    ) {
      if (actor.isLocal) this.callbacks.onToast?.('Cannot place furniture on stairs or blocked tile.')
      return false
    }
    carried.plane = actor.plane
    carried.tx = tx
    carried.ty = ty
    this.world.addFurniture(carried)
    actor.carryingFurniture = null
    actor.attackCooldown = 0.25
    if (actor.isLocal) audio.play('place')
    return true
  }

  consumeItem(actor: ActorState, itemId: string): boolean {
    const def = getItemDef(itemId)
    if (this.mode !== 'creative' && countItem(actor.inventory, itemId) <= 0) return false

    if (def.armorTier) {
      actor.armor = def.armorTier
      if (actor.isLocal) {
        audio.play('craft')
        this.callbacks.onToast?.(`Equipped ${def.name}!`)
      }
      return true
    }

    if (itemId === 'obsidian_heart') {
      actor.maxHp += 2
      actor.hp = actor.maxHp
      if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, itemId, 1)
      if (actor.isLocal) {
        audio.play('quest')
        this.callbacks.onToast?.('Obsidian Heart absorbed! Permanent +2 Max HP!')
      }
      return true
    }

    if (def.potionKind) {
      if (def.potionKind === 'health') actor.hp = Math.min(actor.maxHp, actor.hp + 10)
      if (def.potionKind === 'speed') actor.buffs.speedUntil = this.timeSec + 45
      if (def.potionKind === 'light') actor.buffs.lightUntil = this.timeSec + 90
      if (def.potionKind === 'lava') actor.buffs.lavaResistUntil = this.timeSec + 60
      if (def.potionKind === 'strength') actor.buffs.strengthUntil = this.timeSec + 45
      if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, itemId, 1)
      actor.attackCooldown = 0.3
      if (actor.isLocal) {
        audio.play('eat')
        this.spawnPopup(actor.plane, actor.x, actor.y - 10, def.name, '#b0ebff')
      }
      return true
    }

    if (def.foodHeal || def.foodHunger) {
      actor.hp = Math.min(actor.maxHp, actor.hp + (def.foodHeal ?? 0))
      actor.hunger = Math.min(actor.maxHunger, actor.hunger + (def.foodHunger ?? 0))
      if (this.mode !== 'creative') removeItemFromInventory(actor.inventory, itemId, 1)
      actor.attackCooldown = 0.25
      if (actor.isLocal) {
        audio.play('eat')
        this.spawnPopup(actor.plane, actor.x, actor.y - 10, `+${def.foodHeal ?? 0} HP`, '#85e885')
      }
      return true
    }
    return false
  }

  craftForPlayer(recipeId: string): boolean {
    const recipe = RECIPES.find((r) => r.id === recipeId)
    if (!recipe) return false
    if (!canCraft(this.player.inventory, recipe, this.mode === 'creative')) return false
    if (!craftRecipe(this.player.inventory, recipe, this.mode === 'creative')) return false

    this.player.score += recipe.scoreReward
    this.telemetry.itemsCrafted++
    audio.play('craft')
    // A full hotbar sends new items to the Bag: say so, or the item seems to vanish.
    const slot = this.player.inventory.findIndex((it) => it.id === recipe.outputId)
    if (slot >= 9) {
      this.callbacks.onToast?.(`${getItemDef(recipe.outputId).name} went to your Bag`)
    }

    if (recipe.outputId === 'workbench' && this.telemetry.timeToWorkbenchSec === null) {
      this.telemetry.timeToWorkbenchSec = Math.round(this.timeSec)
      this.advanceQuest('ch1_shelter', 2)
    }
    if (recipe.outputId === 'iron_bar' || recipe.outputId.startsWith('iron_')) {
      this.advanceQuest('ch2_iron_gear', 1)
    }
    if (recipe.outputId.startsWith('gem_')) {
      this.advanceQuest('ch5_gem_tools', 1)
    }
    return true
  }

  executeTraderOffer(offerId: string): boolean {
    const offer = TRADER_OFFERS.find((o) => o.id === offerId)
    if (!offer) return false
    if (this.mode !== 'creative' && countItem(this.player.inventory, offer.costItem) < offer.costCount) {
      return false
    }
    if (this.mode !== 'creative') {
      removeItemFromInventory(this.player.inventory, offer.costItem, offer.costCount)
    }
    addItemToInventory(this.player.inventory, offer.giveItem, offer.giveCount)
    this.player.score += 20
    const traderBrain = this.botBrains.get('bot_trader')
    if (traderBrain) traderBrain.kpis.tradesCompleted++
    audio.play('craft')
    this.callbacks.onToast?.(`Traded with oak_tessa: +${offer.giveCount} ${getItemDef(offer.giveItem).name}`)
    return true
  }

  private damageToolDurability(actor: ActorState): void {
    if (this.mode === 'creative') return
    const item = this.getEquippedItem(actor)
    if (!item || item.durability === undefined) return
    item.durability--
    if (item.durability <= 0) {
      const name = getItemDef(item.id).name
      actor.inventory.splice(actor.hotbarIndex, 1)
      actor.hotbarIndex = Math.max(0, Math.min(actor.hotbarIndex, actor.inventory.length - 1))
      if (actor.isLocal) this.callbacks.onToast?.(`${name} broke!`)
    }
  }

  private damageMob(
    mob: MobEntity,
    dmg: number,
    attacker: ActorState,
    kbX: number,
    kbY: number,
  ): void {
    mob.hp -= dmg
    mob.hurtTimer = 0.22
    const nextX = mob.x + kbX * 0.08
    const nextY = mob.y + kbY * 0.08
    if (!this.world.isBlockedAtPixel(mob.plane, nextX, nextY, 5)) {
      mob.x = nextX
      mob.y = nextY
    }
    this.spawnPopup(mob.plane, mob.x, mob.y - 8, `-${dmg}`, '#ff9494')
    this.emitBurst(mob.plane, mob.x, mob.y, '#ff5c5c', 5)

    if (mob.hp <= 0) {
      const idx = this.mobs.indexOf(mob)
      if (idx >= 0) this.mobs.splice(idx, 1)
      attacker.score += mob.hostile ? 25 + mob.level * 10 : 12
      const brain = this.botBrains.get(attacker.id)
      if (brain) brain.kpis.mobsSlain++

      const dropTable: Record<MobKind, Array<[string, number]>> = {
        zombie: [['cloth', 1], ['iron_ore', 1]],
        slime: [['slime', 2]],
        skeleton: [['bone', 2], ['arrow', 4]],
        creeper: [['coal', 3], ['gem', 1]],
        snake: [['snake_scale', 2]],
        knight: [['obsidian_shard', 2], ['iron_bar', 1]],
        sheep: [['cloth', 2], ['raw_meat', 1]],
        cow: [['leather', 2], ['raw_meat', 2]],
        pig: [['raw_meat', 2]],
      }
      for (const [id, count] of dropTable[mob.kind]) {
        this.spawnDrop(mob.plane, mob.x, mob.y, id, count)
      }
    }
  }

  private damageBoss(boss: BossEntity, dmg: number, attacker: ActorState): void {
    boss.hp -= dmg
    boss.hurtTimer = 0.2
    // Classic Minicraft Air Wizard mechanic: hits briefly interrupt his volley!
    if (boss.kind === 'air_wizard' && boss.state === 'volley') {
      boss.state = 'stunned'
      boss.stateTimer = 0.45
    }
    this.spawnPopup(boss.plane, boss.x, boss.y - 14, `-${dmg}`, '#ffe97d')
    this.emitBurst(boss.plane, boss.x, boss.y, '#ffe97d', 7)

    if (boss.hp <= 0 && !boss.defeated) {
      boss.hp = 0
      boss.defeated = true
      attacker.score += 500
      if (attacker.isLocal || boss.plane === this.player.plane) {
        audio.play('quest')
        this.screenShake = 8
        this.telemetry.bossesSlain.push(boss.kind)
        for (const drop of getBossDrops(boss.kind)) {
          this.spawnDrop(boss.plane, boss.x, boss.y, drop.id, drop.count)
        }
        this.pushChat({
          id: `boss_${this.seq++}`,
          sender: 'Realm',
          senderId: 'system',
          text: `${attacker.displayName || attacker.handle} vanquished ${boss.name}!`,
          at: Date.now(),
          system: true,
        })
        if (boss.kind === 'air_wizard') this.advanceQuest('ch6_air_wizard', 1)
        if (boss.kind === 'obsidian_knight') this.advanceQuest('ch7_obsidian_dungeon', 1)
        if (boss.kind === 'magma_wyrm') this.advanceQuest('ch8_magma_wyrm', 1)
        if (boss.kind === 'frost_titan') this.frostTitanRespawnTimer = 180
        this.callbacks.onBossDefeated?.(boss)
      }
    }
  }

  damageActor(
    actor: ActorState,
    rawDmg: number,
    source: string,
    kbX: number,
    kbY: number,
  ): void {
    if (!actor.alive || actor.hurtTimer > 0) return
    if (actor.isLocal && this.mode === 'creative') return

    const armorDef = actor.armor
      ? (getItemDef(`${actor.armor}_armor`).armorDefense ?? 0)
      : 0
    const dmg = Math.max(1, Math.round(rawDmg * (1 - armorDef)))
    actor.hp = Math.max(0, actor.hp - dmg)
    actor.hurtTimer = 0.55

    const nx = actor.x + kbX * 0.08
    const ny = actor.y + kbY * 0.08
    const canWater = !actor.isBot || actor.inBoat
    if (!this.world.isBlockedAtPixel(actor.plane, nx, ny, 5, canWater)) {
      actor.x = nx
      actor.y = ny
    }

    this.spawnPopup(actor.plane, actor.x, actor.y - 10, `-${dmg}`, '#ff4d5a')
    if (actor.isLocal) {
      audio.play('hurt')
      this.screenShake = Math.max(this.screenShake, 5)
    }

    if (actor.hp <= 0) {
      actor.alive = false
      actor.respawnTimer = 3.0
      if (actor.isLocal) {
        this.telemetry.causeOfDeath = source
        this.callbacks.onToast?.(`Defeated by ${source}! Respawning at bed/camp...`)
      } else {
        const brain = this.botBrains.get(actor.id)
        if (brain) brain.kpis.deaths++
      }
    }
  }

  private updateMobs(dt: number): void {
    const actors = this.allActors
    for (let i = this.mobs.length - 1; i >= 0; i--) {
      const mob = this.mobs[i]
      if (mob.hurtTimer > 0) mob.hurtTimer = Math.max(0, mob.hurtTimer - dt)
      if (mob.attackCooldown > 0) mob.attackCooldown = Math.max(0, mob.attackCooldown - dt)
      mob.aiTimer -= dt

      let target: ActorState | null = null
      let bestDist = mob.hostile ? 130 : 0
      if (mob.hostile) {
        for (const a of actors) {
          if (!a.alive || a.plane !== mob.plane) continue
          const d = Math.hypot(a.x - mob.x, a.y - mob.y)
          if (d < bestDist) {
            bestDist = d
            target = a
          }
        }
      }

      if (target) {
        const dx = target.x - mob.x
        const dy = target.y - mob.y
        const dist = Math.max(1, Math.hypot(dx, dy))
        const speed = mob.kind === 'snake' ? 48 : mob.kind === 'knight' ? 42 : 34

        if (mob.kind === 'skeleton' && dist < 110) {
          if (mob.attackCooldown <= 0) {
            mob.attackCooldown = 1.9
            this.projectiles.push({
              id: `mp_${this.seq++}`,
              kind: 'arrow',
              ownerId: mob.id,
              ownerTeam: 'mob',
              plane: mob.plane,
              targetPlane: mob.plane,
              x: mob.x,
              y: mob.y,
              vx: (dx / dist) * 145,
              vy: (dy / dist) * 145,
              damage: 2 + Math.floor(mob.level / 2),
              life: 1.5,
              color: '#e5e7eb',
            })
          }
        } else {
          const nx = mob.x + (dx / dist) * speed * dt
          const ny = mob.y + (dy / dist) * speed * dt
          if (!this.world.isBlockedAtPixel(mob.plane, nx, mob.y, 5)) mob.x = nx
          if (!this.world.isBlockedAtPixel(mob.plane, mob.x, ny, 5)) mob.y = ny
        }

        if (dist < 16 && mob.attackCooldown <= 0) {
          if (mob.kind === 'creeper') {
            this.emitBurst(mob.plane, mob.x, mob.y, '#ff9838', 16)
            this.damageActor(target, 6, 'Creeper', (dx / dist) * 180, (dy / dist) * 180)
            this.mobs.splice(i, 1)
            continue
          }
          mob.attackCooldown = 1.0
          this.damageActor(
            target,
            1 + Math.floor(mob.level / 2),
            mob.kind,
            (dx / dist) * 90,
            (dy / dist) * 90,
          )
        }
      } else {
        if (mob.aiTimer <= 0) {
          mob.aiTimer = 1.4 + this.rng() * 2.2
          if (this.rng() < 0.55) {
            const ang = this.rng() * Math.PI * 2
            mob.moveDirX = Math.cos(ang)
            mob.moveDirY = Math.sin(ang)
          } else {
            mob.moveDirX = 0
            mob.moveDirY = 0
          }
        }
        const nx = mob.x + mob.moveDirX * 18 * dt
        const ny = mob.y + mob.moveDirY * 18 * dt
        if (!this.world.isBlockedAtPixel(mob.plane, nx, mob.y, 5)) mob.x = nx
        if (!this.world.isBlockedAtPixel(mob.plane, mob.x, ny, 5)) mob.y = ny
      }
      mob.animFrame = Math.floor(this.timeSec * 4 + i) % 2
    }
  }

  private updateBosses(dt: number): void {
    const actors = this.allActors
    for (const boss of this.bosses) {
      if (boss.defeated && boss.kind === 'frost_titan' && this.frostTitanRespawnTimer > 0) {
        this.frostTitanRespawnTimer -= dt
        if (this.frostTitanRespawnTimer <= 0) {
          boss.defeated = false
          boss.hp = boss.maxHp
          boss.x = boss.spawnX
          boss.y = boss.spawnY
          this.pushChat({
            id: `ft_${this.seq++}`,
            sender: 'Realm',
            senderId: 'system',
            text: 'World Boss Event: The Frost Titan has awakened in the North Mountains!',
            at: Date.now(),
            system: true,
          })
        }
        continue
      }
      updateBossAI(boss, dt, actors, {
        spawnProjectile: (p) => this.projectiles.push(p),
        spawnMob: (m) => {
          if (this.mobs.length < 48) this.mobs.push(m)
        },
        damageActor: (a, dmg, src, kbX, kbY) => this.damageActor(a, dmg, src, kbX, kbY),
        emitParticle: (plane, x, y, color, count) => this.emitBurst(plane, x, y, color, count),
        onBossRoar: (b) => {
          if (b.plane === this.player.plane) {
            audio.play('boss_roar')
            this.screenShake = 5
          }
        },
      })
    }
  }

  private updateTurrets(dt: number): void {
    for (const f of this.world.furniture) {
      if (f.type !== 'turret') continue
      f.cooldown = Math.max(0, (f.cooldown ?? 0) - dt)
      if (f.cooldown > 0) continue
      const fx = f.tx * 16 + 8
      const fy = f.ty * 16 + 8
      const target = this.findNearestHostileFor(f.plane, fx, fy, 112)
      if (!target) continue
      const dx = target.x - fx
      const dy = target.y - fy
      const dist = Math.max(1, Math.hypot(dx, dy))
      f.cooldown = 0.9
      this.projectiles.push({
        id: `tb_${this.seq++}`,
        kind: 'turret_bolt',
        ownerId: f.ownerId ?? this.player.id,
        ownerTeam: 'player',
        plane: f.plane,
        targetPlane: f.plane,
        x: fx,
        y: fy,
        vx: (dx / dist) * 190,
        vy: (dy / dist) * 190,
        damage: 5,
        life: 1.0,
        color: '#5be7ff',
      })
    }
  }

  private updateProjectiles(dt: number): void {
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i]
      p.life -= dt
      p.x += p.vx * dt
      p.y += p.vy * dt
      if (p.life <= 0) {
        this.projectiles.splice(i, 1)
        continue
      }

      // Wall impact check on target plane (railings allow arrows to fly over!)
      const tile = this.world.getTile(p.targetPlane, Math.floor(p.x / 16), Math.floor(p.y / 16))
      if (
        isSolidTile(tile, true, true) &&
        tile !== TileId.RAILING &&
        tile !== TileId.VOID
      ) {
        this.emitBurst(p.targetPlane, p.x, p.y, p.color, 3)
        this.projectiles.splice(i, 1)
        continue
      }

      if (p.ownerTeam === 'mob') {
        let hit = false
        for (const a of this.allActors) {
          if (!a.alive || a.plane !== p.targetPlane) continue
          if (Math.hypot(a.x - p.x, a.y - p.y) < 12) {
            this.damageActor(a, p.damage, p.kind, p.vx * 0.4, p.vy * 0.4)
            hit = true
            break
          }
        }
        if (hit) this.projectiles.splice(i, 1)
      } else {
        const owner = this.allActors.find((a) => a.id === p.ownerId) ?? this.player
        let hit = false
        for (const boss of this.bosses) {
          if (boss.defeated || boss.plane !== p.targetPlane) continue
          if (Math.hypot(boss.x - p.x, boss.y - p.y) < 22) {
            this.damageBoss(boss, p.damage, owner)
            hit = true
            break
          }
        }
        if (!hit) {
          for (const mob of this.mobs) {
            if (mob.plane !== p.targetPlane) continue
            if (Math.hypot(mob.x - p.x, mob.y - p.y) < 14) {
              this.damageMob(mob, p.damage, owner, p.vx * 0.3, p.vy * 0.3)
              hit = true
              break
            }
          }
        }
        if (hit) this.projectiles.splice(i, 1)
      }
    }
  }

  private updateDrops(dt: number): void {
    const actors = this.allActors
    const damp = Math.pow(0.04, dt)
    for (let i = this.drops.length - 1; i >= 0; i--) {
      const d = this.drops[i]
      d.life -= dt
      d.x += d.vx * dt
      d.y += d.vy * dt
      d.vx *= damp
      d.vy *= damp
      if (d.life <= 0) {
        this.drops.splice(i, 1)
        continue
      }
      let picked = false
      for (const a of actors) {
        if (!a.alive || a.plane !== d.plane) continue
        const dx = a.x - d.x
        const dy = a.y - d.y
        const dist = Math.hypot(dx, dy)
        // Authentic Minecraft item pickup magnet!
        if (dist < 40 && dist > 1) {
          const pull = 120 * dt
          d.x += (dx / dist) * pull
          d.y += (dy / dist) * pull
        }
        if (dist < 16) {
          addItemToInventory(a.inventory, d.itemId, d.count)
          if (a.isLocal) {
            audio.play('pickup')
            this.spawnPopup(d.plane, d.x, d.y - 6, `+${d.count} ${getItemDef(d.itemId).name}`, '#f2e880')
          }
          this.drops.splice(i, 1)
          picked = true
          break
        }
      }
      if (picked) continue
    }
  }

  private updateCropsAndSpawns(dt: number): void {
    this.cropGrowTimer += dt
    if (this.cropGrowTimer >= 6) {
      this.cropGrowTimer = 0
      const cx = Math.floor(this.player.x / 16)
      const cy = Math.floor(this.player.y / 16)
      for (let dy = -16; dy <= 16; dy++) {
        for (let dx = -16; dx <= 16; dx++) {
          const tx = cx + dx
          const ty = cy + dy
          const t = this.world.getTile(0, tx, ty)
          if (t === TileId.WHEAT_1 && this.rng() < 0.35) {
            this.world.setTile(0, tx, ty, TileId.WHEAT_2)
          } else if (t === TileId.WHEAT_2 && this.rng() < 0.35) {
            this.world.setTile(0, tx, ty, TileId.WHEAT_3)
          }
        }
      }
    }

    // Nighttime & cave ambient hostile spawning (disabled on peaceful Tutorial Island!)
    if (this.mode === 'tutorial') return
    this.mobSpawnTimer += dt
    if (this.mobSpawnTimer >= 8 && this.mobs.length < 32) {
      this.mobSpawnTimer = 0
      const isNight = this.dayTime01 >= 0.66 && this.dayTime01 <= 0.92
      const plane = this.player.plane
      if (plane < 0 || (plane === 0 && isNight)) {
        const ang = this.rng() * Math.PI * 2
        const dist = 120 + this.rng() * 90
        const sx = Math.max(32, Math.min(WORLD_SIZE * 16 - 32, this.player.x + Math.cos(ang) * dist))
        const sy = Math.max(32, Math.min(WORLD_SIZE * 16 - 32, this.player.y + Math.sin(ang) * dist))
        if (!this.world.isBlockedAtPixel(plane, sx, sy, 6)) {
          const pool: MobKind[] =
            plane === 0
              ? ['zombie', 'slime']
              : plane === -1
                ? ['zombie', 'slime']
                : plane === -2
                  ? ['skeleton', 'snake']
                  : ['creeper', 'knight', 'skeleton']
          const kind = pool[Math.floor(this.rng() * pool.length)]
          this.spawnMobEntity(kind, plane, sx, sy, true)
        }
      }
    }
  }

  private updateEffects(dt: number): void {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i]
      p.life -= dt
      p.x += p.vx * dt
      p.y += p.vy * dt
      if (p.life <= 0) this.particles.splice(i, 1)
    }
    for (let i = this.slashes.length - 1; i >= 0; i--) {
      this.slashes[i].life -= dt
      if (this.slashes[i].life <= 0) this.slashes.splice(i, 1)
    }
  }

  private updateMusicTheme(): void {
    const activeBoss = this.bosses.some(
      (b) =>
        !b.defeated &&
        b.plane === this.player.plane &&
        Math.hypot(b.x - this.player.x, b.y - this.player.y) < 240,
    )
    if (activeBoss) {
      audio.setMusicTheme('boss')
    } else {
      audio.setMusicTheme(PLANE_META[this.player.plane].music)
    }
  }

  private findNearestHostileFor(
    plane: PlaneId,
    x: number,
    y: number,
    maxRange: number,
  ): { x: number; y: number; isBoss: boolean; kind?: MobKind | 'boss' } | null {
    let best: { x: number; y: number; isBoss: boolean; kind?: MobKind | 'boss' } | null = null
    let bestD = maxRange
    for (const b of this.bosses) {
      if (b.defeated || b.plane !== plane) continue
      const d = Math.hypot(b.x - x, b.y - y)
      if (d < bestD) {
        bestD = d
        best = { x: b.x, y: b.y, isBoss: true, kind: 'boss' }
      }
    }
    for (const m of this.mobs) {
      if (!m.hostile || m.plane !== plane) continue
      const d = Math.hypot(m.x - x, m.y - y)
      if (d < bestD) {
        bestD = d
        best = { x: m.x, y: m.y, isBoss: false, kind: m.kind }
      }
    }
    return best
  }

  private findNearbyDropFor(
    plane: PlaneId,
    x: number,
    y: number,
    maxRange: number,
  ): { x: number; y: number; itemId: string } | null {
    let best: { x: number; y: number; itemId: string } | null = null
    let bestD = maxRange
    for (const d of this.drops) {
      if (d.plane !== plane) continue
      const dist = Math.hypot(d.x - x, d.y - y)
      if (dist < bestD) {
        bestD = dist
        best = { x: d.x, y: d.y, itemId: d.itemId }
      }
    }
    return best
  }

  private applyTileChange(
    plane: PlaneId,
    tx: number,
    ty: number,
    tile: TileId,
    by: string,
  ): void {
    const diff = this.world.setTile(plane, tx, ty, tile)
    if (diff) {
      this.callbacks.onTileDiff?.({ ...diff, by })
    }
  }

  private spawnDrop(
    plane: PlaneId,
    x: number,
    y: number,
    itemId: string,
    count: number,
  ): void {
    const ang = this.rng() * Math.PI * 2
    this.drops.push({
      id: `d_${this.seq++}`,
      plane,
      x,
      y,
      vx: Math.cos(ang) * 28,
      vy: Math.sin(ang) * 28,
      itemId,
      count,
      life: 90,
    })
  }

  emitBurst(plane: PlaneId, x: number, y: number, color: string, count: number): void {
    for (let i = 0; i < count; i++) {
      const ang = this.rng() * Math.PI * 2
      const sp = 18 + this.rng() * 44
      this.particles.push({
        plane,
        x,
        y,
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp,
        color,
        size: 2 + Math.floor(this.rng() * 2),
        life: 0.35 + this.rng() * 0.25,
        maxLife: 0.6,
      })
    }
  }

  spawnPopup(plane: PlaneId, x: number, y: number, text: string, color: string): void {
    this.particles.push({
      plane,
      x,
      y,
      vx: 0,
      vy: -22,
      color,
      size: 1,
      life: 0.9,
      maxLife: 0.9,
      text,
    })
  }

  private advanceQuestForMine(tile: TileId, dropId: string): void {
    if (dropId === 'wood') this.advanceQuest('ch1_shelter', 1)
    if (tile === TileId.GOLD_ORE || tile === TileId.LAPIS_ORE) {
      this.advanceQuest('ch4_gold_caves', 1)
    }
  }

  private advanceQuestForPlane(plane: PlaneId): void {
    if (plane === 1) {
      const ch3 = this.quests.find((q) => q.id === 'ch3_ladder_fort')
      if (ch3 && !ch3.completed && ch3.progress === 0) {
        this.advanceQuest('ch3_ladder_fort', 1)
      }
    }
    if (plane === -2) {
      const ch4 = this.quests.find((q) => q.id === 'ch4_gold_caves')
      if (ch4 && !ch4.completed && ch4.progress === 0) {
        this.advanceQuest('ch4_gold_caves', 1)
      }
    }
  }

  advanceQuest(id: string, delta: number): void {
    const q = this.quests.find((c) => c.id === id)
    if (!q || q.completed) return
    q.progress = Math.min(q.target, q.progress + delta)
    if (q.progress >= q.target) {
      q.completed = true
      this.player.score += q.rewardScore
      if (q.rewardItem) {
        addItemToInventory(this.player.inventory, q.rewardItem.id, q.rewardItem.count)
      }
      this.telemetry.chaptersCompleted++
      audio.play('quest')
      this.callbacks.onQuestCompleted?.(q)
    }
  }

  pushChat(msg: ChatMessage, broadcast = false): void {
    this.chat.push(msg)
    if (this.chat.length > 60) this.chat.shift()
    if (broadcast) this.callbacks.onChatSent?.(msg)
  }

  sendPlayerChat(rawText: string): void {
    const text = rawText.trim().slice(0, 140)
    if (!text) return
    const msg: ChatMessage = {
      id: `chat_${this.seq++}`,
      sender: this.player.displayName || this.player.handle,
      senderId: this.player.id,
      text,
      plane: this.player.plane,
      at: Date.now(),
      isBot: false,
    }
    this.pushChat(msg, true)
  }

  getOnlineRoster(): Array<{
    id: string
    handle: string
    /** What to show: the display name the player chose. */
    name: string
    plane: PlaneId
    score: number
    kind: 'self' | 'human' | 'bot'
    role?: string
  }> {
    const list: Array<{
      id: string
      handle: string
      name: string
      plane: PlaneId
      score: number
      kind: 'self' | 'human' | 'bot'
      role?: string
    }> = [
      {
        id: this.player.id,
        handle: this.player.handle,
        name: this.player.displayName || this.player.handle,
        plane: this.player.plane,
        score: this.player.score,
        kind: 'self',
      },
    ]
    for (const peer of this.remotePeers.values()) {
      list.push({
        id: peer.id,
        handle: peer.handle,
        name: peer.displayName || peer.handle,
        plane: peer.plane,
        score: peer.score,
        kind: 'human',
      })
    }
    for (const bot of this.bots) {
      list.push({
        id: bot.id,
        handle: bot.handle,
        name: bot.handle,
        plane: bot.plane,
        score: bot.score,
        kind: 'bot',
        role: bot.botRole,
      })
    }
    return list
  }

  getBotKPIs(): BotKPIs[] {
    return [...this.botBrains.values()].map((b) => ({ ...b.kpis }))
  }

  getDynamicLightsForPlane(plane: PlaneId): Array<{ tx: number; ty: number; radius: number }> {
    const lights: Array<{ tx: number; ty: number; radius: number }> = []
    for (const a of this.allActors) {
      if (!a.alive || a.plane !== plane) continue
      const eq = this.getEquippedItem(a)
      const hasLantern = eq?.id === 'lantern' || countItem(a.inventory, 'lantern') > 0
      const hasTorch = eq?.id === 'torch' || countItem(a.inventory, 'torch') > 0
      let r = 2.4 // Base Minicraft close aura (~1-2 tiles around player!)
      if (hasTorch) r = Math.max(r, 4.4)
      if (hasLantern) r = Math.max(r, 6.2)
      if (a.buffs.lightUntil > this.timeSec) r = Math.max(r, 8.0)
      lights.push({ tx: a.x / 16, ty: a.y / 16, radius: r })
    }
    for (const peer of this.remotePeers.values()) {
      if (peer.plane !== plane) continue
      lights.push({ tx: peer.x / 16, ty: peer.y / 16, radius: 4.5 })
    }
    return lights
  }

  private dirVector(dir: Direction): { x: number; y: number } {
    if (dir === 'up') return { x: 0, y: -1 }
    if (dir === 'down') return { x: 0, y: 1 }
    if (dir === 'left') return { x: -1, y: 0 }
    return { x: 1, y: 0 }
  }
}

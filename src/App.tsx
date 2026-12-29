import { useCallback, useEffect, useRef, useState } from 'react'
import { audio } from './assets/audio'
import { GameEngine, type InputState } from './game/engine'
import { getItemDef } from './game/items'
import { countItem } from './game/recipes'
import { GameRenderer } from './game/renderer'
import type { FurnitureEntity, GameMode, StationType } from './game/types'
import { isPrivateSlot, restoreWorld, slotFor, type WorldSave } from './game/save'
import { MultiplayerClient, type ConnectionStatus } from './net/multiplayer'
import { progress } from './net/progress'
import { discordClientId } from './config'
import {
  connectDiscord,
  discordRoomCode,
  isInDiscordActivity,
  takeDiscordSessionToken,
  type DiscordIdentity,
} from './sdk/discord'
import { gameSdk, type BridgeInitState } from './sdk/freebuff-game-sdk'
import { FeedbackModal } from './ui/FeedbackModal'
import { Hud, type ActivePanel } from './ui/Hud'
import { GamePanels } from './ui/Panels'
import { TitleOverlay } from './ui/TitleOverlay'
import {
  EMPTY_PRESSED,
  getActiveTutorialStep,
  HelpModal,
  TutorialCard,
  type PressedInputs,
} from './ui/TutorialOverlay'

const TUTORIAL_STORAGE_KEY = 'minicraft_skyward_tutorial_v3'

interface FeedbackPromptState {
  title: string
  subtitle: string
  context: string
}

function computeHudSignature(engine: GameEngine, tutorialOpen: boolean): string {
  const p = engine.player
  const q = engine.quests.find((c) => !c.completed)
  const boss = engine.bosses.find((b) => !b.defeated && b.plane === p.plane)
  const night = engine.dayTime01 >= 0.62 && engine.dayTime01 <= 0.92 ? 1 : 0
  const tut = tutorialOpen
    ? [
        countItem(p.inventory, 'wood'),
        countItem(p.inventory, 'wood_floor_item'),
        countItem(p.inventory, 'stone'),
        countItem(p.inventory, 'rock_pickaxe'),
        countItem(p.inventory, 'coal'),
        countItem(p.inventory, 'iron_ore'),
        countItem(p.inventory, 'iron_bar'),
        countItem(p.inventory, 'ladder_item'),
        engine.telemetry.tilesPlaced,
        engine.telemetry.itemsCrafted,
        engine.telemetry.laddersBuilt,
        engine.telemetry.highestPlaneReached,
      ].join(':')
    : ''
  let invHash = ''
  const hotSlots = Math.min(9, p.inventory.length)
  for (let i = 0; i < hotSlots; i++) {
    const it = p.inventory[i]
    invHash += `${it.id}:${it.count}:${it.durability ?? ''}|`
  }
  return [
    p.hp,
    p.maxHp,
    Math.round(p.stamina * 10),
    Math.floor(p.hunger),
    p.swimming ? 1 : 0,
    p.score,
    p.plane,
    p.hotbarIndex,
    p.armor ?? '',
    p.carryingFurniture?.type ?? '',
    Math.floor(p.x / 16),
    Math.floor(p.y / 16),
    engine.world.revision,
    engine.chat.length,
    engine.remotePeers.size,
    night,
    q ? `${q.id}:${q.progress}` : 'done',
    boss ? `${boss.id}:${boss.hp}:${boss.phase}` : '',
    engine.mode === 'score_rush' ? Math.floor(engine.scoreRushRemainingSec) : 0,
    invHash,
    tut,
  ].join('|')
}

/** Changes whenever something a save would capture changes (debounces autosave). */
function computeSaveSignature(engine: GameEngine): string {
  const p = engine.player
  let inv = 0
  for (let i = 0; i < p.inventory.length; i++) {
    const it = p.inventory[i]
    inv = (inv * 31 + it.count * 7 + (it.durability ?? 0) + it.id.length * 13 + i) | 0
  }
  return [
    engine.world.revision,
    engine.world.furniture.length,
    p.plane,
    Math.floor(p.x / 32),
    Math.floor(p.y / 32),
    p.score,
    p.armor ?? '',
    p.hotbarIndex,
    inv,
    p.inventory.length,
    engine.quests.reduce((n, q) => n + q.progress + (q.completed ? 100 : 0), 0),
    engine.bosses.filter((b) => b.defeated).length,
    engine.day,
    engine.telemetry.tilesPlaced,
    engine.telemetry.itemsCrafted,
    engine.telemetry.highestPlaneReached,
  ].join('|')
}

export function App() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererRef = useRef<GameRenderer>(new GameRenderer())
  const engineRef = useRef<GameEngine | null>(null)
  const mpRef = useRef<MultiplayerClient | null>(null)
  const inputRef = useRef<InputState>({
    up: false,
    down: false,
    left: false,
    right: false,
    sprint: false,
    action: false,
    interact: false,
  })
  const interactOnceRef = useRef(false)
  const actionOnceRef = useRef(false)
  const mouseHeldRef = useRef(false)
  const mousePosRef = useRef<{ x: number; y: number } | null>(null)
  const mouseActiveRef = useRef(false)

  const [sdkState, setSdkState] = useState<BridgeInitState>(() => gameSdk.getState())
  const [discordUser, setDiscordUser] = useState<DiscordIdentity | null>(null)
  // Inside a Discord Activity the game name is always the Discord name; there is no name choice.
  const [inDiscord] = useState(() => isInDiscordActivity())
  const [discordStatus, setDiscordStatus] = useState<'idle' | 'connecting' | 'ready' | 'failed'>(() =>
    isInDiscordActivity() ? 'connecting' : 'idle',
  )
  const [started, setStarted] = useState(false)
  const [panel, setPanel] = useState<ActivePanel>(null)
  const [station, setStation] = useState<StationType>('hand')
  const [activeChest, setActiveChest] = useState<FurnitureEntity | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [tickVersion, setTickVersion] = useState(0)
  const [roomLabel, setRoomLabel] = useState('tutorial-island')
  const [isMultiplayer, setIsMultiplayer] = useState(false)
  const [connStatus, setConnStatus] = useState<ConnectionStatus>('offline')
  const [muted, setMuted] = useState(() => progress.profile.settings.muted)
  const [musicOn, setMusicOn] = useState(() => progress.profile.settings.music)
  const [, setProfileVersion] = useState(progress.version)
  const [loadingWorld, setLoadingWorld] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<FeedbackPromptState | null>(null)
  const [isTouch, setIsTouch] = useState(false)
  const [tutorialVisible, setTutorialVisible] = useState<boolean>(true)
  const [pressedKeys, setPressedKeys] = useState<PressedInputs>(EMPTY_PRESSED)
  // Forest (dark) by default, Meadow (light) on toggle; saved with the player's settings.
  const [theme, setTheme] = useState<'dark' | 'light'>(() => progress.profile.settings.theme)

  const startedRef = useRef(started)
  const panelRef = useRef(panel)
  const tutorialVisibleRef = useRef(tutorialVisible)
  useEffect(() => {
    startedRef.current = started
  }, [started])
  useEffect(() => {
    panelRef.current = panel
  }, [panel])
  useEffect(() => {
    tutorialVisibleRef.current = tutorialVisible
  }, [tutorialVisible])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    let appliedSettingsAt = progress.profile.settings.at
    const unsub = progress.subscribe(() => {
      setProfileVersion(progress.version)
      // A newer settings choice from the server (another device) applies once it lands.
      const st = progress.profile.settings
      if (st.at > appliedSettingsAt) {
        appliedSettingsAt = st.at
        setTheme(st.theme)
        setMuted(st.muted)
        setMusicOn(st.music)
        audio.setMuted(st.muted)
        audio.setMusicEnabled(st.music)
      }
    })
    audio.setMuted(progress.profile.settings.muted)
    audio.setMusicEnabled(progress.profile.settings.music)
    void progress.init()
    return unsub
  }, [])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
  }, [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 3200)
    return () => clearTimeout(t)
  }, [toast])

  useEffect(() => {
    // Only enable touch D-pad on actual coarse-pointer mobile/tablet devices, never desktop laptops!
    const coarse =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(pointer: coarse)').matches)
    setIsTouch(coarse)
    // Back from the Discord website sign-in (/api/discord/callback): take the session token
    // out of the URL fragment at once, before any request can stall.
    const sessionToken = takeDiscordSessionToken()
    const unsub = gameSdk.subscribe(setSdkState)
    void gameSdk.init().then(async (st) => {
      if (engineRef.current) {
        engineRef.current.setIdentity(
          st.player.userId,
          st.player.handle,
          st.player.displayName,
        )
      }
      if (st.params.room) {
        gameSdk.track('invite_joined', { room: st.params.room })
      }
      // Adopt the Discord session as this browser's session; the Discord name stays locked.
      if (sessionToken && !st.player.authenticated) {
        const ok = await gameSdk.adoptSessionToken(sessionToken)
        const next = gameSdk.getState()
        if (ok) {
          engineRef.current?.setIdentity(next.player.userId, next.player.handle, next.player.displayName)
          showToast(`Signed in as ${next.player.displayName}`)
        } else {
          showToast('Discord sign-in failed. Try again.')
        }
      }
    })
    // Inside a Discord Activity: sign in with Discord. The server checks the Discord
    // token and takes the player id, handle and game name from the Discord account.
    void connectDiscord().then(async (du) => {
      if (!du) {
        if (isInDiscordActivity()) setDiscordStatus('failed')
        return
      }
      const ok = await gameSdk.signInWithDiscord(du.accessToken)
      if (!ok) {
        setDiscordStatus('failed')
        return
      }
      setDiscordUser(du)
      const st = gameSdk.getState()
      engineRef.current?.setIdentity(st.player.userId, st.player.handle, st.player.displayName)
      setDiscordStatus('ready')
    })
    return () => {
      unsub()
    }
  }, [])

  // Keep the running world's player in step with the identity (e.g. a late Discord or Freebuff sign-in).
  useEffect(() => {
    if (!sdkState.ready || !engineRef.current) return
    engineRef.current.setIdentity(
      sdkState.player.userId,
      sdkState.player.handle,
      sdkState.player.displayName,
    )
  }, [sdkState.ready, sdkState.player.userId, sdkState.player.handle, sdkState.player.displayName])

  const openCraftingPanel = useCallback((st: StationType) => {
    if (engineRef.current) {
      engineRef.current.telemetry.openedCraft = true
    }
    setStation(st)
    setPanel('craft')
  }, [])

  const bootEngine = useCallback(
    (opts: {
      worldId: string
      mode: GameMode
      includeBots: boolean
      liveConnect: boolean
      save?: WorldSave | null
    }) => {
      mpRef.current?.stop()
      const st = gameSdk.getState()
      // A private world regrows from its saved seed, so its saved edits line up.
      const savedSeed = opts.save && isPrivateSlot(opts.save.slot) ? opts.save.seed : null
      const eng = new GameEngine({
        worldId: opts.worldId,
        seed: savedSeed ?? st.params.seed ?? opts.worldId,
        mode: opts.mode,
        playerId: st.player.userId,
        handle: st.player.handle,
        displayName: st.player.displayName,
        includeBots: opts.includeBots,
        callbacks: {
          onTileDiff: (diff) => mpRef.current?.queueTileDiff(diff),
          onChatSent: (msg) => mpRef.current?.broadcastChat(msg),
          onOpenStation: (s) => openCraftingPanel(s),
          onOpenChest: (chest) => {
            setActiveChest(chest)
            setPanel('chest')
          },
          onOpenTrader: () => setPanel('trader'),
          onToast: showToast,
          onQuestCompleted: (ch) => {
            showToast(`Completed ${ch.title}`)
            gameSdk.reportProgress({
              chapter: ch.id,
              completed: true,
              xpDelta: ch.rewardScore,
            })
            progress.saveWorld(eng, { remote: 'now' })
            progress.recordEngine(eng)
            setFeedback({
              title: `Chapter ${ch.index} cleared`,
              subtitle: ch.title,
              context: `chapter:${ch.id}`,
            })
          },
          onBossDefeated: (boss) => {
            showToast(`Defeated ${boss.name}`)
            gameSdk.reportProgress({
              level: `boss:${boss.kind}`,
              completed: true,
              xpDelta: 500,
              prizeId: `slayer_${boss.kind}`,
              prizeLabel: `${boss.name} Slayer`,
            })
            progress.saveWorld(eng, { remote: 'now' })
            progress.recordEngine(eng)
            setFeedback({
              title: `${boss.name} defeated`,
              subtitle: 'How was that boss fight?',
              context: `boss:${boss.kind}`,
            })
          },
          onScoreRushFinished: (score) => {
            showToast(`Score rush finished with ${score} points`)
            progress.recordRushScore(score)
            progress.recordEngine(eng)
            setFeedback({
              title: 'Score rush complete',
              subtitle: `Final score ${score}`,
              context: 'mode:score_rush',
            })
          },
        },
      })
      if (opts.save && !restoreWorld(eng, opts.save)) {
        showToast('Could not load your saved world, starting fresh')
      }
      engineRef.current = eng
      setRoomLabel(opts.worldId)
      setTickVersion((v) => v + 1)

      if (opts.liveConnect) {
        const mp = new MultiplayerClient(eng, gameSdk, opts.worldId)
        mp.onStatusChange = (status) => setConnStatus(status)
        mpRef.current = mp
        void mp.start()
      }
    },
    [showToast, openCraftingPanel],
  )

  useEffect(() => {
    if (!engineRef.current) {
      bootEngine({
        worldId: 'tutorial-island',
        mode: 'tutorial',
        includeBots: false,
        liveConnect: false,
      })
    }
    return () => {
      mpRef.current?.stop()
    }
  }, [bootEngine])

  useEffect(() => {
    const clearHeldInputs = () => {
      inputRef.current.up = false
      inputRef.current.down = false
      inputRef.current.left = false
      inputRef.current.right = false
      inputRef.current.sprint = false
      inputRef.current.action = false
      mouseHeldRef.current = false
      setPressedKeys(EMPTY_PRESSED)
    }

    const setKeyVisual = (key: keyof PressedInputs, down: boolean) => {
      setPressedKeys((prev) => (prev[key] === down ? prev : { ...prev, [key]: down }))
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (!startedRef.current) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return

      if (e.code === 'KeyW' || e.code === 'ArrowUp') setKeyVisual('w', true)
      if (e.code === 'KeyS' || e.code === 'ArrowDown') setKeyVisual('s', true)
      if (e.code === 'KeyA' || e.code === 'ArrowLeft') setKeyVisual('a', true)
      if (e.code === 'KeyD' || e.code === 'ArrowRight') setKeyVisual('d', true)
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') setKeyVisual('shift', true)
      if (e.code === 'Space' || e.code === 'KeyJ') setKeyVisual('space', true)
      if (e.code === 'KeyE' || e.code === 'KeyX') setKeyVisual('e', true)
      if (e.code === 'KeyC' || e.code === 'KeyZ') setKeyVisual('c', true)

      if (e.code === 'Escape') {
        setPanel(null)
        return
      }
      if (e.key === '?' || e.code === 'F1') {
        e.preventDefault()
        setPanel((p) => (p === 'help' ? null : 'help'))
        return
      }
      if (e.code === 'KeyI' || e.code === 'Tab') {
        e.preventDefault()
        setPanel((p) => (p === 'bag' ? null : 'bag'))
        return
      }
      if (e.code === 'KeyC' || e.code === 'KeyZ') {
        e.preventDefault()
        if (panelRef.current === 'craft') {
          setPanel(null)
        } else {
          openCraftingPanel('hand')
        }
        return
      }
      if (e.code === 'KeyQ') {
        setPanel((p) => (p === 'quests' ? null : 'quests'))
        return
      }
      if (e.key >= '1' && e.key <= '9' && engineRef.current) {
        engineRef.current.player.hotbarIndex = Number(e.key) - 1
        setTickVersion((v) => v + 1)
        return
      }

      if (panelRef.current) return
      if (
        e.code === 'KeyW' ||
        e.code === 'ArrowUp' ||
        e.code === 'KeyS' ||
        e.code === 'ArrowDown' ||
        e.code === 'KeyA' ||
        e.code === 'ArrowLeft' ||
        e.code === 'KeyD' ||
        e.code === 'ArrowRight'
      ) {
        if (!mouseHeldRef.current) mouseActiveRef.current = false
      }
      if (e.code === 'KeyW' || e.code === 'ArrowUp') inputRef.current.up = true
      if (e.code === 'KeyS' || e.code === 'ArrowDown') inputRef.current.down = true
      if (e.code === 'KeyA' || e.code === 'ArrowLeft') inputRef.current.left = true
      if (e.code === 'KeyD' || e.code === 'ArrowRight') inputRef.current.right = true
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') inputRef.current.sprint = true
      if (e.code === 'Space' || e.code === 'KeyJ') {
        e.preventDefault()
        inputRef.current.action = true
        actionOnceRef.current = true
      }
      if (e.code === 'KeyE' || e.code === 'KeyX') {
        interactOnceRef.current = true
      }
    }

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'KeyW' || e.code === 'ArrowUp') {
        inputRef.current.up = false
        setKeyVisual('w', false)
      }
      if (e.code === 'KeyS' || e.code === 'ArrowDown') {
        inputRef.current.down = false
        setKeyVisual('s', false)
      }
      if (e.code === 'KeyA' || e.code === 'ArrowLeft') {
        inputRef.current.left = false
        setKeyVisual('a', false)
      }
      if (e.code === 'KeyD' || e.code === 'ArrowRight') {
        inputRef.current.right = false
        setKeyVisual('d', false)
      }
      if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
        inputRef.current.sprint = false
        setKeyVisual('shift', false)
      }
      if (e.code === 'Space' || e.code === 'KeyJ') {
        inputRef.current.action = false
        setKeyVisual('space', false)
      }
      if (e.code === 'KeyE' || e.code === 'KeyX') setKeyVisual('e', false)
      if (e.code === 'KeyC' || e.code === 'KeyZ') setKeyVisual('c', false)
    }

    const onPointerUp = () => {
      mouseHeldRef.current = false
      setPressedKeys((prev) =>
        prev.lmb || prev.rmb ? { ...prev, lmb: false, rmb: false } : prev,
      )
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('blur', clearHeldInputs)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('blur', clearHeldInputs)
    }
  }, [openCraftingPanel])

  // Autosave: a local save a moment after anything worth keeping changes, an upload at most
  // every 20 s, and a final save when the page is hidden or closed.
  useEffect(() => {
    let lastSig = ''
    let lastEngine: GameEngine | null = null
    const tick = () => {
      const eng = engineRef.current
      if (!eng || !startedRef.current) return
      if (eng.mode === 'tutorial' && getActiveTutorialStep(eng).allDone) progress.markTutorialDone()
      const sig = computeSaveSignature(eng)
      if (sig !== lastSig || eng !== lastEngine) {
        lastSig = sig
        lastEngine = eng
        progress.saveWorld(eng, { remote: 'due' })
        progress.recordEngine(eng)
      } else {
        progress.syncIfDue(eng)
      }
    }
    const onHide = () => {
      const eng = engineRef.current
      if (eng && startedRef.current) progress.saveWorld(eng, { remote: 'unload' })
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onHide()
    }
    const timer = setInterval(tick, 2500)
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Lock-step 1-step-per-vsync loop (ZERO 60Hz accumulator beat stutter!) + dirty-only HUD sync!
  useEffect(() => {
    let rafId = 0
    let lastTs = performance.now()
    let hudCheckTimer = 0
    let lastHudSig = ''
    let telemetryTimer = 0

    const frame = (now: number) => {
      const rawDt = (now - lastTs) / 1000
      lastTs = now
      const dt = Math.min(0.033, Math.max(0.002, rawDt))
      hudCheckTimer += dt
      telemetryTimer += dt

      const engine = engineRef.current
      const canvas = canvasRef.current
      if (engine) {
        const isPlaying = startedRef.current && !panelRef.current
        const hoverTile =
          isPlaying && canvas && mouseActiveRef.current && mousePosRef.current
            ? rendererRef.current.screenToTile(
                mousePosRef.current.x,
                mousePosRef.current.y,
                canvas,
              )
            : null

        const targetTile = hoverTile ? engine.getPlayerTargetTile(hoverTile) : null
        const stepInput: InputState = isPlaying
          ? {
              ...inputRef.current,
              action: inputRef.current.action || actionOnceRef.current || mouseHeldRef.current,
              interact: inputRef.current.interact || interactOnceRef.current,
              targetTile,
            }
          : {
              up: false,
              down: false,
              left: false,
              right: false,
              sprint: false,
              action: false,
              interact: false,
              targetTile: null,
            }
        actionOnceRef.current = false
        interactOnceRef.current = false

        // Always advance in exact lockstep with monitor vsync (60Hz / 120Hz / 144Hz)!
        if (dt > 0.024) {
          const half = dt * 0.5
          engine.step(half, stepInput)
          engine.step(half, {
            ...stepInput,
            action: isPlaying && (inputRef.current.action || mouseHeldRef.current),
            interact: false,
          })
        } else {
          engine.step(dt, stepInput)
        }

        if (canvas) {
          if (canvas.width !== window.innerWidth || canvas.height !== window.innerHeight) {
            canvas.width = window.innerWidth
            canvas.height = window.innerHeight
          }
          let tutorialBeacon: { tx: number; ty: number; label: string } | null = null
          if (isPlaying && engine.mode === 'tutorial' && tutorialVisibleRef.current) {
            const tut = getActiveTutorialStep(engine)
            if (tut.step) {
              tutorialBeacon = engine.getTutorialBeacon(tut.step.id)
            }
          }
          rendererRef.current.render(canvas, engine, {
            showCursor: isPlaying,
            hoverTile,
            tutorialBeacon,
          })
        }

        // Only re-render React HUD when a displayed value actually changed (zero wasted work!)
        if (hudCheckTimer >= 0.1) {
          hudCheckTimer = 0
          const sig = computeHudSignature(engine, tutorialVisibleRef.current)
          if (sig !== lastHudSig) {
            lastHudSig = sig
            setTickVersion((v) => (v + 1) % 1_000_000)
          }
        }
      }

      if (startedRef.current && telemetryTimer >= 30 && engine) {
        telemetryTimer = 0
        gameSdk.track('human_style', {
          deepestPlane: engine.telemetry.deepestPlaneReached,
          highestPlane: engine.telemetry.highestPlaneReached,
          laddersBuilt: engine.telemetry.laddersBuilt,
          tilesMined: engine.telemetry.tilesMined,
          itemsCrafted: engine.telemetry.itemsCrafted,
          score: engine.player.score,
        })
        void gameSdk.flushTelemetry(
          engine.getBotKPIs() as unknown as Record<string, unknown>[],
        )
      }

      rafId = requestAnimationFrame(frame)
    }

    rafId = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(rafId)
  }, [])

  /** Loads the player's save for a world (local or server, whichever is newer), then boots it. */
  const loadSaveFor = async (mode: GameMode, worldId: string): Promise<WorldSave | null> => {
    const slot = slotFor(mode, worldId)
    if (!slot) return null
    setLoadingWorld(slot)
    try {
      return await progress.loadWorld(slot)
    } finally {
      setLoadingWorld(null)
    }
  }

  const startTutorial = async () => {
    audio.unlock()
    if (loadingWorld) return
    let save = await loadSaveFor('tutorial', 'tutorial-island')
    setIsMultiplayer(false)
    setConnStatus('offline')
    setPanel(null)
    bootEngine({
      worldId: 'tutorial-island',
      mode: 'tutorial',
      includeBots: false,
      liveConnect: false,
      save,
    })
    // A finished tutorial starts over; an unfinished one carries on where it stopped.
    if (save && engineRef.current && getActiveTutorialStep(engineRef.current).allDone) {
      save = null
      void progress.deleteWorld('tutorial.solo')
      bootEngine({ worldId: 'tutorial-island', mode: 'tutorial', includeBots: false, liveConnect: false })
    }
    setTutorialVisible(true)
    setStarted(true)
    gameSdk.syncParams({ mode: 'tutorial' })
    gameSdk.track('session_start', { worldId: 'tutorial-island', mode: 'tutorial', includeBots: false })
  }

  const startSoloWorld = async (mode: Exclude<GameMode, 'tutorial'>) => {
    audio.unlock()
    if (loadingWorld) return
    // Leaving the tutorial for the open world: keep the tutorial's last state first.
    const current = engineRef.current
    if (startedRef.current && current) progress.saveWorld(current, { remote: 'now' })
    const worldId = `solo-${mode}`
    const save = await loadSaveFor(mode, worldId)
    setIsMultiplayer(false)
    setConnStatus('offline')
    setPanel(null)
    bootEngine({
      worldId,
      mode,
      includeBots: false,
      liveConnect: false,
      save,
    })
    setTutorialVisible(false)
    setStarted(true)
    gameSdk.syncParams({ mode })
    gameSdk.track('session_start', { worldId, mode, includeBots: false })
  }

  const startMultiplayerSession = async (
    worldId: string,
    mode: Exclude<GameMode, 'tutorial'>,
    includeBots: boolean,
  ) => {
    audio.unlock()
    if (loadingWorld) return
    const save = await loadSaveFor(mode, worldId)
    setIsMultiplayer(true)
    setPanel(null)
    bootEngine({ worldId, mode, includeBots, liveConnect: true, save })
    setTutorialVisible(false)
    setStarted(true)
    gameSdk.syncParams({
      world: worldId.startsWith('world-') ? worldId : undefined,
      room: worldId.startsWith('room-') ? worldId.slice(5) : undefined,
      mode,
    })
    gameSdk.track('session_start', { worldId, mode, includeBots })
  }

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    progress.setSettings({ theme: next })
  }

  const handleReturnToMenu = () => {
    if (engineRef.current) progress.saveWorld(engineRef.current, { remote: 'now' })
    mpRef.current?.stop()
    setConnStatus('offline')
    setPanel(null)
    setStarted(false)
  }

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const prev = mousePosRef.current
    if (!prev || Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 2) {
      mousePosRef.current = { x: e.clientX, y: e.clientY }
      mouseActiveRef.current = true
    }
  }

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!started || panel || !engineRef.current || !canvasRef.current) return
    audio.unlock()
    mousePosRef.current = { x: e.clientX, y: e.clientY }
    mouseActiveRef.current = true
    const { tx, ty } = rendererRef.current.screenToTile(
      e.clientX,
      e.clientY,
      canvasRef.current,
    )
    const button = e.button === 2 ? 'right' : 'left'
    setPressedKeys((prev) => ({
      ...prev,
      lmb: button === 'left' ? true : prev.lmb,
      rmb: button === 'right' ? true : prev.rmb,
    }))
    engineRef.current.handleWorldClick(tx, ty, button)
    if (button === 'left') {
      mouseHeldRef.current = true
    }
    setTickVersion((v) => v + 1)
  }

  const handleCanvasWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!started || panel || !engineRef.current) return
    const dir = e.deltaY > 0 ? 1 : -1
    const next = (engineRef.current.player.hotbarIndex + dir + 9) % 9
    engineRef.current.player.hotbarIndex = next
    setTickVersion((v) => v + 1)
  }

  const handleDismissTutorial = () => {
    setTutorialVisible(false)
    try {
      window.localStorage.setItem(TUTORIAL_STORAGE_KEY, '1')
    } catch {
      // ignore storage errors
    }
  }

  const handleEquipItemId = (itemId: string) => {
    const eng = engineRef.current
    if (!eng) return
    const idx = eng.player.inventory.findIndex((it) => it.id === itemId)
    if (idx < 0) return
    if (idx < 9) {
      eng.player.hotbarIndex = idx
    } else {
      const target = eng.player.hotbarIndex
      const tmp = eng.player.inventory[target]
      eng.player.inventory[target] = eng.player.inventory[idx]
      eng.player.inventory[idx] = tmp
    }
    setTickVersion((v) => v + 1)
  }

  const handleCopyInvite = async () => {
    const res = await gameSdk.copyInviteLink({
      world: roomLabel.startsWith('world-') ? roomLabel : undefined,
      room: roomLabel.startsWith('room-') ? roomLabel.slice(5) : undefined,
      mode: engineRef.current?.mode ?? 'survival',
    })
    showToast(res.ok ? 'Invite link copied' : res.url)
  }

  const engine = engineRef.current
  let objectiveAngleRad: number | null = null
  let objectiveLabel: string | null = null
  if (started && engine && engine.mode === 'tutorial' && tutorialVisible && !panel) {
    const tut = getActiveTutorialStep(engine)
    if (tut.step) {
      const b = engine.getTutorialBeacon(tut.step.id)
      if (b) {
        objectiveLabel = b.label
        const dx = b.tx * 16 + 8 - engine.player.x
        const dy = b.ty * 16 + 8 - engine.player.y
        if (Math.hypot(dx, dy) > 12) {
          objectiveAngleRad = Math.atan2(dy, dx)
        }
      }
    }
  }

  // In Discord the name stays locked to the Discord account. While sign-in runs the start
  // buttons wait, so a game never starts under an old guest name. If Discord sign-in
  // fails or times out, the game falls back to a normal guest who can pick a name.
  // A Discord account can come from the Activity sign-in or from the website Discord login.
  const isDiscordAccount =
    sdkState.player.authenticated && sdkState.player.userId.startsWith('discord:')
  const discordPending = discordStatus === 'connecting'
  const titleNameFromDiscord = isDiscordAccount || (inDiscord && discordStatus !== 'failed')
  const titleName = discordPending ? 'Signing in…' : sdkState.player.displayName

  return (
    <div style={{ width: '100vw', height: '100vh', position: 'relative', overflow: 'hidden' }}>
      <canvas
        ref={canvasRef}
        onPointerMove={handleCanvasPointerMove}
        onPointerDown={handleCanvasPointerDown}
        onWheel={handleCanvasWheel}
        onContextMenu={(e) => e.preventDefault()}
        style={{
          display: 'block',
          width: '100%',
          height: '100%',
          touchAction: 'none',
          cursor: started && !panel ? 'default' : 'default',
        }}
      />

      {!started && engine && (
        <TitleOverlay
          playerName={titleName}
          nameFromFreebuff={sdkState.player.authenticated && !isDiscordAccount}
          profile={progress.profile}
          loadingSlot={loadingWorld ?? (discordPending ? 'discord' : null)}
          boardsKey={`${sdkState.ready ? sdkState.player.userId : 'anon'}:${progress.scoresVersion}`}
          initialRoom={
            sdkState.params.room
              ? `room-${sdkState.params.room}`
              : discordRoomCode(discordUser?.channelId)
                ? `room-${discordRoomCode(discordUser?.channelId)}`
                : undefined
          }
          nameFromDiscord={titleNameFromDiscord}
          avatarUrl={discordUser?.avatarUrl ?? null}
          discordLoginUrl={
            !inDiscord && !sdkState.inIframe && !sdkState.player.authenticated && discordClientId()
              ? '/api/discord/login'
              : undefined
          }
          initialMode={
            sdkState.params.mode === 'score_rush' ||
            sdkState.params.mode === 'creative' ||
            sdkState.params.mode === 'survival'
              ? sdkState.params.mode
              : undefined
          }
          autoFullscreen={sdkState.autoFullscreenRequested}
          theme={theme}
          onToggleTheme={toggleTheme}
          onPlayPublic={(mode, bots) => startMultiplayerSession('world-main', mode, bots)}
          onPlayPrivate={(code, mode, bots) =>
            startMultiplayerSession(`room-${code}`, mode, bots)
          }
          onChangeName={(name) => {
            if (!titleNameFromDiscord) void gameSdk.setDisplayName(name)
          }}
          onRequestFullscreen={() => gameSdk.requestFullscreen('inline')}
        />
      )}

      {started && engine && (
        <Hud
          engine={engine}
          renderer={rendererRef.current}
          tickVersion={tickVersion}
          activePanel={panel}
          roomLabel={roomLabel}
          connectionStatus={connStatus}
          isMultiplayer={isMultiplayer}
          muted={muted}
          musicOn={musicOn}
          theme={theme}
          isTouch={isTouch}
          onOpenPanel={(p) => {
            if (p === 'craft') {
              if (panel === 'craft') setPanel(null)
              else openCraftingPanel('hand')
              return
            }
            setPanel((cur) => (cur === p ? null : p))
          }}
          onSelectHotbar={(idx) => {
            engine.player.hotbarIndex = idx
            setTickVersion((v) => v + 1)
          }}
          onCopyInvite={() => void handleCopyInvite()}
          onReturnToMenu={handleReturnToMenu}
          onToggleMute={() => {
            const next = !muted
            setMuted(next)
            audio.setMuted(next)
            progress.setSettings({ muted: next })
          }}
          onToggleMusic={() => {
            const next = !musicOn
            setMusicOn(next)
            audio.setMusicEnabled(next)
            progress.setSettings({ music: next })
          }}
          onToggleTheme={toggleTheme}
          onFullscreen={() => gameSdk.requestFullscreen('inline')}
          onSendChat={(text) => {
            engine.sendPlayerChat(text)
            setTickVersion((v) => v + 1)
          }}
          onTouchInput={(key, pressed) => {
            if (key === 'interact' && pressed) interactOnceRef.current = true
            else inputRef.current[key] = pressed
          }}
        />
      )}

      {started && engine && engine.mode === 'tutorial' && tutorialVisible && !panel && (
        <TutorialCard
          engine={engine}
          pressedKeys={pressedKeys}
          objectiveAngleRad={objectiveAngleRad}
          objectiveLabel={objectiveLabel}
          isTouch={isTouch}
          onDismiss={handleDismissTutorial}
          onEquipItemId={handleEquipItemId}
          onOpenCraft={() => openCraftingPanel('hand')}
          onStartOpenWorld={() => startSoloWorld('survival')}
        />
      )}

      {started && engine && panel === 'help' && (
        <HelpModal
          pressedKeys={pressedKeys}
          onClose={() => setPanel(null)}
          onStartTutorialIsland={startTutorial}
        />
      )}

      {started && engine && panel && panel !== 'help' && (
        <GamePanels
          panel={panel}
          engine={engine}
          renderer={rendererRef.current}
          station={station}
          activeChest={activeChest}
          tickVersion={tickVersion}
          boardsKey={`${sdkState.player.userId}:${progress.scoresVersion}`}
          onSelectStation={setStation}
          onCraft={(id) => {
            if (engine.craftForPlayer(id)) {
              setTickVersion((v) => v + 1)
            }
          }}
          onTrade={(id) => {
            if (engine.executeTraderOffer(id)) {
              setTickVersion((v) => v + 1)
            }
          }}
          onEquipOrUse={(idx) => {
            if (idx < 0) {
              setTickVersion((v) => v + 1)
              return
            }
            const item = engine.player.inventory[idx]
            if (!item) return
            const def = getItemDef(item.id)
            if (def.category === 'food' || def.category === 'potion' || def.category === 'armor') {
              engine.consumeItem(engine.player, item.id)
            } else if (idx >= 9) {
              const target = engine.player.hotbarIndex
              const tmp = engine.player.inventory[target]
              engine.player.inventory[target] = item
              engine.player.inventory[idx] = tmp
            } else {
              engine.player.hotbarIndex = idx
            }
            setTickVersion((v) => v + 1)
          }}
          onClose={() => setPanel(null)}
        />
      )}

      {started && feedback && (
        <FeedbackModal
          title={feedback.title}
          subtitle={feedback.subtitle}
          context={feedback.context}
          subscribed={sdkState.subscribed}
          onSubmit={(rep) => void gameSdk.submitFeedback(rep)}
          onSubscribe={() => {
            gameSdk.promptSubscribe('Get notified when new Adventures of the Almighty bosses and biomes drop')
            showToast('Subscribed to updates')
          }}
          onClose={() => setFeedback(null)}
        />
      )}

      {toast && (
        <div
          className="mc-outline-text"
          role="status"
          style={{
            position: 'fixed',
            bottom: 132,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 60,
            fontSize: 13,
            fontWeight: 700,
            color: '#ffe156',
            pointerEvents: 'none',
            textAlign: 'center',
            whiteSpace: 'nowrap',
          }}
        >
          {toast}
        </div>
      )}
    </div>
  )
}

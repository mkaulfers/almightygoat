// Performance benchmark for Minicraft+ Skyward:
// Verifies 9-plane chunk generation + 1-minute (1,200 ticks @ 20 Hz) world/bot/boss simulation stays well under 4 ms/step!
import { GameEngine, type InputState } from '../src/game/engine'

const IDLE: InputState = {
  up: false,
  down: false,
  left: false,
  right: false,
  sprint: false,
  action: false,
  interact: false,
}

const t0 = performance.now()
const engine = new GameEngine({ seed: 'bench-seed', includeBots: true })
const worldgenMs = performance.now() - t0

const TICKS = 1200 // 60 simulated seconds @ 20 Hz
const stepTimes: number[] = []
const simStart = performance.now()
for (let i = 0; i < TICKS; i++) {
  const s = performance.now()
  engine.step(0.05, IDLE)
  stepTimes.push(performance.now() - s)
}
const totalSimMs = performance.now() - simStart
stepTimes.sort((a, b) => a - b)
const avgMs = totalSimMs / TICKS
const p95Ms = stepTimes[Math.floor(TICKS * 0.95)]
const maxMs = stepTimes[TICKS - 1]

console.log(
  JSON.stringify(
    {
      worldgen9PlanesMs: Number(worldgenMs.toFixed(2)),
      ticks: TICKS,
      totalSimMs: Number(totalSimMs.toFixed(2)),
      avgStepMs: Number(avgMs.toFixed(4)),
      p95StepMs: Number(p95Ms.toFixed(4)),
      maxStepMs: Number(maxMs.toFixed(4)),
      botsActive: engine.bots.length,
      mobsActive: engine.mobs.length,
      tileDiffsApplied: engine.world.revision,
    },
    null,
    2,
  ),
)

if (avgMs >= 4.0) {
  console.error(`FAIL: avg step ${avgMs.toFixed(3)} ms >= 4.0 ms budget`)
  process.exit(1)
}
console.log(`PASS: avg step ${avgMs.toFixed(4)} ms (< 4.0 ms budget)`)

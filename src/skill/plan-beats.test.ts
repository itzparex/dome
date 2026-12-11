import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { contrastRatio, parseColor } from '../main/presets/preset-catalog'
import { frameCount } from '../renderer/viewer/project-time'

type PlannedWord = { word: string; start: number; end: number }

type PlannedScene = {
  index: number
  id: string
  part: 'hook' | 'setup' | 'body' | 'proof' | 'cta'
  layout: string
  calloutQuadrant: string
  suppressCaption: boolean
  duration: number
  frames: number
  overlapIn: number
  overlapOut: number
  soloDuration: number
  soloFrames: number
  sceneTimelineStart: number
  sceneTimelineEnd: number
  words: PlannedWord[]
  captionFrom: number | null
  captionTo: number | null
  cps: number
  cpsWarning: boolean
}

type BeatPlan = {
  version: number
  aspect: '9:16' | '16:9' | '1:1'
  size: { w: number; h: number }
  fps: 30 | 60
  safeZone: { enabled: boolean; xMin: number; xMax: number; yMin: number; yMax: number }
  crossfadeSec: number
  targetBeatSec: number
  totalDurationSec: number
  palette: { bg: string; surface: string; text: string; accent: string; pillBg: string }
  paletteNote: string | null
  transitions: Array<{ kind: 'crossfade'; duration: number }>
  scenes: PlannedScene[]
}

const SCRIPT_PATH = resolve('skills/dome/plan-beats.mjs')
const SCENE_FRAMES_PATH = resolve('skills/dome/scene-frames.mjs')

const temps: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function snapshotTree(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, rel: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = rel ? `${rel}/${ent.name}` : ent.name
      out.push(`${ent.isDirectory() ? 'D' : 'F'}:${p}`)
      if (ent.isDirectory()) walk(join(dir, ent.name), p)
    }
  }
  walk(root, '')
  return out
}

function minContrast(fg: string, bg: string): number {
  const f = parseColor(fg)
  const b = parseColor(bg)
  expect(f, `invalid color ${fg}`).not.toBeNull()
  expect(b, `invalid color ${bg}`).not.toBeNull()
  return contrastRatio(f!, b!)
}

async function importStandalonePlanBeats() {
  const standalone = makeTemp('dome-plan-standalone-')
  cpSync(SCRIPT_PATH, join(standalone, 'plan-beats.mjs'))
  cpSync(SCENE_FRAMES_PATH, join(standalone, 'scene-frames.mjs'))
  const mod = (await import(pathToFileURL(join(standalone, 'plan-beats.mjs')).href)) as {
    planProjectBeats: (opts: {
      projectDir: string
      fps?: number
      aspect?: '9:16' | '16:9' | '1:1'
      crossfadeSec?: number
      targetBeatSec?: number
    }) => Promise<BeatPlan>
  }
  return { mod, scriptPath: join(standalone, 'plan-beats.mjs'), standaloneRoot: standalone }
}

describe('plan-beats.mjs — standalone CLI, containment, and priority hierarchy', () => {
  it('runs standalone outside the repo with zero src/ imports or npm dependencies, handles --help and bad args', async () => {
    const rawSource = readFileSync(SCRIPT_PATH, 'utf8')
    expect(rawSource).not.toMatch(/from\s+['"][^'"]*src\//)
    expect(rawSource).not.toMatch(/require\(['"][^'"]*src\//)

    const { scriptPath, standaloneRoot } = await importStandalonePlanBeats()

    const help = spawnSync('node', [scriptPath, '--help'], { cwd: standaloneRoot, encoding: 'utf8', timeout: 15_000 })
    expect(help.status).toBe(0)
    expect(help.stdout).toMatch(/Usage:/i)

    for (const badArgs of [
      [],
      ['--project'],
      ['--project', standaloneRoot, '--fps', '24'],
      ['--project', standaloneRoot, '--aspect', '4:3'],
      ['--project', standaloneRoot, '--crossfade', '-0.5'],
      ['--project', standaloneRoot, '--target-beat', '0'],
      ['--project', standaloneRoot, '--bogus'],
    ]) {
      const bad = spawnSync('node', [scriptPath, ...badArgs], { cwd: standaloneRoot, encoding: 'utf8', timeout: 15_000 })
      expect(bad.status, `args=${JSON.stringify(badArgs)}`).toBe(2)
    }
  })

  it('honors Locked (.dome/review.json) > Override > Auto inference, safeZone bounds, and symlink containment', async () => {
    const { mod, scriptPath } = await importStandalonePlanBeats()
    const proj = makeTemp('dome-plan-prio-')
    const outside = makeTemp('dome-plan-outside-')

    // Auto-inference from dominant 16:9 video in assets.json -> 16:9, fps 30
    writeFileSync(
      join(proj, 'assets.json'),
      JSON.stringify({
        version: 1,
        project: { size: { w: 1920, h: 1080 }, fps: 30 },
        media: [
          { file: 'demo.mp4', kind: 'video', role: 'footage', duration: 12.0, width: 1920, height: 1080 },
          { file: 'cut.mp4', kind: 'video', role: 'footage', duration: 2.0, width: 1080, height: 1920 },
        ],
        missing: [],
      }),
    )

    const autoPlan = await mod.planProjectBeats({ projectDir: proj })
    expect(autoPlan.aspect).toBe('16:9')
    expect(autoPlan.size).toEqual({ w: 1920, h: 1080 })
    expect(autoPlan.fps).toBe(30)
    expect(autoPlan.safeZone.enabled).toBe(false)

    // Default 9:16 when no video dimensions exist in assets.json
    const noVideoProj = makeTemp('dome-plan-916-')
    const defaultPlan = await mod.planProjectBeats({ projectDir: noVideoProj })
    expect(defaultPlan.aspect).toBe('9:16')
    expect(defaultPlan.size).toEqual({ w: 1080, h: 1920 })
    expect(defaultPlan.fps).toBe(30)
    expect(defaultPlan.safeZone).toMatchObject({ enabled: true, xMin: 90, xMax: 890, yMin: 260, yMax: 1420 })

    // Explicit Override beats Auto inference when unlocked
    const overridePlan = await mod.planProjectBeats({ projectDir: proj, aspect: '9:16', fps: 60, crossfadeSec: 0.3 })
    expect(overridePlan.aspect).toBe('9:16')
    expect(overridePlan.size).toEqual({ w: 1080, h: 1920 })
    expect(overridePlan.fps).toBe(60)
    expect(overridePlan.safeZone).toMatchObject({ enabled: true, xMin: 90, xMax: 890, yMin: 260, yMax: 1420 })

    // Locked .dome/review.json beats BOTH explicit Override AND Auto inference
    mkdirSync(join(proj, '.dome'), { recursive: true })
    writeFileSync(
      join(proj, '.dome', 'review.json'),
      JSON.stringify({
        version: 1,
        locked: true,
        selectedVariant: 'snappy',
        knobs: {
          style: 'aroll-broll-captions',
          aspect: '9:16',
          fps: 60,
          safeZone: true,
          captionY: 72,
          captionScale: 100,
          crossfadeSec: 0.5,
          musicVolume: 20,
          captionPreset: 'karaoke',
          motionPreset: 'spring-scale',
          framingPreset: 'callout-pill',
        },
        size: { w: 1080, h: 1920 },
        variant: { id: 'snappy', label: 'Fast Cut', targetBeatSec: 2.6, crossfadeSec: 0.5 },
      }),
    )

    const lockedPlan = await mod.planProjectBeats({
      projectDir: proj,
      aspect: '16:9',
      fps: 30,
      crossfadeSec: 0.1,
    })
    expect(lockedPlan.aspect).toBe('9:16')
    expect(lockedPlan.size).toEqual({ w: 1080, h: 1920 })
    expect(lockedPlan.fps).toBe(60)
    expect(lockedPlan.crossfadeSec).toBe(0.5)
    expect(lockedPlan.safeZone).toMatchObject({ enabled: true, xMin: 90, xMax: 890, yMin: 260, yMax: 1420 })

    // CLI outputs valid JSON to stdout
    const cli = spawnSync('node', [scriptPath, '--project', proj], { encoding: 'utf8', timeout: 15_000 })
    expect(cli.status, cli.stderr).toBe(0)
    const cliJson = JSON.parse(cli.stdout) as BeatPlan
    expect(cliJson.fps).toBe(60)
    expect(cliJson.aspect).toBe('9:16')

    // Escaping symlink containment check
    const secret = join(outside, 'secret.json')
    writeFileSync(secret, JSON.stringify({ bg: '#000000', text: '#ffffff', accent: '#38bdf8' }))
    symlinkSync(secret, join(proj, 'brand.json'))
    await expect(mod.planProjectBeats({ projectDir: proj })).rejects.toThrow(/escapes|inside/i)
  })

  it('verifies WCAG >= 3.0 palette contrast and auto-adjusts low-contrast brand.json pairs with an explicit paletteNote', async () => {
    const { mod } = await importStandalonePlanBeats()

    // Case 1: High-contrast brand.json preserved
    const goodDir = makeTemp('dome-plan-brand-ok-')
    writeFileSync(
      join(goodDir, 'brand.json'),
      JSON.stringify({ bg: '#0f172a', surface: '#1e293b', text: '#f8fafc', accent: '#38bdf8', pillBg: '#020617' }),
    )
    const good = await mod.planProjectBeats({ projectDir: goodDir })
    expect(good.palette).toEqual({
      bg: '#0f172a',
      surface: '#1e293b',
      text: '#f8fafc',
      accent: '#38bdf8',
      pillBg: '#020617',
    })
    expect(minContrast(good.palette.text, good.palette.bg)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(good.palette.text, good.palette.surface)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(good.palette.text, good.palette.pillBg)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(good.palette.accent, good.palette.bg)).toBeGreaterThanOrEqual(3.0)

    // Case 2: Low-contrast brand.json auto-adjusted with explicit paletteNote
    const badDir = makeTemp('dome-plan-brand-low-')
    writeFileSync(
      join(badDir, 'brand.json'),
      JSON.stringify({ bg: '#111111', surface: '#171717', text: '#1c1c1c', accent: '#222222', pillBg: '#141414' }),
    )
    const adjusted = await mod.planProjectBeats({ projectDir: badDir })
    expect(minContrast(adjusted.palette.text, adjusted.palette.bg)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(adjusted.palette.text, adjusted.palette.surface)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(adjusted.palette.text, adjusted.palette.pillBg)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(adjusted.palette.accent, adjusted.palette.bg)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(adjusted.palette.accent, adjusted.palette.surface)).toBeGreaterThanOrEqual(3.0)
    expect(minContrast(adjusted.palette.accent, adjusted.palette.pillBg)).toBeGreaterThanOrEqual(3.0)
    expect(typeof adjusted.paletteNote).toBe('string')
    expect(adjusted.paletteNote!.length).toBeGreaterThan(10)
  })
})

describe('plan-beats.mjs — Phrase-Boundary Cut Segmentation, xfade clock, CPS, and silent fallback', () => {
  it('cuts strictly at phrase pauses/punctuation, avoids mid-phrase cuts and < 0.10s word clamps, tracks xfade clock, and assigns varied non-repeating roles/layouts', async () => {
    const { mod } = await importStandalonePlanBeats()
    const proj = makeTemp('dome-plan-phrases-')
    mkdirSync(join(proj, '.dome-cache', 'whisper'), { recursive: true })

    // Build 4 phrases with dense mid-phrase runs (0.02s gaps) and clear phrase pauses (>= 0.18s) + punctuation.
    // Naive fixed 3.5s cuts would chop right inside phrases!
    const phrase1 = [
      { word: 'Stop', start: 0.10, end: 0.42 },
      { word: 'shipping', start: 0.44, end: 0.88 },
      { word: 'broken', start: 0.90, end: 1.32 },
      { word: 'promo', start: 1.34, end: 1.78 },
      { word: 'videos', start: 1.80, end: 2.24 },
      { word: 'every', start: 2.26, end: 2.62 },
      { word: 'week.', start: 2.64, end: 2.95 },
    ]
    // Pause: 2.95 -> 3.25 (0.30s)
    const phrase2 = [
      { word: 'DOME', start: 3.25, end: 3.65 },
      { word: 'locks', start: 3.67, end: 4.05 },
      { word: 'every', start: 4.07, end: 4.42 },
      { word: 'single', start: 4.44, end: 4.86 },
      { word: 'frame', start: 4.88, end: 5.30 },
      { word: 'rate', start: 5.32, end: 5.70 },
      { word: 'and', start: 5.72, end: 5.95 },
      { word: 'cut', start: 5.97, end: 6.32 },
      { word: 'point', start: 6.34, end: 6.72 },
      { word: 'automatically.', start: 6.74, end: 7.35 },
    ]
    // Pause: 7.35 -> 7.62 (0.27s)
    const phrase3 = [
      { word: 'Your', start: 7.62, end: 7.88 },
      { word: 'captions', start: 7.90, end: 8.38 },
      { word: 'land', start: 8.40, end: 8.75 },
      { word: 'right', start: 8.77, end: 9.10 },
      { word: 'on', start: 9.12, end: 9.32 },
      { word: 'beat.', start: 9.34, end: 9.75 },
    ]
    // Pause: 9.75 -> 10.02 (0.27s)
    const phrase4 = [
      { word: 'Try', start: 10.02, end: 10.30 },
      { word: 'it', start: 10.32, end: 10.50 },
      { word: 'on', start: 10.52, end: 10.72 },
      { word: 'your', start: 10.74, end: 11.02 },
      { word: 'next', start: 11.04, end: 11.40 },
      { word: 'launch', start: 11.42, end: 11.88 },
      { word: 'today!', start: 11.90, end: 12.40 },
    ]
    const allWords = [...phrase1, ...phrase2, ...phrase3, ...phrase4]

    writeFileSync(
      join(proj, '.dome-cache', 'whisper', 'abc123.json'),
      JSON.stringify({
        version: 2,
        file: 'vo-promo.wav',
        segments: [{ start: 0.1, end: 12.4, text: allWords.map((w) => w.word).join(' ') }],
        words: allWords,
      }),
    )

    const crossfadeSec = 0.4
    const before = snapshotTree(proj)
    const plan = await mod.planProjectBeats({ projectDir: proj, fps: 30, crossfadeSec, targetBeatSec: 3.4 })
    expect(snapshotTree(proj)).toEqual(before) // Zero files written!

    expect(plan.scenes.length).toBeGreaterThanOrEqual(3)
    expect(plan.transitions).toHaveLength(plan.scenes.length - 1)

    // Verify sceneLength & soloSceneLength + xfade sceneTimelineStart + word monotonicity + phrase boundaries
    let expectedStart = 0
    const reassembledWords: string[] = []
    for (let i = 0; i < plan.scenes.length; i++) {
      const s = plan.scenes[i]
      const frames = frameCount(s.duration, plan.fps)
      expect(frames).toBeGreaterThanOrEqual(60)
      expect(frames).toBeLessThanOrEqual(180)
      const solo = s.duration - s.overlapIn - s.overlapOut
      expect(frameCount(solo, plan.fps)).toBeGreaterThanOrEqual(60)

      expect(s.sceneTimelineStart).toBeCloseTo(expectedStart, 3)
      expectedStart += s.duration - (i < plan.scenes.length - 1 ? crossfadeSec : 0)

      // No two adjacent scenes repeat part, layout, or calloutQuadrant
      if (i > 0) {
        expect(s.part).not.toBe(plan.scenes[i - 1].part)
        expect(s.layout).not.toBe(plan.scenes[i - 1].layout)
        expect(s.calloutQuadrant).not.toBe(plan.scenes[i - 1].calloutQuadrant)
      }

      // Check local words monotonic, inside [0, duration], never clamped < 0.10s
      let prevStart = -Infinity
      for (const w of s.words) {
        expect(w.start).toBeGreaterThanOrEqual(0)
        expect(w.end).toBeLessThanOrEqual(s.duration + 1e-6)
        expect(w.start).toBeGreaterThanOrEqual(prevStart)
        expect(w.end - w.start).toBeGreaterThanOrEqual(0.1)
        prevStart = w.start
        reassembledWords.push(w.word)
      }

      if (s.words.length > 0) {
        // Cut boundaries respect sentence ends (every scene except possibly forced splits ends on punctuation)
        expect(s.words[s.words.length - 1].word).toMatch(/[.!]$/)
        const first = s.words[0]
        const last = s.words[s.words.length - 1]
        expect(s.captionFrom).toBeCloseTo(Math.max(0, first.start - 0.08), 3)
        expect(s.captionTo).toBeCloseTo(Math.min(s.duration, last.end + 0.25), 3)
      }
    }

    // Every single input word preserved without duplication or omission
    expect(reassembledWords).toEqual(allWords.map((w) => w.word))

    // Hook & CTA suppressCaption === true, middle beats === false
    expect(plan.scenes[0].part).toBe('hook')
    expect(plan.scenes[0].suppressCaption).toBe(true)
    expect(plan.scenes[plan.scenes.length - 1].part).toBe('cta')
    expect(plan.scenes[plan.scenes.length - 1].suppressCaption).toBe(true)
    for (let i = 1; i < plan.scenes.length - 1; i++) {
      expect(plan.scenes[i].suppressCaption).toBe(false)
    }

    // Varied non-metronomic durations
    const durs = plan.scenes.map((s) => s.duration)
    expect(Math.max(...durs) - Math.min(...durs)).toBeGreaterThan(0.15)
  })

  it('flags cpsWarning (> 17 CPS) on rapid speech bursts and handles silent/music-only fallback with zero writes', async () => {
    const { mod } = await importStandalonePlanBeats()

    // Rapid burst exceeding 17 CPS
    const fastProj = makeTemp('dome-plan-fast-cps-')
    mkdirSync(join(fastProj, '.dome-cache', 'whisper'), { recursive: true })
    const rapidWords: PlannedWord[] = [
      { word: 'Supercalifragilistic', start: 0.20, end: 0.55 },
      { word: 'documentation', start: 0.57, end: 0.92 },
      { word: 'verification', start: 0.94, end: 1.29 },
      { word: 'orchestration', start: 1.31, end: 1.66 },
      { word: 'pipeline.', start: 1.68, end: 2.00 },
    ]
    writeFileSync(join(fastProj, '.dome-cache', 'whisper', 'fast.json'), JSON.stringify({ version: 2, words: rapidWords }))
    const fastPlan = await mod.planProjectBeats({ projectDir: fastProj, crossfadeSec: 0 })
    expect(fastPlan.scenes[0].cps).toBeGreaterThan(17)
    expect(fastPlan.scenes[0].cpsWarning).toBe(true)

    // Silent / music-only fallback (no whisper cache)
    const silentProj = makeTemp('dome-plan-silent-')
    writeFileSync(
      join(silentProj, 'assets.json'),
      JSON.stringify({
        version: 1,
        media: [{ file: 'music-bed.mp3', kind: 'audio', role: 'music', duration: 11.4 }],
        missing: [],
      }),
    )
    const before = snapshotTree(silentProj)
    const silentPlan = await mod.planProjectBeats({ projectDir: silentProj, crossfadeSec: 0.4 })
    expect(snapshotTree(silentProj)).toEqual(before)

    expect(silentPlan.scenes.length).toBeGreaterThanOrEqual(2)
    for (const s of silentPlan.scenes) {
      expect(frameCount(s.duration, silentPlan.fps)).toBeGreaterThanOrEqual(60)
      expect(frameCount(s.duration, silentPlan.fps)).toBeLessThanOrEqual(180)
      expect(frameCount(s.duration - s.overlapIn - s.overlapOut, silentPlan.fps)).toBeGreaterThanOrEqual(60)
      expect(s.words).toEqual([])
      expect(s.cpsWarning).toBe(false)
    }
    if (silentPlan.scenes.length >= 3) {
      const durs = silentPlan.scenes.map((s) => s.duration)
      expect(Math.max(...durs) - Math.min(...durs)).toBeGreaterThan(0.15)
    }
  })

  it('keeps soloSceneLength >= 2s, transitions aligned, and totalDurationSec exact when trailing media exceeds speechEnd + 2.5s under crossfade', async () => {
    const { mod } = await importStandalonePlanBeats()
    const proj = makeTemp('dome-plan-tail-xfade-')
    mkdirSync(join(proj, '.dome-cache', 'whisper'), { recursive: true })

    const words: PlannedWord[] = [
      { word: 'First', start: 0.15, end: 0.65 },
      { word: 'spoken', start: 0.67, end: 1.25 },
      { word: 'beat.', start: 1.27, end: 2.15 },
      // Pause >= 0.18s
      { word: 'Second', start: 2.45, end: 3.10 },
      { word: 'spoken', start: 3.12, end: 3.90 },
      { word: 'phrase', start: 3.92, end: 4.45 },
      { word: 'ends.', start: 4.47, end: 5.00 },
    ]
    writeFileSync(
      join(proj, '.dome-cache', 'whisper', 'vo.json'),
      JSON.stringify({ version: 2, file: 'vo.wav', words }),
    )
    writeFileSync(
      join(proj, 'assets.json'),
      JSON.stringify({
        version: 1,
        media: [{ file: 'vo.wav', kind: 'audio', role: 'voiceover', duration: 10.0 }],
        missing: [],
      }),
    )

    const plan = await mod.planProjectBeats({
      projectDir: proj,
      fps: 30,
      crossfadeSec: 0.4,
      targetBeatSec: 2.5,
    })

    expect(plan.scenes.length).toBeGreaterThanOrEqual(3)
    expect(plan.transitions).toHaveLength(plan.scenes.length - 1)
    expect(plan.totalDurationSec).toBeCloseTo(plan.scenes[plan.scenes.length - 1].sceneTimelineEnd, 3)

    let expectedStart = 0
    for (let i = 0; i < plan.scenes.length; i++) {
      const s = plan.scenes[i]
      const expectedIn = i > 0 ? plan.transitions[i - 1].duration : 0
      const expectedOut = i < plan.scenes.length - 1 ? plan.transitions[i].duration : 0
      expect(s.overlapIn).toBe(expectedIn)
      expect(s.overlapOut).toBe(expectedOut)
      expect(s.sceneTimelineStart).toBeCloseTo(expectedStart, 3)
      expectedStart = s.sceneTimelineStart + s.duration - expectedOut

      expect(frameCount(s.duration, plan.fps)).toBeGreaterThanOrEqual(60)
      expect(frameCount(s.duration, plan.fps)).toBeLessThanOrEqual(180)
      const solo = s.duration - expectedIn - expectedOut
      expect(frameCount(solo, plan.fps)).toBeGreaterThanOrEqual(60)
      expect(s.soloFrames).toBeGreaterThanOrEqual(60)
    }
  })
})

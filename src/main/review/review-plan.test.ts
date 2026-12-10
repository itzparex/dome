import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findTier2LimitViolation } from '../scene-sandbox'
import { frameCount } from '../../renderer/viewer/project-time'
import {
  inspectReviewGate,
  PACING_VARIANTS,
  readLockedReviewSummary,
  REVIEW_ASPECTS,
  REVIEW_STYLES,
  saveReviewGate,
  type ReviewKnobs,
} from './review-plan'

const makeMedia = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], {
    stdio: 'pipe',
    timeout: 30_000,
  })

function makeWav(seconds: number): Buffer {
  const rate = 8000
  const n = Math.round(rate * seconds)
  const b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0)
  b.writeUInt32LE(36 + n * 2, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24)
  b.writeUInt32LE(rate * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 18000), 44 + i * 2)
  return b
}

const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-review-plan-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('review-plan constants', () => {
  it('exports the exact supported styles, pacing variants, and aspect ratios', () => {
    expect(REVIEW_STYLES).toEqual(['screen-share-promo', 'kinetic-typography', 'aroll-broll-captions'])
    expect(PACING_VARIANTS).toEqual(['snappy', 'balanced', 'editorial'])
    expect(REVIEW_ASPECTS).toEqual(['9:16', '16:9', '1:1'])
  })
})

describe('inspectReviewGate and saveReviewGate', () => {
  it('works in SET_UP state without writing project.json, generates real sprites, infers style, and surfaces corrupt media warnings', async () => {
    const dir = makeTempDir()
    makeMedia(
      ['-f', 'lavfi', '-i', 'color=c=#d9534f:size=360x640:rate=30:duration=2', '-f', 'lavfi', '-i', 'color=c=#2e86de:size=360x640:rate=30:duration=2', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'],
      join(dir, 'clip.mp4'),
    )
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#68b86b:size=360x640:duration=0.1', '-frames:v', '1'], join(dir, 'card.png'))
    const voBuf = makeWav(4)
    writeFileSync(join(dir, 'vo-intro.wav'), voBuf)
    writeFileSync(join(dir, 'corrupt.mp4'), 'not-a-valid-mp4')

    // Pre-seed cached v2 Whisper transcript for vo-intro.wav
    const sha = createHash('sha256').update(voBuf).digest('hex')
    mkdirSync(join(dir, '.dome-cache', 'whisper'), { recursive: true })
    writeFileSync(
      join(dir, '.dome-cache', 'whisper', `${sha}.json`),
      JSON.stringify({
        version: 2,
        file: 'vo-intro.wav',
        promptHash: null,
        scriptHash: null,
        segments: [{ start: 0, end: 4, text: 'Welcome to DOME review gate.' }],
        words: [
          { word: 'Welcome', start: 0.1, end: 0.5 },
          { word: 'to', start: 0.5, end: 0.8 },
          { word: 'DOME', start: 0.8, end: 1.5 },
          { word: 'review', start: 2.0, end: 2.8 },
          { word: 'gate.', start: 2.8, end: 3.7 },
        ],
      }),
    )

    const inspection = await inspectReviewGate(dir)
    expect(existsSync(join(dir, 'project.json'))).toBe(false)
    expect(inspection.hasProjectJson).toBe(false)
    expect(inspection.projectLocked).toEqual({ size: null, aspect: null, fps: null })
    expect(inspection.size).toEqual({ w: 1080, h: 1920 })

    // video + voiceover audio + >= 2 visual assets -> aroll-broll-captions
    expect(inspection.knobs).toEqual({
      style: 'aroll-broll-captions',
      aspect: '9:16',
      fps: 30,
      safeZone: true,
      captionY: 72,
      captionScale: 100,
      crossfadeSec: 0.4,
      musicVolume: 25,
      captionPreset: 'auto',
      motionPreset: 'auto',
      framingPreset: 'auto',
    })

    // Corrupt media recorded as hard blocker (plus warning) without crashing inspection
    expect(inspection.warnings.some((w) => w.includes('corrupt.mp4'))).toBe(true)
    expect(inspection.blockers).toEqual([
      {
        file: 'corrupt.mp4',
        code: 'corrupt-media',
        summary: 'corrupt.mp4 cannot be read because the file appears damaged or unsupported.',
        action: 'Replace or remove corrupt.mp4 in the Project folder to continue.',
      },
    ])

    // saveReviewGate must fail closed and never write .dome/review.json while corrupt media exists
    await expect(
      saveReviewGate(dir, { selectedVariant: 'balanced', knobs: inspection.knobs, locked: true }),
    ).rejects.toThrow(/corrupt\.mp4 cannot be read/)
    expect(existsSync(join(dir, '.dome', 'review.json'))).toBe(false)

    // Real video sprite & still samples generated
    expect(inspection.frames.videos).toHaveLength(1)
    expect(inspection.frames.videos[0].spriteUrl).toMatch(/^\/project\/\.dome-cache\/sprites\/[a-f0-9]{64}\.jpg$/)
    const spriteKey = inspection.frames.videos[0].sprite.key
    expect(existsSync(join(dir, '.dome-cache', 'sprites', `${spriteKey}.jpg`))).toBe(true)
    expect(existsSync(join(dir, '.dome-cache', 'sprites', `${spriteKey}.json`))).toBe(true)
    expect(inspection.frames.images).toHaveLength(1)
    expect(inspection.frames.images[0].url).toBe('/project/card.png')
    expect(inspection.frames.audio).toHaveLength(1)
    expect(inspection.frames.audio[0].transcriptText).toBe('Welcome to DOME review gate.')

    const videoSamples = inspection.frames.samples.filter((s) => s.kind === 'video')
    const imageSamples = inspection.frames.samples.filter((s) => s.kind === 'image')
    expect(videoSamples.length).toBeGreaterThanOrEqual(4)
    expect(imageSamples).toHaveLength(1)
    for (const vs of videoSamples) {
      expect(vs.spriteRect).toBeDefined()
      expect(vs.spriteRect!.sw).toBeGreaterThan(0)
      expect(vs.spriteRect!.sh).toBeGreaterThan(0)
    }

    // 3 variants differ cleanly and enforce sceneLength, soloSceneLength, and <= 2 Tier 2 beats
    expect(inspection.variants.map((v) => v.id)).toEqual(['snappy', 'balanced', 'editorial'])
    const counts = inspection.variants.map((v) => v.beats.length)
    expect(counts[0]).toBeGreaterThan(counts[1])
    expect(counts[1]).toBeGreaterThan(counts[2])

    for (const v of inspection.variants) {
      expect(findTier2LimitViolation(v.beats.map((b) => b.file))).toBeNull()
      expect(v.beats.filter((b) => b.tier === 'tier2').length).toBeLessThanOrEqual(2)
      for (const b of v.beats) {
        expect(b.frames).toBe(frameCount(b.durationSec, 30))
        expect(b.frames).toBeGreaterThanOrEqual(60)
        expect(b.frames).toBeLessThanOrEqual(180)
        expect(b.soloFrames).toBeGreaterThanOrEqual(60)
        expect(b.durationSec - b.overlapInSec - b.overlapOutSec).toBeGreaterThanOrEqual(2.0 - 1e-6)
        expect(b.assetFile).toBeTruthy()
        expect(b.sampleId).toBeTruthy()
      }
    }
  }, 60_000)

  it('enforces sceneLength and soloSceneLength across all crossfade values (0..0.8) and both fps (30 | 60)', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'vo-line.wav'), makeWav(14))

    for (const fps of [30, 60] as const) {
      for (const crossfadeSec of [0, 0.2, 0.4, 0.8]) {
        const res = await inspectReviewGate(dir, {
          draftKnobs: { aspect: '16:9', fps, crossfadeSec, safeZone: false },
        })
        expect(res.knobs.style).toBe('kinetic-typography')
        expect(res.knobs.safeZone).toBe(false)
        for (const v of res.variants) {
          for (const b of v.beats) {
            const minF = frameCount(2, fps)
            const maxF = frameCount(6, fps)
            expect(b.frames).toBeGreaterThanOrEqual(minF)
            expect(b.frames).toBeLessThanOrEqual(maxF)
            expect(b.soloFrames).toBeGreaterThanOrEqual(minF)
            expect(b.durationSec - b.overlapInSec - b.overlapOutSec).toBeGreaterThanOrEqual(2.0 - 1e-6)
          }
        }
      }
    }
  }, 60_000)

  it('infers screen-share-promo when video exists without voiceover, locks to project.json size/fps, and persists .dome/review.json', async () => {
    const dir = makeTempDir()
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#336699:size=320x180:rate=30:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], join(dir, 'demo.mp4'))
    writeFileSync(join(dir, 'scene-1.html'), '<canvas id="c" width="1280" height="720"></canvas><script>window.TOTAL=2;window.renderAt=()=>{}</script>')
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({ name: 'Promo', size: { w: 1280, h: 720 }, fps: 60, scenes: ['scene-1.html'], audio: [] }),
    )

    const initial = await inspectReviewGate(dir)
    expect(initial.hasProjectJson).toBe(true)
    expect(initial.projectLocked).toEqual({ size: { w: 1280, h: 720 }, aspect: '16:9', fps: 60 })
    expect(initial.size).toEqual({ w: 1280, h: 720 })
    expect(initial.knobs.style).toBe('screen-share-promo')
    expect(initial.knobs.aspect).toBe('16:9')
    expect(initial.knobs.fps).toBe(60)
    expect(initial.knobs.safeZone).toBe(false)

    // Attempting to save mismatched aspect or fps against project.json fails closed
    const badAspect: ReviewKnobs = { ...initial.knobs, aspect: '9:16' }
    await expect(saveReviewGate(dir, { selectedVariant: 'snappy', knobs: badAspect, locked: true })).rejects.toThrow(/project\.json/)

    const badFps: ReviewKnobs = { ...initial.knobs, fps: 30 }
    await expect(saveReviewGate(dir, { selectedVariant: 'snappy', knobs: badFps, locked: true })).rejects.toThrow(/project\.json/)

    // Valid save persists atomically to .dome/review.json and restores on re-inspect + readLockedReviewSummary
    const customKnobs: ReviewKnobs = {
      ...initial.knobs,
      captionY: 64,
      captionScale: 115,
      crossfadeSec: 0.3,
      musicVolume: 40,
      safeZone: true,
    }
    const saved = await saveReviewGate(dir, { selectedVariant: 'snappy', knobs: customKnobs, locked: true })
    expect(saved.locked).toBe(true)
    expect(saved.selectedVariant).toBe('snappy')
    expect(saved.size).toEqual({ w: 1280, h: 720 })
    expect(existsSync(join(dir, '.dome', 'review.json'))).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, '.dome', 'review.json'), 'utf8'))).toEqual(saved)

    const reloaded = await inspectReviewGate(dir)
    expect(reloaded.locked).toBe(true)
    expect(reloaded.selectedVariant).toBe('snappy')
    expect(reloaded.knobs).toEqual(customKnobs)

    const lockedSummary = await readLockedReviewSummary(dir)
    expect(lockedSummary).not.toBeNull()
    expect(lockedSummary!.selectedVariant).toBe('snappy')
    expect(lockedSummary!.knobs).toEqual(customKnobs)
    expect(lockedSummary!.beats).toEqual(saved.variant.beats)
  }, 60_000)

  it('rejects escaping symlink .dome directory or .dome/review.json fail-closed', async () => {
    const dir = makeTempDir()
    const outside = makeTempDir('dome-outside-')
    symlinkSync(outside, join(dir, '.dome'), 'junction')

    await expect(inspectReviewGate(dir)).rejects.toThrow(/must stay inside the Project folder/)
    await expect(
      saveReviewGate(dir, {
        selectedVariant: 'balanced',
        knobs: {
          style: 'kinetic-typography',
          aspect: '9:16',
          fps: 30,
          safeZone: true,
          captionY: 72,
          captionScale: 100,
          crossfadeSec: 0.4,
          musicVolume: 25,
        },
        locked: true,
      }),
    ).rejects.toThrow(/must stay inside the Project folder/)
    await expect(readLockedReviewSummary(dir)).rejects.toThrow(/must stay inside the Project folder/)
    expect(existsSync(join(outside, 'review.json'))).toBe(false)
  })

  it('rejects an escaping sprite symlink in .dome-cache/sprites without reading outside the Project folder', async () => {
    const dir = makeTempDir()
    const outside = makeTempDir('dome-outside-sprite-')
    const videoPath = join(dir, 'clip.mp4')
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#d9534f:size=320x180:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], videoPath)

    // Populate legitimate cache first, then swap sprite JSON with an escaping symlink.
    const ok = await inspectReviewGate(dir)
    const key = ok.frames.videos[0].sprite.key
    const metaPath = join(dir, '.dome-cache', 'sprites', `${key}.json`)
    const outsideMeta = join(outside, 'evil.json')
    writeFileSync(outsideMeta, readFileSync(metaPath, 'utf8'))
    rmSync(metaPath)
    symlinkSync(outsideMeta, metaPath)

    const after = await inspectReviewGate(dir)
    expect(after.warnings.some((w) => w.includes('must stay inside the Project folder'))).toBe(true)
    expect(after.frames.videos).toHaveLength(0)
  }, 60_000)

  it('computes 5-signal presetSelection, accepts optional overrides, keeps old .dome/review.json compatible, and persists locked choices', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'script.txt'), 'Product dashboard walkthrough demo showing clear metrics.')
    writeFileSync(join(dir, 'brand.json'), JSON.stringify({ accent: '#22d3ee', text: '#ffffff', bg: '#0f172a' }))
    const screen = join(dir, 'screen-demo.mp4')
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#334155:size=320x180:rate=30:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], screen)

    const initial = await inspectReviewGate(dir)
    expect(initial.knobs.captionPreset).toBe('auto')
    expect(initial.knobs.motionPreset).toBe('auto')
    expect(initial.knobs.framingPreset).toBe('auto')
    expect(initial.presetSelection.mode).toBe('auto')
    expect(initial.presetSelection.effectiveCaption).toBe('highlight')
    expect(initial.presetSelection.brandAccent).toBe('#22d3ee')
    expect(initial.presetSelection.reason.length).toBeGreaterThan(15)

    // Optional override beats automatic selection during preview
    const overridden = await inspectReviewGate(dir, {
      draftKnobs: { captionPreset: 'editorial', motionPreset: 'spring-scale', framingPreset: 'callout-pill' },
    })
    expect(overridden.presetSelection.mode).toBe('override')
    expect(overridden.presetSelection.effectiveCaption).toBe('editorial')
    expect(overridden.presetSelection.effectiveMotion).toBe('spring-scale')
    expect(overridden.presetSelection.effectiveFraming).toBe('callout-pill')

    // Locking persists user preset selection to .dome/review.json & LockedReviewSummary
    const saved = await saveReviewGate(dir, {
      selectedVariant: 'snappy',
      knobs: overridden.knobs,
      locked: true,
    })
    expect(saved.presetSelection?.mode).toBe('locked')
    expect(saved.presetSelection?.effectiveCaption).toBe('editorial')
    const summary = await readLockedReviewSummary(dir)
    expect(summary?.presetSelection?.mode).toBe('locked')
    expect(summary?.presetSelection?.effectiveCaption).toBe('editorial')
    expect(summary?.presetSelection?.effectiveMotion).toBe('spring-scale')
    expect(summary?.presetSelection?.effectiveFraming).toBe('callout-pill')

    // Legacy .dome/review.json lacking preset knob fields still loads without error
    const legacy = JSON.parse(readFileSync(join(dir, '.dome', 'review.json'), 'utf8'))
    delete legacy.knobs.captionPreset
    delete legacy.knobs.motionPreset
    delete legacy.knobs.framingPreset
    delete legacy.presetSelection
    writeFileSync(join(dir, '.dome', 'review.json'), JSON.stringify(legacy))
    const backCompat = await inspectReviewGate(dir)
    expect(backCompat.knobs.captionPreset).toBe('auto')
    expect(backCompat.presetSelection.mode).toBe('locked')
  }, 60_000)

  it('populates blockers and refuses saveReviewGate fail-closed on missing assets, escaping symlinks, and invalid project.json, then unlocks when repaired', async () => {
    const dir = makeTempDir('dome-review-blockers-')
    const outside = makeTempDir('dome-review-outside-')
    const clipPath = join(dir, 'clip.mp4')
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#336699:size=320x180:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], clipPath)
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#112233:size=320x180:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], join(outside, 'ext.mp4'))
    symlinkSync(join(outside, 'ext.mp4'), join(dir, 'escape.mp4'))
    writeFileSync(join(dir, 'scene-1.html'), '<canvas id="c" width="1080" height="1920"></canvas><script>domeVideo("missing.mp4");window.TOTAL=2;window.renderAt=()=>{}</script>')
    writeFileSync(join(dir, 'project.json'), '{ broken json')

    const brokenInsp = await inspectReviewGate(dir)
    expect(brokenInsp.blockers.some((b) => b.file === 'project.json' && b.code === 'invalid-project')).toBe(true)
    expect(brokenInsp.blockers.some((b) => b.file === 'escape.mp4' && b.code === 'escaping-symlink')).toBe(true)
    await expect(
      saveReviewGate(dir, { selectedVariant: 'balanced', knobs: brokenInsp.knobs, locked: true }),
    ).rejects.toThrow(/Replace|Fix|Copy/)
    expect(existsSync(join(dir, '.dome', 'review.json'))).toBe(false)

    // Fix project.json and symlink, leaving only missing.mp4
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'B', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'], audio: [] }))
    rmSync(join(dir, 'escape.mp4'))

    const missingInsp = await inspectReviewGate(dir)
    expect(missingInsp.blockers).toEqual([
      {
        file: 'missing.mp4',
        code: 'missing-asset',
        summary: 'missing.mp4 is referenced by your project, but the file is missing from the folder.',
        action: 'Copy missing.mp4 into the Project folder or remove its reference.',
      },
    ])
    await expect(
      saveReviewGate(dir, { selectedVariant: 'balanced', knobs: missingInsp.knobs, locked: true }),
    ).rejects.toThrow(/missing\.mp4 is referenced/)
    expect(existsSync(join(dir, '.dome', 'review.json'))).toBe(false)

    // Repair missing.mp4 -> blockers clear and saveReviewGate locks cleanly
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#336699:size=320x180:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], join(dir, 'missing.mp4'))
    const cleanInsp = await inspectReviewGate(dir)
    expect(cleanInsp.blockers).toEqual([])
    const saved = await saveReviewGate(dir, { selectedVariant: 'balanced', knobs: cleanInsp.knobs, locked: true })
    expect(saved.locked).toBe(true)
    expect(existsSync(join(dir, '.dome', 'review.json'))).toBe(true)
  }, 60_000)
})

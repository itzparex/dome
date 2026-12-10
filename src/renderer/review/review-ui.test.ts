import { describe, expect, it, vi } from 'vitest'
import type { PacingVariant, ReviewFrameSample, ReviewKnobs } from '../../main/review/review-plan'

vi.mock('../bridge', () => ({
  dome: {
    review: { inspect: vi.fn(), save: vi.fn() },
  },
}))

import {
  applyDraftCrossfadeToVariant,
  captionLayout,
  previewCanvasDimensions,
  renderPreviewFrame,
  resolveClientPresetSelection,
  safeZoneRect,
  type Preview2DContext,
} from './review-ui'

const baseKnobs: ReviewKnobs = {
  style: 'aroll-broll-captions',
  aspect: '9:16',
  fps: 30,
  safeZone: true,
  captionY: 72,
  captionScale: 100,
  crossfadeSec: 0.4,
  musicVolume: 25,
}

const sampleVariant: PacingVariant = {
  id: 'balanced',
  label: 'Balanced',
  targetBeatSec: 3.6,
  totalDurationSec: 11.6,
  crossfadeSec: 0.4,
  transitions: [0.4, 0.4],
  beats: [
    {
      id: 'scene-1',
      index: 0,
      file: 'scene-1.js',
      tier: 'tier2',
      role: 'hook',
      durationSec: 3.9,
      frames: 117,
      overlapInSec: 0,
      overlapOutSec: 0.4,
      soloDurationSec: 3.5,
      soloFrames: 105,
      startSec: 0,
      endSec: 3.9,
      assetFile: 'clip.mp4',
      sampleId: 'clip.mp4#0',
      timestampSec: 0,
      captionExcerpt: 'Welcome to DOME review gate',
    },
    {
      id: 'scene-2',
      index: 1,
      file: 'scene-2.json',
      tier: 'tier1',
      role: 'body',
      durationSec: 3.9,
      frames: 117,
      overlapInSec: 0.4,
      overlapOutSec: 0.4,
      soloDurationSec: 3.1,
      soloFrames: 93,
      startSec: 3.9,
      endSec: 7.8,
      assetFile: 'card.png',
      sampleId: 'card.png#0',
      timestampSec: 0,
      captionExcerpt: 'Structured pacing variants',
    },
    {
      id: 'scene-3',
      index: 2,
      file: 'scene-3.json',
      tier: 'tier1',
      role: 'cta',
      durationSec: 3.8,
      frames: 114,
      overlapInSec: 0.4,
      overlapOutSec: 0,
      soloDurationSec: 3.4,
      soloFrames: 102,
      startSec: 7.8,
      endSec: 11.6,
      assetFile: 'clip.mp4',
      sampleId: 'clip.mp4#2',
      timestampSec: 2,
      captionExcerpt: 'Lock and hand off',
    },
  ],
}

function mockCtx(): Preview2DContext & { calls: Array<[string, ...unknown[]]> } {
  const calls: Array<[string, ...unknown[]]> = []
  const record = (name: string) => (...args: unknown[]) => {
    calls.push([name, ...args])
  }
  return {
    calls,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    save: record('save'),
    restore: record('restore'),
    clearRect: record('clearRect'),
    fillRect: record('fillRect'),
    strokeRect: record('strokeRect'),
    setLineDash: record('setLineDash'),
    beginPath: record('beginPath'),
    roundRect: record('roundRect'),
    fill: record('fill'),
    stroke: record('stroke'),
    drawImage: record('drawImage'),
    fillText: record('fillText'),
    measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
  }
}

describe('review-ui pure preview helpers', () => {
  it('maps each aspect ratio to deterministic preview canvas dimensions', () => {
    expect(previewCanvasDimensions('9:16')).toEqual({ width: 360, height: 640 })
    expect(previewCanvasDimensions('16:9')).toEqual({ width: 640, height: 360 })
    expect(previewCanvasDimensions('1:1')).toEqual({ width: 480, height: 480 })
  })

  it('computes SKILL.md 9:16 safe-zone box and moves/scales caption geometry responsively', () => {
    const safe916 = safeZoneRect('9:16', 360, 640)
    expect(safe916.x).toBeCloseTo(30, 3)
    expect(safe916.w).toBeCloseTo((800 / 1080) * 360, 3)
    expect(safe916.y).toBeCloseTo((260 / 1920) * 640, 3)

    const low = captionLayout({ ...baseKnobs, captionY: 30, captionScale: 80 }, 360, 640)
    const high = captionLayout({ ...baseKnobs, captionY: 80, captionScale: 130 }, 360, 640)
    expect(high.centerY).toBeGreaterThan(low.centerY)
    expect(high.fontSize).toBeGreaterThan(low.fontSize)
  })

  it('draws sprite-cropped sample, safe-zone dashed outline, crossfade indicator, and live caption text', () => {
    const ctx = mockCtx()
    const videoSample: ReviewFrameSample = {
      id: 'clip.mp4#1',
      label: 'clip.mp4 @ 1.0s',
      sourceFile: 'clip.mp4',
      kind: 'video',
      imageUrl: '/project/.dome-cache/sprites/abc.jpg',
      timestampSec: 1.0,
      spriteRect: { sx: 180, sy: 0, sw: 180, sh: 320 },
    }
    const fakeImg = { complete: true, naturalWidth: 720, naturalHeight: 320 }
    renderPreviewFrame(ctx, {
      width: 360,
      height: 640,
      knobs: baseKnobs,
      variant: sampleVariant,
      beat: sampleVariant.beats[0],
      sample: videoSample,
      image: fakeImg,
      nextImage: null,
      nextSample: null,
    })

    // Draws the cropped sprite frame onto the preview canvas
    const drawCall = ctx.calls.find((c) => c[0] === 'drawImage')
    expect(drawCall).toBeDefined()
    expect(drawCall!.slice(2, 6)).toEqual([180, 0, 180, 320])

    // Draws safe-zone dashed outline when safeZone=true
    expect(ctx.calls.some((c) => c[0] === 'setLineDash' && Array.isArray(c[1]) && (c[1] as number[]).length === 2)).toBe(true)
    expect(ctx.calls.some((c) => c[0] === 'fillText' && c[1] === 'SAFE ZONE')).toBe(true)

    // Draws caption and crossfade HUD
    expect(ctx.calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('Welcome to DOME'))).toBe(true)
    expect(ctx.calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('X-FADE 0.4s'))).toBe(true)
  })

  it('updates beat overlaps immediately in client-side preview without violating 2.0s solo floor', () => {
    const updated = applyDraftCrossfadeToVariant(sampleVariant, 0.8, 30)
    expect(updated.crossfadeSec).toBe(0.8)
    for (const b of updated.beats) {
      expect(b.soloDurationSec).toBeGreaterThanOrEqual(2.0)
      expect(b.soloFrames).toBeGreaterThanOrEqual(60)
    }
  })

  it('resolves and renders live preset overrides (caption, motion, framing) synchronously on the preview canvas', () => {
    const baseSelection = {
      mode: 'auto' as const,
      effectiveCaption: 'pop' as const,
      effectiveMotion: 'slide-snap' as const,
      effectiveFraming: 'punch-in-zoom' as const,
      brandAccent: '#38bdf8',
      brandText: '#f8fafc',
      brandBg: '#0f172a',
      signalsUsed: ['script'],
      reason: 'Picked pop captions from your script.',
    }
    const next = resolveClientPresetSelection(baseSelection, {
      ...baseKnobs,
      captionPreset: 'karaoke',
      motionPreset: 'spring-scale',
      framingPreset: 'punch-in-callout',
    })
    expect(next.mode).toBe('override')
    expect(next.effectiveCaption).toBe('karaoke')
    expect(next.effectiveMotion).toBe('spring-scale')
    expect(next.effectiveFraming).toBe('punch-in-callout')

    const ctx = mockCtx()
    renderPreviewFrame(ctx, {
      width: 360,
      height: 640,
      knobs: { ...baseKnobs, captionPreset: 'karaoke', framingPreset: 'punch-in-callout' },
      variant: sampleVariant,
      beat: sampleVariant.beats[0],
      sample: null,
      image: null,
      nextImage: null,
      nextSample: null,
      presetSelection: next,
    })
    expect(ctx.calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('KEY CALLOUT'))).toBe(true)
    expect(ctx.calls.some((c) => c[0] === 'fillText' && String(c[1]).includes('KARAOKE'))).toBe(true)
  })
})

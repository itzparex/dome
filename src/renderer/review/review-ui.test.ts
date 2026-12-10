import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PacingVariant, ReviewFrameSample, ReviewInspection, ReviewKnobs } from '../../main/review/review-plan'

const { inspectMock, saveMock } = vi.hoisted(() => ({
  inspectMock: vi.fn(),
  saveMock: vi.fn(),
}))

vi.mock('../bridge', () => ({
  dome: {
    review: { inspect: inspectMock, save: saveMock },
  },
}))

import {
  applyDraftCrossfadeToVariant,
  captionLayout,
  previewCanvasDimensions,
  renderPreviewFrame,
  resolveClientPresetSelection,
  safeZoneRect,
  wireReviewGate,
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

function makeFakeElement(tag: string, id = ''): any {
  const listeners = new Map<string, Array<(e?: any) => void>>()
  const children: any[] = []
  const attrs = new Map<string, string>()
  const classSet = new Set<string>()
  const el: any = {
    tagName: tag.toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    title: '',
    open: false,
    width: 360,
    height: 640,
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    classList: {
      toggle: (cls: string, force?: boolean) => {
        if (force === undefined ? !classSet.has(cls) : force) classSet.add(cls)
        else classSet.delete(cls)
      },
      contains: (cls: string) => classSet.has(cls),
    },
    addEventListener: (ev: string, fn: (e?: any) => void) => {
      const arr = listeners.get(ev) ?? []
      arr.push(fn)
      listeners.set(ev, arr)
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    querySelectorAll: () => [],
    querySelector: () => (tag === 'button' ? {} : null),
    replaceChildren: (...nodes: any[]) => {
      children.length = 0
      children.push(...nodes)
      el.textContent = nodes.map((n) => n?.textContent ?? '').join(' ')
    },
    append: (...nodes: any[]) => children.push(...nodes),
    showModal: () => {
      el.open = true
    },
    close: () => {
      el.open = false
    },
    focus: () => {},
    getContext: () => mockCtx(),
    children,
  }
  return el
}

describe('wireReviewGate blockers and lock controls', () => {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame

  afterEach(() => {
    globalThis.document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
    inspectMock.mockReset()
    saveMock.mockReset()
  })

  it('renders blockers with data-blocking="true" and disables #review-lock / #review-copy until repaired', async () => {
    const ids = new Map<string, any>()
    for (const [id, tag] of [
      ['review-panel', 'dialog'],
      ['review-preview', 'canvas'],
      ['review-frames', 'div'],
      ['review-variants', 'div'],
      ['review-beats', 'div'],
      ['review-style', 'select'],
      ['review-caption-preset', 'select'],
      ['review-motion-preset', 'select'],
      ['review-framing-preset', 'select'],
      ['review-preset-reason', 'p'],
      ['review-aspect', 'div'],
      ['review-safe-zone', 'input'],
      ['review-caption-y', 'input'],
      ['review-caption-y-val', 'span'],
      ['review-caption-scale', 'input'],
      ['review-caption-scale-val', 'span'],
      ['review-crossfade', 'input'],
      ['review-crossfade-val', 'span'],
      ['review-music-vol', 'input'],
      ['review-music-vol-val', 'span'],
      ['review-warnings', 'p'],
      ['review-lock-note', 'span'],
      ['review-lock-badge', 'span'],
      ['review-meta', 'span'],
      ['review-status', 'span'],
      ['review-lock', 'button'],
      ['review-copy', 'button'],
      ['review-close', 'button'],
    ] as const) {
      ids.set(id, makeFakeElement(tag, id))
    }

    ;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
      cb()
      return 1
    }
    ;(globalThis as Record<string, unknown>).document = {
      getElementById: (id: string) => ids.get(id) ?? null,
      createElement: (tag: string) => makeFakeElement(tag),
    }

    const blockedInspection: ReviewInspection = {
      dir: '/tmp/proj',
      hasProjectJson: true,
      projectLocked: { size: { w: 1080, h: 1920 }, aspect: '9:16', fps: 30 },
      size: { w: 1080, h: 1920 },
      knobs: {
        ...baseKnobs,
        captionPreset: 'auto',
        motionPreset: 'auto',
        framingPreset: 'auto',
      },
      selectedVariant: 'balanced',
      locked: false,
      updatedAt: null,
      frames: { videos: [], images: [], audio: [], samples: [] },
      variants: [sampleVariant],
      warnings: ['ffprobe failed on corrupt.mp4'],
      blockers: [
        {
          file: 'corrupt.mp4',
          code: 'corrupt-media',
          summary: 'corrupt.mp4 cannot be read because the file appears damaged or unsupported.',
          action: 'Replace or remove corrupt.mp4 in the Project folder to continue.',
        },
      ],
      presetSelection: {
        mode: 'auto',
        effectiveCaption: 'pop',
        effectiveMotion: 'slide-snap',
        effectiveFraming: 'punch-in-zoom',
        brandAccent: '#8ca873',
        brandText: '#f4efe6',
        brandBg: '#15120f',
        signalsUsed: [],
        reason: 'Auto selected',
      },
      lockedSummary: null,
    }

    inspectMock.mockResolvedValueOnce(blockedInspection)

    const openBtn = makeFakeElement('button', 'review-open')
    const ctl = wireReviewGate({
      openButtons: [openBtn],
      onLockedChange: vi.fn(),
      copyPrompt: async () => true,
    })

    await ctl.open()
    const warningsEl = ids.get('review-warnings')
    const lockBtn = ids.get('review-lock')
    const copyBtn = ids.get('review-copy')

    expect(warningsEl.hidden).toBe(false)
    expect(warningsEl.dataset.blocking).toBe('true')
    expect(warningsEl.textContent).toContain('corrupt.mp4 cannot be read')
    expect(warningsEl.textContent).toContain('Replace or remove corrupt.mp4')
    expect(warningsEl.textContent).not.toContain('ffprobe')
    expect(lockBtn.disabled).toBe(true)
    expect(copyBtn.disabled).toBe(true)

    // Repair and re-inspect -> blockers clear and buttons re-enable
    inspectMock.mockResolvedValueOnce({ ...blockedInspection, blockers: [], warnings: [] })
    await ctl.open()
    expect(warningsEl.hidden).toBe(true)
    expect(warningsEl.dataset.blocking).toBeUndefined()
    expect(lockBtn.disabled).toBe(false)
    expect(copyBtn.disabled).toBe(false)
  })
})

import { describe, expect, it, vi } from 'vitest'
import type { MediaEntry } from '../../main/doctor/doctor'
import type { Video } from '../video/dome-video'
import type { SceneWindow } from '../viewer/scene'
import type { Manifest, Scene } from './scene-schema'
import { createTier1Player, mountTier1Scene, projectUrl, type Canvas2DContext, type CanvasLike } from './tier1-player'

const still = (file: string): MediaEntry => ({
  file,
  kind: 'image',
  role: 'footage',
  referencedBy: [],
  duration: null,
  width: 100,
  height: 100,
  codec: 'png',
})

const clip = (file: string, duration = 5): MediaEntry => ({
  file,
  kind: 'video',
  role: 'footage',
  referencedBy: [],
  duration,
  width: 100,
  height: 100,
  fps: 30,
  frameRateMode: 'cfr',
  codec: 'h264',
  pixFmt: 'yuv420p',
  color: { space: null, transfer: null, primaries: null },
  dv: false,
  hdr: false,
})

type RecordedCall =
  | { op: 'clearRect'; args: [number, number, number, number] }
  | { op: 'save' }
  | { op: 'restore' }
  | { op: 'scale'; args: [number, number] }
  | { op: 'fillRect'; fillStyle: unknown; args: [number, number, number, number] }
  | { op: 'fillText'; fillStyle: unknown; font: string; textBaseline: string; textAlign: string; args: [string, number, number] }
  | { op: 'drawImage'; image: unknown; args: [number, number, number, number] }

function fakeCanvas(width = 1080, height = 1920): { canvas: CanvasLike; calls: RecordedCall[]; ctx: Canvas2DContext } {
  const calls: RecordedCall[] = []
  const ctx: Canvas2DContext = {
    fillStyle: '#000000',
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'start',
    clearRect: (x, y, w, h) => void calls.push({ op: 'clearRect', args: [x, y, w, h] }),
    save: () => void calls.push({ op: 'save' }),
    restore: () => void calls.push({ op: 'restore' }),
    scale: (x, y) => void calls.push({ op: 'scale', args: [x, y] }),
    fillRect: (x, y, w, h) => void calls.push({ op: 'fillRect', fillStyle: ctx.fillStyle, args: [x, y, w, h] }),
    fillText: (text, x, y) =>
      void calls.push({
        op: 'fillText',
        fillStyle: ctx.fillStyle,
        font: ctx.font,
        textBaseline: ctx.textBaseline,
        textAlign: ctx.textAlign,
        args: [text, x, y],
      }),
    drawImage: (image, x, y, w, h) => void calls.push({ op: 'drawImage', image, args: [x, y, w, h] }),
  }
  return {
    canvas: {
      width,
      height,
      getContext: (id: '2d') => (id === '2d' ? ctx : null),
    },
    calls,
    ctx,
  }
}

describe('createTier1Player', () => {
  it('clears canvas, scales from design size to canvas size, and draws rect and text with top-left baseline', async () => {
    const scene: Scene = {
      version: 1,
      id: 'intro',
      duration: 3,
      size: { w: 1080, h: 1920 },
      primitives: [
        { id: 'bg', kind: 'rect', from: 0, to: 3, props: { x: 10, y: 20, w: 300, h: 400, fill: '#ff0000' } },
        { id: 'headline', kind: 'text', from: 0, to: 3, props: { text: 'Hello', x: 50, y: 80, size: 64, color: '#ffffff' } },
      ],
    }
    const { canvas, calls } = fakeCanvas(540, 960)
    const player = createTier1Player(canvas, scene, { media: [] }, { scale: 0.5 })
    await player.ready
    await player.renderAt(1)

    expect(player.total).toBe(3)
    expect(player.targetSize).toEqual({ w: 540, h: 960 })
    expect(calls).toEqual([
      { op: 'clearRect', args: [0, 0, 540, 960] },
      { op: 'save' },
      { op: 'scale', args: [0.5, 0.5] },
      { op: 'fillRect', fillStyle: '#ff0000', args: [10, 20, 300, 400] },
      {
        op: 'fillText',
        fillStyle: '#ffffff',
        font: '700 64px Geist, system-ui, sans-serif',
        textBaseline: 'top',
        textAlign: 'left',
        args: ['Hello', 50, 80],
      },
      { op: 'restore' },
    ])
    player.close()
  })

  it('enforces half-open [from, to) cut boundaries, clamps t, and includes to === duration at scene end', async () => {
    const scene: Scene = {
      version: 1,
      id: 'cuts',
      duration: 3,
      size: { w: 1080, h: 1920 },
      primitives: [
        { id: 'first', kind: 'rect', from: 0, to: 1.5, props: { x: 0, y: 0, w: 100, h: 100, fill: '#ff0000' } },
        { id: 'second', kind: 'rect', from: 1.5, to: 3, props: { x: 0, y: 0, w: 100, h: 100, fill: '#00ff00' } },
      ],
    }
    const { canvas, calls } = fakeCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, { media: [] })
    await player.ready

    const fillsAt = async (t: number) => {
      calls.length = 0
      await player.renderAt(t)
      return calls.filter((c) => c.op === 'fillRect').map((c) => (c as Extract<RecordedCall, { op: 'fillRect' }>).fillStyle)
    }

    expect(await fillsAt(-2)).toEqual(['#ff0000'])
    expect(await fillsAt(0)).toEqual(['#ff0000'])
    expect(await fillsAt(1.49)).toEqual(['#ff0000'])
    expect(await fillsAt(1.5)).toEqual(['#00ff00']) // no double-draw at cut boundary
    expect(await fillsAt(2.9)).toEqual(['#00ff00'])
    expect(await fillsAt(3)).toEqual(['#00ff00']) // covers scene.duration
    expect(await fillsAt(10)).toEqual(['#00ff00']) // clamped to scene.duration
    player.close()
  })

  it('inherits enclosing group [from, to] recursively and draws children in array order', async () => {
    const scene: Scene = {
      version: 1,
      id: 'grouped',
      duration: 2,
      size: { w: 1080, h: 1920 },
      primitives: [
        {
          id: 'g1',
          kind: 'group',
          from: 0,
          to: 1,
          props: {
            children: [
              { id: 'r1', kind: 'rect', props: { x: 0, y: 0, w: 10, h: 10, fill: '#111111' } },
              {
                id: 'g2',
                kind: 'group',
                props: {
                  children: [
                    { id: 't1', kind: 'text', props: { text: 'Nested', x: 5, y: 5, size: 20, color: '#222222' } },
                    { id: 'r2', kind: 'rect', props: { x: 20, y: 20, w: 10, h: 10, fill: '#333333' } },
                  ],
                },
              },
            ],
          },
        },
        { id: 'after', kind: 'rect', from: 1, to: 2, props: { x: 0, y: 0, w: 50, h: 50, fill: '#444444' } },
      ],
    }
    const { canvas, calls } = fakeCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, { media: [] })
    await player.ready

    await player.renderAt(0.5)
    expect(calls.filter((c) => c.op === 'fillRect' || c.op === 'fillText').map((c) => c.fillStyle)).toEqual([
      '#111111',
      '#222222',
      '#333333',
    ])

    calls.length = 0
    await player.renderAt(1)
    expect(calls.filter((c) => c.op === 'fillRect' || c.op === 'fillText').map((c) => c.fillStyle)).toEqual(['#444444'])
    player.close()
  })

  it('preloads still images via projectUrl + cacheBust during ready, draws them, and fails closed if decode fails', async () => {
    const fakeImg = { tag: 'decoded-img' } as unknown as CanvasImageSource
    const loadImage = vi.fn(async () => fakeImg)
    const manifest: Manifest = { media: [still('assets/my shot.png')] }
    const scene: Scene = {
      version: 1,
      id: 'img-scene',
      duration: 2,
      size: { w: 1080, h: 1920 },
      primitives: [{ id: 'pic', kind: 'image', from: 0, to: 2, props: { src: 'assets/my shot.png', x: 10, y: 20, w: 300, h: 400 } }],
    }
    const { canvas, calls } = fakeCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, manifest, { cacheBust: 42, loadImage })
    await player.ready
    expect(loadImage).toHaveBeenCalledTimes(1)
    expect(loadImage).toHaveBeenCalledWith(`${projectUrl('assets/my shot.png')}?v=42`)

    await player.renderAt(1)
    expect(calls).toContainEqual({ op: 'drawImage', image: fakeImg, args: [10, 20, 300, 400] })
    player.close()

    const failing = createTier1Player(canvas, scene, manifest, {
      cacheBust: 42,
      loadImage: async () => {
        throw new Error('decode failed')
      },
    })
    await expect(failing.ready).rejects.toThrow(/decode failed/)
    failing.close()
  })

  it('opens video assets via baseHref, offsets frameAt by inherited activeFrom, and closes videos in close()', async () => {
    const framePic = { tag: 'video-frame' } as unknown as HTMLCanvasElement
    const frameAt = vi.fn(async (_t: number) => framePic)
    const closeSpy = vi.fn<() => void>()
    const videoStub: Video = {
      ready: Promise.resolve(),
      duration: 5,
      width: 640,
      height: 360,
      frameAt,
      close: closeSpy,
    }
    const loadVideo = vi.fn(() => videoStub)
    const manifest: Manifest = { media: [clip('clips/intro clip.mp4', 5)] }
    const scene: Scene = {
      version: 1,
      id: 'vid-scene',
      duration: 4,
      size: { w: 1080, h: 1920 },
      primitives: [
        { id: 'lead', kind: 'rect', from: 0, to: 1.5, props: { x: 0, y: 0, w: 100, h: 100, fill: '#000000' } },
        {
          id: 'grp',
          kind: 'group',
          from: 1.5,
          to: 4,
          props: {
            children: [{ id: 'vid', kind: 'image', props: { src: 'clips/intro clip.mp4', x: 50, y: 60, w: 400, h: 300 } }],
          },
        },
      ],
    }
    const { canvas, calls } = fakeCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, manifest, {
      baseHref: 'dome://app/index.html',
      loadVideo,
    })
    await player.ready
    expect(loadVideo).toHaveBeenCalledWith('dome://app/project/clips/intro%20clip.mp4')

    await player.renderAt(2.25)
    expect(frameAt).toHaveBeenCalledWith(0.75) // 2.25 - activeFrom (1.5)
    expect(calls).toContainEqual({ op: 'drawImage', image: framePic, args: [50, 60, 400, 300] })

    player.close()
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('always restores canvas context even if drawing throws', async () => {
    const scene: Scene = {
      version: 1,
      id: 'restore-guard',
      duration: 1,
      size: { w: 1080, h: 1920 },
      primitives: [{ id: 'r', kind: 'rect', from: 0, to: 1, props: { x: 0, y: 0, w: 10, h: 10, fill: '#fff' } }],
    }
    const { canvas, calls, ctx } = fakeCanvas(1080, 1920)
    ctx.fillRect = () => {
      throw new Error('draw failure')
    }
    const player = createTier1Player(canvas, scene, { media: [] })
    await player.ready
    await expect(player.renderAt(0)).rejects.toThrow('draw failure')
    expect(calls.map((c) => c.op)).toEqual(['clearRect', 'save', 'scale', 'restore'])
    player.close()
  })

  it('closes opened video handles when ready fails partway through or when closed mid-ready', async () => {
    const closeSpy = vi.fn<() => void>()
    const okVideo: Video = {
      ready: Promise.resolve(),
      duration: 5,
      width: 640,
      height: 360,
      frameAt: vi.fn(async () => ({}) as HTMLCanvasElement),
      close: closeSpy,
    }
    const badVideo: Video = {
      ready: Promise.reject(new Error('decode error')),
      duration: 5,
      width: 640,
      height: 360,
      frameAt: vi.fn(async () => ({}) as HTMLCanvasElement),
      close: closeSpy,
    }
    const manifest: Manifest = { media: [clip('a.mp4', 5), clip('b.mp4', 5)] }
    const scene: Scene = {
      version: 1,
      id: 'cleanup',
      duration: 2,
      size: { w: 1080, h: 1920 },
      primitives: [
        { id: 'v1', kind: 'image', from: 0, to: 1, props: { src: 'a.mp4', x: 0, y: 0, w: 100, h: 100 } },
        { id: 'v2', kind: 'image', from: 1, to: 2, props: { src: 'b.mp4', x: 0, y: 0, w: 100, h: 100 } },
      ],
    }
    const { canvas } = fakeCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, manifest, {
      loadVideo: (url) => (url.endsWith('a.mp4') ? okVideo : badVideo),
    })
    await expect(player.ready).rejects.toThrow('decode error')
    expect(closeSpy).toHaveBeenCalledTimes(2)
  })
})

describe('mountTier1Scene', () => {
  it('mounts a scriptless about:blank document, copies only @font-face rules, attaches TOTAL/ready/renderAt, and creates canvas#c', async () => {
    const headChildren: unknown[] = []
    const bodyChildren: unknown[] = []
    const listeners = new Map<string, Set<() => void>>()
    const { ctx } = fakeCanvas(540, 960)
    let createdCanvas: Record<string, unknown> | null = null

    const iframeDoc = {
      head: { append: (el: unknown) => headChildren.push(el) },
      body: { append: (el: unknown) => bodyChildren.push(el) },
      fonts: { ready: Promise.resolve(), load: vi.fn(async () => []) },
      createElement: (tag: string) => {
        if (tag === 'style') return { tagName: 'STYLE', textContent: '' }
        if (tag === 'canvas') {
          createdCanvas = {
            tagName: 'CANVAS',
            id: '',
            width: 0,
            height: 0,
            getContext: (id: string) => (id === '2d' ? ctx : null),
          }
          return createdCanvas
        }
        throw new Error(`Unexpected element tag: ${tag}`)
      },
    }
    const contentWindow: SceneWindow = { document: { getElementById: () => null } }
    const frame = {
      src: '',
      contentDocument: iframeDoc,
      contentWindow,
      addEventListener: (ev: string, fn: () => void) => {
        const set = listeners.get(ev) ?? new Set()
        set.add(fn)
        listeners.set(ev, set)
      },
    }

    // Intercept setting frame.src to fire 'load' asynchronously
    let currentSrc = ''
    Object.defineProperty(frame, 'src', {
      get: () => currentSrc,
      set: (v: string) => {
        currentSrc = v
        queueMicrotask(() => {
          for (const fn of listeners.get('load') ?? []) fn()
        })
      },
    })

    const hostDocument = {
      baseURI: 'dome://app/index.html',
      styleSheets: [
        {
          href: 'dome://app/assets/index.css',
          cssRules: [
            { cssText: 'body { background: #12100e; }' },
            { cssText: "@font-face { font-family: 'Geist'; src: url('./geist.woff2') format('woff2'); }" },
          ],
        },
        {
          href: 'https://cross-origin.invalid/x.css',
          get cssRules() {
            throw new Error('SecurityError')
          },
        },
      ],
    } as unknown as Document

    const scene: Scene = {
      version: 1,
      id: 'mounted',
      duration: 2,
      size: { w: 1080, h: 1920 },
      primitives: [{ id: 't', kind: 'text', from: 0, to: 2, props: { text: 'Hi', x: 0, y: 0, size: 48, color: '#fff' } }],
    }

    const { close } = await mountTier1Scene(
      frame as unknown as HTMLIFrameElement,
      scene,
      { media: [] },
      { scale: 0.5, hostDocument },
    )

    expect(currentSrc).toBe('about:blank')
    expect(headChildren).toHaveLength(1)
    const styleEl = headChildren[0] as { textContent: string }
    expect(styleEl.textContent).toContain('background:transparent!important')
    expect(styleEl.textContent).toContain('@font-face')
    expect(styleEl.textContent).toContain('dome://app/assets/geist.woff2')
    expect(styleEl.textContent).not.toContain('#12100e')
    expect(headChildren.some((el) => (el as { tagName?: string }).tagName === 'SCRIPT')).toBe(false)
    expect(bodyChildren.some((el) => (el as { tagName?: string }).tagName === 'SCRIPT')).toBe(false)

    expect(createdCanvas).toMatchObject({ id: 'c', width: 540, height: 960 })
    expect(contentWindow.TOTAL).toBe(2)
    expect(typeof contentWindow.renderAt).toBe('function')
    await contentWindow.ready
    await contentWindow.renderAt!(0)
    close()
  })

  it('fails closed if iframe contentDocument or contentWindow is null', async () => {
    const listeners = new Map<string, Set<() => void>>()
    const frame = {
      contentDocument: null,
      contentWindow: null,
      addEventListener: (ev: string, fn: () => void) => {
        const set = listeners.get(ev) ?? new Set()
        set.add(fn)
        listeners.set(ev, set)
      },
    }
    Object.defineProperty(frame, 'src', {
      set: () => {
        queueMicrotask(() => {
          for (const fn of listeners.get('load') ?? []) fn()
        })
      },
    })
    const scene: Scene = {
      version: 1,
      id: 'no-doc',
      duration: 1,
      size: { w: 1080, h: 1920 },
      primitives: [{ id: 'r', kind: 'rect', from: 0, to: 1, props: { x: 0, y: 0, w: 10, h: 10, fill: '#fff' } }],
    }
    await expect(mountTier1Scene(frame as unknown as HTMLIFrameElement, scene, { media: [] })).rejects.toThrow(
      /no same-origin document/,
    )
  })
})

describe('Wave 8 Tier 1 stateless analytic presets (caption, callout, motion, punch-in, trimStart)', () => {
  const words = [
    { word: 'Ship', start: 0.0, end: 0.7 },
    { word: 'real', start: 0.7, end: 1.3 },
    { word: 'frames', start: 1.3, end: 2.1, emphasis: true },
    { word: 'fast.', start: 2.1, end: 3.0 },
  ]

  function richMockCanvas(width = 1080, height = 1920) {
    const calls: Array<{ op: string; [k: string]: unknown }> = []
    const ctx: Canvas2DContext = {
      fillStyle: '#000000',
      strokeStyle: '#000000',
      lineWidth: 1,
      globalAlpha: 1,
      font: '',
      textBaseline: 'alphabetic',
      textAlign: 'start',
      clearRect: (x, y, w, h) => void calls.push({ op: 'clearRect', args: [x, y, w, h] }),
      save: () => void calls.push({ op: 'save' }),
      restore: () => void calls.push({ op: 'restore' }),
      scale: (x, y) => void calls.push({ op: 'scale', args: [x, y] }),
      translate: (x, y) => void calls.push({ op: 'translate', args: [x, y] }),
      beginPath: () => void calls.push({ op: 'beginPath' }),
      rect: (x, y, w, h) => void calls.push({ op: 'rect', args: [x, y, w, h] }),
      clip: () => void calls.push({ op: 'clip' }),
      roundRect: (x, y, w, h, r) => void calls.push({ op: 'roundRect', args: [x, y, w, h, r] }),
      fill: () => void calls.push({ op: 'fill', fillStyle: ctx.fillStyle }),
      fillRect: (x, y, w, h) => void calls.push({ op: 'fillRect', fillStyle: ctx.fillStyle, alpha: ctx.globalAlpha, args: [x, y, w, h] }),
      fillText: (text, x, y, maxWidth) =>
        void calls.push({
          op: 'fillText',
          text,
          fillStyle: ctx.fillStyle,
          font: ctx.font,
          textAlign: ctx.textAlign,
          alpha: ctx.globalAlpha,
          args: [text, x, y, maxWidth],
        }),
      measureText: (text) => ({ width: text.length * 20 }) as TextMetrics,
      drawImage: (image, x, y, w, h) => void calls.push({ op: 'drawImage', image, args: [x, y, w, h] }),
    }
    return {
      canvas: { width, height, getContext: (id: '2d') => (id === '2d' ? ctx : null) } as CanvasLike,
      calls,
      ctx,
    }
  }

  it('renders all 6 caption presets and callout deterministically regardless of seek order (C3) and wraps within w', async () => {
    for (const preset of ['pop', 'highlight', 'karaoke', 'kinetic-stack', 'keyword-emphasis', 'editorial'] as const) {
      const scene: Scene = {
        version: 1,
        id: `cap-${preset}`,
        duration: 3,
        size: { w: 1080, h: 1920 },
        primitives: [
          {
            id: 'call',
            kind: 'callout',
            from: 0,
            to: 3,
            motion: { preset: 'slide-snap', direction: 'left' },
            props: {
              title: 'KEY TAKEAWAY',
              subtitle: 'Analytic canvas layout',
              badge: 'STEP 01',
              x: 90,
              y: 280,
              w: 800,
              color: '#f4efe6',
              accent: '#f0a726',
              bg: '#1c1814',
            },
          },
          {
            id: 'cap',
            kind: 'caption',
            from: 0,
            to: 3,
            motion: { preset: 'pop' },
            props: {
              preset,
              words,
              x: 90,
              y: 1180,
              w: 800,
              size: 48,
              color: '#f4efe6',
              accent: '#f0a726',
              bg: 'rgba(21, 18, 15, 0.94)',
              align: 'center',
            },
          },
        ],
      }

      const { canvas, calls } = richMockCanvas(1080, 1920)
      const player = createTier1Player(canvas, scene, { media: [] })
      await player.ready

      // Seek in non-monotonic order [2.1, 0, 1.4, 2.1] -> identical call trace for t=2.1!
      await player.renderAt(2.1)
      const first21 = JSON.stringify(calls)
      calls.length = 0
      await player.renderAt(0)
      const textsAt0 = calls.filter((c) => c.op === 'fillText').map((c) => String(c.text))
      expect(textsAt0.some((t) => t.includes('KEY TAKEAWAY'))).toBe(true)
      expect(textsAt0.some((t) => t.includes('STEP 01'))).toBe(true)
      expect(textsAt0.some((t) => /Ship|real|frames|fast/.test(t))).toBe(true)

      // Every caption/callout fillText x stays within [90, 890]
      for (const c of calls.filter((x) => x.op === 'fillText')) {
        const [, tx] = c.args as [string, number, number]
        expect(tx, `${preset} text x=${tx}`).toBeGreaterThanOrEqual(90)
        expect(tx, `${preset} text x=${tx}`).toBeLessThanOrEqual(890)
      }

      calls.length = 0
      await player.renderAt(1.4)
      calls.length = 0
      await player.renderAt(2.1)
      expect(JSON.stringify(calls)).toBe(first21)
      player.close()
    }
  })

  it('still renders caption & callout safely on a minimal fakeCanvas without roundRect/measureText/translate/clip', async () => {
    const scene: Scene = {
      version: 1,
      id: 'minimal-fallback',
      duration: 3,
      size: { w: 1080, h: 1920 },
      primitives: [
        {
          id: 'call',
          kind: 'callout',
          from: 0,
          to: 3,
          motion: { preset: 'spring-scale' },
          props: { title: 'Hello', x: 90, y: 300, w: 600, color: '#ffffff', accent: '#f0a726', bg: '#12100e' },
        },
        {
          id: 'cap',
          kind: 'caption',
          from: 0,
          to: 3,
          props: { preset: 'highlight', words, x: 90, y: 1200, w: 800, size: 44, color: '#ffffff', accent: '#f0a726', bg: '#12100e' },
        },
      ],
    }
    const { canvas, calls } = fakeCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, { media: [] })
    await player.ready
    await player.renderAt(1.0)
    expect(calls.some((c) => c.op === 'fillRect')).toBe(true)
    expect(calls.some((c) => c.op === 'fillText')).toBe(true)
    player.close()
  })

  it('applies image trimStart to video.frameAt and clips punch-in zoom centered on (focusX, focusY)', async () => {
    const framePic = { tag: 'trimmed-frame' } as unknown as HTMLCanvasElement
    const frameAt = vi.fn(async (_t: number) => framePic)
    const videoStub: Video = {
      ready: Promise.resolve(),
      duration: 20,
      width: 1920,
      height: 1080,
      frameAt,
      close: vi.fn(),
    }
    const manifest: Manifest = { media: [clip('long.mp4', 20)] }
    const scene: Scene = {
      version: 1,
      id: 'trim-punch',
      duration: 4,
      size: { w: 1080, h: 1920 },
      primitives: [
        { id: 'lead', kind: 'rect', from: 0, to: 1, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } },
        {
          id: 'vid',
          kind: 'image',
          from: 1,
          to: 4,
          props: { src: 'long.mp4', x: 100, y: 200, w: 800, h: 600, trimStart: 12.5 },
          motion: { preset: 'punch-in', zoom: 1.4, focusX: 0.25, focusY: 0.5 },
        },
      ],
    }
    const { canvas, calls } = richMockCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, manifest, {
      baseHref: 'dome://app/index.html',
      loadVideo: () => videoStub,
    })
    await player.ready

    // At t = 2.5 (activeFrom = 1 -> local 1.5s, well past ramp), frameAt must receive 12.5 + 1.5 = 14.0
    await player.renderAt(2.5)
    expect(frameAt).toHaveBeenCalledWith(14.0)
    expect(calls.some((c) => c.op === 'clip')).toBe(true)
    expect(calls).toContainEqual({ op: 'rect', args: [100, 200, 800, 600] })
    const draw = calls.find((c) => c.op === 'drawImage')
    expect(draw).toBeDefined()
    const [dx, dy, dw, dh] = draw!.args as [number, number, number, number]
    expect(dw).toBeCloseTo(800 * 1.4, 2)
    expect(dh).toBeCloseTo(600 * 1.4, 2)
    // Fixed focal point (100 + 800*0.25, 200 + 600*0.5) = (300, 500): dx + dw*0.25 === 300, dy + dh*0.5 === 500
    expect(dx + dw * 0.25).toBeCloseTo(300, 2)
    expect(dy + dh * 0.5).toBeCloseTo(500, 2)
    player.close()
  })

  it('draws a full-word translucent track for karaoke without a stray 4px dot at prog === 0 while keeping C3 seek determinism', async () => {
    const karaokeWords = [
      { word: 'Hello', start: 0.0, end: 1.0 },
      { word: 'world', start: 1.0, end: 2.0 },
    ]
    const scene: Scene = {
      version: 1,
      id: 'karaoke-track',
      duration: 2,
      size: { w: 1080, h: 1920 },
      primitives: [
        {
          id: 'cap',
          kind: 'caption',
          from: 0,
          to: 2,
          props: {
            preset: 'karaoke',
            words: karaokeWords,
            x: 100,
            y: 1200,
            w: 600,
            size: 48,
            color: '#f4efe6',
            accent: '#f0a726',
            bg: '#15120f',
            align: 'center',
          },
        },
      ],
    }

    const { canvas, calls } = richMockCanvas(1080, 1920)
    const player = createTier1Player(canvas, scene, { media: [] })
    await player.ready

    // Seek t = 0 (prog === 0): full-word translucent track (100px = 'Hello'.length * 20), zero stray 4px rect, globalAlpha restored for text
    await player.renderAt(0)
    const rectsAt0 = calls.filter((c) => c.op === 'fillRect')
    expect(rectsAt0).toHaveLength(1)
    expect(rectsAt0[0].alpha).toBeCloseTo(0.28, 5)
    expect((rectsAt0[0].args as [number, number, number, number])[2]).toBe(100)
    expect((rectsAt0[0].args as [number, number, number, number])[3]).toBe(5)
    expect(calls.filter((c) => c.op === 'fillText').every((c) => c.alpha === 1)).toBe(true)

    // Seek t = 0.5 (prog === 0.5): translucent track + 50px foreground progress fill, then re-seek C3 match
    calls.length = 0
    await player.renderAt(0.5)
    const first05 = JSON.stringify(calls)
    const rectsAt05 = calls.filter((c) => c.op === 'fillRect')
    expect(rectsAt05).toHaveLength(2)
    expect(rectsAt05[0].alpha).toBeCloseTo(0.28, 5)
    expect((rectsAt05[0].args as [number, number, number, number])[2]).toBe(100)
    expect(rectsAt05[1].alpha).toBeCloseTo(1, 5)
    expect((rectsAt05[1].args as [number, number, number, number])[2]).toBe(50)

    calls.length = 0
    await player.renderAt(0)
    calls.length = 0
    await player.renderAt(0.5)
    expect(JSON.stringify(calls)).toBe(first05)
    player.close()

    // Composes track alpha cleanly inside entrance motion (0.78 * 0.28 at t=0, restored to 0.78 for word text)
    const motionScene: Scene = {
      ...scene,
      id: 'karaoke-motion',
      primitives: [{ ...scene.primitives[0], motion: { preset: 'pop' } }],
    }
    const { canvas: mc, calls: mCalls } = richMockCanvas(1080, 1920)
    const mPlayer = createTier1Player(mc, motionScene, { media: [] })
    await mPlayer.ready
    await mPlayer.renderAt(0)
    const mRects = mCalls.filter((c) => c.op === 'fillRect')
    expect(mRects).toHaveLength(1)
    expect(mRects[0].alpha).toBeCloseTo(0.78 * 0.28, 5)
    expect(mCalls.filter((c) => c.op === 'fillText').every((c) => Math.abs(Number(c.alpha) - 0.78) < 1e-5)).toBe(true)
    mPlayer.close()
  })

  it('keeps entrance motion opacity floor at 0.78 at frame 0 for pop, spring-scale, and slide-snap', async () => {
    for (const preset of ['pop', 'spring-scale', 'slide-snap'] as const) {
      const scene: Scene = {
        version: 1,
        id: `alpha-${preset}`,
        duration: 2,
        size: { w: 1080, h: 1920 },
        primitives: [
          {
            id: 'headline',
            kind: 'text',
            from: 0,
            to: 2,
            motion: preset === 'slide-snap' ? { preset, direction: 'up' } : { preset },
            props: { text: 'Bright', x: 100, y: 200, size: 64, color: '#f4efe6' },
          },
        ],
      }
      const { canvas, calls } = richMockCanvas(1080, 1920)
      const player = createTier1Player(canvas, scene, { media: [] })
      await player.ready

      await player.renderAt(0)
      const textAt0 = calls.find((c) => c.op === 'fillText')
      expect(textAt0, preset).toBeDefined()
      expect(Number(textAt0!.alpha), preset).toBeCloseTo(0.78, 5)

      calls.length = 0
      await player.renderAt(1)
      const textAt1 = calls.find((c) => c.op === 'fillText')
      expect(Number(textAt1!.alpha), preset).toBeCloseTo(1, 5)
      player.close()
    }
  })

  it('reserves popped active-word width and readable inter-word gap under pop and keyword-emphasis', async () => {
    const phraseWords = [
      { word: 'From', start: 0.4, end: 0.88 },
      { word: 'customer', start: 0.9, end: 1.42 },
      { word: 'insight', start: 1.44, end: 1.94 },
      { word: 'to', start: 1.96, end: 2.34 },
      { word: 'live', start: 2.36, end: 2.86 },
      { word: 'store', start: 2.88, end: 3.4 },
    ]
    const measureFontAware = (text: string, fontSpec: string) => {
      const m = fontSpec.match(/^(\d+)\s+(\d+)px\b/)
      const weight = m ? Number(m[1]) : 700
      const px = m ? Number(m[2]) : 42
      if (text === ' ') return 0.24 * px
      return (weight >= 800 ? 0.62 : 0.56) * px * text.length
    }

    for (const preset of ['pop', 'keyword-emphasis'] as const) {
      const { canvas, calls, ctx } = richMockCanvas(1920, 1080)
      ctx.measureText = (text) => ({ width: measureFontAware(text, ctx.font) }) as TextMetrics
      const scene: Scene = {
        version: 1,
        id: `spacing-${preset}`,
        duration: 4.4,
        size: { w: 1920, h: 1080 },
        primitives: [
          {
            id: 'cap',
            kind: 'caption',
            from: 0.35,
            to: 4.05,
            props: {
              preset,
              words: phraseWords,
              x: 240,
              y: 842,
              w: 1440,
              size: 42,
              color: '#f4efe6',
              accent: '#dfa84b',
              bg: '#1e293b',
              align: 'center',
            },
          },
        ],
      }

      const player = createTier1Player(canvas, scene, { media: [] })
      await player.ready

      const tPop = 1.04 // customer is at full pop (0.9 + 0.14)
      await player.renderAt(tPop)
      const firstPop = JSON.stringify(calls)
      const textCalls = calls.filter((c) => c.op === 'fillText')
      const custCall = textCalls.find((c) => c.text === 'customer')
      const insightCall = textCalls.find((c) => c.text === 'insight')
      expect(custCall, `${preset} customer`).toBeDefined()
      expect(insightCall, `${preset} insight`).toBeDefined()
      const custX = (custCall!.args as [string, number, number])[1]
      const insightX = (insightCall!.args as [string, number, number])[1]
      const actualDrawnWidth = measureFontAware('customer', String(custCall!.font))
      expect(insightX - (custX + actualDrawnWidth), `${preset} gap`).toBeGreaterThanOrEqual(Math.round(42 * 0.32))

      // C3 deterministic seek check: [tPop, 0, tPop]
      calls.length = 0
      await player.renderAt(0)
      calls.length = 0
      await player.renderAt(tPop)
      expect(JSON.stringify(calls), `${preset} seek determinism`).toBe(firstPop)
      player.close()
    }
  })
})

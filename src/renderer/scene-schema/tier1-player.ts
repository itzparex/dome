import { openVideo, type Video } from '../video/dome-video'
import { scaleSize, type Size } from '../viewer/project'
import type { SceneWindow } from '../viewer/scene'
import type { Manifest, Primitive, Scene } from './scene-schema'

export type Canvas2DContext = Pick<
  CanvasRenderingContext2D,
  | 'clearRect'
  | 'save'
  | 'restore'
  | 'scale'
  | 'fillStyle'
  | 'fillRect'
  | 'textBaseline'
  | 'textAlign'
  | 'font'
  | 'fillText'
> & {
  drawImage(image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number): void
}

export type CanvasLike = {
  width: number
  height: number
  getContext(contextId: '2d'): Canvas2DContext | null
}

export type Tier1ImageLoader = (url: string) => Promise<CanvasImageSource>
export type Tier1VideoLoader = (url: string) => Video

export type Tier1PlayerOptions = {
  scale?: number
  cacheBust?: number | string
  baseHref?: string
  loadImage?: Tier1ImageLoader
  loadVideo?: Tier1VideoLoader
  waitForFonts?: () => Promise<unknown>
}

export type Tier1Player = {
  total: number
  targetSize: Size
  ready: Promise<void>
  renderAt: (t: number) => Promise<void>
  close: () => void
}

export type MountTier1Options = Omit<Tier1PlayerOptions, 'waitForFonts'> & {
  hostDocument?: Document
}

type MediaEntry = Manifest['media'][number]

type ActiveLeaf = {
  primitive: Primitive
  activeFrom: number
}

export const projectUrl = (file: string): string =>
  '/project/' + file.split('/').map(encodeURIComponent).join('/')

const defaultBaseHref = (): string =>
  typeof globalThis.location?.href === 'string' && globalThis.location.href
    ? globalThis.location.href
    : 'dome://app/index.html'

async function defaultLoadImage(url: string, baseHref: string): Promise<CanvasImageSource> {
  const img = new Image()
  img.src = new URL(url, baseHref).href
  await img.decode()
  if (img.naturalWidth === 0 || img.naturalHeight === 0) {
    throw new Error(`Image ${url} decoded with zero dimensions`)
  }
  return img
}

function findMediaEntry(manifest: Manifest, src: string): MediaEntry {
  const entry = manifest.media.find((m) => m.file === src)
  if (!entry) throw new Error(`Asset "${src}" is not in the manifest (assets.json)`)
  if (entry.kind !== 'image' && entry.kind !== 'video') {
    throw new Error(`Asset "${src}" is a ${entry.kind}, expected an image or video`)
  }
  return entry
}

function collectPrimitives(primitives: readonly Primitive[], out: Primitive[] = []): Primitive[] {
  for (const p of primitives) {
    if (p.kind === 'group') {
      const children = p.props.children
      if (Array.isArray(children)) collectPrimitives(children as Primitive[], out)
    } else {
      out.push(p)
    }
  }
  return out
}

const isActive = (from: number, to: number, clampedT: number, duration: number): boolean =>
  clampedT >= from && (clampedT < to || (clampedT === duration && to === duration))

function collectActiveLeaves(
  primitives: readonly Primitive[],
  clampedT: number,
  duration: number,
  inheritedFrom?: number,
  out: ActiveLeaf[] = [],
): ActiveLeaf[] {
  for (const p of primitives) {
    let activeFrom: number
    if (inheritedFrom === undefined) {
      if (typeof p.from !== 'number' || typeof p.to !== 'number') continue
      if (!isActive(p.from, p.to, clampedT, duration)) continue
      activeFrom = p.from
    } else {
      activeFrom = inheritedFrom
    }

    if (p.kind === 'group') {
      const children = p.props.children
      if (Array.isArray(children)) collectActiveLeaves(children as Primitive[], clampedT, duration, activeFrom, out)
    } else {
      out.push({ primitive: p, activeFrom })
    }
  }
  return out
}

function resolveCssUrls(cssText: string, base: string | null | undefined): string {
  if (!base) return cssText
  return cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (match, _q, rawUrl: string) => {
    try {
      return `url("${new URL(rawUrl, base).href}")`
    } catch {
      return match
    }
  })
}

function collectFontFaceRules(hostDoc: Document | undefined): string[] {
  if (!hostDoc?.styleSheets) return []
  const rules: string[] = []
  for (const sheet of hostDoc.styleSheets) {
    try {
      const base = sheet.href || hostDoc.baseURI
      for (const rule of sheet.cssRules) {
        if (rule.cssText.startsWith('@font-face')) {
          rules.push(resolveCssUrls(rule.cssText, base))
        }
      }
    } catch {
      // Skip inaccessible stylesheets cleanly without leaking host layout rules
    }
  }
  return rules
}

/**
 * Creates a deterministic 2D canvas player for a validated Tier 1 Scene.
 */
export function createTier1Player(
  canvas: CanvasLike,
  scene: Scene,
  manifest: Manifest,
  opts?: Tier1PlayerOptions,
): Tier1Player {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Tier 1 Scene canvas has no 2D rendering context')

  const scale = opts?.scale ?? 1
  const targetSize = scaleSize(scene.size, scale)
  const cacheBust = opts?.cacheBust ?? Date.now()
  const baseHref = opts?.baseHref ?? defaultBaseHref()
  const loadImage: Tier1ImageLoader = opts?.loadImage ?? ((url) => defaultLoadImage(url, baseHref))
  const loadVideo: Tier1VideoLoader = opts?.loadVideo ?? openVideo

  const stillImages = new Map<string, CanvasImageSource>()
  const videoAssets = new Map<Primitive, Video>()
  const openedVideos: Video[] = []
  let closed = false
  let readySettled = false

  const close = () => {
    if (closed) return
    closed = true
    while (openedVideos.length) {
      const v = openedVideos.pop()!
      try {
        v.close()
      } catch {
        // Ignore cleanup errors on close
      }
    }
    videoAssets.clear()
    stillImages.clear()
  }

  const ready = (async () => {
    try {
      const leaves = collectPrimitives(scene.primitives)
      const stillSrcs = new Set<string>()
      const videoPrims: { primitive: Primitive; src: string }[] = []

      for (const leaf of leaves) {
        if (leaf.kind !== 'image') continue
        const src = String(leaf.props.src ?? '')
        const entry = findMediaEntry(manifest, src)
        if (entry.kind === 'image') stillSrcs.add(src)
        else videoPrims.push({ primitive: leaf, src })
      }

      await Promise.all([
        ...[...stillSrcs].map(async (src) => {
          const img = await loadImage(`${projectUrl(src)}?v=${cacheBust}`)
          if (closed) return
          stillImages.set(src, img)
        }),
        ...videoPrims.map(async ({ primitive, src }) => {
          const video = loadVideo(new URL(projectUrl(src), baseHref).href)
          openedVideos.push(video)
          await video.ready
          if (closed) {
            try {
              video.close()
            } catch {}
            return
          }
          videoAssets.set(primitive, video)
        }),
      ])

      if (closed) throw new Error('Tier 1 Scene was closed')
      await opts?.waitForFonts?.()
      if (closed) throw new Error('Tier 1 Scene was closed')
      readySettled = true
    } catch (e) {
      close()
      throw e
    }
  })()

  // Prevent unhandled rejection noise before caller awaits `ready` (awaiting `ready` still rejects).
  void ready.catch(() => {})

  const renderAt = async (t: number): Promise<void> => {
    if (!Number.isFinite(t)) throw new Error(`Invalid renderAt time: ${String(t)}`)
    if (!readySettled) await ready
    if (closed) throw new Error('Tier 1 Scene was closed')

    const clampedT = Math.max(0, Math.min(t, scene.duration))
    const active = collectActiveLeaves(scene.primitives, clampedT, scene.duration)

    const videoPics = new Map<Primitive, CanvasImageSource>()
    const videoLeaves = active.filter(({ primitive }) => videoAssets.has(primitive))
    if (videoLeaves.length > 0) {
      await Promise.all(
        videoLeaves.map(async ({ primitive, activeFrom }) => {
          const video = videoAssets.get(primitive)!
          const pic = await video.frameAt(Math.max(0, clampedT - activeFrom))
          videoPics.set(primitive, pic)
        }),
      )
      if (closed) throw new Error('Tier 1 Scene was closed')
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    try {
      ctx.scale(canvas.width / scene.size.w, canvas.height / scene.size.h)
      for (const { primitive } of active) {
        if (primitive.kind === 'rect') {
          const { x, y, w, h, fill } = primitive.props as { x: number; y: number; w: number; h: number; fill: string }
          ctx.fillStyle = fill
          ctx.fillRect(x, y, w, h)
        } else if (primitive.kind === 'text') {
          const { text, x, y, size, color } = primitive.props as {
            text: string
            x: number
            y: number
            size: number
            color: string
          }
          ctx.fillStyle = color
          ctx.textBaseline = 'top'
          ctx.textAlign = 'left'
          ctx.font = `700 ${size}px Geist, system-ui, sans-serif`
          ctx.fillText(text, x, y)
        } else if (primitive.kind === 'image') {
          const { src, x, y, w, h } = primitive.props as { src: string; x: number; y: number; w: number; h: number }
          const source = videoPics.get(primitive) ?? stillImages.get(src)
          if (!source) throw new Error(`Tier 1 asset "${src}" is not ready`)
          ctx.drawImage(source, x, y, w, h)
        }
      }
    } finally {
      ctx.restore()
    }
  }

  return { total: scene.duration, targetSize, ready, renderAt, close }
}

/**
 * Mounts a validated Tier 1 `.json` Scene into a scriptless same-origin `about:blank` iframe,
 * exposing `TOTAL`, `ready`, and `renderAt` on `frame.contentWindow` and `<canvas id="c">` in the document.
 */
export async function mountTier1Scene(
  frame: HTMLIFrameElement,
  scene: Scene,
  manifest: Manifest,
  opts?: MountTier1Options,
): Promise<{ close: () => void }> {
  const targetSize = scaleSize(scene.size, opts?.scale ?? 1)
  const loaded = new Promise<void>((resolve) => frame.addEventListener('load', () => resolve(), { once: true }))
  frame.src = 'about:blank'
  await loaded

  const doc = frame.contentDocument
  const win = frame.contentWindow as unknown as SceneWindow | null
  if (!doc || !win) throw new Error('Tier 1 Scene iframe has no same-origin document')
  const head = doc.head ?? doc.documentElement
  const body = doc.body ?? doc.documentElement
  if (!head || !body) throw new Error('Tier 1 Scene iframe document has no head or body')

  const fontFaces = collectFontFaceRules(opts?.hostDocument ?? (typeof document !== 'undefined' ? document : undefined))
  const style = doc.createElement('style')
  style.textContent =
    'html,body{margin:0!important;overflow:hidden!important;background:transparent!important}#c{display:block}' +
    (fontFaces.length ? '\n' + fontFaces.join('\n') : '')
  head.append(style)

  const canvas = doc.createElement('canvas')
  canvas.id = 'c'
  canvas.width = targetSize.w
  canvas.height = targetSize.h
  body.append(canvas)

  const hasText = collectPrimitives(scene.primitives).some((p) => p.kind === 'text')
  const waitForFonts = async () => {
    const fonts = doc.fonts
    if (!fonts) return
    if (hasText && typeof fonts.load === 'function') {
      await Promise.allSettled([fonts.load('700 16px Geist'), fonts.ready])
      return
    }
    await fonts.ready
  }

  const player = createTier1Player(canvas, scene, manifest, { ...opts, waitForFonts })
  win.TOTAL = player.total
  win.ready = player.ready
  win.renderAt = player.renderAt

  return { close: player.close }
}

import { contrastRatio, parseColor, type CaptionPreset } from '../../main/presets/preset-catalog'
import { openVideo, type Video } from '../video/dome-video'
import { scaleSize, type Size } from '../viewer/project'
import type { SceneWindow } from '../viewer/scene'
import type { CaptionWord, Manifest, Primitive, PrimitiveMotion, Scene } from './scene-schema'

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
> &
  Partial<
    Pick<
      CanvasRenderingContext2D,
      | 'translate'
      | 'measureText'
      | 'roundRect'
      | 'beginPath'
      | 'rect'
      | 'clip'
      | 'fill'
      | 'strokeStyle'
      | 'lineWidth'
      | 'stroke'
      | 'strokeRect'
      | 'globalAlpha'
    >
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
  activeTo: number
}

const FONT_FAMILY = 'Geist, system-ui, sans-serif'
const clamp01 = (u: number): number => Math.max(0, Math.min(1, u))
const cubicEaseOut = (u: number): number => 1 - Math.pow(1 - clamp01(u), 3)

// Closed-form underdamped spring settled cleanly to exact 0 at u=0 and exact 1 at u>=1 (zero state across frames).
function analyticSpring(u: number): number {
  const p = clamp01(u)
  if (p <= 0) return 0
  if (p >= 1) return 1
  const damping = 0.68
  const omega = 13.5
  const tau = 0.45
  const wd = omega * Math.sqrt(1 - damping * damping)
  const evalAt = (x: number) => {
    const t = x * tau
    return (
      1 -
      Math.exp(-damping * omega * t) *
        (Math.cos(wd * t) + (damping / Math.sqrt(1 - damping * damping)) * Math.sin(wd * t))
    )
  }
  const endVal = evalAt(1)
  return evalAt(p) + (1 - endVal) * Math.pow(p, 4)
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
  inherited?: { from: number; to: number },
  out: ActiveLeaf[] = [],
): ActiveLeaf[] {
  for (const p of primitives) {
    let activeFrom: number
    let activeTo: number
    if (inherited === undefined) {
      if (typeof p.from !== 'number' || typeof p.to !== 'number') continue
      if (!isActive(p.from, p.to, clampedT, duration)) continue
      activeFrom = p.from
      activeTo = p.to
    } else {
      activeFrom = inherited.from
      activeTo = inherited.to
    }

    if (p.kind === 'group') {
      const children = p.props.children
      if (Array.isArray(children)) {
        collectActiveLeaves(children as Primitive[], clampedT, duration, { from: activeFrom, to: activeTo }, out)
      }
    } else {
      out.push({ primitive: p, activeFrom, activeTo })
    }
  }
  return out
}

function measureTextWidth(ctx: Canvas2DContext, text: string, fontSize: number): number {
  if (typeof ctx.measureText === 'function') {
    const measured = ctx.measureText(text).width
    if (Number.isFinite(measured)) return measured
  }
  return text.length * fontSize * 0.56
}

function fillRoundedRect(ctx: Canvas2DContext, x: number, y: number, w: number, h: number, radius: number): void {
  if (typeof ctx.roundRect === 'function' && typeof ctx.beginPath === 'function' && typeof ctx.fill === 'function') {
    ctx.beginPath()
    ctx.roundRect(x, y, w, h, Math.min(radius, w / 2, h / 2))
    ctx.fill()
    return
  }
  ctx.fillRect(x, y, w, h)
}

function pickContrastingInk(bgColor: string, preferred: string): string {
  const bg = parseColor(bgColor)
  const pref = parseColor(preferred)
  if (!bg) return preferred
  if (pref && contrastRatio(pref, bg) >= 3.0) return preferred
  const dark = { r: 18, g: 16, b: 14, a: 1 }
  const light = { r: 244, g: 239, b: 230, a: 1 }
  return contrastRatio(dark, bg) >= contrastRatio(light, bg) ? '#12100e' : '#f4efe6'
}

function wrapTextLines(ctx: Canvas2DContext, text: string, fontSize: number, maxW: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return []
  const lines: string[] = []
  let line = words[0]
  for (let i = 1; i < words.length; i++) {
    const cand = `${line} ${words[i]}`
    if (measureTextWidth(ctx, cand, fontSize) <= maxW) {
      line = cand
    } else {
      lines.push(line)
      line = words[i]
    }
  }
  lines.push(line)
  return lines
}

function computePrimitiveBounds(
  ctx: Canvas2DContext,
  p: Primitive,
  sceneSize: Size,
): { x: number; y: number; w: number; h: number } {
  if (p.kind === 'rect' || p.kind === 'image') {
    const { x, y, w, h } = p.props as { x: number; y: number; w: number; h: number }
    return { x, y, w, h }
  }
  if (p.kind === 'caption') {
    const { x, y, w, size } = p.props as { x: number; y: number; w: number; size: number }
    return { x, y, w, h: Math.max(size * 1.8, 60) }
  }
  if (p.kind === 'callout') {
    const { x, y, w, h } = p.props as { x: number; y: number; w: number; h?: number }
    return { x, y, w, h: typeof h === 'number' ? h : 120 }
  }
  if (p.kind === 'text') {
    const { text, x, y, size } = p.props as { text: string; x: number; y: number; size: number }
    ctx.font = `700 ${size}px ${FONT_FAMILY}`
    return { x, y, w: Math.max(size, measureTextWidth(ctx, text, size)), h: size }
  }
  if (p.kind === 'group') {
    const children = Array.isArray(p.props.children) ? (p.props.children as Primitive[]) : []
    if (children.length > 0) {
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const c of children) {
        const b = computePrimitiveBounds(ctx, c, sceneSize)
        minX = Math.min(minX, b.x)
        minY = Math.min(minY, b.y)
        maxX = Math.max(maxX, b.x + b.w)
        maxY = Math.max(maxY, b.y + b.h)
      }
      if (Number.isFinite(minX)) return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
    }
  }
  return { x: 0, y: 0, w: sceneSize.w, h: sceneSize.h }
}

function withEntranceMotion(
  ctx: Canvas2DContext,
  motion: PrimitiveMotion | undefined,
  localT: number,
  bounds: { x: number; y: number; w: number; h: number },
  draw: () => void,
): void {
  if (!motion || motion.preset === 'punch-in') {
    draw()
    return
  }

  let scale = 1
  let dx = 0
  let dy = 0
  let alpha = 1

  if (motion.preset === 'pop') {
    const e = cubicEaseOut(localT / 0.22)
    scale = 0.86 + 0.14 * e
    alpha = 0.78 + 0.22 * e
  } else if (motion.preset === 'spring-scale') {
    const u = clamp01(localT / 0.42)
    scale = 0.82 + 0.18 * analyticSpring(u)
    alpha = Math.min(1, 0.78 + 0.22 * cubicEaseOut(u * 1.4))
  } else if (motion.preset === 'slide-snap') {
    const e = cubicEaseOut(localT / 0.28)
    const dist = 56
    const dir = motion.direction ?? 'up'
    if (dir === 'up') dy = (1 - e) * dist
    else if (dir === 'down') dy = -(1 - e) * dist
    else if (dir === 'left') dx = (1 - e) * dist
    else dx = -(1 - e) * dist
    alpha = 0.78 + 0.22 * e
  }

  const cx = bounds.x + bounds.w / 2
  const cy = bounds.y + bounds.h / 2
  const prevAlpha = typeof ctx.globalAlpha === 'number' ? ctx.globalAlpha : undefined
  ctx.save()
  try {
    if (prevAlpha !== undefined) {
      ctx.globalAlpha = prevAlpha * alpha
    }
    if (typeof ctx.translate === 'function') {
      ctx.translate(cx + dx, cy + dy)
      if (scale !== 1) ctx.scale(scale, scale)
      ctx.translate(-cx, -cy)
    }
    draw()
  } finally {
    if (prevAlpha !== undefined) ctx.globalAlpha = prevAlpha
    ctx.restore()
  }
}

type CaptionPhrase = { words: CaptionWord[]; start: number; end: number }

function buildCaptionPhrases(
  ctx: Canvas2DContext,
  words: readonly CaptionWord[],
  fontSize: number,
  maxInnerW: number,
  maxWordsPerPhrase: number,
): CaptionPhrase[] {
  const phrases: CaptionPhrase[] = []
  let current: CaptionWord[] = []
  let lineW = 0
  const spaceW = measureTextWidth(ctx, ' ', fontSize)

  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const prev = words[i - 1]
    const wWidth = measureTextWidth(ctx, w.word, fontSize)
    const gapPause = prev ? w.start - prev.end : 0
    const nextW = current.length === 0 ? wWidth : lineW + spaceW + wWidth
    const shouldBreak =
      current.length > 0 &&
      (gapPause >= 0.42 || current.length >= maxWordsPerPhrase || nextW > maxInnerW * 1.85)

    if (shouldBreak) {
      phrases.push({ words: current, start: current[0].start, end: current[current.length - 1].end })
      current = [w]
      lineW = wWidth
    } else {
      current.push(w)
      lineW = nextW
    }
  }
  if (current.length > 0) {
    phrases.push({ words: current, start: current[0].start, end: current[current.length - 1].end })
  }
  return phrases
}

function findActiveWordIndex(words: readonly CaptionWord[], t: number, duration: number): number {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (t >= w.start && (t < w.end || (t === duration && w.end === duration))) return i
  }
  let latest = 0
  for (let i = 0; i < words.length; i++) {
    if (t >= words[i].start) latest = i
  }
  return latest
}

function wrapPhraseLines(
  ctx: Canvas2DContext,
  words: readonly CaptionWord[],
  fontSize: number,
  maxInnerW: number,
  preset?: CaptionPreset,
): CaptionWord[][] {
  const peakScale = preset === 'keyword-emphasis' ? 1.12 : preset === 'pop' ? 1.1 : 1
  const peakSize = Math.round(fontSize * peakScale)
  ctx.font = `800 ${peakSize}px ${FONT_FAMILY}`
  const spaceW = Math.max(measureTextWidth(ctx, ' ', fontSize), Math.round(fontSize * 0.32))
  const lines: CaptionWord[][] = []
  let cur: CaptionWord[] = []
  let curW = 0

  for (const w of words) {
    const ww = measureTextWidth(ctx, w.word, peakSize)
    const added = cur.length === 0 ? ww : spaceW + ww
    if (cur.length > 0 && curW + added > maxInnerW) {
      lines.push(cur)
      cur = [w]
      curW = ww
    } else {
      cur.push(w)
      curW += added
    }
  }
  if (cur.length > 0) lines.push(cur)
  ctx.font = `700 ${fontSize}px ${FONT_FAMILY}`
  return lines
}

function drawCaptionPrimitive(
  ctx: Canvas2DContext,
  props: Record<string, unknown>,
  clampedT: number,
  duration: number,
): void {
  const preset = props.preset as CaptionPreset
  const words = props.words as CaptionWord[]
  const x = props.x as number
  const y = props.y as number
  const w = props.w as number
  const size = props.size as number
  const color = props.color as string
  const accent = props.accent as string
  const bg = typeof props.bg === 'string' ? props.bg : null
  const align = props.align === 'left' ? 'left' : 'center'

  const padX = Math.min(28, Math.round(w * 0.06))
  const padY = Math.round(size * 0.42)
  const innerW = Math.max(40, w - padX * 2)
  const fontSpec = `700 ${size}px ${FONT_FAMILY}`
  ctx.font = fontSpec

  const maxWords = preset === 'kinetic-stack' ? 4 : 6
  const phrases = buildCaptionPhrases(ctx, words, size, innerW, maxWords)
  const globalWordIdx = findActiveWordIndex(words, clampedT, duration)
  const activeWordObj = words[globalWordIdx]
  const activePhrase =
    phrases.find((ph) => ph.words.includes(activeWordObj)) ?? phrases[0]
  const phraseWords = activePhrase.words

  if (preset === 'kinetic-stack') {
    const lineStep = Math.round(size * 1.24)
    const stackH = phraseWords.length * lineStep + padY * 2
    if (bg) {
      ctx.fillStyle = bg
      fillRoundedRect(ctx, x, y, w, stackH, 16)
    }
    ctx.textBaseline = 'top'
    phraseWords.forEach((wordObj, idx) => {
      const local = clampedT - wordObj.start
      const revealed = local >= 0 || idx === 0
      if (!revealed) return
      const u = local >= 0 ? clamp01(local / 0.24) : 1
      const spring = analyticSpring(u)
      const isActiveWord = wordObj === activeWordObj
      const isEmph = wordObj.emphasis === true || isActiveWord
      const wordSize = isEmph ? Math.round(size * 1.12) : size
      const wy = y + padY + idx * lineStep + (1 - spring) * 18
      const rawWx = align === 'center' ? x + w / 2 : x + padX
      const wx = Math.max(x, Math.min(x + w, rawWx))
      ctx.font = `${isEmph ? 800 : 700} ${wordSize}px ${FONT_FAMILY}`
      ctx.textAlign = align
      ctx.fillStyle = isEmph ? accent : color
      ctx.fillText(wordObj.word, wx, wy, innerW)
    })
    return
  }

  const lines = wrapPhraseLines(ctx, phraseWords, size, innerW, preset)
  const lineH = Math.round(size * 1.28)
  const boxH = lines.length * lineH + padY * 2

  if (bg) {
    ctx.fillStyle = bg
    fillRoundedRect(ctx, x, y, w, boxH, 16)
  }

  if (preset === 'editorial') {
    ctx.fillStyle = accent
    ctx.fillRect(x, y + 8, 6, Math.max(12, boxH - 16))
  }

  ctx.font = fontSpec
  const spaceW = Math.max(measureTextWidth(ctx, ' ', size), Math.round(size * 0.32))
  ctx.textBaseline = 'top'

  lines.forEach((lineWords, lineIdx) => {
    const wordWidths = lineWords.map((lw) => {
      const isLwActive = lw === activeWordObj
      const isLwEmph = lw.emphasis === true
      let lwSize = size
      if (preset === 'pop' && isLwActive) {
        const popProgress = cubicEaseOut((clampedT - lw.start) / 0.14)
        lwSize = Math.round(size * (1 + 0.1 * popProgress))
      } else if (preset === 'keyword-emphasis' && (isLwEmph || isLwActive)) {
        lwSize = Math.round(size * 1.12)
      }
      const lwWeight = isLwActive || isLwEmph ? 800 : 700
      ctx.font = `${lwWeight} ${lwSize}px ${FONT_FAMILY}`
      return Math.min(innerW, measureTextWidth(ctx, lw.word, lwSize))
    })
    const totalLineW = Math.min(
      innerW,
      wordWidths.reduce((acc, cur) => acc + cur, 0) + Math.max(0, lineWords.length - 1) * spaceW,
    )
    const rawStartX = align === 'center' ? x + (w - totalLineW) / 2 : x + padX + (preset === 'editorial' ? 12 : 0)
    let cursorX = Math.max(x + 4, Math.min(x + w - 4, rawStartX))
    const lineY = y + padY + lineIdx * lineH

    lineWords.forEach((wordObj, wIdx) => {
      const ww = wordWidths[wIdx]
      const clampedW = Math.min(ww, Math.max(12, x + w - padX / 2 - cursorX))
      const isSpokenOrCurrent = clampedT >= wordObj.start
      const isActiveWord = wordObj === activeWordObj
      const isEmph = wordObj.emphasis === true
      let drawSize = size
      let drawY = lineY
      let fill = color

      if (preset === 'pop') {
        if (isActiveWord) {
          const popProgress = cubicEaseOut((clampedT - wordObj.start) / 0.14)
          drawSize = Math.round(size * (1 + 0.1 * popProgress))
          drawY = lineY - Math.round((drawSize - size) * 0.4)
          fill = accent
        } else if (isSpokenOrCurrent) {
          fill = color
        }
      } else if (preset === 'highlight') {
        if (isActiveWord) {
          ctx.fillStyle = accent
          fillRoundedRect(ctx, Math.max(x, cursorX - 6), lineY - 4, Math.min(w, clampedW + 12), size + 10, 8)
          fill = pickContrastingInk(accent, '#12100e')
        }
      } else if (preset === 'karaoke') {
        if (isActiveWord) {
          const span = Math.max(0.05, wordObj.end - wordObj.start)
          const prog = clamp01((clampedT - wordObj.start) / span)
          const barY = lineY + size + 4
          ctx.fillStyle = accent
          const prevAlpha = typeof ctx.globalAlpha === 'number' ? ctx.globalAlpha : undefined
          ctx.save()
          try {
            if (prevAlpha !== undefined) {
              ctx.globalAlpha = prevAlpha * 0.28
            }
            ctx.fillRect(cursorX, barY, clampedW, 5)
          } finally {
            if (prevAlpha !== undefined) ctx.globalAlpha = prevAlpha
            ctx.restore()
          }
          const barW = Math.round(clampedW * prog)
          if (barW > 0) {
            ctx.fillRect(cursorX, barY, barW, 5)
          }
          fill = accent
        } else if (clampedT >= wordObj.end) {
          fill = accent
        }
      } else if (preset === 'keyword-emphasis') {
        if (isEmph || isActiveWord) {
          drawSize = Math.round(size * 1.12)
          drawY = lineY - Math.round((drawSize - size) * 0.4)
          fill = accent
          if (isEmph) {
            ctx.fillStyle = accent
            ctx.fillRect(cursorX, lineY + size + 4, clampedW, 4)
          }
        }
      } else if (preset === 'editorial') {
        fill = isActiveWord ? accent : color
      }

      ctx.font = `${isActiveWord || isEmph ? 800 : 700} ${drawSize}px ${FONT_FAMILY}`
      ctx.textAlign = 'left'
      ctx.fillStyle = fill
      const drawX = Math.max(x, Math.min(x + w - 4, cursorX))
      ctx.fillText(wordObj.word, drawX, drawY, Math.max(12, x + w - drawX))
      cursorX += clampedW + spaceW
    })
  })
}

function drawCalloutPrimitive(ctx: Canvas2DContext, props: Record<string, unknown>): void {
  const title = props.title as string
  const x = props.x as number
  const y = props.y as number
  const w = props.w as number
  const color = props.color as string
  const accent = props.accent as string
  const bg = props.bg as string
  const subtitle = typeof props.subtitle === 'string' ? props.subtitle : null
  const badge = typeof props.badge === 'string' ? props.badge : null
  const explicitH = typeof props.h === 'number' ? props.h : null

  const padX = Math.min(28, Math.round(w * 0.05))
  const padY = 18
  const innerW = Math.max(40, w - padX * 2 - 12)
  const titleSize = Math.max(24, Math.min(42, Math.round(w * 0.052)))
  const subSize = Math.max(18, Math.round(titleSize * 0.68))
  const badgeSize = Math.max(14, Math.round(titleSize * 0.48))

  ctx.font = `700 ${titleSize}px ${FONT_FAMILY}`
  const titleLines = wrapTextLines(ctx, title, titleSize, innerW)
  ctx.font = `500 ${subSize}px ${FONT_FAMILY}`
  const subLines = subtitle ? wrapTextLines(ctx, subtitle, subSize, innerW) : []

  const badgeH = badge ? badgeSize + 14 : 0
  const badgeGap = badge ? 10 : 0
  const titleBlockH = titleLines.length * Math.round(titleSize * 1.2)
  const subGap = subLines.length > 0 ? 8 : 0
  const subBlockH = subLines.length * Math.round(subSize * 1.25)
  const computedH = padY * 2 + badgeH + badgeGap + titleBlockH + subGap + subBlockH
  const boxH = explicitH ?? computedH

  ctx.fillStyle = bg
  fillRoundedRect(ctx, x, y, w, boxH, 16)
  ctx.fillStyle = accent
  ctx.fillRect(x, y, Math.min(10, w), boxH)

  let cursorY = y + padY
  const textX = Math.min(x + w - 8, x + padX + 8)
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'

  if (badge) {
    ctx.font = `700 ${badgeSize}px ${FONT_FAMILY}`
    const badgeW = Math.min(innerW, measureTextWidth(ctx, badge, badgeSize) + 20)
    ctx.fillStyle = accent
    fillRoundedRect(ctx, textX, cursorY, badgeW, badgeH, 8)
    ctx.fillStyle = pickContrastingInk(accent, '#12100e')
    ctx.fillText(badge, textX + 10, cursorY + 7, Math.max(12, badgeW - 20))
    cursorY += badgeH + badgeGap
  }

  ctx.font = `700 ${titleSize}px ${FONT_FAMILY}`
  ctx.fillStyle = color
  const titleLineH = Math.round(titleSize * 1.2)
  for (const line of titleLines) {
    ctx.fillText(line, textX, cursorY, innerW)
    cursorY += titleLineH
  }

  if (subLines.length > 0) {
    cursorY += subGap
    ctx.font = `500 ${subSize}px ${FONT_FAMILY}`
    ctx.fillStyle = color
    const subLineH = Math.round(subSize * 1.25)
    for (const line of subLines) {
      ctx.fillText(line, textX, cursorY, innerW)
      cursorY += subLineH
    }
  }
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

  const renderNode = (
    primitive: Primitive,
    clampedT: number,
    activeFrom: number,
    activeTo: number,
    videoPics: Map<Primitive, CanvasImageSource>,
  ): void => {
    const localT = Math.max(0, clampedT - activeFrom)
    if (primitive.kind === 'group') {
      const children = primitive.props.children
      if (!Array.isArray(children)) return
      const drawChildren = () => {
        for (const child of children as Primitive[]) {
          renderNode(child, clampedT, activeFrom, activeTo, videoPics)
        }
      }
      if (primitive.motion) {
        withEntranceMotion(ctx, primitive.motion, localT, computePrimitiveBounds(ctx, primitive, scene.size), drawChildren)
      } else {
        drawChildren()
      }
      return
    }

    const drawLeaf = () => {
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
        ctx.font = `700 ${size}px ${FONT_FAMILY}`
        ctx.fillText(text, x, y)
      } else if (primitive.kind === 'image') {
        const { src, x, y, w, h } = primitive.props as { src: string; x: number; y: number; w: number; h: number }
        const source = videoPics.get(primitive) ?? stillImages.get(src)
        if (!source) throw new Error(`Tier 1 asset "${src}" is not ready`)
        if (primitive.motion?.preset === 'punch-in') {
          const targetZoom = primitive.motion.zoom ?? 1.18
          const focusX = primitive.motion.focusX ?? 0.5
          const focusY = primitive.motion.focusY ?? 0.5
          const rampDur = Math.min(0.45, Math.max(0.15, (activeTo - activeFrom) * 0.35))
          const currentZoom = 1 + (targetZoom - 1) * cubicEaseOut(localT / rampDur)
          const zw = w * currentZoom
          const zh = h * currentZoom
          const dx = x - (zw - w) * focusX
          const dy = y - (zh - h) * focusY
          ctx.save()
          try {
            if (typeof ctx.beginPath === 'function' && typeof ctx.rect === 'function' && typeof ctx.clip === 'function') {
              ctx.beginPath()
              ctx.rect(x, y, w, h)
              ctx.clip()
            }
            ctx.drawImage(source, dx, dy, zw, zh)
          } finally {
            ctx.restore()
          }
        } else {
          ctx.drawImage(source, x, y, w, h)
        }
      } else if (primitive.kind === 'caption') {
        drawCaptionPrimitive(ctx, primitive.props, clampedT, scene.duration)
      } else if (primitive.kind === 'callout') {
        drawCalloutPrimitive(ctx, primitive.props)
      }
    }

    if (primitive.motion && primitive.motion.preset !== 'punch-in') {
      withEntranceMotion(ctx, primitive.motion, localT, computePrimitiveBounds(ctx, primitive, scene.size), drawLeaf)
    } else {
      drawLeaf()
    }
  }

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
          const trimStart = typeof primitive.props.trimStart === 'number' ? primitive.props.trimStart : 0
          const pic = await video.frameAt(trimStart + Math.max(0, clampedT - activeFrom))
          videoPics.set(primitive, pic)
        }),
      )
      if (closed) throw new Error('Tier 1 Scene was closed')
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    try {
      ctx.scale(canvas.width / scene.size.w, canvas.height / scene.size.h)
      for (const p of scene.primitives) {
        if (typeof p.from !== 'number' || typeof p.to !== 'number') continue
        if (!isActive(p.from, p.to, clampedT, scene.duration)) continue
        renderNode(p, clampedT, p.from, p.to, videoPics)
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

  const hasText = collectPrimitives(scene.primitives).some(
    (p) => p.kind === 'text' || p.kind === 'caption' || p.kind === 'callout',
  )
  const waitForFonts = async () => {
    const fonts = doc.fonts
    if (!fonts) return
    if (hasText && typeof fonts.load === 'function') {
      await Promise.allSettled([
        fonts.load('400 16px Geist'),
        fonts.load('500 16px Geist'),
        fonts.load('600 16px Geist'),
        fonts.load('700 16px Geist'),
        fonts.load('800 16px Geist'),
        fonts.ready,
      ])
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

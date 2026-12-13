import {
  CAPTION_PRESET_CHOICES,
  FRAMING_PRESET_CHOICES,
  MOTION_PRESET_CHOICES,
  resolvePresetSelection,
  selectPresetProfile,
  type CaptionPresetChoice,
  type FramingPresetChoice,
  type MotionPresetChoice,
} from '../../main/presets/preset-selector'
import type {
  ReviewFrameSample,
  ReviewInspection,
  ReviewSavedRecord,
} from '../../main/review/review-plan'
import {
  PACING_VARIANTS,
  REVIEW_ASPECTS,
  REVIEW_STYLES,
  type LockedReviewSummary,
  type PacingVariant,
  type PacingVariantId,
  type PresetSelectionSummary,
  type ReviewAspect,
  type ReviewBeat,
  type ReviewKnobs,
  type ReviewStyle,
} from '../../shared/review-contracts'
import { dome } from '../bridge'
import { $, errorText } from '../dom'
import { icon } from '../icons'
import { isTrustedUiEvent } from '../security/trusted-ui'
import { frameCount } from '../viewer/project-time'

const REVIEW_STYLE_SET = new Set<ReviewStyle>(REVIEW_STYLES)
const PACING_VARIANT_SET = new Set<PacingVariantId>(PACING_VARIANTS)
const REVIEW_ASPECT_SET = new Set<ReviewAspect>(REVIEW_ASPECTS)
const CAPTION_PRESET_SET = new Set<CaptionPresetChoice>(CAPTION_PRESET_CHOICES)
const MOTION_PRESET_SET = new Set<MotionPresetChoice>(MOTION_PRESET_CHOICES)
const FRAMING_PRESET_SET = new Set<FramingPresetChoice>(FRAMING_PRESET_CHOICES)

export function resolveClientPresetSelection(
  base: PresetSelectionSummary | null | undefined,
  knobs: Pick<ReviewKnobs, 'style' | 'aspect' | 'captionPreset' | 'motionPreset' | 'framingPreset'>,
  locked = false,
): PresetSelectionSummary {
  const auto = selectPresetProfile({ aspect: knobs.aspect, styleId: knobs.style })
  if (base) {
    const seededAuto = {
      caption: knobs.captionPreset && knobs.captionPreset !== 'auto' ? auto.caption : base.effectiveCaption,
      motion: knobs.motionPreset && knobs.motionPreset !== 'auto' ? auto.motion : base.effectiveMotion,
      framing: knobs.framingPreset && knobs.framingPreset !== 'auto' ? auto.framing : base.effectiveFraming,
      brandAccent: base.brandAccent,
      brandText: base.brandText,
      brandBg: base.brandBg,
      signalsUsed: base.signalsUsed,
      fallbacks: [],
      reason: base.reason,
    }
    return resolvePresetSelection(seededAuto, knobs, locked)
  }
  return resolvePresetSelection(auto, knobs, locked)
}

export type PreviewImageLike = {
  complete: boolean
  naturalWidth: number
  naturalHeight: number
}

export type Preview2DContext = {
  fillStyle: string | CanvasGradient | CanvasPattern
  strokeStyle: string | CanvasGradient | CanvasPattern
  lineWidth: number
  font: string
  textAlign: CanvasTextAlign
  textBaseline: CanvasTextBaseline
  globalAlpha: number
  save(): void
  restore(): void
  clearRect(x: number, y: number, w: number, h: number): void
  fillRect(x: number, y: number, w: number, h: number): void
  strokeRect(x: number, y: number, w: number, h: number): void
  setLineDash(segments: number[]): void
  beginPath(): void
  roundRect?(x: number, y: number, w: number, h: number, radii?: number): void
  fill(): void
  stroke(): void
  drawImage(
    image: CanvasImageSource | PreviewImageLike,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void
  fillText(text: string, x: number, y: number, maxWidth?: number): void
  measureText(text: string): { width: number }
}

export type PreviewRenderState = {
  width: number
  height: number
  knobs: ReviewKnobs
  variant: PacingVariant | null
  beat: ReviewBeat | null
  sample: ReviewFrameSample | null
  image: PreviewImageLike | null
  nextSample: ReviewFrameSample | null
  nextImage: PreviewImageLike | null
  presetSelection?: PresetSelectionSummary | null
}

const STYLE_LABELS: Record<ReviewStyle, string> = {
  'screen-share-promo': 'Screen Share Promo',
  'kinetic-typography': 'Kinetic Typography',
  'aroll-broll-captions': 'A-Roll + B-Roll + Captions',
}

export function previewCanvasDimensions(aspect: ReviewAspect): { width: number; height: number } {
  if (aspect === '16:9') return { width: 640, height: 360 }
  if (aspect === '1:1') return { width: 480, height: 480 }
  return { width: 360, height: 640 }
}

export function safeZoneRect(aspect: ReviewAspect, width: number, height: number): { x: number; y: number; w: number; h: number } {
  if (aspect === '9:16') {
    return {
      x: (90 / 1080) * width,
      y: (260 / 1920) * height,
      w: (800 / 1080) * width,
      h: (1160 / 1920) * height,
    }
  }
  return {
    x: 0.08 * width,
    y: 0.08 * height,
    w: 0.84 * width,
    h: 0.84 * height,
  }
}

export function captionLayout(
  knobs: ReviewKnobs,
  width: number,
  height: number,
): { centerY: number; fontSize: number; boxW: number; boxH: number } {
  const shortSide = Math.min(width, height)
  const fontSize = Math.max(11, Math.round(shortSide * 0.05 * (knobs.captionScale / 100)))
  const lineH = Math.round(fontSize * 1.25)
  const boxH = Math.round(lineH * 2 + 16)
  const boxW = Math.round(width * 0.84)
  const minCenter = Math.ceil(boxH / 2) + 8
  const maxCenter = Math.max(minCenter, height - Math.ceil(boxH / 2) - 40)
  const centerY = Math.min(maxCenter, Math.max(minCenter, Math.round((knobs.captionY / 100) * height)))
  return { centerY, fontSize, boxW, boxH }
}

function drawCoverImage(
  ctx: Preview2DContext,
  image: PreviewImageLike,
  sample: ReviewFrameSample,
  dstW: number,
  dstH: number,
) {
  if (!image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return
  const sx = sample.spriteRect ? sample.spriteRect.sx : 0
  const sy = sample.spriteRect ? sample.spriteRect.sy : 0
  const sw = sample.spriteRect ? sample.spriteRect.sw : image.naturalWidth
  const sh = sample.spriteRect ? sample.spriteRect.sh : image.naturalHeight
  if (sw <= 0 || sh <= 0) return
  const srcRatio = sw / sh
  const dstRatio = dstW / dstH
  let cx = sx
  let cy = sy
  let cw = sw
  let ch = sh
  if (srcRatio > dstRatio) {
    cw = sh * dstRatio
    cx = sx + (sw - cw) / 2
  } else if (srcRatio < dstRatio) {
    ch = sw / dstRatio
    cy = sy + (sh - ch) / 2
  }
  ctx.drawImage(image, cx, cy, cw, ch, 0, 0, dstW, dstH)
}

function wrapTwoLines(ctx: Preview2DContext, raw: string, maxWidth: number): string[] {
  const words = raw.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return ['Caption preview']
  const lines: string[] = []
  let cur = words[0]
  for (let i = 1; i < words.length; i++) {
    const next = `${cur} ${words[i]}`
    if (ctx.measureText(next).width <= maxWidth) {
      cur = next
    } else {
      lines.push(cur)
      cur = words[i]
      if (lines.length === 1) {
        const rest = [cur, ...words.slice(i + 1)].join(' ')
        lines.push(rest)
        return lines.slice(0, 2)
      }
    }
  }
  lines.push(cur)
  return lines.slice(0, 2)
}

function fillRoundedBox(ctx: Preview2DContext, x: number, y: number, w: number, h: number, radius: number) {
  ctx.beginPath()
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, radius)
    ctx.fill()
  } else {
    ctx.fillRect(x, y, w, h)
  }
}

export function renderPreviewFrame(ctx: Preview2DContext, state: PreviewRenderState): void {
  const { width, height, knobs, variant, beat, sample, image, nextSample, nextImage } = state
  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = '#15120f'
  ctx.fillRect(0, 0, width, height)

  if (sample && image && image.complete && image.naturalWidth > 0) {
    drawCoverImage(ctx, image, sample, width, height)
  } else {
    ctx.fillStyle = '#1f1a15'
    ctx.fillRect(16, 16, width - 32, height - 32)
    ctx.strokeStyle = '#433528'
    ctx.lineWidth = 2
    ctx.strokeRect(16, 16, width - 32, height - 32)
  }

  // Subtle top & bottom gradient scrim so HUD and captions stay legible over bright footage
  ctx.save()
  ctx.fillStyle = 'rgba(21, 18, 15, 0.42)'
  ctx.fillRect(0, 0, width, 44)
  ctx.restore()

  // Optional crossfade preview strip + next-frame dissolve indicator
  if (knobs.crossfadeSec > 0) {
    ctx.save()
    const ratio = Math.min(1, knobs.crossfadeSec / 0.8)
    const barW = Math.round(width * 0.72 * ratio)
    const barX = Math.round((width - width * 0.72) / 2)
    const barY = height - 22
    ctx.fillStyle = 'rgba(21, 18, 15, 0.85)'
    fillRoundedBox(ctx, barX - 8, barY - 16, width * 0.72 + 16, 28, 8)
    ctx.fillStyle = '#433528'
    ctx.fillRect(barX, barY, Math.round(width * 0.72), 5)
    ctx.fillStyle = '#8ca873'
    ctx.fillRect(barX, barY, barW, 5)
    ctx.font = '600 10px monospace'
    ctx.fillStyle = '#f4efe6'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'bottom'
    ctx.fillText(`X-FADE ${knobs.crossfadeSec.toFixed(1)}s`, width / 2, barY - 2)
    if (nextSample && nextImage && nextImage.complete && nextImage.naturalWidth > 0) {
      ctx.globalAlpha = 0.12 + 0.25 * ratio
      drawCoverImage(ctx, nextImage, nextSample, width, height)
    }
    ctx.restore()
  }

  // Safe zone guide overlay
  if (knobs.safeZone) {
    const zone = safeZoneRect(knobs.aspect, width, height)
    ctx.save()
    ctx.strokeStyle = '#8ca873'
    ctx.lineWidth = 1.5
    ctx.setLineDash([6, 4])
    ctx.strokeRect(zone.x, zone.y, zone.w, zone.h)
    ctx.setLineDash([])
    ctx.font = '600 10px monospace'
    ctx.fillStyle = '#8ca873'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    ctx.fillText('SAFE ZONE', zone.x + 6, zone.y + 5)
    ctx.restore()
  }

  // Top HUD badge (variant + beat + style)
  const activePreset = state.presetSelection ?? resolveClientPresetSelection(null, knobs)
  ctx.save()
  ctx.font = '600 11px monospace'
  ctx.fillStyle = '#f4efe6'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  const beatLabel = beat ? `${beat.id.toUpperCase()} · ${beat.durationSec.toFixed(1)}s` : STYLE_LABELS[knobs.style]
  ctx.fillText(`${variant?.label ?? 'Plan'} · ${beatLabel}`, 12, 22, width - 96)
  ctx.textAlign = 'right'
  ctx.fillStyle = activePreset.brandAccent || '#8ca873'
  ctx.fillText(`BGM ${knobs.musicVolume}%`, width - 12, 22)
  ctx.restore()

  // Framing callout / punch-in indicator from active preset
  const showCallout =
    activePreset.effectiveFraming === 'callout-pill' || activePreset.effectiveFraming === 'punch-in-callout'
  const showPunchIn =
    activePreset.effectiveFraming === 'punch-in-zoom' || activePreset.effectiveFraming === 'punch-in-callout'
  if (showPunchIn) {
    ctx.save()
    ctx.strokeStyle = activePreset.brandAccent
    ctx.lineWidth = 1.5
    const inset = 28
    ctx.strokeRect(inset, 52, width - inset * 2, height - 104)
    ctx.font = '600 10px monospace'
    ctx.fillStyle = activePreset.brandAccent
    ctx.textAlign = 'right'
    ctx.textBaseline = 'top'
    ctx.fillText('PUNCH-IN ZOOM', width - inset - 6, 56)
    ctx.restore()
  }
  if (showCallout) {
    ctx.save()
    const pillW = Math.min(240, Math.round(width * 0.64))
    const pillX = Math.round((width - pillW) / 2)
    const pillY = 66
    ctx.fillStyle = activePreset.brandBg
    fillRoundedBox(ctx, pillX, pillY, pillW, 42, 10)
    ctx.strokeStyle = activePreset.brandAccent
    ctx.lineWidth = 2
    ctx.strokeRect(pillX, pillY, pillW, 42)
    ctx.font = '700 11px sans-serif'
    ctx.fillStyle = activePreset.brandAccent
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    ctx.fillText('KEY CALLOUT', pillX + 12, pillY + 8, pillW - 24)
    ctx.font = '600 12px sans-serif'
    ctx.fillStyle = activePreset.brandText
    ctx.fillText(beat?.role ? `${beat.role.toUpperCase()} BEAT` : 'HIGHLIGHT CARD', pillX + 12, pillY + 23, pillW - 24)
    ctx.restore()
  }

  // Live Caption pill at captionY% and captionScale%
  const cap = captionLayout(knobs, width, height)
  ctx.save()
  ctx.font = `700 ${cap.fontSize}px sans-serif`
  const lines = wrapTwoLines(ctx, beat?.captionExcerpt || STYLE_LABELS[knobs.style], cap.boxW - 22)
  const lineH = Math.round(cap.fontSize * 1.22)
  const boxH = Math.round(lines.length * lineH + 30)
  const capX = Math.round((width - cap.boxW) / 2)
  const capY = Math.round(cap.centerY - boxH / 2)
  ctx.fillStyle = 'rgba(21, 18, 15, 0.88)'
  fillRoundedBox(ctx, capX, capY, cap.boxW, boxH, 10)
  ctx.strokeStyle = activePreset.brandAccent || '#8ca873'
  ctx.lineWidth = 2
  ctx.strokeRect(capX, capY, cap.boxW, boxH)

  ctx.font = '600 10px monospace'
  ctx.fillStyle = activePreset.brandAccent || '#8ca873'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  ctx.fillText(
    `${activePreset.effectiveCaption.toUpperCase()} · ${activePreset.effectiveMotion.toUpperCase()}`,
    width / 2,
    capY + 5,
    cap.boxW - 16,
  )

  ctx.font = `700 ${cap.fontSize}px sans-serif`
  ctx.fillStyle = activePreset.brandText || '#f4efe6'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  const firstY = capY + 20 + ((lines.length - 1) * lineH) / 2 + lineH * 0.45
  lines.forEach((line, idx) => {
    ctx.fillText(line, width / 2, firstY + idx * lineH, cap.boxW - 20)
  })
  ctx.restore()
}

export function applyDraftCrossfadeToVariant(
  variant: PacingVariant,
  crossfadeSec: number,
  fps: 30 | 60,
): PacingVariant {
  const n = variant.beats.length
  if (n <= 1) {
    return {
      ...variant,
      crossfadeSec: 0,
      transitions: [],
      beats: variant.beats.map((b) => ({
        ...b,
        overlapInSec: 0,
        overlapOutSec: 0,
        soloDurationSec: b.durationSec,
        soloFrames: frameCount(b.durationSec, fps),
      })),
    }
  }
  let effTenths = Math.round(Math.min(0.8, Math.max(0, crossfadeSec)) * 10)
  for (let i = 0; i < n; i++) {
    const durTenths = Math.round(variant.beats[i].durationSec * 10)
    const overlaps = (i > 0 ? 1 : 0) + (i < n - 1 ? 1 : 0)
    effTenths = Math.min(effTenths, Math.max(0, Math.floor((durTenths - 20) / overlaps)))
  }
  const eff = effTenths / 10
  return {
    ...variant,
    crossfadeSec: eff,
    transitions: Array.from({ length: n - 1 }, () => eff),
    beats: variant.beats.map((b, i) => {
      const overlapInSec = i > 0 ? eff : 0
      const overlapOutSec = i < n - 1 ? eff : 0
      const soloDurationSec = Math.round((b.durationSec - overlapInSec - overlapOutSec) * 10) / 10
      return {
        ...b,
        overlapInSec,
        overlapOutSec,
        soloDurationSec,
        soloFrames: frameCount(soloDurationSec, fps),
      }
    }),
  }
}

function toLockedSummary(saved: ReviewSavedRecord): LockedReviewSummary {
  return {
    selectedVariant: saved.selectedVariant,
    variantLabel: saved.variant.label,
    knobs: saved.knobs,
    size: saved.size,
    totalDurationSec: saved.variant.totalDurationSec,
    transitions: saved.variant.transitions,
    beats: saved.variant.beats,
    presetSelection: saved.presetSelection,
  }
}

export type ReviewGateController = {
  open(): Promise<void>
  refreshIfOpen(): Promise<void>
  setLocked(locked: boolean): void
}

export function wireReviewGate(opts: {
  openButtons: HTMLButtonElement[]
  onLockedChange: (summary: LockedReviewSummary | null) => void
  copyPrompt: () => Promise<boolean>
}): ReviewGateController {
  const panel = $('review-panel') as HTMLDialogElement
  const preview = $('review-preview') as HTMLCanvasElement
  const framesEl = $('review-frames')
  const variantsEl = $('review-variants')
  const beatsEl = $('review-beats')
  const styleSelect = $('review-style') as HTMLSelectElement
  const captionPresetSelect = $('review-caption-preset') as HTMLSelectElement
  const motionPresetSelect = $('review-motion-preset') as HTMLSelectElement
  const framingPresetSelect = $('review-framing-preset') as HTMLSelectElement
  const presetReasonEl = $('review-preset-reason')
  const aspectGroup = $('review-aspect')
  const safeZoneInput = $('review-safe-zone') as HTMLInputElement
  const captionYInput = $('review-caption-y') as HTMLInputElement
  const captionYVal = $('review-caption-y-val')
  const captionScaleInput = $('review-caption-scale') as HTMLInputElement
  const captionScaleVal = $('review-caption-scale-val')
  const crossfadeInput = $('review-crossfade') as HTMLInputElement
  const crossfadeVal = $('review-crossfade-val')
  const musicVolInput = $('review-music-vol') as HTMLInputElement
  const musicVolVal = $('review-music-vol-val')
  const warningsEl = $('review-warnings')
  const lockNoteEl = $('review-lock-note')
  const lockBadgeEl = $('review-lock-badge')
  const metaEl = $('review-meta')
  const statusEl = $('review-status')
  const lockBtn = $('review-lock') as HTMLButtonElement
  const copyBtn = $('review-copy') as HTMLButtonElement
  const closeBtn = $('review-close') as HTMLButtonElement

  let inspection: ReviewInspection | null = null
  let selectedVariant: PacingVariantId = 'balanced'
  let selectedBeatIndex = 0
  let selectedSampleId: string | null = null
  let knobs: ReviewKnobs = {
    style: 'kinetic-typography',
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
  }
  let basePresetSelection: PresetSelectionSummary | null = null
  let rafId = 0
  let inspectSeq = 0
  let opener: HTMLButtonElement | null = null
  const imageCache = new Map<string, HTMLImageElement>()

  const setOpenButtonsLocked = (locked: boolean) => {
    for (const btn of opts.openButtons) {
      btn.classList.toggle('locked', locked)
      btn.title = locked ? 'Review Gate (locked to .dome/review.json)' : 'Review actual frames & pacing plan'
    }
    lockBadgeEl.hidden = !locked
  }

  const activeVariant = (): PacingVariant | null => {
    if (!inspection) return null
    const base = inspection.variants.find((v) => v.id === selectedVariant) ?? inspection.variants[0] ?? null
    return base ? applyDraftCrossfadeToVariant(base, knobs.crossfadeSec, knobs.fps) : null
  }

  const preloadImage = (url: string): HTMLImageElement => {
    const existing = imageCache.get(url)
    if (existing) return existing
    const img = new Image()
    img.addEventListener('load', () => {
      renderFrameThumbs()
      schedulePaint()
    })
    img.src = url
    imageCache.set(url, img)
    return img
  }

  const paintNow = () => {
    rafId = 0
    const dims = previewCanvasDimensions(knobs.aspect)
    if (preview.width !== dims.width || preview.height !== dims.height) {
      preview.width = dims.width
      preview.height = dims.height
    }
    const ctx = preview.getContext('2d')
    if (!ctx) return
    const variant = activeVariant()
    const beat = variant?.beats[selectedBeatIndex] ?? variant?.beats[0] ?? null
    const samples = inspection?.frames.samples ?? []
    const sample = samples.find((s) => s.id === (selectedSampleId ?? beat?.sampleId)) ?? samples[0] ?? null
    const nextBeat = variant?.beats[Math.min((variant.beats.length || 1) - 1, selectedBeatIndex + 1)] ?? null
    const nextSample = nextBeat && nextBeat !== beat ? samples.find((s) => s.id === nextBeat.sampleId) ?? null : null

    renderPreviewFrame(ctx as unknown as Preview2DContext, {
      width: preview.width,
      height: preview.height,
      knobs,
      variant,
      beat,
      sample,
      image: sample ? preloadImage(sample.imageUrl) : null,
      nextSample,
      nextImage: nextSample ? preloadImage(nextSample.imageUrl) : null,
      presetSelection: inspection?.presetSelection ?? resolveClientPresetSelection(basePresetSelection, knobs),
    })
  }

  const schedulePaint = () => {
    if (rafId) return
    rafId = requestAnimationFrame(paintNow)
  }

  const renderFrameThumbs = () => {
    const samples = inspection?.frames.samples ?? []
    if (!samples.length) {
      framesEl.replaceChildren(
        Object.assign(document.createElement('span'), {
          className: 'eyebrow',
          textContent: 'No visual media yet — typography preview active',
        }),
      )
      return
    }
    framesEl.replaceChildren(
      ...samples.map((s) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'review-frame-btn'
        btn.dataset.sampleId = s.id
        btn.setAttribute('aria-pressed', String(s.id === selectedSampleId))
        const thumb = Object.assign(document.createElement('canvas'), { className: 'review-thumb', width: 64, height: 64 })
        const tctx = thumb.getContext('2d')
        const img = preloadImage(s.imageUrl)
        if (tctx) {
          tctx.fillStyle = '#15120f'
          tctx.fillRect(0, 0, thumb.width, thumb.height)
          if (img.complete && img.naturalWidth > 0) {
            const sx = s.spriteRect?.sx ?? 0
            const sy = s.spriteRect?.sy ?? 0
            const sw = s.spriteRect?.sw ?? img.naturalWidth
            const sh = s.spriteRect?.sh ?? img.naturalHeight
            tctx.drawImage(img, sx, sy, sw, sh, 0, 0, thumb.width, thumb.height)
          }
        }
        const ts = Object.assign(document.createElement('span'), {
          className: 'eyebrow review-frame-ts',
          textContent: s.kind === 'video' ? `${s.timestampSec.toFixed(1)}s` : 'Still',
        })
        const fileLabel = Object.assign(document.createElement('span'), {
          className: 'review-frame-file',
          textContent: s.sourceFile,
          title: s.label,
        })
        btn.append(thumb, ts, fileLabel)
        btn.addEventListener('click', () => {
          selectedSampleId = s.id
          renderFrameThumbs()
          schedulePaint()
        })
        return btn
      }),
    )
  }

  const renderVariants = () => {
    const variants = inspection?.variants ?? []
    const radios = variantsEl.querySelectorAll<HTMLInputElement>('input[name="review-variant"]')
    for (const radio of radios) {
      const match = variants.find((v) => v.id === radio.value)
      radio.checked = radio.value === selectedVariant
      const sub = radio.parentElement?.querySelector('.variant-meta')
      if (sub && match) {
        sub.textContent = `${match.beats.length} scenes · ~${match.targetBeatSec.toFixed(1)}s`
      }
    }
  }

  const renderBeats = () => {
    const variant = activeVariant()
    if (!variant) {
      beatsEl.replaceChildren()
      return
    }
    if (selectedBeatIndex >= variant.beats.length) selectedBeatIndex = 0
    beatsEl.replaceChildren(
      ...variant.beats.map((b) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'review-beat-btn'
        btn.dataset.beatId = b.id
        if (b.index === selectedBeatIndex) btn.setAttribute('aria-current', 'true')
        const top = document.createElement('div')
        top.className = 'beat-head'
        const title = Object.assign(document.createElement('span'), {
          className: 'beat-title',
          textContent: `${String(b.index + 1).padStart(2, '0')} · ${b.file}`,
        })
        const meta = Object.assign(document.createElement('span'), {
          className: 'eyebrow',
          textContent: `${b.tier === 'tier2' ? 'Tier 2' : 'Tier 1'} · ${b.durationSec.toFixed(1)}s (${b.frames}F)`,
        })
        top.append(title, meta)
        const sub = Object.assign(document.createElement('div'), {
          className: 'beat-sub',
          textContent: `${b.assetFile ? b.assetFile : 'typography'} · ${b.captionExcerpt}`,
        })
        btn.append(top, sub)
        btn.addEventListener('click', () => {
          selectedBeatIndex = b.index
          if (b.sampleId) selectedSampleId = b.sampleId
          renderFrameThumbs()
          renderBeats()
          schedulePaint()
        })
        return btn
      }),
    )
  }

  const syncControlValues = () => {
    styleSelect.value = knobs.style
    captionPresetSelect.value = knobs.captionPreset ?? 'auto'
    motionPresetSelect.value = knobs.motionPreset ?? 'auto'
    framingPresetSelect.value = knobs.framingPreset ?? 'auto'
    const resolvedPreset = inspection?.presetSelection ?? resolveClientPresetSelection(basePresetSelection, knobs, inspection?.locked ?? false)
    presetReasonEl.textContent = resolvedPreset.reason
    const aspectRadios = aspectGroup.querySelectorAll<HTMLInputElement>('input[name="review-aspect"]')
    const lockedAspect = inspection?.projectLocked.aspect ?? null
    for (const r of aspectRadios) {
      r.checked = r.value === knobs.aspect
      r.disabled = lockedAspect !== null
    }
    safeZoneInput.checked = knobs.safeZone
    captionYInput.value = String(knobs.captionY)
    captionYVal.textContent = `${knobs.captionY}%`
    captionScaleInput.value = String(knobs.captionScale)
    captionScaleVal.textContent = `${knobs.captionScale}%`
    crossfadeInput.value = String(knobs.crossfadeSec)
    crossfadeVal.textContent = `${knobs.crossfadeSec.toFixed(1)}s`
    musicVolInput.value = String(knobs.musicVolume)
    musicVolVal.textContent = `${knobs.musicVolume}%`

    const size = inspection?.size ?? { w: 1080, h: 1920 }
    metaEl.textContent = `${knobs.aspect} · ${size.w}x${size.h} · ${knobs.fps} fps`
    lockNoteEl.textContent = inspection?.projectLocked.size ? 'Locked to project.json' : 'Editable until project.json exists'

    const blockers = inspection?.blockers ?? []
    const warns = inspection?.warnings ?? []
    const hasBlockers = blockers.length > 0
    if (hasBlockers) {
      warningsEl.dataset.blocking = 'true'
      warningsEl.hidden = false
      warningsEl.replaceChildren(
        ...blockers.map((b) =>
          Object.assign(document.createElement('span'), {
            className: 'review-blocker-item',
            textContent: `${b.summary} ${b.action}`,
          }),
        ),
      )
    } else {
      delete warningsEl.dataset.blocking
      warningsEl.hidden = warns.length === 0
      warningsEl.textContent = warns.join(' · ')
    }
    lockBtn.disabled = hasBlockers
    copyBtn.disabled = hasBlockers
  }

  const refreshFromServer = async (draft?: Partial<ReviewKnobs>) => {
    const seq = ++inspectSeq
    const next = await dome.review.inspect(draft)
    if (seq !== inspectSeq) return
    inspection = next
    knobs = { ...next.knobs }
    if (!draft || next.presetSelection.mode === 'auto') {
      basePresetSelection = next.presetSelection
    }
    if (!draft) {
      selectedVariant = next.selectedVariant
    }
    const v = activeVariant()
    const beat = v?.beats[selectedBeatIndex] ?? v?.beats[0] ?? null
    if (!selectedSampleId || !next.frames.samples.some((s) => s.id === selectedSampleId)) {
      selectedSampleId = beat?.sampleId ?? next.frames.samples[0]?.id ?? null
    }
    for (const s of next.frames.samples) preloadImage(s.imageUrl)
    setOpenButtonsLocked(next.locked)
    opts.onLockedChange(next.lockedSummary)
    syncControlValues()
    renderVariants()
    renderBeats()
    renderFrameThumbs()
    schedulePaint()
  }

  const open = async () => {
    statusEl.textContent = ''
    if (!panel.open) {
      panel.showModal()
      panel.focus()
    }
    try {
      await refreshFromServer()
    } catch (e) {
      statusEl.textContent = errorText(e)
    }
  }

  for (const btn of opts.openButtons) {
    btn.addEventListener('click', () => {
      opener = btn
      void open()
    })
  }

  closeBtn.addEventListener('click', () => panel.close())
  panel.addEventListener('close', () => opener?.focus())
  panel.addEventListener('keydown', (e) => e.stopPropagation())

  // Variants
  for (const radio of variantsEl.querySelectorAll<HTMLInputElement>('input[name="review-variant"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked || !PACING_VARIANT_SET.has(radio.value as PacingVariantId)) return
      selectedVariant = radio.value as PacingVariantId
      selectedBeatIndex = 0
      const beat = activeVariant()?.beats[0]
      if (beat?.sampleId) selectedSampleId = beat.sampleId
      renderVariants()
      renderBeats()
      renderFrameThumbs()
      schedulePaint()
    })
  }

  const applyLivePresetChange = () => {
    const livePreset = resolveClientPresetSelection(basePresetSelection, knobs, false)
    presetReasonEl.textContent = livePreset.reason
    if (inspection) {
      inspection = {
        ...inspection,
        knobs,
        presetSelection: livePreset,
      }
    }
    paintNow()
    void refreshFromServer(knobs).catch((e) => (statusEl.textContent = errorText(e)))
  }

  // Structured knobs
  styleSelect.addEventListener('change', () => {
    if (!REVIEW_STYLE_SET.has(styleSelect.value as ReviewStyle)) return
    knobs = { ...knobs, style: styleSelect.value as ReviewStyle }
    applyLivePresetChange()
  })

  captionPresetSelect.addEventListener('change', () => {
    if (!CAPTION_PRESET_SET.has(captionPresetSelect.value as CaptionPresetChoice)) return
    knobs = { ...knobs, captionPreset: captionPresetSelect.value as CaptionPresetChoice }
    applyLivePresetChange()
  })

  motionPresetSelect.addEventListener('change', () => {
    if (!MOTION_PRESET_SET.has(motionPresetSelect.value as MotionPresetChoice)) return
    knobs = { ...knobs, motionPreset: motionPresetSelect.value as MotionPresetChoice }
    applyLivePresetChange()
  })

  framingPresetSelect.addEventListener('change', () => {
    if (!FRAMING_PRESET_SET.has(framingPresetSelect.value as FramingPresetChoice)) return
    knobs = { ...knobs, framingPreset: framingPresetSelect.value as FramingPresetChoice }
    applyLivePresetChange()
  })

  for (const radio of aspectGroup.querySelectorAll<HTMLInputElement>('input[name="review-aspect"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked || !REVIEW_ASPECT_SET.has(radio.value as ReviewAspect)) return
      const aspect = radio.value as ReviewAspect
      knobs = { ...knobs, aspect, safeZone: aspect === '9:16' }
      syncControlValues()
      schedulePaint()
      void refreshFromServer(knobs).catch((e) => (statusEl.textContent = errorText(e)))
    })
  }

  safeZoneInput.addEventListener('change', () => {
    knobs = { ...knobs, safeZone: safeZoneInput.checked }
    schedulePaint()
  })

  captionYInput.addEventListener('input', () => {
    const val = Math.round(Number(captionYInput.value))
    if (!Number.isFinite(val)) return
    knobs = { ...knobs, captionY: Math.min(85, Math.max(20, val)) }
    captionYVal.textContent = `${knobs.captionY}%`
    schedulePaint()
  })

  captionScaleInput.addEventListener('input', () => {
    const val = Math.round(Number(captionScaleInput.value) / 5) * 5
    if (!Number.isFinite(val)) return
    knobs = { ...knobs, captionScale: Math.min(140, Math.max(80, val)) }
    captionScaleVal.textContent = `${knobs.captionScale}%`
    schedulePaint()
  })

  crossfadeInput.addEventListener('input', () => {
    const raw = Number(crossfadeInput.value)
    if (!Number.isFinite(raw)) return
    const val = Math.round(Math.min(0.8, Math.max(0, raw)) * 10) / 10
    knobs = { ...knobs, crossfadeSec: val }
    crossfadeVal.textContent = `${val.toFixed(1)}s`
    renderBeats()
    schedulePaint()
  })
  crossfadeInput.addEventListener('change', () => {
    void refreshFromServer(knobs).catch((e) => (statusEl.textContent = errorText(e)))
  })

  musicVolInput.addEventListener('input', () => {
    const val = Math.round(Number(musicVolInput.value) / 5) * 5
    if (!Number.isFinite(val)) return
    knobs = { ...knobs, musicVolume: Math.min(100, Math.max(0, val)) }
    musicVolVal.textContent = `${knobs.musicVolume}%`
    schedulePaint()
  })

  const savePlan = async (copyAfter: boolean) => {
    lockBtn.disabled = true
    copyBtn.disabled = true
    try {
      const saved = await dome.review.save({
        selectedVariant,
        knobs,
        locked: true,
      })
      const summary = toLockedSummary(saved)
      if (inspection) {
        inspection = {
          ...inspection,
          locked: true,
          updatedAt: saved.updatedAt,
          selectedVariant: saved.selectedVariant,
          knobs: saved.knobs,
          size: saved.size,
          variants: saved.variants,
          presetSelection: saved.presetSelection ?? inspection.presetSelection,
          lockedSummary: summary,
        }
      }
      syncControlValues()
      setOpenButtonsLocked(true)
      opts.onLockedChange(summary)
      if (copyAfter) {
        const ok = await opts.copyPrompt()
        statusEl.textContent = ok ? 'Locked .dome/review.json & copied prompt' : 'Locked .dome/review.json (clipboard failed)'
      } else {
        statusEl.textContent = 'Plan locked to .dome/review.json'
      }
    } catch (e) {
      statusEl.textContent = errorText(e)
      await refreshFromServer().catch(() => {})
    } finally {
      const hasBlockers = (inspection?.blockers?.length ?? 0) > 0
      lockBtn.disabled = hasBlockers
      copyBtn.disabled = hasBlockers
    }
  }

  lockBtn.addEventListener('click', (e) => {
    if (!isTrustedUiEvent(e)) return
    void savePlan(false)
  })

  copyBtn.addEventListener('click', (e) => {
    if (!isTrustedUiEvent(e)) return
    void savePlan(true)
  })

  // Ensure the Copy icon on #review-copy keeps its clean SVG if dynamically updated
  if (!copyBtn.querySelector('svg')) {
    copyBtn.innerHTML = icon('copy') + 'Lock &amp; copy prompt'
  }

  const refreshIfOpen = async () => {
    if (!panel.open) return
    await refreshFromServer().catch((e) => {
      statusEl.textContent = errorText(e)
    })
  }

  return {
    open,
    refreshIfOpen,
    setLocked: setOpenButtonsLocked,
  }
}

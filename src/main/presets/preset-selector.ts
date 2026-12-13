import { analyzeDirectorSignals } from '../../shared/director-intelligence'
import type { DirectorInsights, PresetSelectionSummary } from '../../shared/review-contracts'
import {
  CAPTION_PRESETS,
  CAPTION_PRESET_CHOICES,
  ENTRANCE_PRESETS,
  FRAMING_PRESETS,
  FRAMING_PRESET_CHOICES,
  MOTION_PRESET_CHOICES,
  contrastRatio,
  parseColor,
  type CaptionPreset,
  type CaptionPresetChoice,
  type EntrancePreset,
  type FramingPreset,
  type FramingPresetChoice,
  type MotionPresetChoice,
} from './preset-catalog'

export {
  CAPTION_PRESET_CHOICES,
  FRAMING_PRESET_CHOICES,
  MOTION_PRESET_CHOICES,
  type CaptionPresetChoice,
  type FramingPresetChoice,
  type MotionPresetChoice,
  type PresetSelectionSummary,
}

export type FramingPresetEffect = FramingPreset

export type PresetAssetSignal = {
  file?: string
  path?: string
  kind?: string
  role?: string
}

export type BrandPaletteInput = {
  accent?: string
  text?: string
  color?: string
  bg?: string
  background?: string
  font?: string
}

export type PresetSignalsInput = {
  briefText?: string
  assets?: PresetAssetSignal[]
  brand?: BrandPaletteInput | null
  aspect?: '9:16' | '16:9' | '1:1' | { w: number; h: number }
  cadence?: { wordsPerSec?: number; pauseDensity?: number } | null
  styleId?: string
  targetDurationSec?: number
}

export type AutoPresetProfile = {
  caption: CaptionPreset
  motion: EntrancePreset | 'none'
  framing: FramingPresetEffect
  brandAccent: string
  brandText: string
  brandBg: string
  signalsUsed: string[]
  fallbacks: string[]
  reason: string
  directorInsights?: DirectorInsights
}

const DEFAULT_ACCENT = '#38bdf8'
const DEFAULT_TEXT = '#f8fafc'
const DEFAULT_BG = '#0f172a'

function normalizeAspectLabel(aspect?: PresetSignalsInput['aspect']): '9:16' | '16:9' | '1:1' | null {
  if (!aspect) return null
  if (aspect === '9:16' || aspect === '16:9' || aspect === '1:1') return aspect
  if (typeof aspect.w === 'number' && typeof aspect.h === 'number' && aspect.w > 0 && aspect.h > 0) {
    if (aspect.h > aspect.w) return '9:16'
    if (aspect.w > aspect.h) return '16:9'
    return '1:1'
  }
  return null
}

function aspectLabelText(aspect: '9:16' | '16:9' | '1:1'): string {
  if (aspect === '9:16') return 'portrait frame'
  if (aspect === '16:9') return 'widescreen frame'
  return 'square frame'
}

function framingText(framing: FramingPresetEffect): string {
  if (framing === 'punch-in-callout') return 'punch-in zoom and callout cards'
  if (framing === 'punch-in-zoom') return 'punch-in zoom'
  if (framing === 'callout-pill') return 'callout cards'
  return 'clean full-frame view'
}

function validHexOrRgb(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = parseColor(trimmed)
  return parsed && parsed.a > 0 ? trimmed : null
}

function ratioBetween(fg: string, bg: string): number {
  const f = parseColor(fg)
  const b = parseColor(bg)
  if (!f || !b || b.a < 0.5) return 0
  return contrastRatio(f, b)
}

function pickHighContrastBrand(
  brand: BrandPaletteInput | null | undefined,
  briefText: string,
): {
  brandAccent: string
  brandText: string
  brandBg: string
  usedBrand: boolean
  fellBackContrast: boolean
} {
  const briefHexMatches = briefText.match(/#[0-9a-f]{6}\b/gi) ?? []
  const rawBg = validHexOrRgb(brand?.bg ?? brand?.background)
  const rawText = validHexOrRgb(brand?.text ?? brand?.color)
  const rawAccent = validHexOrRgb(brand?.accent) ?? validHexOrRgb(briefHexMatches[0])

  const hasBrandFields = Boolean(rawBg || rawText || rawAccent)
  if (!hasBrandFields) {
    return {
      brandAccent: DEFAULT_ACCENT,
      brandText: DEFAULT_TEXT,
      brandBg: DEFAULT_BG,
      usedBrand: false,
      fellBackContrast: false,
    }
  }

  let bg = rawBg ?? DEFAULT_BG
  let text = rawText ?? (ratioBetween('#f8fafc', bg) >= 4.5 ? '#f8fafc' : '#0f172a')
  let fellBack = false

  if (ratioBetween(text, bg) < 4.5) {
    // Try flipping ink first while preserving bg, else fall back cleanly to high-contrast default theme
    const lightRatio = ratioBetween(DEFAULT_TEXT, bg)
    const darkRatio = ratioBetween(DEFAULT_BG, bg)
    if (lightRatio >= 4.5 || darkRatio >= 4.5) {
      text = lightRatio >= darkRatio ? DEFAULT_TEXT : DEFAULT_BG
    } else {
      bg = DEFAULT_BG
      text = DEFAULT_TEXT
    }
    fellBack = true
  }

  let accent = rawAccent ?? DEFAULT_ACCENT
  if (ratioBetween(accent, bg) < 3.0) {
    accent = ratioBetween(DEFAULT_ACCENT, bg) >= 3.0 ? DEFAULT_ACCENT : text
    fellBack = true
  }

  return {
    brandAccent: accent,
    brandText: text,
    brandBg: bg,
    usedBrand: !fellBack || Boolean(rawBg || rawText || rawAccent),
    fellBackContrast: fellBack,
  }
}

/**
 * Deterministic 5-signal auto-preset selector:
 * 1. Brief / script text
 * 2. Assets & footage roles
 * 3. Brand colors (with contrast fallback)
 * 4. Frame shape / aspect
 * 5. Whisper speech cadence & pauses
 * Never throws; missing or malformed signals fall back gracefully with a plain-English reason.
 */
export function selectPresetProfile(signals?: PresetSignalsInput | null): AutoPresetProfile {
  const brief = typeof signals?.briefText === 'string' ? signals.briefText.trim() : ''
  const lowerBrief = brief.toLowerCase()
  const assets = Array.isArray(signals?.assets) ? signals!.assets : []
  const aspect = normalizeAspectLabel(signals?.aspect)
  const wps =
    typeof signals?.cadence?.wordsPerSec === 'number' && Number.isFinite(signals.cadence.wordsPerSec)
      ? Math.max(0, signals.cadence.wordsPerSec)
      : null
  const pauseDensity =
    typeof signals?.cadence?.pauseDensity === 'number' && Number.isFinite(signals.cadence.pauseDensity)
      ? Math.max(0, Math.min(1, signals.cadence.pauseDensity))
      : null
  const targetDurationSec =
    typeof signals?.targetDurationSec === 'number' &&
    Number.isFinite(signals.targetDurationSec) &&
    signals.targetDurationSec > 0
      ? signals.targetDurationSec
      : null

  const signalsUsed: string[] = []
  const fallbacks: string[] = []

  if (brief) signalsUsed.push('script')
  else fallbacks.push('script')

  if (assets.length > 0) signalsUsed.push('media files')
  else fallbacks.push('media files')

  const brandPick = pickHighContrastBrand(signals?.brand, brief)
  if (brandPick.usedBrand) signalsUsed.push('brand colors')
  else fallbacks.push('brand colors')
  if (brandPick.fellBackContrast) fallbacks.push('brand contrast')

  if (aspect) signalsUsed.push('frame shape')
  else fallbacks.push('frame shape')

  if (wps !== null) signalsUsed.push('speech pace')
  else fallbacks.push('speech pace')

  // Inspect footage roles from asset names/kinds
  const assetDescriptors = assets.map((a) => `${a.file ?? ''} ${a.path ?? ''} ${a.kind ?? ''} ${a.role ?? ''}`.toLowerCase())
  const director = analyzeDirectorSignals({
    briefText: brief,
    assetDescriptors,
    aspect,
    wordsPerSec: wps,
    pauseDensity,
    targetDurationSec,
  })
  const directorInsights: DirectorInsights = {
    intent: director.intent,
    intentLabel: director.intentLabel,
    estimatedCps: director.estimatedCps,
    cpsRisk: director.cpsRisk,
    hybridFootage: director.hybridFootage,
    coachingTip: director.coachingTip,
  }

  const hasScreenRole = assetDescriptors.some((d) =>
    /\b(screen|demo|ui|dashboard|walkthrough|app|product|screencast)\b/.test(d),
  )
  const hasTalkingRole = assetDescriptors.some((d) =>
    /\b(aroll|a-roll|host|speaker|talking|founder|interview|vlog)\b/.test(d),
  )
  const hasBrollRole = assetDescriptors.some((d) => /\b(broll|b-roll|cutaway)\b/.test(d))
  const hasVideoAsset = assetDescriptors.some((d) => /\bvideo\b|\.(mp4|mov|webm|m4v)\b/.test(d))
  const hasUiImage = assetDescriptors.some((d) => /\bimage\b|\.(png|jpg|jpeg|webp)\b/.test(d))

  const briefScreen = /\b(screen|demo|product|dashboard|saas|walkthrough|tutorial|feature|workflow|ui|software)\b/.test(
    lowerBrief,
  )
  const briefTalking = /\b(talking|creator|host|speaker|story|storytelling|founder|interview|b-roll|broll|podcast|speech)\b/.test(
    lowerBrief,
  )
  const briefKinetic = /\b(kinetic|typography|quote|statement|manifesto|bold|punchy|fast|beat)\b/.test(lowerBrief)
  const briefEditorial = /\b(editorial|calm|luxury|reflection|strategy|minimal|documentary)\b/.test(lowerBrief)

  let scores = { screen: 0, talking: 0, kinetic: 0, editorial: 0 }
  if (signals?.styleId === 'screen-share-promo') scores.screen += 2
  if (signals?.styleId === 'aroll-broll-captions') scores.talking += 2
  if (signals?.styleId === 'kinetic-typography') scores.kinetic += 2

  if (briefScreen) scores.screen += 3
  if (briefTalking) scores.talking += 3
  if (briefKinetic) scores.kinetic += 3
  if (briefEditorial) scores.editorial += 3

  if (hasScreenRole || (hasVideoAsset && hasUiImage && !hasTalkingRole)) scores.screen += 3
  if (hasTalkingRole || hasBrollRole) scores.talking += 3
  if (assets.length > 0 && !hasVideoAsset) scores.kinetic += 2

  scores.screen += director.scoreBoosts.screen
  scores.talking += director.scoreBoosts.talking
  scores.kinetic += director.scoreBoosts.kinetic
  scores.editorial += director.scoreBoosts.editorial

  // Determine dominant family deterministically
  let caption: CaptionPreset = 'pop'
  let motion: EntrancePreset | 'none' = 'slide-snap'
  let framing: FramingPresetEffect = 'punch-in-zoom'

  if (signalsUsed.length === 0 && !signals?.styleId) {
    // Missing-all-signals safe default
    caption = 'pop'
    motion = 'slide-snap'
    framing = 'punch-in-zoom'
    const reason =
      'No script, media files, frame shape, speech pace, or brand colors found yet, so DOME chose clean defaults: pop captions, slide-snap motion, and punch-in zoom on high-contrast dark colors.'
    return {
      caption,
      motion,
      framing,
      brandAccent: brandPick.brandAccent,
      brandText: brandPick.brandText,
      brandBg: brandPick.brandBg,
      signalsUsed,
      fallbacks,
      reason,
      directorInsights,
    }
  }

  const maxScore = Math.max(scores.screen, scores.talking, scores.kinetic, scores.editorial)
  if (maxScore === 0) {
    caption = aspect === '16:9' ? 'highlight' : 'pop'
    motion = 'slide-snap'
    framing = hasUiImage || director.hybridFootage ? 'punch-in-callout' : 'punch-in-zoom'
  } else if (scores.screen === maxScore) {
    caption = 'highlight'
    motion = 'slide-snap'
    framing = 'punch-in-callout'
  } else if (scores.talking === maxScore) {
    caption = 'karaoke'
    motion = 'slide-snap'
    framing = hasUiImage || director.hybridFootage ? 'punch-in-callout' : 'punch-in-zoom'
  } else if (scores.editorial === maxScore) {
    caption = 'editorial'
    motion = 'pop'
    framing = 'punch-in-zoom'
  } else {
    caption = 'kinetic-stack'
    motion = 'spring-scale'
    framing = hasVideoAsset ? 'punch-in-callout' : 'callout-pill'
  }

  // Signal 5 cadence refinements
  if (wps !== null) {
    if (wps >= 3.0) {
      caption = scores.screen === maxScore ? 'highlight' : 'pop'
      motion = scores.kinetic >= maxScore ? 'spring-scale' : 'slide-snap'
    } else if (wps <= 2.0 || (pauseDensity !== null && pauseDensity >= 0.25)) {
      if (scores.screen !== maxScore && scores.talking !== maxScore) {
        caption = scores.editorial > scores.kinetic ? 'editorial' : 'kinetic-stack'
      } else if (scores.editorial > 0) {
        caption = 'keyword-emphasis'
      }
    }
  }

  // Build non-jargon plain-English explanation
  const usedList: string[] = []
  if (brief) usedList.push('your script')
  if (assets.length > 0) usedList.push('your media files')
  if (brandPick.usedBrand && !brandPick.fellBackContrast) usedList.push('your brand colors')
  if (aspect) usedList.push(`the ${aspectLabelText(aspect)}`)
  if (wps !== null) usedList.push(`speech pace (${wps.toFixed(1)} words/sec)`)

  const basis = usedList.length > 0 ? usedList.join(', ') : 'available project settings'
  const contrastNote = brandPick.fellBackContrast
    ? ' Adjusted brand colors to keep text clearly readable.'
    : !brandPick.usedBrand
      ? ' Kept high-contrast default colors.'
      : ''

  const reason = `Picked ${caption} captions, ${motion} motion, and ${framingText(framing)} based on ${basis}.${contrastNote}`

  return {
    caption,
    motion,
    framing,
    brandAccent: brandPick.brandAccent,
    brandText: brandPick.brandText,
    brandBg: brandPick.brandBg,
    signalsUsed,
    fallbacks,
    reason,
    directorInsights,
  }
}

/**
 * Enforces priority hierarchy:
 * Locked user choice > Optional user override > Automatic selection
 */
export function resolvePresetSelection(
  auto: AutoPresetProfile,
  choices: {
    captionPreset?: CaptionPresetChoice
    motionPreset?: MotionPresetChoice
    framingPreset?: FramingPresetChoice
  },
  locked: boolean,
): PresetSelectionSummary {
  const capChoice = choices.captionPreset ?? 'auto'
  const motChoice = choices.motionPreset ?? 'auto'
  const frmChoice = choices.framingPreset ?? 'auto'

  const effectiveCaption = capChoice !== 'auto' ? capChoice : auto.caption
  const effectiveMotion = motChoice !== 'auto' ? motChoice : auto.motion
  const effectiveFraming = frmChoice !== 'auto' ? frmChoice : auto.framing

  const overrides: string[] = []
  if (capChoice !== 'auto') overrides.push(`${capChoice} captions`)
  if (motChoice !== 'auto') overrides.push(`${motChoice} motion`)
  if (frmChoice !== 'auto') overrides.push(framingText(frmChoice))

  const mode: PresetSelectionSummary['mode'] = locked ? 'locked' : overrides.length > 0 ? 'override' : 'auto'

  let reason = auto.reason
  if (locked) {
    reason =
      overrides.length > 0
        ? `Locked your chosen presets (${overrides.join(', ')}); remaining defaults follow your project signals.`
        : `Locked automatic presets: ${effectiveCaption} captions, ${effectiveMotion} motion, and ${framingText(effectiveFraming)}.`
  } else if (overrides.length > 0) {
    reason = `Using your chosen ${overrides.join(', ')}; unedited settings remain auto-selected from ${auto.signalsUsed.length ? auto.signalsUsed.join(', ') : 'project defaults'}.`
  }

  return {
    mode,
    effectiveCaption,
    effectiveMotion,
    effectiveFraming,
    brandAccent: auto.brandAccent,
    brandText: auto.brandText,
    brandBg: auto.brandBg,
    signalsUsed: auto.signalsUsed,
    reason,
    ...(auto.directorInsights ? { directorInsights: auto.directorInsights } : {}),
  }
}

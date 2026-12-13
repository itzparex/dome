import type {
  CaptionPreset,
  CaptionPresetChoice,
  EntrancePreset,
  FramingPreset,
  FramingPresetChoice,
  MotionPresetChoice,
} from './preset-catalog'

export type DirectorIntent =
  | 'product-walkthrough'
  | 'conversion-promo'
  | 'creator-story'
  | 'kinetic-statement'
  | 'editorial-explainer'
  | 'general'

export type CpsRiskLevel = 'comfortable' | 'tight' | 'crammed'

export type DirectorInsights = {
  intent: DirectorIntent
  intentLabel: string
  estimatedCps: number | null
  cpsRisk: CpsRiskLevel
  hybridFootage: boolean
  coachingTip: string
}

export type PresetSelectionSummary = {
  mode: 'auto' | 'override' | 'locked'
  effectiveCaption: CaptionPreset
  effectiveMotion: EntrancePreset | 'none'
  effectiveFraming: FramingPreset
  brandAccent: string
  brandText: string
  brandBg: string
  signalsUsed: string[]
  reason: string
  directorInsights?: DirectorInsights
}

export const REVIEW_STYLES = ['screen-share-promo', 'kinetic-typography', 'aroll-broll-captions'] as const
export type ReviewStyle = (typeof REVIEW_STYLES)[number]

export const PACING_VARIANTS = ['snappy', 'balanced', 'editorial'] as const
export type PacingVariantId = (typeof PACING_VARIANTS)[number]

export const REVIEW_ASPECTS = ['9:16', '16:9', '1:1'] as const
export type ReviewAspect = (typeof REVIEW_ASPECTS)[number]

export type ReviewKnobs = {
  style: ReviewStyle
  aspect: ReviewAspect
  fps: 30 | 60
  safeZone: boolean
  captionY: number
  captionScale: number
  crossfadeSec: number
  musicVolume: number
  captionPreset?: CaptionPresetChoice
  motionPreset?: MotionPresetChoice
  framingPreset?: FramingPresetChoice
}

export type ReviewBeat = {
  id: string
  index: number
  file: string
  tier: 'tier1' | 'tier2'
  role: string
  durationSec: number
  frames: number
  overlapInSec: number
  overlapOutSec: number
  soloDurationSec: number
  soloFrames: number
  startSec: number
  endSec: number
  assetFile: string | null
  sampleId: string | null
  timestampSec: number
  captionExcerpt: string
}

export type PacingVariant = {
  id: PacingVariantId
  label: string
  targetBeatSec: number
  totalDurationSec: number
  crossfadeSec: number
  transitions: number[]
  beats: ReviewBeat[]
}

export type LockedReviewSummary = {
  selectedVariant: PacingVariantId
  variantLabel: string
  knobs: ReviewKnobs
  size: { w: number; h: number }
  totalDurationSec: number
  transitions: number[]
  beats: ReviewBeat[]
  presetSelection?: PresetSelectionSummary
}

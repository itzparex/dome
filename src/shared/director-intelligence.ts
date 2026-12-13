import type { CpsRiskLevel, DirectorInsights, DirectorIntent, ReviewBeat } from './review-contracts'

export type DirectorSignalsInput = {
  briefText?: string
  assetDescriptors?: string[]
  aspect?: '9:16' | '16:9' | '1:1' | null
  wordsPerSec?: number | null
  pauseDensity?: number | null
  targetDurationSec?: number | null
}

export type DirectorScoreBoosts = {
  screen: number
  talking: number
  kinetic: number
  editorial: number
}

export type DirectorAnalysis = DirectorInsights & {
  scoreBoosts: DirectorScoreBoosts
}

const INTENT_LABELS: Record<DirectorIntent, string> = {
  'product-walkthrough': 'Product Walkthrough',
  'conversion-promo': 'Conversion Promo',
  'creator-story': 'Creator Story',
  'kinetic-statement': 'Kinetic Statement',
  'editorial-explainer': 'Editorial Explainer',
  general: 'General Story',
}

const INTENT_BOOSTS: Record<DirectorIntent, DirectorScoreBoosts> = {
  'product-walkthrough': { screen: 2, talking: 0, kinetic: 0, editorial: 0 },
  'conversion-promo': { screen: 1, talking: 0, kinetic: 2, editorial: 0 },
  'creator-story': { screen: 0, talking: 2, kinetic: 0, editorial: 0 },
  'kinetic-statement': { screen: 0, talking: 0, kinetic: 2, editorial: 0 },
  'editorial-explainer': { screen: 0, talking: 0, kinetic: 0, editorial: 3 },
  general: { screen: 0, talking: 0, kinetic: 0, editorial: 0 },
}

const INTENT_TIPS: Record<DirectorIntent, string> = {
  'product-walkthrough': 'Keep interface callouts focused on one action per beat and pair with punch-in zoom on active controls.',
  'conversion-promo': 'Lead with the main hook in the opening 2 seconds and finish on a clear, high-contrast call to action.',
  'creator-story': 'Anchor the opening on the speaker and alternate cutaway shots every 2 to 4 seconds to sustain rhythm.',
  'kinetic-statement': 'Vary typography scale, alignment, and entrance direction across beats so consecutive frames feel dynamic.',
  'editorial-explainer': 'Give key points breathing room with calm lower-third captions and unhurried holds between transitions.',
  general: 'Keep one clear visual focus per beat and maintain crisp contrast between captions and backgrounds.',
}

const DEFAULT_AVG_WORD_CHARS = 5.8
const CHAR_COUNT = (text: string): number => [...text].length

function countPatternHits(text: string, patterns: readonly RegExp[]): number {
  if (!text) return 0
  let hits = 0
  for (const pattern of patterns) {
    if (pattern.test(text)) hits += 1
  }
  return hits
}

function estimateCps(
  brief: string,
  wps: number | null,
  targetDurationSec: number | null,
): { estimatedCps: number | null; cpsRisk: CpsRiskLevel } {
  let rawCps: number | null = null
  if (wps !== null) {
    const words = brief ? brief.split(/\s+/).filter(Boolean) : []
    const avgWordLen =
      words.length > 0 ? words.reduce((sum, word) => sum + CHAR_COUNT(word), 0) / words.length : DEFAULT_AVG_WORD_CHARS
    rawCps = wps * avgWordLen
  } else if (brief.length > 0 && targetDurationSec !== null) {
    rawCps = CHAR_COUNT(brief) / targetDurationSec
  }

  if (rawCps === null || !Number.isFinite(rawCps)) {
    return { estimatedCps: null, cpsRisk: 'comfortable' }
  }

  const estimatedCps = Math.round(rawCps * 10) / 10
  const cpsRisk: CpsRiskLevel = estimatedCps > 18 ? 'crammed' : estimatedCps > 15 ? 'tight' : 'comfortable'
  return { estimatedCps, cpsRisk }
}

function buildCoachingTip(
  intent: DirectorIntent,
  estimatedCps: number | null,
  cpsRisk: CpsRiskLevel,
  hybridFootage: boolean,
): string {
  const parts: string[] = []
  if (cpsRisk === 'crammed' && estimatedCps !== null) {
    parts.push(
      `Reading pace is crammed (~${estimatedCps.toFixed(1)} chars/sec); trim caption wording or split dense lines across beats.`,
    )
  } else if (cpsRisk === 'tight' && estimatedCps !== null) {
    parts.push(`Reading pace is brisk (~${estimatedCps.toFixed(1)} chars/sec); keep on-screen captions concise.`)
  }

  if (hybridFootage) {
    parts.push(
      'Combine talking-head footage with punch-in callout cutaways over key interface moments so visual energy stays high.',
    )
  }

  if (parts.length === 0) {
    return INTENT_TIPS[intent]
  }
  if (parts.length === 1 && !hybridFootage) {
    parts.push(INTENT_TIPS[intent])
  }
  return parts.join(' ')
}

/**
 * Infers viewer intent, reading-speed risk (chars/sec), hybrid A-roll + screen footage cues,
 * and plain-English director coaching from normalized project signals.
 */
export function analyzeDirectorSignals(input: DirectorSignalsInput): DirectorAnalysis {
  const brief = typeof input.briefText === 'string' ? input.briefText.trim() : ''
  const lowerBrief = brief.toLowerCase()
  const descriptors = Array.isArray(input.assetDescriptors)
    ? input.assetDescriptors.map((d) => (typeof d === 'string' ? d.toLowerCase() : ''))
    : []
  const wps =
    typeof input.wordsPerSec === 'number' && Number.isFinite(input.wordsPerSec) && input.wordsPerSec >= 0
      ? input.wordsPerSec
      : null
  const pauseDensity =
    typeof input.pauseDensity === 'number' && Number.isFinite(input.pauseDensity)
      ? Math.max(0, Math.min(1, input.pauseDensity))
      : null
  const targetDurationSec =
    typeof input.targetDurationSec === 'number' &&
    Number.isFinite(input.targetDurationSec) &&
    input.targetDurationSec > 0
      ? input.targetDurationSec
      : null

  const hasScreenAsset = descriptors.some((d) =>
    /\b(screen|demo|ui|dashboard|walkthrough|app|product|screencast|mockup|interface)\b/.test(d),
  )
  const hasUiImage = descriptors.some((d) => /\bimage\b|\.(png|jpg|jpeg|webp)\b/.test(d))
  const hasTalkingAsset = descriptors.some((d) =>
    /\b(aroll|a-roll|host|speaker|talking|founder|interview|vlog|facecam|talking-head)\b/.test(d),
  )
  const hasBrollAsset = descriptors.some((d) => /\b(broll|b-roll|cutaway)\b/.test(d))
  const hasVideoAsset = descriptors.some((d) => /\bvideo\b|\.(mp4|mov|webm|m4v)\b/.test(d))

  const hasTalkingSignal =
    hasTalkingAsset || /\b(talking head|a-roll|aroll|founder cam|host cam|facecam|on camera)\b/.test(lowerBrief)
  const hasScreenBriefCue =
    /\b(screen|ui|dashboard|interface|screencast|mockup|walkthrough|walk through|product demo)\b/.test(lowerBrief)
  const hybridFootage =
    hasTalkingSignal && (hasScreenAsset || hasUiImage || (descriptors.length > 0 && hasScreenBriefCue))

  const walkthroughCore = countPatternHits(lowerBrief, [
    /\b(saas|ui|ux|interface|dashboard)\b/,
    /\b(feature|features|onboarding|workflow|workflows|changelog)\b/,
    /\b(how-to|how to|walkthrough|walk through|tutorial|screencast|product tour|step-by-step|step by step)\b/,
  ])
  const walkthroughSupport = /\b(demo|product|app|software|tool|platform|workspace)\b/.test(lowerBrief) ? 1 : 0
  const promoHits = countPatternHits(lowerBrief, [
    /\b(cta|call to action|convert|conversion|ad|campaign|promo|promotion)\b/,
    /\b(launch|launching|limited time|limited-time|discount|save \d+|free trial|offer)\b/,
    /\b(pricing|sign up|signup|book a|book now|waitlist|get started|try free|upgrade|buy now|join now|spot|spots)\b/,
    /\b(hook|scroll-stopping|stop scrolling)\b/,
  ])
  const storyHits = countPatternHits(lowerBrief, [
    /\b(founder|personal|behind-the-scenes|behind the scenes|journey|why i|how we)\b/,
    /\b(lesson|lessons|customer quote|testimonial|story|storytelling)\b/,
    /\b(talking head|a-roll|aroll|b-roll|broll|host|speaker|interview|vlog|podcast)\b/,
  ])
  const kineticHits = countPatternHits(lowerBrief, [
    /\b(manifesto|statement|teaser|announcement|announcing)\b/,
    /\b(bold|punchy|rapid|fast|kinetic|typography|headline|headlines)\b/,
    /\b(stat|stats|statistic|quote|milestone|redefining|\d+x|\d+%)\b/,
  ])
  const editorialHits = countPatternHits(lowerBrief, [
    /\b(deep dive|deep-dive|architecture|research|case study|case-study|analysis|breakdown|report|findings)\b/,
    /\b(calm|minimal|luxury|documentary|explainer|essay|thoughtful)\b/,
    /\b(measured|reflection|strategy|clarity)\b/,
  ])

  const intentScores: Record<Exclude<DirectorIntent, 'general'>, number> = {
    'product-walkthrough':
      walkthroughCore * 3 + walkthroughSupport * 2 + (hasScreenAsset ? 3 : 0) + (hasUiImage && !hasTalkingAsset ? 2 : 0),
    'conversion-promo':
      promoHits * 3 +
      (promoHits > 0 && input.aspect === '9:16' ? 1 : 0) +
      (promoHits > 0 && wps !== null && wps >= 2.8 ? 1 : 0) +
      (promoHits > 0 && !hasScreenAsset && !hasTalkingAsset ? 1 : 0),
    'creator-story': storyHits * 3 + (hasTalkingAsset ? 3 : 0) + (hasBrollAsset ? 2 : 0),
    'kinetic-statement':
      hasTalkingAsset ? 0 : kineticHits * 3 + (kineticHits > 0 && !hasVideoAsset && !hasScreenAsset ? 2 : 0),
    'editorial-explainer':
      editorialHits * 3 +
      (pauseDensity !== null && pauseDensity >= 0.25 ? 2 : 0) +
      (wps !== null && wps <= 2.0 && editorialHits > 0 ? 1 : 0),
  }

  let intent: DirectorIntent = 'general'
  let topScore = 1
  for (const candidate of [
    'product-walkthrough',
    'conversion-promo',
    'creator-story',
    'editorial-explainer',
    'kinetic-statement',
  ] as const) {
    if (intentScores[candidate] > topScore) {
      topScore = intentScores[candidate]
      intent = candidate
    }
  }

  const { estimatedCps, cpsRisk } = estimateCps(brief, wps, targetDurationSec)
  const coachingTip = buildCoachingTip(intent, estimatedCps, cpsRisk, hybridFootage)

  return {
    intent,
    intentLabel: INTENT_LABELS[intent],
    estimatedCps,
    cpsRisk,
    hybridFootage,
    coachingTip,
    scoreBoosts: { ...INTENT_BOOSTS[intent] },
  }
}

/**
 * Deterministically audits a locked beat schedule for reading-speed cramming (> 18 chars/sec),
 * short solo holds (< 1.5s across multi-beat plans), and consecutive-beat visual cloning (>= 3 beats).
 */
export function auditReviewBeatsPacing(beats: readonly ReviewBeat[]): string[] {
  if (!Array.isArray(beats) || beats.length === 0) return []

  const warnings: string[] = []

  const crammedBeats: Array<{ id: string; cps: number }> = []
  for (const beat of beats) {
    const captionLen = CHAR_COUNT((beat.captionExcerpt ?? '').trim())
    if (captionLen === 0) continue
    const solo = typeof beat.soloDurationSec === 'number' && Number.isFinite(beat.soloDurationSec)
      ? Math.max(0.5, beat.soloDurationSec)
      : 0.5
    const cps = captionLen / solo
    if (cps > 18) {
      crammedBeats.push({ id: beat.id, cps })
    }
  }

  if (crammedBeats.length === 1) {
    const only = crammedBeats[0]
    warnings.push(
      `Beat ${only.id} caption pace is ${only.cps.toFixed(1)} chars/sec (> 18 chars/sec); trim copy or split the beat for comfortable reading.`,
    )
  } else if (crammedBeats.length > 1) {
    const peakCps = Math.max(...crammedBeats.map((b) => b.cps))
    warnings.push(
      `Beats ${crammedBeats.map((b) => b.id).join(', ')} exceed 18 chars/sec (up to ${peakCps.toFixed(1)} chars/sec); trim copy or split dense beats.`,
    )
  }

  if (beats.length > 1) {
    const shortSolo = beats.filter(
      (b) => typeof b.soloDurationSec === 'number' && Number.isFinite(b.soloDurationSec) && b.soloDurationSec < 1.5,
    )
    if (shortSolo.length === 1) {
      const only = shortSolo[0]
      warnings.push(
        `Beat ${only.id} has only ${only.soloDurationSec.toFixed(1)}s solo hold (< 1.5s); widen the beat or reduce overlap so captions stay legible.`,
      )
    } else if (shortSolo.length > 1) {
      warnings.push(
        `Beats ${shortSolo.map((b) => b.id).join(', ')} have < 1.5s solo duration; widen beats or shorten transitions for legibility.`,
      )
    }
  }

  if (beats.length >= 3) {
    warnings.push(
      `Across ${beats.length} beats, vary layout, framing, and motion direction across consecutive scenes so adjacent compositions do not repeat identically.`,
    )
  }

  return warnings.slice(0, 3)
}

const SCHEMA_ERROR_PATTERN =
  /\[INVALID_[A-Z0-9_]*|\binvalid JSON\b|\[(?:not_object|unknown_key|bad_version|bad_id|bad_duration|bad_size|size_mismatch|bad_primitives|temporal_gap|bad_motion|missing_prop|unknown_prop|unknown_preset|bad_motion_target|excess_motion_clutter|bad_direction|bad_number|bad_words|bad_primitive|duplicate_id|unknown_kind|inherited_range|bad_range|time_out_of_range|bad_props|non_positive|bad_color|bad_text|bad_trim_start|bad_src|missing_asset|bad_asset_kind|asset_too_short|mixed_caption_presets|bad_align|low_contrast|bad_children|empty_group|tier1_invalid_json|tier1_schema)\]/i

/**
 * Pure deterministic root-cause classifier for known DOME runtime and schema failures.
 * Returns null for generic or arbitrary error strings so callers preserve exact legacy output.
 */
export function diagnoseSceneError(error: string): string | null {
  if (typeof error !== 'string' || !error.trim()) return null

  if (/has no window\.renderAt/i.test(error)) {
    return 'Define window.renderAt = (t) => { ... } synchronously before readiness resolves (or export renderAt from module scenes).'
  }
  if (/has no <canvas id=["']?c["']?/i.test(error)) {
    return 'Ensure the scene markup renders <canvas id="c" width="..." height="..."></canvas> matching the Project Design size.'
  }
  if (/Scene canvas is/i.test(error)) {
    return 'Match <canvas id="c"> width and height to the Project Design size (or honor the ?scale= query factor using even rounded dimensions).'
  }
  if (/no window\.TOTAL/i.test(error)) {
    return 'Set window.TOTAL to a finite non-negative duration in seconds before the scene resolves ready.'
  }
  if (/never became ready/i.test(error)) {
    return 'Check for unresolved window.ready or font promises, infinite loops, or stalled media loads causing the 15s readiness timeout.'
  }
  if (/at most 2/i.test(error)) {
    return 'Keep custom HTML/JS scenes to at most 2 per video and convert remaining beats to declarative .json scenes.'
  }
  if (/\bSyntaxError\b/.test(error)) {
    return 'Fix the JavaScript or JSON syntax error at the reported location and verify the scene renders cleanly at sample frames.'
  }
  if (/\b(?:ReferenceError|TypeError)\b/.test(error)) {
    return 'Check for undefined symbols, null DOM lookups (such as getContext("2d")), or missing properties in the scene script.'
  }
  if (SCHEMA_ERROR_PATTERN.test(error)) {
    return 'Fix the scene JSON syntax or schema violation (version, size, primitive timing coverage, or required props) and confirm assets exist in assets.json.'
  }

  return null
}

export const CAPTION_PRESETS = [
  'pop',
  'highlight',
  'karaoke',
  'kinetic-stack',
  'keyword-emphasis',
  'editorial',
] as const
export type CaptionPreset = (typeof CAPTION_PRESETS)[number]

export const ENTRANCE_PRESETS = ['slide-snap', 'spring-scale', 'pop'] as const
export type EntrancePreset = (typeof ENTRANCE_PRESETS)[number]

export const MOTION_DIRECTIONS = ['up', 'down', 'left', 'right'] as const
export type MotionDirection = (typeof MOTION_DIRECTIONS)[number]

export const CAMERA_MOTION_PRESETS = ['punch-in'] as const
export type CameraMotionPreset = (typeof CAMERA_MOTION_PRESETS)[number]

export const MOTION_PRESETS = [...ENTRANCE_PRESETS, ...CAMERA_MOTION_PRESETS] as const
export type MotionPreset = (typeof MOTION_PRESETS)[number]

export const FRAMING_PRESETS = ['punch-in-zoom', 'callout-pill', 'punch-in-callout', 'none'] as const
export type FramingPreset = (typeof FRAMING_PRESETS)[number]

export const CAPTION_PRESET_CHOICES = ['auto', ...CAPTION_PRESETS] as const
export type CaptionPresetChoice = (typeof CAPTION_PRESET_CHOICES)[number]

export const MOTION_PRESET_CHOICES = ['auto', ...ENTRANCE_PRESETS, 'none'] as const
export type MotionPresetChoice = (typeof MOTION_PRESET_CHOICES)[number]

export const FRAMING_PRESET_CHOICES = ['auto', ...FRAMING_PRESETS] as const
export type FramingPresetChoice = (typeof FRAMING_PRESET_CHOICES)[number]

export type PresetMeta = {
  id: string
  label: string
  summary: string
}

export const PRESET_CATALOG: {
  caption: Record<CaptionPreset, PresetMeta>
  entrance: Record<EntrancePreset, PresetMeta>
  framing: Record<'callout-pill' | 'punch-in-zoom' | 'trimStart', PresetMeta>
} = {
  caption: {
    pop: {
      id: 'pop',
      label: 'Pop',
      summary: 'Crisp active-word pop with clean rounded backing pill.',
    },
    highlight: {
      id: 'highlight',
      label: 'Highlight Pill',
      summary: 'High-contrast accent box slides behind the spoken word.',
    },
    karaoke: {
      id: 'karaoke',
      label: 'Karaoke Sweep',
      summary: 'Progressive spoken sweep and accent bar across each phrase.',
    },
    'kinetic-stack': {
      id: 'kinetic-stack',
      label: 'Kinetic Stack',
      summary: 'Stacked vertical word beats driven directly by speech timing.',
    },
    'keyword-emphasis': {
      id: 'keyword-emphasis',
      label: 'Keyword Emphasis',
      summary: 'Highlights key terms larger in accent color for rapid scanning.',
    },
    editorial: {
      id: 'editorial',
      label: 'Editorial',
      summary: 'Calm lower-third typography with accent rule for measured speech.',
    },
  },
  entrance: {
    'slide-snap': {
      id: 'slide-snap',
      label: 'Slide Snap',
      summary: 'Directional cubic ease-out entrance along up, down, left, or right.',
    },
    'spring-scale': {
      id: 'spring-scale',
      label: 'Spring Scale',
      summary: 'Closed-form analytic spring settle with gentle overshoot.',
    },
    pop: {
      id: 'pop',
      label: 'Pop',
      summary: 'Quick scale-and-fade entrance compatible alongside one other motion.',
    },
  },
  framing: {
    'callout-pill': {
      id: 'callout-pill',
      label: 'Callout Pill',
      summary: 'Structured badge, headline, and subtitle card for UI/key takeaways.',
    },
    'punch-in-zoom': {
      id: 'punch-in-zoom',
      label: 'Punch-In Zoom',
      summary: 'Clipped focal zoom on image/video primitives centered on (focusX, focusY).',
    },
    trimStart: {
      id: 'trimStart',
      label: 'Video Trim Start',
      summary: 'Seeks a long video clip directly to trimStart without duplicating files.',
    },
  },
}

export type RgbaColor = { r: number; g: number; b: number; a: number }

const NAMED_COLORS: Record<string, RgbaColor> = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  transparent: { r: 0, g: 0, b: 0, a: 0 },
}

const clampChannel = (n: number): number => Math.min(255, Math.max(0, n))
const clampAlpha = (n: number): number => Math.min(1, Math.max(0, n))

function parseRgbPart(raw: string): number | null {
  const token = raw.trim()
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1))
    return Number.isFinite(pct) ? clampChannel((pct / 100) * 255) : null
  }
  const n = Number(token)
  return Number.isFinite(n) ? clampChannel(n) : null
}

function parseAlphaPart(raw: string): number | null {
  const token = raw.trim()
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1))
    return Number.isFinite(pct) ? clampAlpha(pct / 100) : null
  }
  const n = Number(token)
  return Number.isFinite(n) ? clampAlpha(n) : null
}

/**
 * Parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`, and `black`/`white`/`transparent`.
 * Returns `null` for unsupported or malformed strings.
 */
export function parseColor(raw: string): RgbaColor | null {
  const c = raw.trim().toLowerCase()
  if (!c) return null
  if (c in NAMED_COLORS) return { ...NAMED_COLORS[c] }

  const hex = /^#([0-9a-f]+)$/.exec(c)?.[1]
  if (hex) {
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1
      return { r, g, b, a }
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
      return { r, g, b, a }
    }
    return null
  }

  const rgbBody = /^rgba?\(([^)]+)\)$/.exec(c)?.[1]
  if (rgbBody) {
    const parts = rgbBody.replace(/\s*\/\s*/g, ' ').split(/[\s,]+/).filter(Boolean)
    if (parts.length !== 3 && parts.length !== 4) return null
    const r = parseRgbPart(parts[0])
    const g = parseRgbPart(parts[1])
    const b = parseRgbPart(parts[2])
    if (r === null || g === null || b === null) return null
    let a = 1
    if (parts.length === 4) {
      const parsedA = parseAlphaPart(parts[3])
      if (parsedA === null) return null
      a = parsedA
    }
    return { r, g, b, a }
  }

  return null
}

/** WCAG 2.1 relative luminance for an 8-bit sRGB color. */
export function relativeLuminance(rgb: { r: number; g: number; b: number }): number {
  const channel = (v: number) => {
    const s = clampChannel(v) / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b)
}

/**
 * Computes WCAG 2.1 contrast ratio between `fg` and `bg`, compositing `fg` over `bg` RGB when `fg.a < 1`.
 */
export function contrastRatio(fg: RgbaColor, bg: RgbaColor): number {
  const effectiveFg =
    fg.a < 1
      ? {
          r: fg.r * fg.a + bg.r * (1 - fg.a),
          g: fg.g * fg.a + bg.g * (1 - fg.a),
          b: fg.b * fg.a + bg.b * (1 - fg.a),
        }
      : fg
  const l1 = relativeLuminance(effectiveFg)
  const l2 = relativeLuminance(bg)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

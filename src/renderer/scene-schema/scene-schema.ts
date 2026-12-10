// #64: the fail-closed Tier 1 Scene schema. Pure and hermetic — no DOM, no ffmpeg, no network;
// the manifest arrives as data. Error codes are a stable v0 vocabulary; messages name the bad key,
// the way parseProject does. All errors are collected and sorted by path — nothing short-circuits
// except an input shape too broken to walk.
import {
  CAPTION_PRESETS,
  ENTRANCE_PRESETS,
  MOTION_DIRECTIONS,
  MOTION_PRESETS,
  contrastRatio,
  parseColor,
  type CaptionPreset,
  type MotionDirection,
  type MotionPreset,
} from '../../main/presets/preset-catalog'
import type { Size } from '../viewer/project'
// #64 wires to #63's landed producer contract: the manifest is typed against the real MediaEntry union via a
// type-only import (erased at compile time — no runtime coupling to the main process), so any producer/consumer
// divergence is a type error, not a runtime surprise. Stills carry duration null — present, not omitted.
import type { MediaEntry } from '../../main/doctor/doctor'

export type Manifest = { media: MediaEntry[] }

export type SceneContext = { size: Size; manifest: Manifest }

export type SceneError = { path: string; code: string; message: string }

export type CaptionWord = { word: string; start: number; end: number; emphasis?: boolean }

export type PrimitiveMotion = {
  preset: MotionPreset
  direction?: MotionDirection
  zoom?: number
  focusX?: number
  focusY?: number
}

export type Primitive = {
  id: string
  kind: string
  from?: number
  to?: number
  props: Record<string, unknown>
  motion?: PrimitiveMotion
}

export type Scene = { version: 1; id: string; duration: number; size: Size; primitives: Primitive[] }

export type ValidationResult = { ok: true; value: Scene } | { ok: false; errors: SceneError[] }

const KINDS = new Set(['text', 'rect', 'image', 'group', 'caption', 'callout'])
const TOP_KEYS = ['version', 'id', 'duration', 'size', 'primitives']
// Closed key set per primitive object; group children use the same set (their from/to are judged by inherited_range).
const PRIM_KEYS = ['id', 'kind', 'from', 'to', 'props', 'motion']
const PROP_SPEC: Record<string, { required: string[]; optional: string[] }> = {
  text: { required: ['text', 'x', 'y', 'size', 'color'], optional: [] },
  rect: { required: ['x', 'y', 'w', 'h', 'fill'], optional: [] },
  image: { required: ['src', 'x', 'y', 'w', 'h'], optional: ['trimStart'] },
  group: { required: ['children'], optional: [] },
  caption: {
    required: ['preset', 'words', 'x', 'y', 'w', 'size', 'color', 'accent'],
    optional: ['bg', 'align'],
  },
  callout: {
    required: ['title', 'x', 'y', 'w', 'color', 'accent', 'bg'],
    optional: ['subtitle', 'badge', 'h'],
  },
}

const CAPTION_PRESET_SET = new Set<string>(CAPTION_PRESETS)
const MOTION_PRESET_SET = new Set<string>(MOTION_PRESETS)
const DIRECTION_SET = new Set<string>(MOTION_DIRECTIONS)
const NON_POP_ENTRANCE_SET = new Set<string>(ENTRANCE_PRESETS.filter((p) => p !== 'pop'))
const WORD_REQ_KEYS = ['word', 'start', 'end'] as const
const WORD_ALL_KEYS = new Set<string>([...WORD_REQ_KEYS, 'emphasis'])
const MIN_WCAG_CONTRAST = 3.0
const DURATION_EPS = 1e-6

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
// The path rule project.json already uses: no leading /, no backslashes, no .. segments.
const outside = (f: string) => f.startsWith('/') || f.includes('\\') || f.split('/').includes('..')

/** Validates one Scene against the Project Design size and the manifest. Never throws. */
export function validateScene(scene: unknown, ctx: SceneContext): ValidationResult {
  const errors: SceneError[] = []
  const err = (path: string, code: string, message: string) => errors.push({ path, code, message })

  if (!isPlainObject(scene)) {
    // Unrecoverable shape: nothing below can be walked, so this is the one short-circuit.
    err('', 'not_object', 'scene must be a JSON object')
    return { ok: false, errors }
  }

  for (const k of Object.keys(scene))
    if (!TOP_KEYS.includes(k)) err(k, 'unknown_key', `scene: unknown top-level key "${k}"`)
  if (scene.version !== 1) err('version', 'bad_version', `scene: version must be 1, got ${JSON.stringify(scene.version)}`)
  if (typeof scene.id !== 'string' || !scene.id.trim()) err('id', 'bad_id', 'scene: id must be non-empty text')

  const duration = scene.duration
  const durationOk = isNum(duration) && duration > 0
  if (!durationOk) err('duration', 'bad_duration', 'scene: duration must be seconds, greater than 0')

  const size = scene.size
  if (!isPlainObject(size) || !isNum(size.w) || !isNum(size.h) || size.w <= 0 || size.h <= 0)
    err('size', 'bad_size', 'scene: size must be {w, h} in pixels')
  else if (size.w !== ctx.size.w || size.h !== ctx.size.h)
    err('size', 'size_mismatch', `scene: size must equal the Project Design size ${ctx.size.w}×${ctx.size.h}`)

  const primitives = scene.primitives
  if (!Array.isArray(primitives) || primitives.length === 0) {
    err('primitives', 'bad_primitives', 'scene: primitives must list at least one primitive')
  } else {
    const seen = new Map<string, string>()
    const clutter: ClutterState = {
      firstCaptionPreset: null,
      firstNonPopEntrance: null,
    }
    primitives.forEach((p, i) =>
      validatePrimitive(p, `primitives[${i}]`, ctx, errors, seen, clutter, {
        duration: durationOk ? (duration as number) : null,
        range: null, // timing is checked below this walk; asset coverage uses the range once known
      }),
    )
    if (durationOk)
      for (const [from, to] of coverageGaps(primitives, duration as number))
        err('primitives', 'temporal_gap', `no primitive covers ${from}–${to} s`)
  }

  errors.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return errors.length ? { ok: false, errors } : { ok: true, value: scene as Scene }
}

type Walk = { duration: number | null; range: [number, number] | null }
type ClutterState = {
  firstCaptionPreset: CaptionPreset | null
  firstNonPopEntrance: string | null
}

function validateMotion(
  motion: unknown,
  kind: string,
  path: string,
  errors: SceneError[],
  clutter: ClutterState,
): void {
  const err = (at: string, code: string, message: string) => errors.push({ path: at, code, message })
  if (!isPlainObject(motion)) {
    err(`${path}.motion`, 'bad_motion', 'motion must be an object')
    return
  }

  if (!('preset' in motion) || motion.preset === undefined) {
    err(`${path}.motion.preset`, 'missing_prop', 'motion: required prop "preset" is missing')
    for (const k of Object.keys(motion)) {
      if (k !== 'preset') err(`${path}.motion.${k}`, 'unknown_prop', `motion: unknown prop "${k}"`)
    }
    return
  }

  const preset = motion.preset
  if (typeof preset !== 'string' || !MOTION_PRESET_SET.has(preset)) {
    err(
      `${path}.motion.preset`,
      'unknown_preset',
      `motion.preset must be one of ${MOTION_PRESETS.join(', ')}, got ${JSON.stringify(preset)}`,
    )
    return
  }

  if (preset === 'punch-in' && kind !== 'image') {
    err(`${path}.motion`, 'bad_motion_target', 'motion preset "punch-in" is only allowed on image primitives')
  }

  if (NON_POP_ENTRANCE_SET.has(preset)) {
    if (clutter.firstNonPopEntrance === null) {
      clutter.firstNonPopEntrance = preset
    } else if (clutter.firstNonPopEntrance !== preset) {
      err(
        `${path}.motion.preset`,
        'excess_motion_clutter',
        `Scene mixes entrance motions "${clutter.firstNonPopEntrance}" and "${preset}" (at most 1 non-"pop" entrance preset per Scene)`,
      )
    }
  }

  const allowedKeys =
    preset === 'slide-snap'
      ? ['preset', 'direction']
      : preset === 'punch-in'
        ? ['preset', 'zoom', 'focusX', 'focusY']
        : ['preset']

  for (const k of Object.keys(motion)) {
    if (!allowedKeys.includes(k)) {
      err(`${path}.motion.${k}`, 'unknown_prop', `motion(${preset}): unknown prop "${k}"`)
    }
  }

  if (preset === 'slide-snap' && 'direction' in motion && motion.direction !== undefined) {
    if (typeof motion.direction !== 'string' || !DIRECTION_SET.has(motion.direction)) {
      err(
        `${path}.motion.direction`,
        'bad_direction',
        `motion.direction must be one of ${MOTION_DIRECTIONS.join(', ')}, got ${JSON.stringify(motion.direction)}`,
      )
    }
  }

  if (preset === 'punch-in') {
    if ('zoom' in motion && motion.zoom !== undefined) {
      if (!isNum(motion.zoom) || motion.zoom <= 1 || motion.zoom > 1.5) {
        err(`${path}.motion.zoom`, 'bad_number', 'motion.zoom must be a finite number in (1, 1.5]')
      }
    }
    for (const axis of ['focusX', 'focusY'] as const) {
      if (axis in motion && motion[axis] !== undefined) {
        const v = motion[axis]
        if (!isNum(v) || v < 0 || v > 1) {
          err(`${path}.motion.${axis}`, 'bad_number', `motion.${axis} must be a finite number in [0, 1]`)
        }
      }
    }
  }
}

function validateCaptionWords(
  rawWords: unknown,
  path: string,
  duration: number | null,
  errors: SceneError[],
): void {
  const err = (at: string, message: string) => errors.push({ path: at, code: 'bad_words', message })
  if (!Array.isArray(rawWords) || rawWords.length === 0) {
    err(`${path}.props.words`, 'words must be a non-empty array of {word, start, end}')
    return
  }

  let prevStart = -Infinity
  rawWords.forEach((item, i) => {
    const itemPath = `${path}.props.words[${i}]`
    if (!isPlainObject(item)) {
      err(itemPath, 'word entry must be an object')
      return
    }
    for (const k of Object.keys(item)) {
      if (!WORD_ALL_KEYS.has(k)) err(`${itemPath}.${k}`, `words[${i}]: unknown key "${k}"`)
    }
    for (const req of WORD_REQ_KEYS) {
      if (!(req in item) || item[req] === undefined) err(`${itemPath}.${req}`, `words[${i}]: missing "${req}"`)
    }
    if ('word' in item && item.word !== undefined && (typeof item.word !== 'string' || !item.word.trim())) {
      err(`${itemPath}.word`, `words[${i}].word must be non-empty text`)
    }
    const start = item.start
    const end = item.end
    const startOk = isNum(start) && start >= 0
    const endOk = isNum(end)
    if ('start' in item && item.start !== undefined && !startOk) {
      err(`${itemPath}.start`, `words[${i}].start must be a finite number >= 0`)
    }
    if ('end' in item && item.end !== undefined && !endOk) {
      err(`${itemPath}.end`, `words[${i}].end must be a finite number`)
    }
    if (startOk && endOk) {
      if (start >= end) {
        err(`${itemPath}.end`, `words[${i}].start (${start}) must be strictly before end (${end})`)
      }
      if (duration !== null && end > duration) {
        err(`${itemPath}.end`, `words[${i}].end (${end}) exceeds Scene duration (${duration})`)
      }
      if (start < prevStart) {
        err(`${itemPath}.start`, `words[${i}].start (${start}) must be monotonic (>= ${prevStart})`)
      }
      prevStart = start
    }
    if ('emphasis' in item && item.emphasis !== undefined && typeof item.emphasis !== 'boolean') {
      err(`${itemPath}.emphasis`, `words[${i}].emphasis must be a boolean`)
    }
  })
}

function validatePrimitive(
  p: unknown,
  path: string,
  ctx: SceneContext,
  errors: SceneError[],
  seen: Map<string, string>,
  clutter: ClutterState,
  walk: Walk,
): void {
  const err = (at: string, code: string, message: string) => errors.push({ path: at, code, message })
  if (!isPlainObject(p)) {
    err(path, 'bad_primitive', 'primitive must be an object')
    return
  }
  const { id, kind, props } = p

  for (const k of Object.keys(p))
    if (!PRIM_KEYS.includes(k)) err(`${path}.${k}`, 'unknown_key', `primitive: unknown key "${k}"`)

  if (typeof id !== 'string' || !id.trim()) err(`${path}.id`, 'bad_id', 'primitive: id must be non-empty text')
  else {
    const first = seen.get(id)
    if (first !== undefined) err(`${path}.id`, 'duplicate_id', `id "${id}" is already used at ${first}`)
    else seen.set(id, `${path}.id`)
  }

  if (typeof kind !== 'string' || !KINDS.has(kind)) {
    err(`${path}.kind`, 'unknown_kind', `kind must be one of ${[...KINDS].join(', ')}, got ${JSON.stringify(kind)}`)
    return // props are judged against the kind; an unknown kind has nothing to judge them by
  }

  let range: [number, number] | null = walk.range
  if (walk.range) {
    // A group child inherits the group's range; declaring one is a contradiction, not an override.
    if (p.from !== undefined) err(`${path}.from`, 'inherited_range', 'a group child inherits the group range; drop from')
    if (p.to !== undefined) err(`${path}.to`, 'inherited_range', 'a group child inherits the group range; drop to')
  } else {
    const from = p.from
    const to = p.to
    if (!isNum(from) || from < 0) err(`${path}.from`, 'bad_range', 'from must be seconds, 0 or more')
    if (!isNum(to)) err(`${path}.to`, 'bad_range', 'to must be seconds')
    else {
      if (isNum(from) && from >= to) err(`${path}.to`, 'bad_range', `from (${from}) must be strictly before to (${to})`)
      if (walk.duration !== null && to > walk.duration)
        err(`${path}.to`, 'time_out_of_range', `to (${to}) is beyond the Scene duration (${walk.duration})`)
      if (isNum(from) && isNum(to) && from >= 0 && from < to) range = [from, to]
    }
  }

  if ('motion' in p && p.motion !== undefined) {
    validateMotion(p.motion, kind, path, errors, clutter)
  }

  if (!isPlainObject(props)) {
    err(`${path}.props`, 'bad_props', 'props must be an object')
    return
  }
  const spec = PROP_SPEC[kind]
  const allowed = new Set([...spec.required, ...spec.optional])
  for (const k of Object.keys(props))
    if (!allowed.has(k)) err(`${path}.props.${k}`, 'unknown_prop', `${kind}: unknown prop "${k}"`)
  for (const k of spec.required)
    if (!(k in props) || props[k] === undefined) err(`${path}.props.${k}`, 'missing_prop', `${kind}: required prop "${k}" is missing`)

  // Value checks run only on props that are present — a missing prop already has its own error.
  const num = (key: string, positive = false) => {
    if (!(key in props) || props[key] === undefined) return
    const v = props[key]
    if (!isNum(v)) err(`${path}.props.${key}`, 'bad_number', `${key} must be a finite number`)
    else if (positive && v <= 0) err(`${path}.props.${key}`, 'non_positive', `${key} must be greater than 0`)
  }
  const color = (key: 'color' | 'fill' | 'accent' | 'bg', required = true) => {
    if (!(key in props) || props[key] === undefined) return
    const v = props[key]
    if (typeof v !== 'string' || !v.trim()) {
      if (required || props[key] !== undefined) {
        err(`${path}.props.${key}`, 'bad_color', `${key} must be non-empty text`)
      }
    }
  }
  const textProp = (key: 'text' | 'title' | 'subtitle' | 'badge') => {
    if (!(key in props) || props[key] === undefined) return
    const v = props[key]
    if (typeof v !== 'string' || !v.trim()) err(`${path}.props.${key}`, 'bad_text', `${key} must be non-empty text`)
  }

  if (kind === 'text') {
    textProp('text')
    num('x')
    num('y')
    num('size', true)
    color('color')
  } else if (kind === 'rect') {
    num('x')
    num('y')
    num('w', true)
    num('h', true)
    color('fill')
  } else if (kind === 'image') {
    num('x')
    num('y')
    num('w', true)
    num('h', true)
    let trimStart = 0
    let trimStartValid = true
    if ('trimStart' in props && props.trimStart !== undefined) {
      if (!isNum(props.trimStart) || props.trimStart < 0) {
        err(`${path}.props.trimStart`, 'bad_trim_start', 'trimStart must be a finite number >= 0')
        trimStartValid = false
      } else {
        trimStart = props.trimStart
      }
    }
    if ('src' in props && props.src !== undefined) {
      const src = props.src
      if (typeof src !== 'string' || !src.trim() || outside(src))
        err(`${path}.props.src`, 'bad_src', 'src must be a relative path inside the Project folder')
      else {
        const media = Array.isArray(ctx.manifest?.media) ? ctx.manifest.media : []
        const entry = media.find((m) => isPlainObject(m) && m.file === src)
        if (!entry) err(`${path}.props.src`, 'missing_asset', `src "${src}" is not in the manifest (assets.json)`)
        else if (entry.kind !== 'image' && entry.kind !== 'video')
          err(`${path}.props.src`, 'bad_asset_kind', `src "${src}" is a ${entry.kind}, expected an image or video`)
        else if (entry.kind === 'image' && trimStartValid && trimStart > 0) {
          err(`${path}.props.trimStart`, 'bad_trim_start', `still image "${src}" cannot use non-zero trimStart (${trimStart} s)`)
        } else if (
          entry.kind === 'video' &&
          range !== null &&
          (!isNum(entry.duration) || entry.duration + DURATION_EPS < trimStart + (range[1] - range[0]))
        ) {
          const span = range[1] - range[0]
          const need = trimStart + span
          err(
            `${path}.props.src`,
            'asset_too_short',
            isNum(entry.duration)
              ? trimStart > 0
                ? `video "${src}" runs ${entry.duration} s, shorter than trimStart (${trimStart} s) + primitive length (${span} s) = ${need} s`
                : `video "${src}" runs ${entry.duration} s, shorter than the primitive's ${span} s`
              : `video "${src}" has no measurable duration; coverage cannot be proven`,
          )
        }
      }
    }
  } else if (kind === 'caption') {
    if ('preset' in props && props.preset !== undefined) {
      const preset = props.preset
      if (typeof preset !== 'string' || !CAPTION_PRESET_SET.has(preset)) {
        err(
          `${path}.props.preset`,
          'unknown_preset',
          `caption.preset must be one of ${CAPTION_PRESETS.join(', ')}, got ${JSON.stringify(preset)}`,
        )
      } else {
        const typedPreset = preset as CaptionPreset
        if (clutter.firstCaptionPreset === null) {
          clutter.firstCaptionPreset = typedPreset
        } else if (clutter.firstCaptionPreset !== typedPreset) {
          err(
            `${path}.props.preset`,
            'mixed_caption_presets',
            `Scene mixes caption presets "${clutter.firstCaptionPreset}" and "${typedPreset}" — use one caption preset per Scene`,
          )
        }
      }
    }
    if ('words' in props && props.words !== undefined) {
      validateCaptionWords(props.words, path, walk.duration, errors)
    }
    num('x')
    num('y')
    num('w', true)
    num('size', true)
    color('color')
    color('accent')
    color('bg', false)
    if ('align' in props && props.align !== undefined && props.align !== 'left' && props.align !== 'center') {
      err(`${path}.props.align`, 'bad_align', `caption.align must be "left" or "center", got ${JSON.stringify(props.align)}`)
    }
    if (typeof props.color === 'string' && typeof props.bg === 'string') {
      const fg = parseColor(props.color)
      const bg = parseColor(props.bg)
      if (fg && bg && bg.a >= 0.5) {
        const ratio = contrastRatio(fg, bg)
        if (ratio < MIN_WCAG_CONTRAST) {
          err(
            `${path}.props.color`,
            'low_contrast',
            `caption contrast ratio ${ratio.toFixed(2)} between color (${props.color}) and bg (${props.bg}) is below ${MIN_WCAG_CONTRAST.toFixed(1)}`,
          )
        }
      }
    }
  } else if (kind === 'callout') {
    textProp('title')
    textProp('subtitle')
    textProp('badge')
    num('x')
    num('y')
    num('w', true)
    num('h', true)
    color('color')
    color('accent')
    color('bg')
    if (typeof props.color === 'string' && typeof props.bg === 'string') {
      const fg = parseColor(props.color)
      const bg = parseColor(props.bg)
      if (fg && bg) {
        const ratio = bg.a === 0 ? 1 : contrastRatio(fg, bg)
        if (ratio < MIN_WCAG_CONTRAST) {
          err(
            `${path}.props.color`,
            'low_contrast',
            `callout contrast ratio ${ratio.toFixed(2)} between color (${props.color}) and bg (${props.bg}) is below ${MIN_WCAG_CONTRAST.toFixed(1)}`,
          )
        }
      }
    }
  } else if (kind === 'group') {
    if ('children' in props) {
      const children = props.children
      if (!Array.isArray(children)) err(`${path}.props.children`, 'bad_children', 'children must be a non-empty array of primitives')
      else if (children.length === 0) err(`${path}.props.children`, 'empty_group', 'a group must have at least one child')
      else
        children.forEach((c, i) =>
          validatePrimitive(c, `${path}.props.children[${i}]`, ctx, errors, seen, clutter, { duration: walk.duration, range }),
        )
    }
  }
}

/**
 * The union of top-level primitive ranges must cover [0, duration]; every gap is reported.
 * v0 Scene model (ruling 2026-12-08, @gemini + @hermes): Scenes are full-timeline standalone, so
 * strict [0, duration] coverage is correct. Overlay-only Scenes (captions/graphics over footage)
 * are v0.1+ and must be an explicit mode when they land — never a silent exemption from this walk.
 */
function coverageGaps(primitives: unknown[], duration: number): [number, number][] {
  const intervals: [number, number][] = []
  for (const p of primitives) {
    if (!isPlainObject(p)) continue
    const { from, to } = p
    // Only timing that already passed its own checks can judge coverage; broken ranges have errors.
    if (isNum(from) && isNum(to) && from >= 0 && from < to && to <= duration) intervals.push([from, to])
  }
  intervals.sort((a, b) => a[0] - b[0])
  const gaps: [number, number][] = []
  let cursor = 0
  for (const [start, end] of intervals) {
    if (start > cursor) gaps.push([cursor, start])
    cursor = Math.max(cursor, end)
  }
  if (cursor < duration) gaps.push([cursor, duration])
  return gaps
}

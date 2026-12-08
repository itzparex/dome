// #64: the fail-closed Tier 1 Scene schema. Pure and hermetic — no DOM, no ffmpeg, no network;
// the manifest arrives as data. Error codes are a stable v0 vocabulary; messages name the bad key,
// the way parseProject does. All errors are collected and sorted by path — nothing short-circuits
// except an input shape too broken to walk.
import type { Size } from '../viewer/project'
// #64 wires to #63's landed producer contract: the manifest is typed against the real MediaEntry union via a
// type-only import (erased at compile time — no runtime coupling to the main process), so any producer/consumer
// divergence is a type error, not a runtime surprise. Stills carry duration null — present, not omitted.
import type { MediaEntry } from '../../main/doctor/doctor'

export type Manifest = { media: MediaEntry[] }

export type SceneContext = { size: Size; manifest: Manifest }

export type SceneError = { path: string; code: string; message: string }

export type Primitive = { id: string; kind: string; from?: number; to?: number; props: Record<string, unknown> }
export type Scene = { version: 1; id: string; duration: number; size: Size; primitives: Primitive[] }

export type ValidationResult = { ok: true; value: Scene } | { ok: false; errors: SceneError[] }

const KINDS = new Set(['text', 'rect', 'image', 'group'])
const TOP_KEYS = ['version', 'id', 'duration', 'size', 'primitives']
// Closed key set per primitive object; group children use the same set (their from/to are judged by inherited_range).
const PRIM_KEYS = ['id', 'kind', 'from', 'to', 'props']
const PROP_KEYS: Record<string, string[]> = {
  text: ['text', 'x', 'y', 'size', 'color'],
  rect: ['x', 'y', 'w', 'h', 'fill'],
  image: ['src', 'x', 'y', 'w', 'h'],
  group: ['children'],
}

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
    primitives.forEach((p, i) =>
      validatePrimitive(p, `primitives[${i}]`, ctx, errors, seen, {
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

function validatePrimitive(
  p: unknown,
  path: string,
  ctx: SceneContext,
  errors: SceneError[],
  seen: Map<string, string>,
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

  if (!isPlainObject(props)) {
    err(`${path}.props`, 'bad_props', 'props must be an object')
    return
  }
  const keys = PROP_KEYS[kind]
  for (const k of Object.keys(props))
    if (!keys.includes(k)) err(`${path}.props.${k}`, 'unknown_prop', `${kind}: unknown prop "${k}"`)
  for (const k of keys)
    if (!(k in props)) err(`${path}.props.${k}`, 'missing_prop', `${kind}: required prop "${k}" is missing`)

  // Value checks run only on props that are present — a missing prop already has its own error.
  const num = (key: string, positive = false) => {
    if (!(key in props)) return
    const v = props[key]
    if (!isNum(v)) err(`${path}.props.${key}`, 'bad_number', `${key} must be a finite number`)
    else if (positive && v <= 0) err(`${path}.props.${key}`, 'non_positive', `${key} must be greater than 0`)
  }
  const color = (key: 'color' | 'fill') => {
    if (!(key in props)) return
    const v = props[key]
    if (typeof v !== 'string' || !v.trim()) err(`${path}.props.${key}`, 'bad_color', `${key} must be non-empty text`)
  }

  if (kind === 'text') {
    if ('text' in props && (typeof props.text !== 'string' || !props.text.trim()))
      err(`${path}.props.text`, 'bad_text', 'text must be non-empty text')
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
    if ('src' in props) {
      const src = props.src
      if (typeof src !== 'string' || !src.trim() || outside(src))
        err(`${path}.props.src`, 'bad_src', 'src must be a relative path inside the Project folder')
      else {
        const media = Array.isArray(ctx.manifest?.media) ? ctx.manifest.media : []
        const entry = media.find((m) => isPlainObject(m) && m.file === src)
        if (!entry) err(`${path}.props.src`, 'missing_asset', `src "${src}" is not in the manifest (assets.json)`)
        else if (entry.kind !== 'image' && entry.kind !== 'video')
          err(`${path}.props.src`, 'bad_asset_kind', `src "${src}" is a ${entry.kind}, expected an image or video`)
        else if (
          entry.kind === 'video' &&
          range !== null &&
          (!isNum(entry.duration) || entry.duration < range[1] - range[0])
        )
          err(
            `${path}.props.src`,
            'asset_too_short',
            isNum(entry.duration)
              ? `video "${src}" runs ${entry.duration} s, shorter than the primitive's ${range[1] - range[0]} s`
              : `video "${src}" has no measurable duration; coverage cannot be proven`,
          )
      }
    }
  } else if (kind === 'group') {
    if ('children' in props) {
      const children = props.children
      if (!Array.isArray(children)) err(`${path}.props.children`, 'bad_children', 'children must be a non-empty array of primitives')
      else if (children.length === 0) err(`${path}.props.children`, 'empty_group', 'a group must have at least one child')
      else
        children.forEach((c, i) =>
          validatePrimitive(c, `${path}.props.children[${i}]`, ctx, errors, seen, { duration: walk.duration, range }),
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
import { findTier2LimitViolation } from '../../shared/scene-sandbox-rules'

export const PROJECT_STYLES = ['screen-share-promo', 'kinetic-typography', 'aroll-broll-captions'] as const
export type ProjectStyle = (typeof PROJECT_STYLES)[number]

export type Size = { w: number; h: number }
/** An Audio file: `file` inside the Project folder, played from `start` (Project time) at `volume` 0..1. */
export type Audio = { file: string; start: number; volume: number }
/** A symmetric visual cross-fade between two adjacent Scenes (`duration` in seconds). */
export type Transition = { kind: 'crossfade'; duration: number }
export type Project = {
  name?: string
  size: Size
  fps: 30 | 60
  scenes: string[]
  audio: Audio[]
  transitions?: Transition[]
  footage?: string
  style?: ProjectStyle
}

/** Why the last Scene of a Project stays: main's refusal and the Scene list's tooltip (#17). */
export const LAST_SCENE = 'The last Scene of a Project cannot be deleted'

/** The Design size at ?scale=k: each side rounded to an even number, as H.264 needs (ADR 0001). */
export const scaleSize = (size: Size, k: number): Size => ({ w: 2 * Math.round((size.w * k) / 2), h: 2 * Math.round((size.h * k) / 2) })

const even = (n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) % 2 === 0
// A path that could leave the Project folder; every file project.json names is served from inside it.
const outside = (f: string) => f.startsWith('/') || f.includes('\\') || f.split('/').includes('..')
const isNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** Validates a parsed project.json. Throws with a message fit to show the user. */
export function parseProject(json: any): Project {
  const { name, size, fps = 30, scenes, audio = [], transitions, footage, style } = json ?? {}
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw new Error('project.json: "name" must be non-empty text')
  if (!even(size?.w) || !even(size?.h)) throw new Error('project.json: size {w, h} must be positive even numbers')
  if (fps !== 30 && fps !== 60) throw new Error(`project.json: fps must be 30 or 60, got ${fps}`)
  if (!Array.isArray(scenes) || !scenes.length || !scenes.every((s) => typeof s === 'string' && s)) throw new Error('project.json: "scenes" must list at least one Scene file name')
  const bad = scenes.find(outside)
  if (bad) throw new Error(`project.json: Scene "${bad}" must be a file inside the Project folder`)
  const tier2Violation = findTier2LimitViolation(scenes)
  if (tier2Violation) throw new Error(`project.json: ${tier2Violation.message}`)
  if (footage !== undefined) {
    if (typeof footage !== 'string' || footage.trim().length === 0) throw new Error('project.json: "footage" must name a video file')
    if (outside(footage)) throw new Error(`project.json: footage "${footage}" must be a file inside the Project folder`)
  }
  if (style !== undefined && (typeof style !== 'string' || !(PROJECT_STYLES as readonly string[]).includes(style))) {
    throw new Error(`project.json: "style" must be one of ${PROJECT_STYLES.join(', ')}, got ${JSON.stringify(style)}`)
  }
  if (!Array.isArray(audio)) throw new Error('project.json: "audio" must be a list of {file, start, volume}')
  const parsedTransitions = parseTransitions(transitions, scenes.length)
  return {
    name,
    size: { w: size.w, h: size.h },
    fps,
    scenes,
    audio: audio.map(parseAudio),
    ...(parsedTransitions === undefined ? {} : { transitions: parsedTransitions }),
    ...(footage === undefined ? {} : { footage }),
    ...(style === undefined ? {} : { style: style as ProjectStyle }),
  }
}

/** Validates a single symmetric crossfade entry; shared by project.json parsing and hybrid sequence args. */
export function parseTransition(t: unknown, key: string): Transition {
  if (typeof t !== 'object' || t === null || Array.isArray(t)) throw new Error(`${key} must be {kind, duration}`)
  const record = t as Record<string, unknown>
  for (const k of Object.keys(record)) {
    if (k !== 'kind' && k !== 'duration') {
      throw new Error(`${key} only allows "kind" and "duration" (symmetric crossfades only), got "${k}"`)
    }
  }
  if (record.kind !== 'crossfade') throw new Error(`${key}.kind must be "crossfade", got ${JSON.stringify(record.kind)}`)
  if (!isNumber(record.duration) || record.duration <= 0) throw new Error(`${key}.duration must be a positive number of seconds`)
  return { kind: 'crossfade', duration: record.duration }
}

function parseTransitions(transitions: unknown, sceneCount: number): Transition[] | undefined {
  if (transitions === undefined) return undefined
  if (!Array.isArray(transitions)) throw new Error('project.json: "transitions" must be a list of {kind, duration}')
  if (transitions.length !== sceneCount - 1) {
    throw new Error(`project.json: "transitions" must have ${sceneCount - 1} entries for ${sceneCount} Scenes, got ${transitions.length}`)
  }
  return transitions.map((t, i) => parseTransition(t, `project.json: transitions[${i}]`))
}

function parseAudio(a: any, i: number): Audio {
  const key = `project.json: audio[${i}]`
  if (typeof a !== 'object' || !a) throw new Error(`${key} must be {file, start, volume}`)
  const { file, start, volume = 1 } = a
  if (typeof file !== 'string' || !file) throw new Error(`${key}.file must name an Audio file`)
  if (outside(file)) throw new Error(`${key}.file "${file}" must be a file inside the Project folder`)
  if (!isNumber(start) || start < 0) throw new Error(`${key}.start must be seconds of Project time, 0 or more`)
  if (!isNumber(volume) || volume < 0 || volume > 1) throw new Error(`${key}.volume must be 0 to 1`)
  return { file, start, volume }
}

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AssetsManifest, AudioMedia, ImageMedia, MediaEntry, VideoMedia } from '../doctor/doctor'
import { staysUnder } from '../file-under'
import type { Project, ProjectStyle } from '../../renderer/viewer/project'

export type StyleGateIssue = {
  style: ProjectStyle
  code: 'style_source_gate'
  target: string
  message: string
}

export type ValidateStyleSourcesInput = {
  project: Project
  manifest: AssetsManifest
  tier1Scenes?: ReadonlyMap<string, unknown>
  tier2Sources?: ReadonlyMap<string, string>
}

const normalizeRef = (file: string): string => file.trim().replace(/^\.\//, '')
const isOutsideRef = (f: string): boolean => f.startsWith('/') || f.includes('\\') || f.split('/').includes('..')
const isTier1Scene = (f: string): boolean => f.toLowerCase().endsWith('.json')
const isTier2Source = (f: string): boolean => /\.(?:mjs|js|html?)$/i.test(f)

/**
 * Reads in-Project Tier 2 `.js`, `.mjs`, `.html`, and `.htm` Scene sources referenced by `scenes`,
 * skipping any escaping or unreadable paths so missing-file reporting stays with manifest/checker.
 */
export async function readTier2Sources(dir: string, scenes: readonly string[]): Promise<Map<string, string>> {
  const sources = new Map<string, string>()
  for (const scene of scenes) {
    if (isOutsideRef(scene) || !isTier2Source(scene)) continue
    const scenePath = join(dir, scene)
    if (!staysUnder(dir, scenePath)) continue
    try {
      sources.set(scene, await readFile(scenePath, 'utf8'))
    } catch {
      // Missing/unreadable scenes are handled by manifest/checker/loader
    }
  }
  return sources
}

/**
 * Enforces v0.1 source-gating rules for optional `project.style` values against the probed
 * `AssetsManifest` and parsed Tier 1 / Tier 2 Scene sources. Returns `[]` when `project.style` is omitted.
 */
export function validateStyleSources(input: ValidateStyleSourcesInput): StyleGateIssue[] {
  const { project, manifest, tier1Scenes, tier2Sources } = input
  if (project.style === undefined) return []
  const style = project.style

  const missingFiles = new Set((manifest.missing ?? []).map((m) => normalizeRef(m.file)))
  const mediaByFile = new Map<string, MediaEntry>()
  for (const entry of manifest.media) {
    mediaByFile.set(normalizeRef(entry.file), entry)
  }

  const wiredAudio = new Map<string, AudioMedia>()
  for (const audio of project.audio) {
    const ref = normalizeRef(audio.file)
    if (!ref || missingFiles.has(ref)) continue
    const entry = mediaByFile.get(ref)
    if (entry?.kind === 'audio') wiredAudio.set(entry.file, entry)
  }

  const wiredVideos = new Map<string, VideoMedia>()
  const wiredImages = new Map<string, ImageMedia>()
  let hasCaptions = false

  const recordVisual = (rawRef: string) => {
    const ref = normalizeRef(rawRef)
    if (!ref || missingFiles.has(ref)) return
    const entry = mediaByFile.get(ref)
    if (!entry) return
    if (entry.kind === 'video') wiredVideos.set(entry.file, entry)
    else if (entry.kind === 'image') wiredImages.set(entry.file, entry)
  }

  if (typeof project.footage === 'string' && project.footage.trim().length > 0) {
    const ref = normalizeRef(project.footage)
    if (ref && !missingFiles.has(ref)) {
      const entry = mediaByFile.get(ref)
      if (entry?.kind === 'video') wiredVideos.set(entry.file, entry)
    }
  }

  const walkTier1Primitives = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const item of node) walkTier1Primitives(item)
      return
    }
    if (typeof node !== 'object' || node === null) return
    const obj = node as Record<string, unknown>
    const props =
      typeof obj.props === 'object' && obj.props !== null && !Array.isArray(obj.props)
        ? (obj.props as Record<string, unknown>)
        : null
    if (obj.kind === 'image' && props && typeof props.src === 'string') {
      recordVisual(props.src)
    } else if (obj.kind === 'text' && props && typeof props.text === 'string' && props.text.trim().length > 0) {
      hasCaptions = true
    } else if (obj.kind === 'caption' && props && Array.isArray(props.words) && props.words.length > 0) {
      hasCaptions = true
    } else if (obj.kind === 'callout' && props && typeof props.title === 'string' && props.title.trim().length > 0) {
      hasCaptions = true
    } else if (obj.kind === 'group' && props && Array.isArray(props.children)) {
      walkTier1Primitives(props.children)
    }
  }

  for (const sceneFile of project.scenes) {
    if (isTier1Scene(sceneFile)) {
      const parsed = tier1Scenes?.get(sceneFile)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const prims = (parsed as { primitives?: unknown }).primitives
        if (Array.isArray(prims)) walkTier1Primitives(prims)
      }
    } else {
      const source = tier2Sources?.get(sceneFile)
      if (typeof source === 'string') {
        for (const m of source.matchAll(/\bdomeVideo\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        for (const m of source.matchAll(/\bopenVideo\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        for (const m of source.matchAll(/\bloadImage\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        if (/\.(?:fillText|strokeText)\s*\(/.test(source)) hasCaptions = true
      }
    }
  }

  for (const entry of manifest.media) {
    const ref = normalizeRef(entry.file)
    if (missingFiles.has(ref) || entry.referencedBy.length === 0) continue
    if (entry.kind === 'video') wiredVideos.set(entry.file, entry)
    else if (entry.kind === 'image') wiredImages.set(entry.file, entry)
  }

  const allWiredVideos = [...wiredVideos.values()]
  const validWiredVideos = allWiredVideos.filter((v) => v.duration !== null && v.duration > 0)
  const validWiredAudio = [...wiredAudio.values()].filter((a) => a.duration !== null && a.duration > 0)
  const distinctVisuals = new Set<string>([...validWiredVideos.map((v) => v.file), ...wiredImages.keys()])

  const issues: StyleGateIssue[] = []
  const push = (message: string) => issues.push({ style, code: 'style_source_gate', target: 'project.json', message })

  if (style === 'screen-share-promo') {
    if (validWiredVideos.length === 0) {
      push(
        'style "screen-share-promo" requires at least 1 wired video recording/clip (duration > 0 s) via openVideo, domeVideo, Tier 1 image.src, or project.footage',
      )
    }
    return issues
  }

  if (style === 'kinetic-typography') {
    if (validWiredAudio.length === 0) {
      push('style "kinetic-typography" requires at least 1 wired audio track (duration > 0 s) in project.audio')
    }
    if (!hasCaptions) {
      push(
        'style "kinetic-typography" requires typography/caption text in Scenes (Tier 1 text primitive or Tier 2 fillText/strokeText)',
      )
    }
    if (project.footage !== undefined || allWiredVideos.length > 0) {
      const videoRefs = [
        ...(project.footage !== undefined ? [`footage "${project.footage}"`] : []),
        ...allWiredVideos.map((v) => `"${v.file}"`),
      ]
      push(
        `style "kinetic-typography" forbids video footage (${[...new Set(videoRefs)].join(', ')}) — remove video footage and drive visuals from audio and typography`,
      )
    }
    return issues
  }

  // style === 'aroll-broll-captions'
  const wiredVoiceovers = validWiredAudio.filter((a) => a.role === 'voiceover')
  if (wiredVoiceovers.length === 0) {
    push(
      'style "aroll-broll-captions" requires at least 1 wired voiceover audio track (filename containing whole word "vo" or "voiceover") in project.audio',
    )
  }
  if (validWiredVideos.length === 0) {
    push(
      'style "aroll-broll-captions" requires at least 1 wired A-roll video asset (via project.footage, openVideo, domeVideo, or Tier 1 image.src)',
    )
  }
  if (distinctVisuals.size < 2) {
    push(
      `style "aroll-broll-captions" requires at least 2 distinct wired visual assets (A-roll video + at least 1 B-roll video or image cutaway), found ${distinctVisuals.size}`,
    )
  }
  if (!hasCaptions) {
    push(
      'style "aroll-broll-captions" requires captions/text in Scenes (Tier 1 text primitive or Tier 2 fillText/strokeText)',
    )
  }
  return issues
}

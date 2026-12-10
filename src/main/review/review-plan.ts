import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { parseProject, type Project } from '../../renderer/viewer/project'
import { frameCount } from '../../renderer/viewer/project-time'
import {
  resolveProbedFrameRate,
  type AssetsManifest,
  type AudioMedia,
  type ImageMedia,
  type Role,
  type VideoMedia,
} from '../doctor/doctor'
import { inspectFolderHealth, type MediaBlocker } from '../doctor/media-health'
import { fileUnder, pathCompareKey, staysUnder } from '../file-under'
import { ingestProject } from '../ingest'
import { writeOwned } from '../owned-writes'
import {
  CAPTION_PRESET_CHOICES,
  FRAMING_PRESET_CHOICES,
  MOTION_PRESET_CHOICES,
  resolvePresetSelection,
  selectPresetProfile,
  type BrandPaletteInput,
  type CaptionPresetChoice,
  type FramingPresetChoice,
  type MotionPresetChoice,
  type PresetAssetSignal,
  type PresetSelectionSummary,
  type PresetSignalsInput,
} from '../presets/preset-selector'
import { prepareProjectMedia, proxyCacheKey, type SpriteMetadata } from '../proxies/proxies'

export type { MediaBlocker }

export type {
  CaptionPresetChoice,
  FramingPresetChoice,
  MotionPresetChoice,
  PresetSelectionSummary,
} from '../presets/preset-selector'
import { findTier2LimitViolation, MAX_TIER2_SCENES } from '../scene-sandbox'
import { whisperCacheKey, WHISPER_CACHE_VERSION } from '../whisper/whisper'
import type { WhisperWord } from '../whisper/word-timing'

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

export type ReviewVideoFrameInfo = {
  file: string
  role: Role
  width: number | null
  height: number | null
  duration: number | null
  proxyUrl: string
  spriteUrl: string
  sprite: SpriteMetadata
}

export type ReviewImageFrameInfo = {
  file: string
  role: Role
  width: number | null
  height: number | null
  url: string
}

export type ReviewAudioInfo = {
  file: string
  role: Role
  duration: number | null
  loudnessLufs: number | null
  transcriptWords: WhisperWord[]
  transcriptText: string
}

export type ReviewFrameSample = {
  id: string
  label: string
  sourceFile: string
  kind: 'video' | 'image'
  imageUrl: string
  timestampSec: number
  spriteRect?: { sx: number; sy: number; sw: number; sh: number }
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

export type ReviewInspection = {
  dir: string
  hasProjectJson: boolean
  projectLocked: {
    size: { w: number; h: number } | null
    aspect: ReviewAspect | null
    fps: (30 | 60) | null
  }
  size: { w: number; h: number }
  knobs: ReviewKnobs
  selectedVariant: PacingVariantId
  locked: boolean
  updatedAt: string | null
  frames: {
    videos: ReviewVideoFrameInfo[]
    images: ReviewImageFrameInfo[]
    audio: ReviewAudioInfo[]
    samples: ReviewFrameSample[]
  }
  variants: PacingVariant[]
  warnings: string[]
  blockers: MediaBlocker[]
  presetSelection: PresetSelectionSummary
  lockedSummary: LockedReviewSummary | null
}

export type ReviewSaveRequest = {
  selectedVariant: PacingVariantId
  knobs: ReviewKnobs
  locked: boolean
}

export type ReviewSavedRecord = {
  version: 1
  locked: boolean
  updatedAt: string
  selectedVariant: PacingVariantId
  knobs: ReviewKnobs
  size: { w: number; h: number }
  variant: PacingVariant
  variants: PacingVariant[]
  presetSelection?: PresetSelectionSummary
}

const ASPECT_SIZES: Record<ReviewAspect, { w: number; h: number }> = {
  '9:16': { w: 1080, h: 1920 },
  '16:9': { w: 1920, h: 1080 },
  '1:1': { w: 1080, h: 1080 },
}

const VARIANT_DEFS: ReadonlyArray<{ id: PacingVariantId; label: string; targetBeatSec: number }> = [
  { id: 'snappy', label: 'Fast Cut', targetBeatSec: 2.5 },
  { id: 'balanced', label: 'Balanced', targetBeatSec: 3.6 },
  { id: 'editorial', label: 'Measured', targetBeatSec: 5.0 },
]

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'])
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const SKIP_DIRS = new Set(['node_modules', 'output'])
const VO_WORDS = new Set(['vo', 'voiceover'])
const MUSIC_WORDS = new Set(['music', 'bg', 'bed'])
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67'])
const MIN_TOTAL_DURATION_SEC = 11.6
const MAX_TOTAL_DURATION_SEC = 120

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const projectUrl = (file: string): string =>
  '/project/' + file.split('/').map(encodeURIComponent).join('/')

const round1 = (n: number): number => Math.round(n * 10) / 10
const round3 = (n: number): number => Math.round(n * 1000) / 1000

function aspectFromSize(size: { w: number; h: number }): ReviewAspect {
  if (size.w === size.h) return '1:1'
  return size.w > size.h ? '16:9' : '9:16'
}

export function sizeForAspect(aspect: ReviewAspect): { w: number; h: number } {
  return { ...ASPECT_SIZES[aspect] }
}

function isRealPathUnder(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : root + sep
  const cmpCandidate = pathCompareKey(candidate)
  return cmpCandidate === pathCompareKey(root) || cmpCandidate.startsWith(pathCompareKey(prefix))
}

async function assertPathInsideRoot(root: string, target: string, label: string): Promise<void> {
  const realRoot = await realpath(root)
  if (!staysUnder(realRoot, target)) {
    throw new Error(`${label} must stay inside the Project folder`)
  }
  const lst = await lstat(target).catch(() => null)
  if (lst?.isSymbolicLink()) {
    const linkTarget = await readlink(target)
    const realParent = await realpath(dirname(target)).catch(() => resolve(dirname(target)))
    const resolvedTarget = resolve(realParent, linkTarget)
    if (!isRealPathUnder(realRoot, resolvedTarget)) {
      throw new Error(`${label} must stay inside the Project folder`)
    }
  }
}

async function assertDomeReviewPathSafe(dir: string): Promise<{ root: string; domeDir: string; reviewPath: string }> {
  const root = resolve(dir)
  const domeDir = join(root, '.dome')
  const reviewPath = join(domeDir, 'review.json')
  await assertPathInsideRoot(root, domeDir, '.dome directory')
  await assertPathInsideRoot(root, reviewPath, '.dome/review.json')
  return { root, domeDir, reviewPath }
}

function defaultStyle(videos: readonly ReviewVideoFrameInfo[], images: readonly ReviewImageFrameInfo[], audio: readonly ReviewAudioInfo[]): ReviewStyle {
  const hasVideo = videos.length > 0
  const hasVoiceover = audio.some((a) => a.role === 'voiceover')
  const visualCount = videos.length + images.length
  if (hasVideo && hasVoiceover && visualCount >= 2) return 'aroll-broll-captions'
  if (hasVideo) return 'screen-share-promo'
  return 'kinetic-typography'
}

function clampStep(value: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, value))
  return Math.round(clamped / step) * step
}

function normalizeDraftKnobs(
  raw: unknown,
  fallback: ReviewKnobs,
  locked: { aspect: ReviewAspect | null; fps: (30 | 60) | null },
): ReviewKnobs {
  const obj = isPlainObject(raw) ? raw : {}
  const style = REVIEW_STYLES.includes(obj.style as ReviewStyle) ? (obj.style as ReviewStyle) : fallback.style
  const aspect = locked.aspect ?? (REVIEW_ASPECTS.includes(obj.aspect as ReviewAspect) ? (obj.aspect as ReviewAspect) : fallback.aspect)
  const fps = locked.fps ?? (obj.fps === 60 || obj.fps === 30 ? obj.fps : fallback.fps)
  const safeZone =
    typeof obj.safeZone === 'boolean'
      ? obj.safeZone
      : aspect !== fallback.aspect && !('safeZone' in obj)
        ? aspect === '9:16'
        : fallback.safeZone
  const captionY =
    typeof obj.captionY === 'number' && Number.isFinite(obj.captionY)
      ? Math.round(Math.min(85, Math.max(20, obj.captionY)))
      : fallback.captionY
  const captionScale =
    typeof obj.captionScale === 'number' && Number.isFinite(obj.captionScale)
      ? clampStep(obj.captionScale, 80, 140, 5)
      : fallback.captionScale
  const crossfadeSec =
    typeof obj.crossfadeSec === 'number' && Number.isFinite(obj.crossfadeSec)
      ? round1(clampStep(obj.crossfadeSec, 0, 0.8, 0.1))
      : fallback.crossfadeSec
  const musicVolume =
    typeof obj.musicVolume === 'number' && Number.isFinite(obj.musicVolume)
      ? clampStep(obj.musicVolume, 0, 100, 5)
      : fallback.musicVolume
  const captionPreset = CAPTION_PRESET_CHOICES.includes(obj.captionPreset as CaptionPresetChoice)
    ? (obj.captionPreset as CaptionPresetChoice)
    : fallback.captionPreset ?? 'auto'
  const motionPreset = MOTION_PRESET_CHOICES.includes(obj.motionPreset as MotionPresetChoice)
    ? (obj.motionPreset as MotionPresetChoice)
    : fallback.motionPreset ?? 'auto'
  const framingPreset = FRAMING_PRESET_CHOICES.includes(obj.framingPreset as FramingPresetChoice)
    ? (obj.framingPreset as FramingPresetChoice)
    : fallback.framingPreset ?? 'auto'
  return {
    style,
    aspect,
    fps,
    safeZone,
    captionY,
    captionScale,
    crossfadeSec,
    musicVolume,
    captionPreset,
    motionPreset,
    framingPreset,
  }
}

function parseStrictKnobs(raw: unknown): ReviewKnobs {
  if (!isPlainObject(raw)) throw new Error('knobs must be an object')
  if (!REVIEW_STYLES.includes(raw.style as ReviewStyle)) {
    throw new Error(`knobs.style must be one of ${REVIEW_STYLES.join(', ')}`)
  }
  if (!REVIEW_ASPECTS.includes(raw.aspect as ReviewAspect)) {
    throw new Error(`knobs.aspect must be one of ${REVIEW_ASPECTS.join(', ')}`)
  }
  if (raw.fps !== 30 && raw.fps !== 60) {
    throw new Error('knobs.fps must be 30 or 60')
  }
  if (typeof raw.safeZone !== 'boolean') {
    throw new Error('knobs.safeZone must be a boolean')
  }
  if (typeof raw.captionY !== 'number' || !Number.isInteger(raw.captionY) || raw.captionY < 20 || raw.captionY > 85) {
    throw new Error('knobs.captionY must be an integer between 20 and 85')
  }
  if (
    typeof raw.captionScale !== 'number' ||
    !Number.isFinite(raw.captionScale) ||
    raw.captionScale < 80 ||
    raw.captionScale > 140 ||
    raw.captionScale % 5 !== 0
  ) {
    throw new Error('knobs.captionScale must be 80..140 in steps of 5')
  }
  if (
    typeof raw.crossfadeSec !== 'number' ||
    !Number.isFinite(raw.crossfadeSec) ||
    raw.crossfadeSec < 0 ||
    raw.crossfadeSec > 0.8 ||
    Math.abs(raw.crossfadeSec * 10 - Math.round(raw.crossfadeSec * 10)) > 1e-6
  ) {
    throw new Error('knobs.crossfadeSec must be 0..0.8 in steps of 0.1')
  }
  if (
    typeof raw.musicVolume !== 'number' ||
    !Number.isFinite(raw.musicVolume) ||
    raw.musicVolume < 0 ||
    raw.musicVolume > 100 ||
    raw.musicVolume % 5 !== 0
  ) {
    throw new Error('knobs.musicVolume must be 0..100 in steps of 5')
  }
  if (raw.captionPreset !== undefined && !CAPTION_PRESET_CHOICES.includes(raw.captionPreset as CaptionPresetChoice)) {
    throw new Error(`knobs.captionPreset must be one of ${CAPTION_PRESET_CHOICES.join(', ')}`)
  }
  if (raw.motionPreset !== undefined && !MOTION_PRESET_CHOICES.includes(raw.motionPreset as MotionPresetChoice)) {
    throw new Error(`knobs.motionPreset must be one of ${MOTION_PRESET_CHOICES.join(', ')}`)
  }
  if (raw.framingPreset !== undefined && !FRAMING_PRESET_CHOICES.includes(raw.framingPreset as FramingPresetChoice)) {
    throw new Error(`knobs.framingPreset must be one of ${FRAMING_PRESET_CHOICES.join(', ')}`)
  }
  return {
    style: raw.style as ReviewStyle,
    aspect: raw.aspect as ReviewAspect,
    fps: raw.fps,
    safeZone: raw.safeZone,
    captionY: raw.captionY,
    captionScale: raw.captionScale,
    crossfadeSec: round1(raw.crossfadeSec),
    musicVolume: raw.musicVolume,
    captionPreset: (raw.captionPreset as CaptionPresetChoice | undefined) ?? 'auto',
    motionPreset: (raw.motionPreset as MotionPresetChoice | undefined) ?? 'auto',
    framingPreset: (raw.framingPreset as FramingPresetChoice | undefined) ?? 'auto',
  }
}

export function parseReviewSaveRequest(raw: unknown): ReviewSaveRequest {
  if (!isPlainObject(raw)) throw new Error('Review save payload must be an object')
  if (!PACING_VARIANTS.includes(raw.selectedVariant as PacingVariantId)) {
    throw new Error(`selectedVariant must be one of ${PACING_VARIANTS.join(', ')}`)
  }
  if (typeof raw.locked !== 'boolean') {
    throw new Error('locked must be a boolean')
  }
  return {
    selectedVariant: raw.selectedVariant as PacingVariantId,
    knobs: parseStrictKnobs(raw.knobs),
    locked: raw.locked,
  }
}

type ReadProjectState = {
  hasProjectJson: boolean
  project: Project | null
  warning: string | null
}

async function readProjectIfPresent(dir: string): Promise<ReadProjectState> {
  const root = await realpath(dir)
  const projPath = join(root, 'project.json')
  await assertPathInsideRoot(root, projPath, 'project.json')
  let raw: string
  try {
    raw = await readFile(projPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { hasProjectJson: false, project: null, warning: null }
    }
    return { hasProjectJson: true, project: null, warning: `project.json could not be read: ${(e as Error).message}` }
  }
  try {
    return { hasProjectJson: true, project: parseProject(JSON.parse(raw)), warning: null }
  } catch (e) {
    return { hasProjectJson: true, project: null, warning: (e as Error).message }
  }
}

async function readSavedReviewRecord(dir: string): Promise<{ record: ReviewSavedRecord | null; warning: string | null }> {
  const { reviewPath } = await assertDomeReviewPathSafe(dir)
  let raw: string
  try {
    raw = await readFile(reviewPath, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { record: null, warning: null }
    return { record: null, warning: `.dome/review.json could not be read: ${(e as Error).message}` }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed) || parsed.version !== 1) {
      return { record: null, warning: '.dome/review.json has an unsupported format and was reset to defaults' }
    }
    if (!PACING_VARIANTS.includes(parsed.selectedVariant as PacingVariantId) || typeof parsed.locked !== 'boolean') {
      return { record: null, warning: '.dome/review.json is incomplete and was reset to defaults' }
    }
    const knobs = parseStrictKnobs(parsed.knobs)
    return {
      record: {
        ...(parsed as ReviewSavedRecord),
        knobs,
      },
      warning: null,
    }
  } catch (e) {
    return { record: null, warning: `.dome/review.json is invalid (${(e as Error).message})` }
  }
}

type Kind = 'video' | 'audio' | 'image'

const kindOf = (file: string): Kind | null => {
  const ext = extname(file).toLowerCase()
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (IMAGE_EXT.has(ext)) return 'image'
  return null
}

function roleOf(file: string, kind: Kind): Role {
  if (kind === 'audio') {
    const words = basename(file, extname(file)).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    if (words.some((w) => VO_WORDS.has(w))) return 'voiceover'
    if (words.some((w) => MUSIC_WORDS.has(w))) return 'music'
    return 'unwired'
  }
  return 'footage'
}

function runCmd(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(cmd, args, { windowsHide: true, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return rejectPromise(Object.assign(err, { stdout, stderr }))
      resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

async function walkValidMediaFiles(root: string, warnings: string[]): Promise<string[]> {
  const found: string[] = []
  const seen = new Set<string>([pathCompareKey(root)])
  const visit = async (dir: string, prefix: string) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      if (!prefix) warnings.push(`Could not read Project folder: ${(e as Error).message}`)
      return
    }
    for (const d of entries) {
      const rel = prefix ? `${prefix}/${d.name}` : d.name
      if (d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue
      const full = join(dir, d.name)
      if (d.isSymbolicLink()) {
        const st = await stat(full).catch(() => null)
        const real = await realpath(full).catch(() => null)
        if (!st || !real || !isRealPathUnder(root, real)) {
          if (kindOf(rel) || st?.isDirectory()) warnings.push(`Skipped ${rel}: symlink escapes the Project folder`)
          continue
        }
        if (st.isDirectory()) await visitDir(full, rel)
        else if (st.isFile() && kindOf(rel)) found.push(rel)
      } else if (d.isDirectory()) {
        await visitDir(full, rel)
      } else if (d.isFile() && kindOf(rel)) {
        found.push(rel)
      }
    }
  }
  const visitDir = async (full: string, rel: string) => {
    const real = await realpath(full).catch(() => null)
    if (!real || !isRealPathUnder(root, real)) {
      warnings.push(`Skipped ${rel}: folder symlink escapes the Project folder`)
      return
    }
    const realKey = pathCompareKey(real)
    if (seen.has(realKey)) return
    seen.add(realKey)
    await visit(full, rel)
  }
  await visit(root, '')
  return found.sort()
}

type ProbeStream = {
  codec_type?: string
  codec_name?: string
  duration?: string
  width?: number
  height?: number
  pix_fmt?: string
  r_frame_rate?: string
  avg_frame_rate?: string
  color_space?: string
  color_transfer?: string
  color_primaries?: string
  sample_rate?: string
  channels?: number
  side_data_list?: { side_data_type?: string }[]
}

async function probeSingleMedia(root: string, file: string): Promise<VideoMedia | AudioMedia | ImageMedia> {
  const kind = kindOf(file)!
  const full = fileUnder(root, '/' + file.split('/').map(encodeURIComponent).join('/'))
  if (!full) throw new Error(`${file} must stay inside the Project folder`)
  const { stdout } = await runCmd('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-print_format', 'json', full])
  const parsed = JSON.parse(stdout) as { streams?: ProbeStream[]; format?: { duration?: string } }
  const streams = parsed.streams ?? []
  const role = roleOf(file, kind)
  if (kind === 'image') {
    const still = streams.find((s) => s.codec_type === 'video')
    if (!still) throw new Error(`ffprobe found no picture stream in ${file}`)
    return {
      file,
      kind: 'image',
      role,
      referencedBy: [],
      duration: null,
      width: typeof still.width === 'number' ? still.width : null,
      height: typeof still.height === 'number' ? still.height : null,
      codec: still.codec_name ?? null,
    }
  }
  const stream = streams.find((s) => s.codec_type === kind)
  if (!stream) throw new Error(`ffprobe found no ${kind} stream in ${file}`)
  const rawDur = Number(parsed.format?.duration ?? stream.duration)
  const duration = Number.isFinite(rawDur) ? round3(rawDur) : null
  if (kind === 'audio') {
    return {
      file,
      kind: 'audio',
      role,
      referencedBy: [],
      duration,
      sampleRate: stream.sample_rate ? Number(stream.sample_rate) || null : null,
      channels: typeof stream.channels === 'number' ? stream.channels : null,
      codec: stream.codec_name ?? null,
      loudnessLufs: null,
      loudnessRange: null,
    }
  }
  const { fps, frameRateMode } = resolveProbedFrameRate(stream.r_frame_rate, stream.avg_frame_rate)
  const side = stream.side_data_list ?? []
  return {
    file,
    kind: 'video',
    role,
    referencedBy: [],
    duration,
    width: typeof stream.width === 'number' ? stream.width : null,
    height: typeof stream.height === 'number' ? stream.height : null,
    fps,
    frameRateMode,
    codec: stream.codec_name ?? null,
    pixFmt: stream.pix_fmt ?? null,
    color: {
      space: stream.color_space ?? null,
      transfer: stream.color_transfer ?? null,
      primaries: stream.color_primaries ?? null,
    },
    dv: stream.codec_name === 'dvh1' || side.some((sd) => /dovi/i.test(String(sd.side_data_type ?? ''))),
    hdr: HDR_TRANSFERS.has(String(stream.color_transfer)) || stream.color_primaries === 'bt2020',
  }
}

async function readSpriteForVideo(
  root: string,
  file: string,
  warnings: string[],
): Promise<{ key: string; sprite: SpriteMetadata } | null> {
  const srcPath = fileUnder(root, '/' + file.split('/').map(encodeURIComponent).join('/'))
  if (!srcPath) return null
  const st = await stat(srcPath).catch(() => null)
  if (!st?.isFile()) return null
  const key = proxyCacheKey(file, st.size, st.mtimeMs)
  const proxyPath = join(root, '.dome-cache', 'proxies', `${key}.mp4`)
  const spriteImg = join(root, '.dome-cache', 'sprites', `${key}.jpg`)
  const spriteMeta = join(root, '.dome-cache', 'sprites', `${key}.json`)
  try {
    await assertPathInsideRoot(root, proxyPath, `.dome-cache/proxies/${key}.mp4`)
    await assertPathInsideRoot(root, spriteImg, `.dome-cache/sprites/${key}.jpg`)
    await assertPathInsideRoot(root, spriteMeta, `.dome-cache/sprites/${key}.json`)
    const [pSt, iSt, rawMeta] = await Promise.all([
      stat(proxyPath).catch(() => null),
      stat(spriteImg).catch(() => null),
      readFile(spriteMeta, 'utf8').catch(() => null),
    ])
    if (!pSt?.isFile() || pSt.size <= 0 || !iSt?.isFile() || iSt.size <= 0 || !rawMeta) return null
    const sprite = JSON.parse(rawMeta) as SpriteMetadata
    if (sprite.key !== key || sprite.file !== file) return null
    return { key, sprite }
  } catch (e) {
    warnings.push(`Preview sprite rejected for ${file}: ${(e as Error).message}`)
    return null
  }
}

async function readCachedWhisperForAudio(
  root: string,
  file: string,
  warnings: string[],
): Promise<{ transcriptWords: WhisperWord[]; transcriptText: string }> {
  const srcPath = fileUnder(root, '/' + file.split('/').map(encodeURIComponent).join('/'))
  if (!srcPath) return { transcriptWords: [], transcriptText: '' }
  try {
    const bytes = await readFile(srcPath)
    const key = whisperCacheKey(bytes)
    const cachePath = join(root, '.dome-cache', 'whisper', `${key}.json`)
    await assertPathInsideRoot(root, cachePath, `.dome-cache/whisper/${key}.json`)
    const raw = await readFile(cachePath, 'utf8').catch((e) => {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    })
    if (!raw) return { transcriptWords: [], transcriptText: '' }
    const parsed = JSON.parse(raw) as {
      version?: unknown
      words?: unknown
      segments?: unknown
    }
    if (parsed.version !== WHISPER_CACHE_VERSION) return { transcriptWords: [], transcriptText: '' }
    const words = Array.isArray(parsed.words)
      ? parsed.words.filter(
          (w): w is WhisperWord =>
            isPlainObject(w) &&
            typeof w.word === 'string' &&
            typeof w.start === 'number' &&
            Number.isFinite(w.start) &&
            typeof w.end === 'number' &&
            Number.isFinite(w.end),
        )
      : []
    const segText = Array.isArray(parsed.segments)
      ? parsed.segments
          .map((s) => (isPlainObject(s) && typeof s.text === 'string' ? s.text.trim() : ''))
          .filter(Boolean)
          .join(' ')
      : ''
    const transcriptText = (words.length ? words.map((w) => w.word).join(' ') : segText).replace(/\s+/g, ' ').trim()
    return { transcriptWords: words, transcriptText }
  } catch (e) {
    warnings.push(`Could not read Whisper transcript for ${file}: ${(e as Error).message}`)
    return { transcriptWords: [], transcriptText: '' }
  }
}

async function readScriptFallbackLines(root: string, audio: readonly ReviewAudioInfo[]): Promise<string[]> {
  const names = ['script.txt', 'script.md']
  for (const a of audio) {
    if (a.role === 'voiceover') {
      const stem = basename(a.file, extname(a.file))
      if (stem) names.push(`${stem}.txt`)
    }
  }
  for (const candidate of names) {
    const full = fileUnder(root, '/' + candidate.split('/').map(encodeURIComponent).join('/'))
    if (!full) continue
    try {
      const st = await stat(full)
      if (!st.isFile()) continue
      const text = await readFile(full, 'utf8')
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      if (lines.length) return lines
    } catch {
      // ignore missing/unreadable optional script
    }
  }
  return []
}

async function collectFrames(
  dir: string,
  project: Project | null,
  size: { w: number; h: number },
  fps: 30 | 60,
  opts: { dataDir?: string } | undefined,
  warnings: string[],
): Promise<{ frames: ReviewInspection['frames']; ingestManifest: AssetsManifest | null; ingestError: unknown }> {
  const root = await realpath(dir)
  let manifest: AssetsManifest | null = null
  let ingestManifest: AssetsManifest | null = null
  let ingestError: unknown

  if (project) {
    try {
      manifest = await ingestProject(dir, { whisper: opts?.dataDir ? { dataDir: opts.dataDir } : false })
      ingestManifest = manifest
    } catch (e) {
      ingestError = e
      warnings.push((e as Error).message)
    }
  }

  if (!manifest) {
    const files = await walkValidMediaFiles(root, warnings)
    const entries: Array<VideoMedia | AudioMedia | ImageMedia> = []
    for (const file of files) {
      try {
        const entry = await probeSingleMedia(root, file)
        if (entry.kind === 'video') {
          const synthetic: AssetsManifest = {
            version: 1,
            project: { size, fps },
            media: [entry],
            missing: [],
            tools: { ffmpeg: '', ffprobe: '' },
          }
          await prepareProjectMedia(dir, synthetic)
        }
        entries.push(entry)
      } catch (e) {
        warnings.push((e as Error).message)
      }
    }
    manifest = {
      version: 1,
      project: { size, fps },
      media: entries,
      missing: [],
      tools: { ffmpeg: '', ffprobe: '' },
    }
  }

  const videos: ReviewVideoFrameInfo[] = []
  const images: ReviewImageFrameInfo[] = []
  const audio: ReviewAudioInfo[] = []

  for (const entry of manifest.media) {
    if (entry.kind === 'video') {
      const spriteInfo = await readSpriteForVideo(root, entry.file, warnings)
      if (!spriteInfo) {
        if (!warnings.some((w) => w.includes(entry.file))) {
          warnings.push(`Preview sprite unavailable for ${entry.file}`)
        }
        continue
      }
      videos.push({
        file: entry.file,
        role: entry.role,
        width: entry.width,
        height: entry.height,
        duration: entry.duration,
        proxyUrl: projectUrl(`.dome-cache/proxies/${spriteInfo.key}.mp4`),
        spriteUrl: projectUrl(`.dome-cache/sprites/${spriteInfo.key}.jpg`),
        sprite: spriteInfo.sprite,
      })
    } else if (entry.kind === 'image') {
      images.push({
        file: entry.file,
        role: entry.role,
        width: entry.width,
        height: entry.height,
        url: projectUrl(entry.file),
      })
    } else if (entry.kind === 'audio') {
      const { transcriptWords, transcriptText } = await readCachedWhisperForAudio(root, entry.file, warnings)
      audio.push({
        file: entry.file,
        role: entry.role,
        duration: entry.duration,
        loudnessLufs: entry.loudnessLufs,
        transcriptWords,
        transcriptText,
      })
    }
  }

  const samples: ReviewFrameSample[] = []
  for (const v of videos) {
    const { sprite } = v
    sprite.timestamps.forEach((ts, idx) => {
      const col = idx % sprite.cols
      const row = Math.floor(idx / sprite.cols)
      samples.push({
        id: `${v.file}#${idx}`,
        label: `${v.file} @ ${ts.toFixed(1)}s`,
        sourceFile: v.file,
        kind: 'video',
        imageUrl: v.spriteUrl,
        timestampSec: ts,
        spriteRect: {
          sx: col * sprite.thumbW,
          sy: row * sprite.thumbH,
          sw: sprite.thumbW,
          sh: sprite.thumbH,
        },
      })
    })
  }
  for (const img of images) {
    samples.push({
      id: `${img.file}#0`,
      label: img.file,
      sourceFile: img.file,
      kind: 'image',
      imageUrl: img.url,
      timestampSec: 0,
    })
  }

  return {
    frames: { videos, images, audio, samples },
    ingestManifest,
    ingestError,
  }
}

function computeTargetTotalSec(frames: ReviewInspection['frames']): number {
  const wordEnd = frames.audio.reduce((max, a) => {
    const last = a.transcriptWords.at(-1)?.end ?? 0
    return Math.max(max, last)
  }, 0)
  const voDuration = frames.audio
    .filter((a) => a.role === 'voiceover')
    .reduce((max, a) => Math.max(max, a.duration ?? 0), 0)
  const videoDuration = frames.videos.reduce((max, v) => Math.max(max, v.duration ?? 0), 0)
  const anyAudio = frames.audio.reduce((max, a) => Math.max(max, a.duration ?? 0), 0)
  const raw = Math.max(wordEnd, voDuration, videoDuration, anyAudio, 0)
  const clamped = Math.min(MAX_TOTAL_DURATION_SEC, Math.max(MIN_TOTAL_DURATION_SEC, raw))
  return round1(clamped)
}

function distributeBeatTenths(totalTenths: number, n: number): number[] {
  const base = Math.floor(totalTenths / n)
  const rem = totalTenths % n
  const arr = Array.from({ length: n }, () => base)
  // Prefer middle beats first so beats with both in and out crossfades have extra solo margin.
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const aMid = a > 0 && a < n - 1 ? 0 : 1
    const bMid = b > 0 && b < n - 1 ? 0 : 1
    return aMid !== bMid ? aMid - bMid : a - b
  })
  for (let r = 0; r < rem; r++) arr[order[r]] += 1
  return arr
}

function chooseVariantCounts(totalSec: number, requestedCrossfade: number): Record<PacingVariantId, number> {
  const minN = Math.ceil(totalSec / 6.0)
  const maxN = Math.max(minN, Math.floor(totalSec / 2.0))
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

  const editorial = clamp(Math.round(totalSec / 5.0), minN, Math.max(minN, maxN - 2))
  const balanced = clamp(Math.round(totalSec / 3.6), Math.min(maxN, editorial + 1), Math.max(minN, maxN - 1))

  // Prefer the snappy beat count nearest 2.5s that still respects requested crossfade when possible.
  const maxSafeSnappy = Math.floor((totalSec + 2 * requestedCrossfade) / (2.0 + 2 * requestedCrossfade))
  const snappyTarget = Math.round(totalSec / 2.5)
  const snappy = clamp(
    Math.min(snappyTarget, Math.max(balanced + 1, maxSafeSnappy)),
    Math.min(maxN, balanced + 1),
    maxN,
  )
  return { snappy, balanced, editorial }
}

function beatCaptionForRange(
  startSec: number,
  endSec: number,
  isLast: boolean,
  words: readonly WhisperWord[],
  scriptLines: readonly string[],
  beatIndex: number,
  totalBeats: number,
  assetFile: string | null,
): string {
  if (words.length > 0) {
    const slice = words.filter((w) => {
      const mid = (w.start + w.end) / 2
      return isLast ? mid >= startSec && mid <= endSec + 0.05 : mid >= startSec && mid < endSec
    })
    const text = slice.map((w) => w.word).join(' ').replace(/\s+/g, ' ').trim()
    if (text) return text
  }
  if (scriptLines.length > 0) {
    const lineIdx = Math.min(scriptLines.length - 1, Math.floor((beatIndex * scriptLines.length) / totalBeats))
    return scriptLines[lineIdx]
  }
  const roleLabel = beatIndex === 0 ? 'Hook' : beatIndex === totalBeats - 1 ? 'Call to action' : `Beat ${beatIndex + 1}`
  return assetFile ? `${roleLabel}: ${assetFile}` : `${roleLabel}`
}

function buildVariants(
  frames: ReviewInspection['frames'],
  knobs: ReviewKnobs,
  scriptLines: readonly string[],
): PacingVariant[] {
  const totalSec = computeTargetTotalSec(frames)
  const totalTenths = Math.round(totalSec * 10)
  const counts = chooseVariantCounts(totalSec, knobs.crossfadeSec)
  const reqCTenths = Math.round(knobs.crossfadeSec * 10)
  const allWords = frames.audio.flatMap((a) => (a.role === 'voiceover' ? a.transcriptWords : []))
  const videoSamplePool = frames.samples.filter((s) => s.kind === 'video')
  const imageSamplePool = frames.samples.filter((s) => s.kind === 'image')
  const allSamples = frames.samples
  const minSceneFrames = frameCount(2, knobs.fps)
  const maxSceneFrames = frameCount(6, knobs.fps)

  return VARIANT_DEFS.map((def) => {
    const n = counts[def.id]
    const beatTenths = distributeBeatTenths(totalTenths, n)

    let effectiveCTenths = n > 1 ? reqCTenths : 0
    if (n > 1 && effectiveCTenths > 0) {
      for (let i = 0; i < n; i++) {
        const overlaps = (i > 0 ? 1 : 0) + (i < n - 1 ? 1 : 0)
        const maxForBeat = Math.floor((beatTenths[i] - 20) / overlaps)
        effectiveCTenths = Math.min(effectiveCTenths, Math.max(0, maxForBeat))
      }
    }
    const crossfadeSec = effectiveCTenths / 10
    const transitions = n > 1 ? Array.from({ length: n - 1 }, () => crossfadeSec) : []

    // Assign at most 2 Tier 2 beats (A5), preferring video-backed beats when videos exist.
    let tier2Used = 0
    const canUseTier2 = knobs.style !== 'kinetic-typography' || videoSamplePool.length > 0
    let cursorTenths = 0
    const beats: ReviewBeat[] = beatTenths.map((durTenths, i) => {
      const durationSec = durTenths / 10
      const startSec = cursorTenths / 10
      cursorTenths += durTenths
      const endSec = cursorTenths / 10

      const overlapInSec = i > 0 ? transitions[i - 1] : 0
      const overlapOutSec = i < n - 1 ? transitions[i] : 0
      const soloTenths = durTenths - Math.round(overlapInSec * 10) - Math.round(overlapOutSec * 10)
      const soloDurationSec = soloTenths / 10
      const framesCount = frameCount(durationSec, knobs.fps)
      const soloFrames = frameCount(soloDurationSec, knobs.fps)

      if (framesCount < minSceneFrames || framesCount > maxSceneFrames) {
        throw new Error(`Beat ${i + 1} (${durationSec}s) outside 2..6 s band`)
      }
      if (soloFrames < minSceneFrames) {
        throw new Error(`Beat ${i + 1} solo time (${soloDurationSec}s) below 2.0 s floor`)
      }

      let sample: ReviewFrameSample | null = null
      if (allSamples.length > 0) {
        if (knobs.style === 'aroll-broll-captions' && videoSamplePool.length > 0 && imageSamplePool.length > 0) {
          if (i % 2 === 1) {
            sample = imageSamplePool[Math.floor(i / 2) % imageSamplePool.length]
          } else {
            const vIdx = Math.min(
              videoSamplePool.length - 1,
              Math.floor((i * videoSamplePool.length) / Math.max(1, n)),
            )
            sample = videoSamplePool[vIdx]
          }
        } else {
          const sIdx = Math.min(
            allSamples.length - 1,
            Math.floor((i * allSamples.length) / Math.max(1, n)),
          )
          sample = allSamples[sIdx]
        }
      }

      const wantsTier2 =
        canUseTier2 &&
        tier2Used < MAX_TIER2_SCENES &&
        (sample?.kind === 'video' || (frames.videos.length > 0 && i === 0))
      const tier: 'tier1' | 'tier2' = wantsTier2 ? ((tier2Used++), 'tier2') : 'tier1'
      const file = `scene-${i + 1}.${tier === 'tier2' ? 'js' : 'json'}`
      const role = i === 0 ? 'hook' : i === n - 1 ? 'cta' : 'body'
      const captionExcerpt = beatCaptionForRange(
        startSec,
        endSec,
        i === n - 1,
        allWords,
        scriptLines,
        i,
        n,
        sample?.sourceFile ?? null,
      )

      return {
        id: `scene-${i + 1}`,
        index: i,
        file,
        tier,
        role,
        durationSec,
        frames: framesCount,
        overlapInSec,
        overlapOutSec,
        soloDurationSec,
        soloFrames,
        startSec,
        endSec,
        assetFile: sample?.sourceFile ?? null,
        sampleId: sample?.id ?? null,
        timestampSec: sample?.timestampSec ?? 0,
        captionExcerpt,
      }
    })

    const tier2Violation = findTier2LimitViolation(beats.map((b) => b.file))
    if (tier2Violation) throw new Error(tier2Violation.message)

    return {
      id: def.id,
      label: def.label,
      targetBeatSec: def.targetBeatSec,
      totalDurationSec: totalTenths / 10,
      crossfadeSec,
      transitions,
      beats,
    }
  })
}

function computeCadenceFromWords(words: ReadonlyArray<{ start?: number; end?: number }>): { wordsPerSec: number; pauseDensity: number } | null {
  const valid = words.filter(
    (w): w is { start: number; end: number } =>
      typeof w.start === 'number' &&
      typeof w.end === 'number' &&
      Number.isFinite(w.start) &&
      Number.isFinite(w.end) &&
      w.end > w.start,
  )
  if (!valid.length) return null
  const firstStart = valid[0].start
  const lastEnd = valid[valid.length - 1].end
  const span = Math.max(0.2, lastEnd - firstStart)
  let pauseSec = 0
  for (let i = 1; i < valid.length; i++) {
    const gap = valid[i].start - valid[i - 1].end
    if (gap > 0.25) pauseSec += gap
  }
  return {
    wordsPerSec: valid.length / span,
    pauseDensity: Math.min(1, pauseSec / span),
  }
}

export async function readProjectPresetSignals(
  dir: string,
  extra?: {
    aspect?: ReviewAspect | { w: number; h: number }
    styleId?: string
    audioInfos?: ReviewAudioInfo[]
    videos?: ReviewVideoFrameInfo[]
    images?: ReviewImageFrameInfo[]
  },
): Promise<PresetSignalsInput> {
  const root = resolve(dir)
  let briefText = ''
  for (const name of ['/script.txt', '/brief.txt']) {
    const path = fileUnder(root, name)
    if (!path) continue
    try {
      const txt = await readFile(path, 'utf8')
      if (txt.trim()) {
        briefText = txt
        break
      }
    } catch {}
  }

  let brand: BrandPaletteInput | null = null
  const brandPath = fileUnder(root, '/brand.json')
  if (brandPath) {
    try {
      const parsed: unknown = JSON.parse(await readFile(brandPath, 'utf8'))
      if (isPlainObject(parsed)) brand = parsed as BrandPaletteInput
    } catch {}
  }

  const assets: PresetAssetSignal[] = []
  if (extra?.videos) {
    for (const v of extra.videos) assets.push({ file: v.file, kind: 'video', role: v.role })
  }
  if (extra?.images) {
    for (const im of extra.images) assets.push({ file: im.file, kind: 'image', role: im.role })
  }
  if (extra?.audioInfos) {
    for (const au of extra.audioInfos) assets.push({ file: au.file, kind: 'audio', role: au.role })
  }
  if (assets.length === 0) {
    const assetsPath = fileUnder(root, '/assets.json')
    if (assetsPath) {
      try {
        const parsed: unknown = JSON.parse(await readFile(assetsPath, 'utf8'))
        const list = isPlainObject(parsed) ? (Array.isArray(parsed.media) ? parsed.media : parsed.entries) : null
        if (Array.isArray(list)) {
          for (const item of list) {
            if (isPlainObject(item)) {
              assets.push({
                file: typeof item.file === 'string' ? item.file : undefined,
                path: typeof item.path === 'string' ? item.path : undefined,
                kind: typeof item.kind === 'string' ? item.kind : undefined,
                role: typeof item.role === 'string' ? item.role : undefined,
              })
            }
          }
        }
      } catch {}
    }
  }
  if (assets.length === 0) {
    try {
      const entries = await readdir(root)
      for (const name of entries) {
        const kind = kindOf(name)
        if (kind) assets.push({ file: name, kind })
      }
    } catch {}
  }

  let cadence: { wordsPerSec: number; pauseDensity: number } | null = null
  const wordsFromAudio = extra?.audioInfos?.flatMap((a) => a.transcriptWords) ?? []
  if (wordsFromAudio.length > 0) {
    cadence = computeCadenceFromWords(wordsFromAudio)
  } else {
    const whisperDir = fileUnder(root, '/.dome-cache/whisper')
    if (whisperDir) {
      try {
        const files = (await readdir(whisperDir)).filter((f) => f.endsWith('.json')).sort()
        for (const f of files) {
          const p = fileUnder(whisperDir, '/' + f)
          if (!p) continue
          try {
            const parsed: unknown = JSON.parse(await readFile(p, 'utf8'))
            if (isPlainObject(parsed) && Array.isArray(parsed.words)) {
              cadence = computeCadenceFromWords(parsed.words as Array<{ start?: number; end?: number }>)
              if (cadence) break
            }
          } catch {}
        }
      } catch {}
    }
  }

  return {
    briefText,
    assets,
    brand,
    aspect: extra?.aspect,
    cadence,
    styleId: extra?.styleId,
  }
}

function toLockedSummary(record: {
  selectedVariant: PacingVariantId
  knobs: ReviewKnobs
  size: { w: number; h: number }
  variant: PacingVariant
  presetSelection?: PresetSelectionSummary
}): LockedReviewSummary {
  const presetSelection =
    record.presetSelection ??
    resolvePresetSelection(selectPresetProfile({ aspect: record.knobs.aspect, styleId: record.knobs.style }), record.knobs, true)
  return {
    selectedVariant: record.selectedVariant,
    variantLabel: record.variant.label,
    knobs: record.knobs,
    size: record.size,
    totalDurationSec: record.variant.totalDurationSec,
    transitions: record.variant.transitions,
    beats: record.variant.beats,
    presetSelection,
  }
}

export async function inspectReviewGate(
  dir: string,
  opts?: { dataDir?: string; draftKnobs?: Partial<ReviewKnobs>; selectedVariant?: PacingVariantId },
): Promise<ReviewInspection> {
  const warnings: string[] = []
  const projState = await readProjectIfPresent(dir)
  if (projState.warning) warnings.push(projState.warning)

  const savedState = await readSavedReviewRecord(dir)
  if (savedState.warning) warnings.push(savedState.warning)

  const projectLocked = projState.project
    ? {
        size: { ...projState.project.size },
        aspect: aspectFromSize(projState.project.size),
        fps: projState.project.fps,
      }
    : { size: null, aspect: null, fps: null }

  const probeAspect = projectLocked.aspect ?? savedState.record?.knobs.aspect ?? '9:16'
  const probeSize = projectLocked.size ?? sizeForAspect(probeAspect)
  const probeFps = projectLocked.fps ?? savedState.record?.knobs.fps ?? 30

  const { frames, ingestManifest, ingestError } = await collectFrames(
    dir,
    projState.project,
    probeSize,
    probeFps,
    opts,
    warnings,
  )
  const health = await inspectFolderHealth(dir, {
    whisperDataDir: opts?.dataDir,
    precomputed: projState.project ? { manifest: ingestManifest, ingestError } : undefined,
  })
  const scriptLines = await readScriptFallbackLines(await realpath(dir), frames.audio)

  const baseAspect = projectLocked.aspect ?? savedState.record?.knobs.aspect ?? '9:16'
  const defaultKnobs: ReviewKnobs = savedState.record?.knobs ?? {
    style: defaultStyle(frames.videos, frames.images, frames.audio),
    aspect: baseAspect,
    fps: projectLocked.fps ?? 30,
    safeZone: baseAspect === '9:16',
    captionY: 72,
    captionScale: 100,
    crossfadeSec: 0.4,
    musicVolume: 25,
    captionPreset: 'auto',
    motionPreset: 'auto',
    framingPreset: 'auto',
  }

  const knobs = normalizeDraftKnobs(opts?.draftKnobs, defaultKnobs, {
    aspect: projectLocked.aspect,
    fps: projectLocked.fps,
  })
  const size = projectLocked.size ?? sizeForAspect(knobs.aspect)
  const selectedVariant: PacingVariantId =
    opts?.selectedVariant && PACING_VARIANTS.includes(opts.selectedVariant)
      ? opts.selectedVariant
      : savedState.record?.selectedVariant ?? 'balanced'

  const variants = buildVariants(frames, knobs, scriptLines)
  const activeVariant = variants.find((v) => v.id === selectedVariant) ?? variants[1]
  const locked = savedState.record?.locked === true

  const signals = await readProjectPresetSignals(dir, {
    aspect: knobs.aspect,
    styleId: knobs.style,
    audioInfos: frames.audio,
    videos: frames.videos,
    images: frames.images,
  })
  const autoProfile = selectPresetProfile(signals)
  const presetSelection = resolvePresetSelection(autoProfile, knobs, locked)

  return {
    dir: resolve(dir),
    hasProjectJson: projState.hasProjectJson,
    projectLocked,
    size,
    knobs,
    selectedVariant,
    locked,
    updatedAt: savedState.record?.updatedAt ?? null,
    frames,
    variants,
    warnings,
    blockers: health.blockers,
    presetSelection,
    lockedSummary: locked
      ? toLockedSummary({
          selectedVariant,
          knobs,
          size,
          variant: activeVariant,
          presetSelection,
        })
      : null,
  }
}

export async function saveReviewGate(dir: string, rawReq: unknown): Promise<ReviewSavedRecord> {
  const req = parseReviewSaveRequest(rawReq)
  const { domeDir, reviewPath } = await assertDomeReviewPathSafe(dir)
  const health = await inspectFolderHealth(dir)
  if (health.blockers.length > 0) {
    const first = health.blockers[0]
    throw new Error(`${first.summary} ${first.action}`)
  }
  const projState = await readProjectIfPresent(dir)

  if (projState.project) {
    const lockedAspect = aspectFromSize(projState.project.size)
    if (req.knobs.aspect !== lockedAspect || req.knobs.fps !== projState.project.fps) {
      throw new Error(
        `Cannot override project.json format (${lockedAspect} ${projState.project.size.w}x${projState.project.size.h} @ ${projState.project.fps} fps)`,
      )
    }
  }

  const size = projState.project ? { ...projState.project.size } : sizeForAspect(req.knobs.aspect)
  const warnings: string[] = []
  const { frames } = await collectFrames(dir, projState.project, size, req.knobs.fps, undefined, warnings)
  const scriptLines = await readScriptFallbackLines(await realpath(dir), frames.audio)
  const variants = buildVariants(frames, req.knobs, scriptLines)
  const variant = variants.find((v) => v.id === req.selectedVariant)
  if (!variant) throw new Error(`Unknown pacing variant: ${req.selectedVariant}`)

  const signals = await readProjectPresetSignals(dir, {
    aspect: req.knobs.aspect,
    styleId: req.knobs.style,
    audioInfos: frames.audio,
    videos: frames.videos,
    images: frames.images,
  })
  const autoProfile = selectPresetProfile(signals)
  const presetSelection = resolvePresetSelection(autoProfile, req.knobs, req.locked)

  await mkdir(domeDir, { recursive: true })
  await assertPathInsideRoot(resolve(dir), domeDir, '.dome directory')
  await assertPathInsideRoot(resolve(dir), reviewPath, '.dome/review.json')

  const record: ReviewSavedRecord = {
    version: 1,
    locked: req.locked,
    updatedAt: new Date().toISOString(),
    selectedVariant: req.selectedVariant,
    knobs: req.knobs,
    size,
    variant,
    variants,
    presetSelection,
  }
  await writeOwned(reviewPath, JSON.stringify(record, null, 2) + '\n')
  return record
}

export async function readLockedReviewSummary(dir: string): Promise<LockedReviewSummary | null> {
  const { record } = await readSavedReviewRecord(dir)
  if (!record || !record.locked || !record.variant) return null
  return toLockedSummary(record)
}

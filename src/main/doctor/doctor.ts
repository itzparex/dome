import { execFile } from 'node:child_process'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, resolve, sep } from 'node:path'
import { pathCompareKey, staysUnder } from '../file-under'
import { writeOwned } from '../owned-writes'
import type { Project } from '../../renderer/viewer/project'

// Issue #63: the doctor pass runs before proxies and renders. It inventories every media file in the Project
// folder, wires each one to what project.json and the Scenes actually reference, and writes assets.json.
// Fail-closed thesis: a file that cannot be probed stops the pass naming itself; nothing is silently skipped.

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'])
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']) // @gemini's cross-lane ruling: #63 grows kind 'image' so #64's image.src can resolve
const SKIP_DIRS = new Set(['node_modules', 'output']) // dot-directories are skipped by the name rule in walkMedia
const VO_WORDS = new Set(['vo', 'voiceover'])
const MUSIC_WORDS = new Set(['music', 'bg', 'bed'])
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67'])
export const MAX_REALISTIC_VIDEO_FPS = 240

export type Role = 'voiceover' | 'music' | 'footage' | 'unwired'
export type Color = { space: string | null; transfer: string | null; primaries: string | null }

export type AudioMedia = {
  file: string
  kind: 'audio'
  role: Role
  referencedBy: string[]
  duration: number | null
  sampleRate: number | null
  channels: number | null
  codec: string | null
  loudnessLufs: number | null
  loudnessRange: number | null
}

export type VideoMedia = {
  file: string
  kind: 'video'
  role: Role
  referencedBy: string[]
  duration: number | null
  width: number | null
  height: number | null
  fps: number | null
  frameRateMode: 'cfr' | 'vfr'
  codec: string | null
  pixFmt: string | null
  color: Color
  dv: boolean
  hdr: boolean
}

/** @whatsapp2's pin: duration null present-not-omitted, no video-only fields. There is no domeImage and no
 *  scene-JSON image scan in v0 — the doctor inventories stills; #64 resolves image.src and reports missing_asset. */
export type ImageMedia = {
  file: string
  kind: 'image'
  role: Role
  referencedBy: string[]
  duration: null
  width: number | null
  height: number | null
  codec: string | null
}

export type MediaEntry = AudioMedia | VideoMedia | ImageMedia
export type MissingEntry = { file: string; referencedBy: string[] }
export type AssetsManifest = {
  version: 1
  project: { name?: string; size: { w: number; h: number }; fps: number }
  media: MediaEntry[]
  missing: MissingEntry[]
  tools: { ffmpeg: string; ffprobe: string }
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
type ProbeFormat = { duration?: string }

/**
 * Inspects every media file in the Project folder and writes the manifest atomically to <rootDir>/assets.json.
 * Deterministic: stable key order, sorted paths, no timestamps. Throws naming the file when ffprobe cannot read
 * it, when a Scene named in project.json is missing, or when the folder itself is not there or not readable.
 */
export async function inspectProject(project: Project, rootDir: string): Promise<AssetsManifest> {
  let root: string
  try {
    root = await realpath(rootDir)
    await readdir(root) // present AND readable
  } catch {
    throw new Error(`Project folder ${rootDir} does not exist or is not readable`)
  }

  const [ffmpeg, ffprobe] = await Promise.all([toolVersion('ffmpeg'), toolVersion('ffprobe')])
  const { refs, referencedFiles } = await collectReferences(project, root)
  const files = await walkMedia(root, referencedFiles)
  const listed = new Set(files)

  const media: MediaEntry[] = []
  for (const file of files) media.push(await probeMedia(root, file, kindOf(file)!, refs.get(file) ?? []))

  const missing: MissingEntry[] = []
  for (const [file, referencedBy] of [...refs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (listed.has(file)) continue
    const refPath = join(root, file)
    if (!staysUnder(root, refPath)) {
      throw new Error(`Reference ${file} must stay inside the Project folder`)
    }
    const st = await stat(refPath).catch(() => null)
    // A reference that exists but is not inventory media (excluded folder, non-media extension) is neither
    // missing nor inspectable; it carries no entry. Only files that are not on disk land in missing.
    if (!st?.isFile()) missing.push({ file, referencedBy })
  }

  const manifest: AssetsManifest = {
    version: 1,
    project:
      project.name === undefined
        ? { size: { w: project.size.w, h: project.size.h }, fps: project.fps }
        : { name: project.name, size: { w: project.size.w, h: project.size.h }, fps: project.fps },
    media,
    missing,
    tools: { ffmpeg, ffprobe },
  }
  const text = JSON.stringify(manifest, null, 2) + '\n'
  // An owned write, not plain fs: writeAtomic keeps it crash-safe, and owned-writes remembers the bytes so the Project
  // watcher tells this save from anyone else's (ownWrite). Keyed on resolve(rootDir), the same normalization the
  // watcher applies to the folder, so a symlinked Project path still matches. The manifest is the app's internal one:
  // listFiles hides it and the watcher callback skips it, so it never reloads the page or shows in the Files panel.
  await writeOwned(resolve(rootDir, 'assets.json'), text)
  return manifest
}

/**
 * What project.json and the Scenes reference: audio[i] entries and every domeVideo('name') call (recorded
 * in `refs` for assets.json), plus explicit `project.footage` and Tier 1 `.json` Scene `props.src` entries
 * validated for containment and tracked in `referencedFiles` so escaping non-media symlinks are always rejected.
 */
async function collectReferences(
  project: Project,
  root: string,
): Promise<{ refs: Map<string, string[]>; referencedFiles: Set<string> }> {
  const refs = new Map<string, Set<string>>()
  const referencedFiles = new Set<string>()
  const add = (file: string, by: string) => {
    const name = inside(file)
    referencedFiles.add(name)
    let set = refs.get(name)
    if (!set) refs.set(name, (set = new Set()))
    set.add(by)
  }
  const checkContainedRef = (file: string) => {
    const name = inside(file)
    if (!staysUnder(root, join(root, name))) {
      throw new Error(`Reference ${name} must stay inside the Project folder`)
    }
    referencedFiles.add(name)
  }

  project.audio.forEach((a, i) => add(a.file, `project.json:audio[${i}]`))
  const footage = (project as { footage?: unknown }).footage
  if (typeof footage === 'string' && footage.length > 0) {
    checkContainedRef(footage)
  }

  for (const scene of project.scenes) {
    const sceneName = inside(scene) // the path rule everywhere: a Scene must be a file inside the Project folder
    const scenePath = join(root, sceneName)
    if (!staysUnder(root, scenePath)) {
      throw new Error(`Scene ${scene} must stay inside the Project folder`)
    }
    const content = await readFile(scenePath, 'utf8').catch(() => {
      throw new Error(`Scene ${scene} named in project.json is missing or cannot be read`)
    })
    if (sceneName.toLowerCase().endsWith('.json')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(content)
      } catch {
        parsed = null
      }
      if (parsed !== null) {
        walkJsonPropsSrc(parsed, checkContainedRef)
      }
    } else {
      for (const m of content.matchAll(/domeVideo\(\s*(['"])(.+?)\1\s*\)/g)) add(m[2], `scene:${scene}:domeVideo`)
      for (const m of content.matchAll(/\bopenVideo\(\s*(['"])(.+?)\1/g)) add(m[2], `scene:${scene}:openVideo`)
      for (const m of content.matchAll(/\bloadImage\(\s*(['"])(.+?)\1/g)) add(m[2], `scene:${scene}:loadImage`)
    }
  }
  const out = new Map<string, string[]>()
  for (const [file, set] of refs) out.set(file, [...set].sort())
  return { refs: out, referencedFiles }
}

/** Walks a parsed Tier 1 Scene JSON value for any object `props.src` string reference. */
function walkJsonPropsSrc(node: unknown, onSrc: (src: string) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) walkJsonPropsSrc(item, onSrc)
    return
  }
  if (typeof node !== 'object' || node === null) return
  const obj = node as Record<string, unknown>
  const props = obj.props
  if (typeof props === 'object' && props !== null && !Array.isArray(props)) {
    const src = (props as Record<string, unknown>).src
    if (typeof src === 'string') onSrc(src)
  }
  for (const value of Object.values(obj)) walkJsonPropsSrc(value, onSrc)
}

/** The path rule everywhere: no leading /, no backslashes, no .. segments; a file inside the Project folder. */
const inside = (f: string): string => {
  const t = f.trim().replace(/^\.\//, '')
  if (!t || t.startsWith('/') || t.includes('\\') || t.split('/').includes('..')) {
    throw new Error(`Reference ${f} must be a file inside the Project folder`)
  }
  return t
}

type Kind = 'video' | 'audio' | 'image'

/**
 * Every media file under the Project folder, '/'-separated and sorted. Dot-directories, node_modules and the
 * output folder are skipped; non-media files are ignored. Symlinks are followed once: a link is resolved to
 * what it is, and a folder whose real path was already walked is not walked again, so a loop cannot spin.
 * Unreferenced non-media symlinks pointing outside the Project are ignored here (readers enforce fileUnder);
 * escaping directories, escaping media files, and any escaping symlink named in `refs` still fail closed.
 */
async function walkMedia(root: string, refs: Set<string>): Promise<string[]> {
  const found: string[] = []
  const cmpRoot = pathCompareKey(root)
  const rootPrefix = pathCompareKey(root.endsWith(sep) ? root : root + sep)
  const isUnderRoot = (candidate: string, allowEqual = false) => {
    const k = pathCompareKey(candidate)
    return k === cmpRoot ? allowEqual : k.startsWith(rootPrefix)
  }
  const seen = new Set<string>([pathCompareKey(root)])
  const visit = async (dir: string, prefix: string) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      if (!prefix) throw new Error(`Project folder ${root} is not readable`)
      return // an unreadable subfolder is left out, like the app's own file list leaves it out
    }
    for (const d of entries) {
      const path = prefix ? `${prefix}/${d.name}` : d.name
      if (d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue
      const full = join(dir, d.name)
      if (d.isSymbolicLink()) {
        const st = await stat(full).catch(() => null)
        if (!st) continue // a broken link is not media
        const real = await realpath(full).catch(() => null)
        if (!real) continue
        if (st.isDirectory() && pathCompareKey(real) === pathCompareKey(root)) continue
        if (!isUnderRoot(real)) {
          if (st.isDirectory() || (st.isFile() && kindOf(path) !== null)) {
            throw new Error(`Media ${path} must stay inside the Project folder`)
          }
          if (refs.has(path)) {
            throw new Error(`Reference ${path} must stay inside the Project folder`)
          }
          continue
        }
        if (st.isDirectory()) await visitDir(full, path)
        else if (st.isFile() && kindOf(path)) found.push(path)
      } else if (d.isDirectory()) {
        await visitDir(full, path)
      } else if (d.isFile() && kindOf(path)) {
        found.push(path)
      }
    }
  }
  const visitDir = async (full: string, path: string) => {
    const real = await realpath(full).catch(() => null)
    if (!real) return
    if (!isUnderRoot(real, true)) {
      throw new Error(`Media ${path} must stay inside the Project folder`)
    }
    const realKey = pathCompareKey(real)
    if (seen.has(realKey)) return // followed once: a loop, or a second link to the same folder, stops here
    seen.add(realKey)
    await visit(full, path)
  }
  await visit(root, '')
  return found.sort()
}

const kindOf = (file: string): Kind | null => {
  const ext = extname(file).toLowerCase()
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (IMAGE_EXT.has(ext)) return 'image'
  return null
}

/**
 * The contract's four roles. Name matching is by whole word of the file name without extension — so
 * "vo/snapflow-vo.mp3", the contract's own example, is a voiceover — and @gemini's ruling gates the name
 * roles on kind === 'audio': a video named vo-clip.mp4 is footage, not voiceover. Video and image are
 * footage; audio that matches no name word falls through to unwired. Wiring checks consume
 * referencedBy.length === 0, never role === 'unwired'.
 */
function roleOf(file: string, kind: Kind): Role {
  if (kind === 'audio') {
    const words = basename(file, extname(file)).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    if (words.some((w) => VO_WORDS.has(w))) return 'voiceover'
    if (words.some((w) => MUSIC_WORDS.has(w))) return 'music'
  }
  if (kind === 'video' || kind === 'image') return 'footage'
  return 'unwired'
}

async function probeMedia(root: string, file: string, kind: Kind, referencedBy: string[]): Promise<MediaEntry> {
  const { streams, format } = await probeJson(file, join(root, file))
  const role = roleOf(file, kind)
  if (kind === 'image') {
    // ffprobe reports stills as single video streams (png/mjpeg/webp); the pin carries no duration.
    const still = (streams ?? []).find((s) => s.codec_type === 'video')
    if (!still) throw new Error(`ffprobe found no picture stream in ${file}`)
    return {
      file,
      kind,
      role,
      referencedBy,
      duration: null,
      width: num(still.width),
      height: num(still.height),
      codec: still.codec_name ?? null,
    }
  }
  const stream = (streams ?? []).find((s) => s.codec_type === kind)
  if (!stream) throw new Error(`ffprobe found no ${kind} stream in ${file}`)
  const duration = seconds(format?.duration ?? stream.duration)
  if (kind === 'audio') {
    const { lufs, range } = await loudness(join(root, file))
    return {
      file,
      kind,
      role,
      referencedBy,
      duration,
      sampleRate: num(stream.sample_rate),
      channels: num(stream.channels),
      codec: stream.codec_name ?? null,
      loudnessLufs: lufs,
      loudnessRange: range,
    }
  }
  const { fps, frameRateMode } = resolveProbedFrameRate(stream.r_frame_rate, stream.avg_frame_rate)
  const side = stream.side_data_list ?? []
  return {
    file,
    kind,
    role,
    referencedBy,
    duration,
    width: num(stream.width),
    height: num(stream.height),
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

/** ffprobe's JSON for one file. A failure throws naming the file and carrying the stderr: no silent skips. */
async function probeJson(file: string, full: string): Promise<{ streams?: ProbeStream[]; format?: ProbeFormat }> {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-print_format', 'json', full])
    return JSON.parse(stdout)
  } catch (e) {
    const err = e as { stderr?: string; message: string }
    throw new Error(`ffprobe failed on ${file}: ${(err.stderr?.trim() || err.message).trim()}`)
  }
}

/** EBU R128 loudness of one audio file via loudnorm's measurement pass. A measurement that cannot run yields
 *  nulls — never a guess. Only ffprobe failing on the file itself stops the pass; this never does. */
async function loudness(full: string): Promise<{ lufs: number | null; range: number | null }> {
  try {
    const { stderr } = await run('ffmpeg', ['-hide_banner', '-i', full, '-af', 'loudnorm=print_format=json', '-f', 'null', '-'])
    const block = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/)
    if (!block) return { lufs: null, range: null }
    const j = JSON.parse(block[0]) as Record<string, string>
    return { lufs: measured(j.input_i), range: measured(j.input_lra) }
  } catch {
    return { lufs: null, range: null }
  }
}

const measured = (v: string | undefined): number | null => {
  const n = Number(v)
  return v !== undefined && Number.isFinite(n) ? Math.round(n * 10) / 10 : null
}

async function toolVersion(cmd: string): Promise<string> {
  try {
    const { stdout } = await run(cmd, ['-version'])
    return new RegExp(`^${cmd} version (\\S+)`).exec(stdout)?.[1] ?? 'unknown'
  } catch (e) {
    throw new Error(`${cmd} could not be run: ${(e as Error).message}`)
  }
}

function run(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }))
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

const num = (v: unknown): number | null => {
  const n = Number(v)
  return v !== undefined && v !== null && Number.isFinite(n) ? n : null
}

const seconds = (v?: string): number | null => {
  if (v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? round3(n) : null
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000

/** "30/1" -> 30. Unparsable or zero denominators ("0/0", "N/A") yield null, never a guess. */
const rational = (s?: string): number | null => {
  if (!s) return null
  const [a, b] = s.split('/')
  const den = Number(b)
  if (!Number.isFinite(den) || den === 0) return null
  const v = Number(a) / den
  return Number.isFinite(v) ? v : null
}

/**
 * Resolves a probed video stream's display FPS and CFR/VFR mode while rejecting container clock rates
 * (such as MPEG 90 kHz `r_frame_rate: "90000/1"`) above `MAX_REALISTIC_VIDEO_FPS`.
 */
export function resolveProbedFrameRate(
  rFrameRate?: string,
  avgFrameRate?: string,
): { fps: number | null; frameRateMode: 'cfr' | 'vfr' } {
  const r = rational(rFrameRate)
  const avg = rational(avgFrameRate)
  const validR = r !== null && r > 0 && r <= MAX_REALISTIC_VIDEO_FPS ? r : null
  const validAvg = avg !== null && avg > 0 && avg <= MAX_REALISTIC_VIDEO_FPS ? avg : null
  const frameRateMode: 'cfr' | 'vfr' = r !== null && avg !== null && r === avg ? 'cfr' : 'vfr'
  const rate = frameRateMode === 'cfr' ? (validR ?? validAvg) : (validAvg ?? validR)
  return { fps: rate === null ? null : round3(rate), frameRateMode }
}
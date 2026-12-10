import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { parseProject, type Project } from '../../renderer/viewer/project'
import { pathCompareKey, staysUnder } from '../file-under'
import { ingestProject } from '../ingest'
import type { AssetsManifest } from './doctor'

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'])
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const SKIP_DIRS = new Set(['node_modules', 'output'])

export type MediaBlockerCode =
  | 'corrupt-media'
  | 'missing-asset'
  | 'escaping-symlink'
  | 'invalid-project'
  | 'folder-unreadable'

export type MediaBlocker = {
  file: string
  code: MediaBlockerCode
  summary: string
  action: string
}

export type FolderHealthReport = {
  ok: boolean
  dir: string
  hasProjectJson: boolean
  blockers: MediaBlocker[]
  warnings: string[]
  manifest: AssetsManifest | null
}

type Kind = 'video' | 'audio' | 'image'
type ProbeStream = { codec_type?: string; width?: number; height?: number }

const kindOf = (file: string): Kind | null => {
  const ext = extname(file).toLowerCase()
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (IMAGE_EXT.has(ext)) return 'image'
  return null
}

const isInsideRoot = (root: string, target: string, allowEqual = false): boolean => {
  const prefix = root.endsWith(sep) ? root : root + sep
  const cmpTarget = pathCompareKey(target)
  const cmpRoot = pathCompareKey(root)
  return cmpTarget === cmpRoot ? allowEqual : cmpTarget.startsWith(pathCompareKey(prefix))
}

export const corruptMediaBlocker = (file: string): MediaBlocker => ({
  file,
  code: 'corrupt-media',
  summary: `${file} cannot be read because the file appears damaged or unsupported.`,
  action: `Replace or remove ${file} in the Project folder to continue.`,
})

export const missingAssetBlocker = (file: string): MediaBlocker => ({
  file,
  code: 'missing-asset',
  summary: `${file} is referenced by your project, but the file is missing from the folder.`,
  action: `Copy ${file} into the Project folder or remove its reference.`,
})

export const escapingSymlinkBlocker = (file: string): MediaBlocker => ({
  file,
  code: 'escaping-symlink',
  summary: `${file} points outside the Project folder and cannot be used for security reasons.`,
  action: `Copy the real ${file} file into the Project folder instead of using an external link.`,
})

export const invalidProjectBlocker = (): MediaBlocker => ({
  file: 'project.json',
  code: 'invalid-project',
  summary: 'project.json could not be loaded because it appears damaged or invalid.',
  action: 'Fix or replace project.json in the Project folder to continue.',
})

const BLOCK_PRIORITY: Record<MediaBlockerCode, number> = {
  'folder-unreadable': 0,
  'escaping-symlink': 1,
  'invalid-project': 2,
  'corrupt-media': 3,
  'missing-asset': 4,
}

function addBlocker(map: Map<string, MediaBlocker>, blocker: MediaBlocker): void {
  const existing = map.get(blocker.file)
  if (!existing || BLOCK_PRIORITY[blocker.code] < BLOCK_PRIORITY[existing.code]) {
    map.set(blocker.file, blocker)
  }
}

function insideRef(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\.\//, '')
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.split('/').includes('..')) {
    return null
  }
  return trimmed
}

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

function runFfprobe(fullPath: string): Promise<{ streams?: ProbeStream[] }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_streams', '-show_format', '-print_format', 'json', fullPath],
      { windowsHide: true, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return rejectPromise(err)
        try {
          resolvePromise(JSON.parse(stdout) as { streams?: ProbeStream[] })
        } catch (parseErr) {
          rejectPromise(parseErr)
        }
      },
    )
  })
}

async function isMediaReadable(fullPath: string, kind: Kind): Promise<boolean> {
  try {
    const parsed = await runFfprobe(fullPath)
    const streams = parsed.streams ?? []
    if (kind === 'image' || kind === 'video') {
      return streams.some(
        (s) =>
          s.codec_type === 'video' &&
          typeof s.width === 'number' &&
          s.width > 0 &&
          typeof s.height === 'number' &&
          s.height > 0,
      )
    }
    return streams.some((s) => s.codec_type === 'audio')
  } catch {
    return false
  }
}

async function checkRefContainmentAndCollect(
  root: string,
  rawRef: string,
  trackMissing: boolean,
  referencedFiles: Set<string>,
  missingRefs: Set<string>,
  blockers: Map<string, MediaBlocker>,
): Promise<void> {
  const name = insideRef(rawRef)
  if (!name) {
    addBlocker(blockers, escapingSymlinkBlocker(rawRef.trim() || rawRef))
    return
  }
  const refPath = join(root, name)
  if (!staysUnder(root, refPath)) {
    addBlocker(blockers, escapingSymlinkBlocker(name))
    return
  }
  const lst = await lstat(refPath).catch(() => null)
  if (lst?.isSymbolicLink()) {
    const linkTarget = await readlink(refPath).catch(() => null)
    const realParent = await realpath(dirname(refPath)).catch(() => resolve(dirname(refPath)))
    if (linkTarget !== null && !isInsideRoot(root, resolve(realParent, linkTarget))) {
      addBlocker(blockers, escapingSymlinkBlocker(name))
      return
    }
  }
  referencedFiles.add(name)
  if (trackMissing) {
    const st = await stat(refPath).catch(() => null)
    if (!st?.isFile()) missingRefs.add(name)
  }
}

async function collectProjectRefs(
  root: string,
  project: Project,
  blockers: Map<string, MediaBlocker>,
): Promise<{ referencedFiles: Set<string>; missingRefs: Set<string> }> {
  const referencedFiles = new Set<string>()
  const missingRefs = new Set<string>()

  for (const a of project.audio) {
    await checkRefContainmentAndCollect(root, a.file, true, referencedFiles, missingRefs, blockers)
  }
  const footage = (project as { footage?: unknown }).footage
  if (typeof footage === 'string' && footage.length > 0) {
    await checkRefContainmentAndCollect(root, footage, true, referencedFiles, missingRefs, blockers)
  }

  for (const scene of project.scenes) {
    const sceneName = insideRef(scene)
    if (!sceneName) {
      addBlocker(blockers, escapingSymlinkBlocker(scene))
      continue
    }
    const scenePath = join(root, sceneName)
    if (!staysUnder(root, scenePath)) {
      addBlocker(blockers, escapingSymlinkBlocker(sceneName))
      continue
    }
    const lst = await lstat(scenePath).catch(() => null)
    if (lst?.isSymbolicLink()) {
      const linkTarget = await readlink(scenePath).catch(() => null)
      const realParent = await realpath(dirname(scenePath)).catch(() => resolve(dirname(scenePath)))
      if (linkTarget !== null && !isInsideRoot(root, resolve(realParent, linkTarget))) {
        addBlocker(blockers, escapingSymlinkBlocker(sceneName))
        continue
      }
    }
    let content: string
    try {
      content = await readFile(scenePath, 'utf8')
    } catch {
      addBlocker(blockers, missingAssetBlocker(sceneName))
      continue
    }
    if (sceneName.toLowerCase().endsWith('.json')) {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(content)
      } catch {
        parsed = null
      }
      if (parsed !== null) {
        const srcs: string[] = []
        walkJsonPropsSrc(parsed, (src) => srcs.push(src))
        for (const src of srcs) {
          await checkRefContainmentAndCollect(root, src, false, referencedFiles, missingRefs, blockers)
        }
      }
    } else {
      const matches = [
        ...content.matchAll(/domeVideo\(\s*(['"])(.+?)\1\s*\)/g),
        ...content.matchAll(/\bopenVideo\(\s*(['"])(.+?)\1/g),
        ...content.matchAll(/\bloadImage\(\s*(['"])(.+?)\1/g),
      ]
      for (const m of matches) {
        await checkRefContainmentAndCollect(root, m[2], true, referencedFiles, missingRefs, blockers)
      }
    }
  }

  return { referencedFiles, missingRefs }
}

async function scanFolderMedia(
  root: string,
  referencedFiles: Set<string>,
  blockers: Map<string, MediaBlocker>,
): Promise<string[]> {
  const mediaFiles: string[] = []
  const seen = new Set<string>([pathCompareKey(root)])

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of entries) {
      const rel = prefix ? `${prefix}/${d.name}` : d.name
      if (d.name.startsWith('.') || SKIP_DIRS.has(d.name)) continue
      const full = join(dir, d.name)
      if (d.isSymbolicLink()) {
        const st = await stat(full).catch(() => null)
        const real = await realpath(full).catch(() => null)
        if (!st || !real) {
          const target = await readlink(full).catch(() => null)
          const realDir = await realpath(dir).catch(() => resolve(dir))
          if (target !== null && !isInsideRoot(root, resolve(realDir, target))) {
            if (kindOf(rel) !== null || referencedFiles.has(rel)) {
              addBlocker(blockers, escapingSymlinkBlocker(rel))
            }
          } else if (kindOf(rel) !== null) {
            addBlocker(blockers, corruptMediaBlocker(rel))
          } else if (referencedFiles.has(rel)) {
            addBlocker(blockers, missingAssetBlocker(rel))
          }
          continue
        }
        if (st.isDirectory() && pathCompareKey(real) === pathCompareKey(root)) continue
        if (!isInsideRoot(root, real)) {
          if (st.isDirectory() || (st.isFile() && kindOf(rel) !== null) || referencedFiles.has(rel)) {
            addBlocker(blockers, escapingSymlinkBlocker(rel))
          }
          continue
        }
        if (st.isDirectory()) {
          const realKey = pathCompareKey(real)
          if (!seen.has(realKey)) {
            seen.add(realKey)
            await walk(full, rel)
          }
        } else if (st.isFile() && kindOf(rel) !== null) {
          mediaFiles.push(rel)
        }
      } else if (d.isDirectory()) {
        const real = await realpath(full).catch(() => null)
        if (!real) continue
        if (!isInsideRoot(root, real, true)) {
          addBlocker(blockers, escapingSymlinkBlocker(rel))
          continue
        }
        const realKey = pathCompareKey(real)
        if (!seen.has(realKey)) {
          seen.add(realKey)
          await walk(full, rel)
        }
      } else if (d.isFile() && kindOf(rel) !== null) {
        mediaFiles.push(rel)
      }
    }
  }

  await walk(root, '')
  return [...new Set(mediaFiles)].sort()
}

function blockerFromIngestError(err: unknown): MediaBlocker {
  const msg = err instanceof Error ? err.message : String(err)
  const whisperMatch = /^Whisper failed for (.+?):/.exec(msg)
  if (whisperMatch) {
    const file = whisperMatch[1]
    return {
      file,
      code: 'corrupt-media',
      summary: `${file} has a damaged cached transcript and could not be verified.`,
      action: `Delete the cached transcript or re-run transcription for ${file}.`,
    }
  }
  const probeMatch = /^ffprobe failed on ([^:]+):/.exec(msg) ?? /^ffprobe found no \w+ stream in (.+)$/.exec(msg)
  if (probeMatch) return corruptMediaBlocker(probeMatch[1].trim())
  const escapeMatch = /^(?:Media|Reference|Scene) (.+?) must stay inside the Project folder/.exec(msg)
  if (escapeMatch) return escapingSymlinkBlocker(escapeMatch[1].trim())
  const cacheEscape = /\.dome-cache/.exec(msg)
  if (cacheEscape && /inside the Project folder/i.test(msg)) return escapingSymlinkBlocker('.dome-cache')
  const missingScene = /^Scene (.+?) named in project\.json is missing/.exec(msg)
  if (missingScene) return missingAssetBlocker(missingScene[1].trim())
  if (/ffmpeg|ffprobe/i.test(msg) && /could not be run/i.test(msg)) {
    return {
      file: 'ffmpeg',
      code: 'corrupt-media',
      summary: 'DOME could not inspect media files because FFmpeg is unavailable.',
      action: 'Check FFmpeg in Setup and try again.',
    }
  }
  return invalidProjectBlocker()
}

/**
 * Inspects a Project folder in both Project mode (with `project.json`) and SET_UP mode (without `project.json`),
 * returning plain-English blockers without throwing on broken user media.
 */
export async function inspectFolderHealth(
  dir: string,
  opts?: {
    whisperDataDir?: string
    readOnly?: boolean
    precomputed?: { manifest?: AssetsManifest | null; ingestError?: unknown }
  },
): Promise<FolderHealthReport> {
  const resolvedDir = resolve(dir)
  let root: string
  try {
    root = await realpath(dir)
    await readdir(root)
  } catch {
    return {
      ok: false,
      dir: resolvedDir,
      hasProjectJson: false,
      blockers: [
        {
          file: basename(resolvedDir) || resolvedDir,
          code: 'folder-unreadable',
          summary: 'The Project folder cannot be opened or read.',
          action: 'Choose a readable Project folder to continue.',
        },
      ],
      warnings: [],
      manifest: null,
    }
  }

  const blockers = new Map<string, MediaBlocker>()
  const warnings: string[] = []
  let hasProjectJson = false
  let project: Project | null = null
  let manifest: AssetsManifest | null = opts?.precomputed?.manifest ?? null

  const projPath = join(root, 'project.json')
  const projLst = await lstat(projPath).catch((e) => {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    return 'error' as const
  })

  if (projLst === 'error') {
    hasProjectJson = true
    addBlocker(blockers, invalidProjectBlocker())
  } else if (projLst !== null) {
    hasProjectJson = true
    if (projLst.isSymbolicLink()) {
      const realProj = await realpath(projPath).catch(() => null)
      const rawTarget = await readlink(projPath).catch(() => null)
      const targetResolved = rawTarget !== null ? resolve(root, rawTarget) : null
      if (!realProj && targetResolved && !isInsideRoot(root, targetResolved)) {
        addBlocker(blockers, escapingSymlinkBlocker('project.json'))
      } else if (realProj && !isInsideRoot(root, realProj)) {
        addBlocker(blockers, escapingSymlinkBlocker('project.json'))
      }
    }
    if (!blockers.has('project.json')) {
      try {
        const st = await stat(projPath)
        if (!st.isFile()) {
          addBlocker(blockers, invalidProjectBlocker())
        } else {
          const raw = await readFile(projPath, 'utf8')
          project = parseProject(JSON.parse(raw))
        }
      } catch {
        addBlocker(blockers, invalidProjectBlocker())
      }
    }
  }

  let ingestError = opts?.precomputed?.ingestError
  if (project && !opts?.readOnly && opts?.precomputed === undefined) {
    try {
      manifest = await ingestProject(dir, {
        whisper: opts?.whisperDataDir ? { dataDir: opts.whisperDataDir } : false,
      })
    } catch (e) {
      ingestError = e
    }
  }

  if (manifest) {
    for (const entry of manifest.media) {
      if ((entry.kind === 'image' || entry.kind === 'video') && ((entry.width ?? 0) <= 0 || (entry.height ?? 0) <= 0)) {
        addBlocker(blockers, corruptMediaBlocker(entry.file))
      }
    }
    for (const missing of manifest.missing) {
      addBlocker(blockers, missingAssetBlocker(missing.file))
    }
    // Verify containment & presence of project.footage and Tier 1 props.src too
    const { missingRefs } = await collectProjectRefs(root, project!, blockers)
    for (const missingRef of missingRefs) {
      addBlocker(blockers, missingAssetBlocker(missingRef))
    }
  } else {
    const { referencedFiles, missingRefs } = project
      ? await collectProjectRefs(root, project, blockers)
      : { referencedFiles: new Set<string>(), missingRefs: new Set<string>() }

    const mediaFiles = await scanFolderMedia(root, referencedFiles, blockers)
    const listed = new Set(mediaFiles)
    for (const missingRef of missingRefs) {
      if (!listed.has(missingRef) && !blockers.has(missingRef)) {
        addBlocker(blockers, missingAssetBlocker(missingRef))
      }
    }

    for (const file of mediaFiles) {
      const kind = kindOf(file)
      if (!kind) continue
      const fullPath = join(root, file)
      const readable = await isMediaReadable(fullPath, kind)
      if (!readable) addBlocker(blockers, corruptMediaBlocker(file))
    }

    if (ingestError && blockers.size === 0) {
      addBlocker(blockers, blockerFromIngestError(ingestError))
    }
  }

  const sortedBlockers = [...blockers.values()].sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : BLOCK_PRIORITY[a.code] - BLOCK_PRIORITY[b.code],
  )
  return {
    ok: sortedBlockers.length === 0,
    dir: resolvedDir,
    hasProjectJson,
    blockers: sortedBlockers,
    warnings,
    manifest,
  }
}

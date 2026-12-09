import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { parseProject } from '../renderer/viewer/project'
import { inspectProject, type AssetsManifest, type AudioMedia } from './doctor/doctor'
import { fileUnder } from './file-under'
import { prepareProjectMedia } from './proxies/proxies'
import {
  isWhisperConfigured,
  transcribeProjectVoiceovers,
  verifyCachedVoiceovers,
  type WhisperOptions,
} from './whisper/whisper'

async function readProjectScript(rootDir: string, candidate: string): Promise<string | undefined> {
  const urlPath = '/' + candidate.split('/').map(encodeURIComponent).join('/')
  const safePath = fileUnder(rootDir, urlPath)
  if (!safePath) return undefined
  try {
    const st = await stat(safePath)
    if (!st.isFile()) return undefined
    const text = await readFile(safePath, 'utf8')
    return text.trim() ? text : undefined
  } catch {
    return undefined
  }
}

async function discoverVoiceoverScript(dir: string, entry: Pick<AudioMedia, 'file'>): Promise<string | undefined> {
  const rootDir = resolve(dir)
  const stem = basename(entry.file, extname(entry.file))
  const relDir = dirname(entry.file)
  const candidates = [
    'script.txt',
    'script.md',
    ...(stem ? [`${stem}.txt`] : []),
    ...(stem && relDir !== '.' ? [`${relDir}/${stem}.txt`] : []),
  ]
  for (const name of candidates) {
    const found = await readProjectScript(rootDir, name)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Slice 1 (runtime enforcement, producer side): the ingest step that runs first when a Project opens.
 * Reads and parses project.json, then delegates to the landed doctor (#63) to produce assets.json
 * atomically and fail-closed. The producer's contract lives in doctor.ts — this wires the call site,
 * it does not re-edit it. Throws propagate intact as the producer's named errors (corrupt media names
 * the file, a bad project.json names the key), never swallowed into a generic failure.
 */
export async function ingestProject(
  dir: string,
  opts?: { whisper?: WhisperOptions | false },
): Promise<AssetsManifest> {
  const raw = await readFile(join(dir, 'project.json'), 'utf8')
  const project = parseProject(JSON.parse(raw))
  const manifest = await inspectProject(project, dir)
  await prepareProjectMedia(dir, manifest)
  if (opts?.whisper !== false) {
    if (isWhisperConfigured(opts?.whisper)) {
      const whisperOpts = opts?.whisper || undefined
      await transcribeProjectVoiceovers(dir, manifest, {
        ...whisperOpts,
        projectName: whisperOpts?.projectName ?? project.name,
        resolveScript: whisperOpts?.script ? undefined : (entry) => discoverVoiceoverScript(dir, entry),
      })
    } else {
      await verifyCachedVoiceovers(dir, manifest)
    }
  }
  return manifest
}

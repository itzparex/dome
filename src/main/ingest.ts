import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseProject } from '../renderer/viewer/project'
import { inspectProject, type AssetsManifest } from './doctor/doctor'
import { prepareProjectMedia } from './proxies/proxies'
import {
  isWhisperConfigured,
  transcribeProjectVoiceovers,
  verifyCachedVoiceovers,
  type WhisperOptions,
} from './whisper/whisper'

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
    if (opts?.whisper || isWhisperConfigured()) {
      await transcribeProjectVoiceovers(dir, manifest, opts?.whisper || undefined)
    } else {
      await verifyCachedVoiceovers(dir, manifest)
    }
  }
  return manifest
}
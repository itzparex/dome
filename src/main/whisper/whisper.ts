import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import type { AssetsManifest, AudioMedia } from '../doctor/doctor'
import { fileUnder } from '../file-under'
import { writeAtomic } from '../owned-writes'

const WHISPER_TIMEOUT_MS = 60_000
const MAX_EXEC_BUFFER = 32 * 1024 * 1024
const TRANSCODE_EXT = new Set(['.m4a', '.aac'])

export type WhisperSegment = { start: number; end: number; text: string }
export type WhisperResult = { file: string; cachePath: string; cached: boolean; segments: WhisperSegment[] }
export type WhisperRunner = (audioPath: string) => Promise<WhisperSegment[]>
export type WhisperOptions = { runWhisper?: WhisperRunner; binary?: string; model?: string }

/** Content-addressed SHA-256 hex key for an audio file's bytes. */
export function whisperCacheKey(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** True when a Whisper runner, binary, or model is configured via options or DOME_WHISPER_* env vars. */
export function isWhisperConfigured(opts?: WhisperOptions): boolean {
  return Boolean(
    opts?.runWhisper ||
      opts?.binary?.trim() ||
      opts?.model?.trim() ||
      process.env.DOME_WHISPER_BIN?.trim() ||
      process.env.DOME_WHISPER_MODEL?.trim(),
  )
}

function whisperError(file: string, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err)
  const prefix = `Whisper failed for ${file}:`
  return msg.startsWith(prefix) ? (err instanceof Error ? err : new Error(msg)) : new Error(`${prefix} ${msg}`)
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function validateSegment(raw: unknown, index: number): WhisperSegment {
  const obj = asRecord(raw, `segment[${index}]`)
  const { start, end, text } = obj
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) {
    throw new Error(`segment[${index}].start must be a finite number >= 0`)
  }
  if (typeof end !== 'number' || !Number.isFinite(end) || end < start) {
    throw new Error(`segment[${index}].end must be a finite number >= start`)
  }
  if (typeof text !== 'string') {
    throw new Error(`segment[${index}].text must be a string`)
  }
  return { start, end, text }
}

function validateSegments(raw: unknown): WhisperSegment[] {
  if (!Array.isArray(raw)) throw new Error('segments must be an array')
  return raw.map((item, idx) => validateSegment(item, idx))
}

function parseCachedJson(raw: unknown): WhisperSegment[] {
  const obj = asRecord(raw, 'Cached Whisper JSON')
  return validateSegments(obj.segments)
}

function parseWhisperCliJson(raw: unknown): WhisperSegment[] {
  const obj = asRecord(raw, 'Whisper output')
  if ('transcription' in obj && obj.transcription !== undefined) {
    if (!Array.isArray(obj.transcription)) {
      throw new Error('Whisper output transcription must be an array')
    }
    return obj.transcription.map((item, idx) => {
      const entry = asRecord(item, `transcription[${idx}]`)
      const offsets = asRecord(entry.offsets, `transcription[${idx}].offsets`)
      const from = offsets.from
      const to = offsets.to
      const text = entry.text
      if (typeof from !== 'number' || !Number.isFinite(from) || from < 0) {
        throw new Error(`transcription[${idx}].offsets.from must be a finite number >= 0`)
      }
      if (typeof to !== 'number' || !Number.isFinite(to) || to < from) {
        throw new Error(`transcription[${idx}].offsets.to must be a finite number >= from`)
      }
      if (typeof text !== 'string') {
        throw new Error(`transcription[${idx}].text must be a string`)
      }
      return validateSegment({ start: from / 1000, end: to / 1000, text: text.trim() }, idx)
    })
  }
  if ('segments' in obj && obj.segments !== undefined) {
    return validateSegments(obj.segments)
  }
  throw new Error('Whisper output missing transcription or segments')
}

function runLocalProcess(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)
  const file = isWinCmd ? process.env.ComSpec || 'cmd.exe' : cmd
  const fileArgs = isWinCmd ? ['/d', '/c', cmd, ...args] : args
  return new Promise((resolve, reject) => {
    execFile(
      file,
      fileArgs,
      { windowsHide: true, encoding: 'utf8', timeout: WHISPER_TIMEOUT_MS, maxBuffer: MAX_EXEC_BUFFER },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
        reject(new Error(stderr?.trim() || err.message))
      },
    )
  })
}

/**
 * Runs local `whisper-cli` (or configured binary) offline on `audioPath`, transcoding `.m4a`/`.aac`
 * to a temporary 16 kHz mono WAV via `ffmpeg` first when needed, and cleans up all temp files.
 */
export async function defaultRunWhisper(audioPath: string, opts?: WhisperOptions): Promise<WhisperSegment[]> {
  const binary = opts?.binary?.trim() || process.env.DOME_WHISPER_BIN?.trim() || 'whisper-cli'
  const model = opts?.model?.trim() || process.env.DOME_WHISPER_MODEL?.trim()
  const workDir = await mkdtemp(join(tmpdir(), 'dome-whisper-'))
  try {
    let audioInput = audioPath
    if (TRANSCODE_EXT.has(extname(audioPath).toLowerCase())) {
      const wavPath = join(workDir, 'input.wav')
      await runLocalProcess('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        audioPath,
        '-ar',
        '16000',
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        wavPath,
      ])
      audioInput = wavPath
    }

    const outPrefix = join(workDir, 'out')
    const args = [...(model ? ['-m', model] : []), '-oj', '-np', '-of', outPrefix, '-f', audioInput]
    await runLocalProcess(binary, args)

    const jsonRaw = await readFile(`${outPrefix}.json`, 'utf8')
    return parseWhisperCliJson(JSON.parse(jsonRaw))
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function readCachedTranscript(cachePath: string, file: string): Promise<WhisperSegment[] | null> {
  let raw: string
  try {
    raw = await readFile(cachePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw whisperError(file, err)
  }
  try {
    return parseCachedJson(JSON.parse(raw))
  } catch (err) {
    throw whisperError(file, err)
  }
}

async function resolveVoiceoverCache(dir: string, file: string): Promise<{ srcPath: string; cachePath: string }> {
  if (!file || file.startsWith('/') || file.includes('\\')) {
    throw whisperError(file, 'must be a file inside the Project folder')
  }
  const root = resolve(dir)
  const srcPath = fileUnder(root, '/' + file.split('/').map(encodeURIComponent).join('/'))
  if (!srcPath) {
    throw whisperError(file, 'must be a file inside the Project folder')
  }
  let bytes: Uint8Array
  try {
    bytes = await readFile(srcPath)
  } catch (err) {
    throw whisperError(file, err)
  }
  return {
    srcPath,
    cachePath: join(root, '.dome-cache', 'whisper', `${whisperCacheKey(bytes)}.json`),
  }
}

/**
 * Transcribes one voiceover audio file using a content-addressed `.dome-cache/whisper/<sha256>.json`
 * cache. Cache hits return without spawning Whisper; corrupt cache or failed runs fail closed.
 */
export async function transcribeVoiceover(
  dir: string,
  entry: Pick<AudioMedia, 'file'>,
  opts?: WhisperOptions,
): Promise<WhisperResult> {
  const { srcPath, cachePath } = await resolveVoiceoverCache(dir, entry.file)

  const cached = await readCachedTranscript(cachePath, entry.file)
  if (cached !== null) {
    return { file: entry.file, cachePath, cached: true, segments: cached }
  }

  let segments: WhisperSegment[]
  try {
    const runner = opts?.runWhisper ?? ((p: string) => defaultRunWhisper(p, opts))
    segments = validateSegments(await runner(srcPath))
    await mkdir(dirname(cachePath), { recursive: true })
    await writeAtomic(cachePath, JSON.stringify({ file: entry.file, segments }, null, 2) + '\n')
  } catch (err) {
    throw whisperError(entry.file, err)
  }

  return { file: entry.file, cachePath, cached: false, segments }
}

const isVoiceoverAudio = (entry: AssetsManifest['media'][number]): entry is AudioMedia =>
  entry.kind === 'audio' && entry.role === 'voiceover'

/** Transcribes every `voiceover` audio entry in `manifest.media`, ignoring music, unwired, video, and image files. */
export async function transcribeProjectVoiceovers(
  dir: string,
  manifest: AssetsManifest,
  opts?: WhisperOptions,
): Promise<WhisperResult[]> {
  const results: WhisperResult[] = []
  for (const entry of manifest.media) {
    if (!isVoiceoverAudio(entry)) continue
    results.push(await transcribeVoiceover(dir, entry, opts))
  }
  return results
}

/**
 * Validates any existing `.dome-cache/whisper/<sha256>.json` cache entries for voiceover audio files
 * fail-closed, skipping missing (`ENOENT`) cache files cleanly.
 */
export async function verifyCachedVoiceovers(dir: string, manifest: AssetsManifest): Promise<void> {
  for (const entry of manifest.media) {
    if (!isVoiceoverAudio(entry)) continue
    const { cachePath } = await resolveVoiceoverCache(dir, entry.file)
    await readCachedTranscript(cachePath, entry.file)
  }
}

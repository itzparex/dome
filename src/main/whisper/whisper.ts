import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import type { AssetsManifest, AudioMedia } from '../doctor/doctor'
import { fileUnder } from '../file-under'
import { writeAtomic } from '../owned-writes'
import { resolveWhisperPaths } from './whisper-setup'
import {
  alignWordsToScript,
  buildWhisperPrompt,
  mergeWhisperTokens,
  type WhisperTokenInput,
  type WhisperWord,
} from './word-timing'

const WHISPER_TIMEOUT_MS = 60_000
const MAX_EXEC_BUFFER = 32 * 1024 * 1024
const TRANSCODE_EXT = new Set(['.m4a', '.aac'])

export const WHISPER_CACHE_VERSION = 2

export type WhisperSegment = { start: number; end: number; text: string }
export type WhisperTranscript = { segments: WhisperSegment[]; words: WhisperWord[] }
export type CachedWhisperFile = {
  version: typeof WHISPER_CACHE_VERSION
  file: string
  promptHash: string | null
  scriptHash: string | null
  segments: WhisperSegment[]
  words: WhisperWord[]
}
export type WhisperResult = {
  file: string
  cachePath: string
  cached: boolean
  segments: WhisperSegment[]
  words: WhisperWord[]
}
export type WhisperRunnerOutput = WhisperSegment[] | { segments: WhisperSegment[]; words?: WhisperWord[] }
export type WhisperRunner = (audioPath: string, ctx?: { prompt?: string }) => Promise<WhisperRunnerOutput>
export type WhisperOptions = {
  runWhisper?: WhisperRunner
  binary?: string
  model?: string
  prompt?: string
  script?: string
  projectName?: string
  duration?: number
  dataDir?: string
  home?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

const sha256Text = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** Content-addressed SHA-256 hex key for an audio file's bytes. */
export function whisperCacheKey(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * True when a Whisper runner, explicit/env binary or model is set,
 * OR both a managed/PATH binary and managed model exist locally (zero env vars required).
 */
export function isWhisperConfigured(opts?: WhisperOptions): boolean {
  const env = opts?.env ?? process.env
  if (
    opts?.runWhisper ||
    opts?.binary?.trim() ||
    opts?.model?.trim() ||
    env.DOME_WHISPER_BIN?.trim() ||
    env.DOME_WHISPER_MODEL?.trim()
  ) {
    return true
  }
  const resolved = resolveWhisperPaths(opts)
  return Boolean(resolved.binary && resolved.model)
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

function validateWord(raw: unknown, index: number): WhisperWord {
  const obj = asRecord(raw, `word[${index}]`)
  const { word, start, end } = obj
  if (typeof word !== 'string') {
    throw new Error(`word[${index}].word must be a string`)
  }
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) {
    throw new Error(`word[${index}].start must be a finite number >= 0`)
  }
  if (typeof end !== 'number' || !Number.isFinite(end) || end < start) {
    throw new Error(`word[${index}].end must be a finite number >= start`)
  }
  return { word, start, end }
}

function validateWords(raw: unknown): WhisperWord[] {
  if (!Array.isArray(raw)) throw new Error('words must be an array')
  return raw.map((item, idx) => validateWord(item, idx))
}

function appendMonotonicWords(target: WhisperWord[], chunk: WhisperWord[]): void {
  for (const item of chunk) {
    const prevStart = target.length > 0 ? target[target.length - 1].start : 0
    const start = Math.max(0, prevStart, item.start)
    const end = Math.max(start, item.end)
    target.push({ word: item.word, start, end })
  }
}

const wordsFromSegments = (segments: WhisperSegment[]): WhisperWord[] => {
  const words: WhisperWord[] = []
  for (const seg of segments) {
    appendMonotonicWords(words, mergeWhisperTokens([], seg))
  }
  return words
}

function parseTokenInputs(rawTokens: unknown, segIndex: number): WhisperTokenInput[] {
  if (!Array.isArray(rawTokens)) {
    throw new Error(`transcription[${segIndex}].tokens must be an array`)
  }
  return rawTokens.map((rawToken, tokenIdx) => {
    const token = asRecord(rawToken, `transcription[${segIndex}].tokens[${tokenIdx}]`)
    const offsets = asRecord(token.offsets, `transcription[${segIndex}].tokens[${tokenIdx}].offsets`)
    const { from, to } = offsets
    if (typeof token.text !== 'string') {
      throw new Error(`transcription[${segIndex}].tokens[${tokenIdx}].text must be a string`)
    }
    if (typeof from !== 'number' || !Number.isFinite(from) || from < 0) {
      throw new Error(`transcription[${segIndex}].tokens[${tokenIdx}].offsets.from must be a finite number >= 0`)
    }
    if (typeof to !== 'number' || !Number.isFinite(to) || to < from) {
      throw new Error(`transcription[${segIndex}].tokens[${tokenIdx}].offsets.to must be a finite number >= from`)
    }
    return { text: token.text, fromMs: from, toMs: to }
  })
}

function parseCachedJson(
  raw: unknown,
  expectedMeta?: { promptHash: string | null; scriptHash: string | null },
): WhisperTranscript | null {
  const obj = asRecord(raw, 'Cached Whisper JSON')
  const segments = validateSegments(obj.segments)

  let words: WhisperWord[] | undefined
  if ('words' in obj && obj.words !== undefined) {
    words = validateWords(obj.words)
  }
  if ('promptHash' in obj && obj.promptHash !== null && typeof obj.promptHash !== 'string') {
    throw new Error('Cached Whisper JSON promptHash must be a string or null')
  }
  if ('scriptHash' in obj && obj.scriptHash !== null && typeof obj.scriptHash !== 'string') {
    throw new Error('Cached Whisper JSON scriptHash must be a string or null')
  }

  // Invalidate v1 caches, missing words arrays, or prompt/script hash changes cleanly as a cache miss.
  if (obj.version !== WHISPER_CACHE_VERSION || words === undefined) {
    return null
  }
  if (expectedMeta) {
    const cachedPromptHash = (obj.promptHash as string | null | undefined) ?? null
    const cachedScriptHash = (obj.scriptHash as string | null | undefined) ?? null
    if (cachedPromptHash !== expectedMeta.promptHash || cachedScriptHash !== expectedMeta.scriptHash) {
      return null
    }
  }
  return { segments, words }
}

function parseWhisperCliJson(raw: unknown): WhisperTranscript {
  const obj = asRecord(raw, 'Whisper output')
  if ('transcription' in obj && obj.transcription !== undefined) {
    if (!Array.isArray(obj.transcription)) {
      throw new Error('Whisper output transcription must be an array')
    }
    const segments: WhisperSegment[] = []
    const words: WhisperWord[] = []
    for (let idx = 0; idx < obj.transcription.length; idx++) {
      const entry = asRecord(obj.transcription[idx], `transcription[${idx}]`)
      const offsets = asRecord(entry.offsets, `transcription[${idx}].offsets`)
      const { from, to } = offsets
      const { text } = entry
      if (typeof from !== 'number' || !Number.isFinite(from) || from < 0) {
        throw new Error(`transcription[${idx}].offsets.from must be a finite number >= 0`)
      }
      if (typeof to !== 'number' || !Number.isFinite(to) || to < from) {
        throw new Error(`transcription[${idx}].offsets.to must be a finite number >= from`)
      }
      if (typeof text !== 'string') {
        throw new Error(`transcription[${idx}].text must be a string`)
      }
      const seg = validateSegment({ start: from / 1000, end: to / 1000, text: text.trim() }, idx)
      segments.push(seg)

      const segTokens = 'tokens' in entry && entry.tokens !== undefined ? parseTokenInputs(entry.tokens, idx) : []
      appendMonotonicWords(words, mergeWhisperTokens(segTokens, seg))
    }
    return { segments, words }
  }
  if ('segments' in obj && obj.segments !== undefined) {
    const segments = validateSegments(obj.segments)
    const words = 'words' in obj && obj.words !== undefined ? validateWords(obj.words) : wordsFromSegments(segments)
    return { segments, words }
  }
  throw new Error('Whisper output missing transcription or segments')
}

function normalizeRunnerOutput(raw: WhisperRunnerOutput): WhisperTranscript {
  if (Array.isArray(raw)) {
    const segments = validateSegments(raw)
    return { segments, words: wordsFromSegments(segments) }
  }
  const obj = asRecord(raw, 'Whisper output')
  const segments = validateSegments(obj.segments)
  const words = obj.words !== undefined ? validateWords(obj.words) : wordsFromSegments(segments)
  return { segments, words }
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
 * Runs local `whisper-cli` (or resolved managed/configured binary) offline with `-ojf` word-level JSON
 * and optional `--prompt` vocabulary biasing, transcoding `.m4a`/`.aac` to 16 kHz mono WAV when needed.
 */
export async function defaultRunWhisper(audioPath: string, opts?: WhisperOptions): Promise<WhisperTranscript> {
  const resolved = resolveWhisperPaths(opts)
  const binary = resolved.binary ?? 'whisper-cli'
  const model = resolved.model
  const effectivePrompt = buildWhisperPrompt({
    prompt: opts?.prompt,
    projectName: opts?.projectName,
    scriptText: opts?.script,
  })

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
    const args = [
      ...(model ? ['-m', model] : []),
      ...(effectivePrompt ? ['--prompt', effectivePrompt] : []),
      '-ojf',
      '-np',
      '-of',
      outPrefix,
      '-f',
      audioInput,
    ]
    await runLocalProcess(binary, args)

    const jsonRaw = await readFile(`${outPrefix}.json`, 'utf8')
    return parseWhisperCliJson(JSON.parse(jsonRaw))
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function readCachedTranscript(
  cachePath: string,
  file: string,
  expectedMeta?: { promptHash: string | null; scriptHash: string | null },
): Promise<WhisperTranscript | null> {
  let raw: string
  try {
    raw = await readFile(cachePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw whisperError(file, err)
  }
  try {
    return parseCachedJson(JSON.parse(raw), expectedMeta)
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
 * v2 word-level cache. Old v1 caches and prompt/script changes miss cleanly and regenerate;
 * corrupt cache JSON/fields or failed Whisper runs fail closed.
 */
export async function transcribeVoiceover(
  dir: string,
  entry: Pick<AudioMedia, 'file'> & { duration?: number | null },
  opts?: WhisperOptions,
): Promise<WhisperResult> {
  const { srcPath, cachePath } = await resolveVoiceoverCache(dir, entry.file)

  const trimmedScript = opts?.script?.trim()
  const scriptText = trimmedScript ? trimmedScript : undefined
  const effectivePrompt = buildWhisperPrompt({
    prompt: opts?.prompt,
    projectName: opts?.projectName,
    scriptText,
  })
  const promptHash = effectivePrompt ? sha256Text(effectivePrompt) : null
  const scriptHash = scriptText ? sha256Text(scriptText) : null

  const cached = await readCachedTranscript(cachePath, entry.file, { promptHash, scriptHash })
  if (cached !== null) {
    return { file: entry.file, cachePath, cached: true, segments: cached.segments, words: cached.words }
  }

  let segments: WhisperSegment[]
  let words: WhisperWord[]
  try {
    const rawOut = opts?.runWhisper
      ? normalizeRunnerOutput(
          await (effectivePrompt ? opts.runWhisper(srcPath, { prompt: effectivePrompt }) : opts.runWhisper(srcPath)),
        )
      : await defaultRunWhisper(srcPath, {
          ...opts,
          prompt: effectivePrompt,
          projectName: undefined,
          script: undefined,
        })

    segments = rawOut.segments
    const rawDuration = opts?.duration ?? entry.duration
    const audioDuration = typeof rawDuration === 'number' && Number.isFinite(rawDuration) ? rawDuration : undefined
    words = scriptText ? alignWordsToScript(rawOut.words, scriptText, audioDuration) : rawOut.words

    const payload: CachedWhisperFile = {
      version: WHISPER_CACHE_VERSION,
      file: entry.file,
      promptHash,
      scriptHash,
      segments,
      words,
    }
    await mkdir(dirname(cachePath), { recursive: true })
    await writeAtomic(cachePath, JSON.stringify(payload, null, 2) + '\n')
  } catch (err) {
    throw whisperError(entry.file, err)
  }

  return { file: entry.file, cachePath, cached: false, segments, words }
}

const isVoiceoverAudio = (entry: AssetsManifest['media'][number]): entry is AudioMedia =>
  entry.kind === 'audio' && entry.role === 'voiceover'

export type TranscribeProjectOptions = WhisperOptions & {
  resolveScript?: (entry: AudioMedia) => Promise<string | undefined>
}

/** Transcribes every `voiceover` audio entry in `manifest.media`, ignoring music, unwired, video, and image files. */
export async function transcribeProjectVoiceovers(
  dir: string,
  manifest: AssetsManifest,
  opts?: TranscribeProjectOptions,
): Promise<WhisperResult[]> {
  const results: WhisperResult[] = []
  const projectName = opts?.projectName ?? manifest.project?.name
  for (const entry of manifest.media) {
    if (!isVoiceoverAudio(entry)) continue
    const script = opts?.script ?? (opts?.resolveScript ? await opts.resolveScript(entry) : undefined)
    results.push(await transcribeVoiceover(dir, entry, { ...opts, projectName, script }))
  }
  return results
}

/**
 * Validates any existing `.dome-cache/whisper/<sha256>.json` cache entries for voiceover audio files
 * fail-closed, skipping missing (`ENOENT`) or stale v1 cache files cleanly.
 */
export async function verifyCachedVoiceovers(dir: string, manifest: AssetsManifest): Promise<void> {
  for (const entry of manifest.media) {
    if (!isVoiceoverAudio(entry)) continue
    const { cachePath } = await resolveVoiceoverCache(dir, entry.file)
    await readCachedTranscript(cachePath, entry.file)
  }
}

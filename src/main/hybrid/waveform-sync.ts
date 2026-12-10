import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'

const SAMPLE_RATE = 48_000
const WIN_MS = 10
const HOP_MS = 1
const MAX_LAG_MS = 250
const MAX_BUFFER = 64 * 1024 * 1024
const FFMPEG_TIMEOUT_MS = 30_000

export type ScheduledAudioClip = {
  /** Path to the source voiceover audio file on disk. */
  file: string
  /** Optional display label (defaults to basename of `file`). */
  label?: string
  /** Scheduled start time in the exported MP4 (seconds). */
  startSec: number
  /** Optional volume scalar in [0, 1] (default 1). */
  volume?: number
}

export type VerifyWaveformSyncOptions = {
  mp4Path: string
  clips: ScheduledAudioClip[]
  fps?: number
  /** Sync drift tolerance in ms (defaults to ceil((1000 / fps) * 100) / 100, i.e., 33.34 ms at 30 fps). */
  toleranceMs?: number
  /** Minimum acceptable MP4 mean audio level in dBFS (default -40). */
  minMeanVolumeDb?: number
  /** Minimum acceptable normalized cross-correlation peak in [-1, 1] (default 0.70). */
  minXcorrPeak?: number
}

export type ClipWaveformSyncResult = {
  file: string
  label: string
  scheduledStartSec: number
  sourceMeanVolumeDb: number
  sourceMaxVolumeDb: number
  sourceOnsetMs: number | null
  expectedOnsetMs: number | null
  measuredOnsetMs: number | null
  onsetDriftMs: number | null
  xcorrLagMs: number
  xcorrLagFrames: number
  xcorrPeak: number
  ok: boolean
  failures: string[]
}

export type WaveformSyncReport = {
  ok: boolean
  mp4Path: string
  fps: number
  toleranceMs: number
  meanVolumeDb: number
  maxVolumeDb: number
  results: ClipWaveformSyncResult[]
  failures: string[]
}

const round2 = (n: number): number => Math.round(n * 100) / 100
const round3 = (n: number): number => Math.round(n * 1000) / 1000
const round4 = (n: number): number => Math.round(n * 10000) / 10000

type ExtractedAudio = {
  samples: Float64Array
  durationMs: number
  meanVolumeDb: number
  maxVolumeDb: number
}

function runFfmpegBuffer(args: string[]): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      args,
      { encoding: 'buffer', maxBuffer: MAX_BUFFER, timeout: FFMPEG_TIMEOUT_MS, windowsHide: true },
      (err, stdout, stderr) => {
        const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '')
        if (err) {
          const detail = stderrText.trim().slice(-400) || err.message
          return reject(new Error(detail))
        }
        resolve({ stdout: stdout as Buffer, stderr: stderrText })
      },
    )
  })
}

function parseVolumeDb(stderr: string, key: 'mean_volume' | 'max_volume'): number {
  const match = new RegExp(`${key}:\\s*([-\\d.]+|-inf)\\s*dB`).exec(stderr)
  if (!match) {
    throw new Error(`ffmpeg volumedetect did not report ${key}`)
  }
  return match[1] === '-inf' ? Number.NEGATIVE_INFINITY : Number(match[1])
}

async function extractPcmAndVolume(filePath: string): Promise<ExtractedAudio> {
  const st = await stat(filePath).catch(() => null)
  if (!st?.isFile()) {
    throw new Error(`Audio/video file not found: ${filePath}`)
  }
  const { stdout, stderr } = await runFfmpegBuffer([
    '-hide_banner',
    '-i',
    filePath,
    '-map',
    '0:a:0',
    '-af',
    'volumedetect',
    '-ac',
    '1',
    '-ar',
    String(SAMPLE_RATE),
    '-f',
    's16le',
    'pipe:1',
  ])
  const sampleCount = Math.floor(stdout.byteLength / 2)
  const samples = new Float64Array(sampleCount)
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = stdout.readInt16LE(i * 2) / 32768
  }
  return {
    samples,
    durationMs: (sampleCount / SAMPLE_RATE) * 1000,
    meanVolumeDb: parseVolumeDb(stderr, 'mean_volume'),
    maxVolumeDb: parseVolumeDb(stderr, 'max_volume'),
  }
}

function computeRmsEnvelope(samples: Float64Array): Float64Array {
  const win = Math.round((SAMPLE_RATE * WIN_MS) / 1000)
  const hop = Math.round((SAMPLE_RATE * HOP_MS) / 1000)
  if (samples.length < win) return new Float64Array(0)
  const count = Math.floor((samples.length - win) / hop) + 1
  const prefix = new Float64Array(samples.length + 1)
  for (let i = 0; i < samples.length; i++) {
    prefix[i + 1] = prefix[i]! + samples[i]! * samples[i]!
  }
  const env = new Float64Array(count)
  for (let i = 0; i < count; i++) {
    const start = i * hop
    env[i] = Math.sqrt((prefix[start + win]! - prefix[start]!) / win)
  }
  return env
}

function detectOnsetMs(env: Float64Array, minAbsoluteThresh = 0.015): number | null {
  if (env.length === 0) return null
  let maxEnv = 0
  for (let i = 0; i < env.length; i++) {
    if (env[i]! > maxEnv) maxEnv = env[i]!
  }
  if (maxEnv <= minAbsoluteThresh) return null
  const thresh = Math.max(maxEnv * 0.12, minAbsoluteThresh)
  const sustainBins = Math.ceil(15 / HOP_MS)
  for (let i = 0; i <= env.length - sustainBins; i++) {
    let sustained = true
    for (let k = 0; k < sustainBins; k++) {
      if (env[i + k]! < thresh) {
        sustained = false
        break
      }
    }
    if (sustained) return i * HOP_MS
  }
  return null
}

function crossCorrelateEnvelope(
  mp4Env: Float64Array,
  srcEnv: Float64Array,
  scheduledStartSec: number,
): { xcorrLagMs: number; xcorrPeak: number } {
  const baseIdx = Math.round((scheduledStartSec * 1000) / HOP_MS)
  const maxLag = Math.round(MAX_LAG_MS / HOP_MS)
  const minOverlap = Math.min(srcEnv.length, Math.round(300 / HOP_MS))
  if (minOverlap < 10) return { xcorrLagMs: 0, xcorrPeak: 0 }

  let bestPeak = -1
  let bestLag = 0
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const off = baseIdx + lag
    if (off < 0) continue
    const len = Math.min(srcEnv.length, mp4Env.length - off)
    if (len < minOverlap) continue

    let srcMean = 0
    let mp4Mean = 0
    for (let i = 0; i < len; i++) {
      srcMean += srcEnv[i]!
      mp4Mean += mp4Env[off + i]!
    }
    srcMean /= len
    mp4Mean /= len

    let num = 0
    let srcVar = 0
    let mp4Var = 0
    for (let i = 0; i < len; i++) {
      const ds = srcEnv[i]! - srcMean
      const dm = mp4Env[off + i]! - mp4Mean
      num += ds * dm
      srcVar += ds * ds
      mp4Var += dm * dm
    }
    const denom = Math.sqrt(srcVar * mp4Var)
    const corr = denom > 1e-12 ? num / denom : 0
    if (corr > bestPeak) {
      bestPeak = corr
      bestLag = lag
    }
  }

  return {
    xcorrLagMs: bestLag * HOP_MS,
    xcorrPeak: round4(Math.max(0, bestPeak)),
  }
}

/**
 * Measures the speech onset offset (in ms from file start) and volume metrics of a single audio file.
 */
export async function measureSourceOnsetMs(
  filePath: string,
): Promise<{ onsetMs: number | null; meanVolumeDb: number; maxVolumeDb: number; durationMs: number }> {
  const audio = await extractPcmAndVolume(filePath)
  const env = computeRmsEnvelope(audio.samples)
  return {
    onsetMs: detectOnsetMs(env, 0.015),
    meanVolumeDb: audio.meanVolumeDb,
    maxVolumeDb: audio.maxVolumeDb,
    durationMs: audio.durationMs,
  }
}

/**
 * Verifies audio presence, non-silence, onset drift, and short-time RMS envelope cross-correlation
 * between an exported MP4 and its scheduled source voiceover clips. Always fails closed with
 * descriptive diagnostics rather than passing silent, missing, or mis-timed audio.
 */
export async function verifyWaveformSync(opts: VerifyWaveformSyncOptions): Promise<WaveformSyncReport> {
  const fps = opts.fps ?? 30
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error(`Invalid fps ${String(opts.fps)}: expected positive finite number`)
  }
  const toleranceMs = opts.toleranceMs ?? Math.ceil((1000 / fps) * 100) / 100
  const minMeanVolumeDb = opts.minMeanVolumeDb ?? -40
  const minXcorrPeak = opts.minXcorrPeak ?? 0.7

  const failures: string[] = []
  if (!opts.clips.length) {
    failures.push('No scheduled audio clips provided for waveform sync verification')
    return {
      ok: false,
      mp4Path: opts.mp4Path,
      fps,
      toleranceMs,
      meanVolumeDb: Number.NEGATIVE_INFINITY,
      maxVolumeDb: Number.NEGATIVE_INFINITY,
      results: [],
      failures,
    }
  }

  let mp4Audio: ExtractedAudio
  try {
    mp4Audio = await extractPcmAndVolume(opts.mp4Path)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const missingStream = /matches no streams|does not contain any stream|no audio/i.test(msg)
    failures.push(missingStream ? `MP4 has no audio stream (${opts.mp4Path}): ${msg}` : `Failed to decode MP4 audio (${opts.mp4Path}): ${msg}`)
    return {
      ok: false,
      mp4Path: opts.mp4Path,
      fps,
      toleranceMs,
      meanVolumeDb: Number.NEGATIVE_INFINITY,
      maxVolumeDb: Number.NEGATIVE_INFINITY,
      results: [],
      failures,
    }
  }

  if (mp4Audio.samples.length === 0) {
    failures.push(`MP4 audio stream decoded zero samples (${opts.mp4Path})`)
  }
  if (!Number.isFinite(mp4Audio.meanVolumeDb) || mp4Audio.meanVolumeDb <= minMeanVolumeDb) {
    failures.push(`MP4 audio is silent or below threshold: meanVolumeDb=${mp4Audio.meanVolumeDb} dB <= ${minMeanVolumeDb} dB`)
  }

  const mp4Env = computeRmsEnvelope(mp4Audio.samples)
  const extractedClips = await Promise.all(
    opts.clips.map(async (clip) => {
      const label = clip.label ?? basename(clip.file)
      try {
        const audio = await extractPcmAndVolume(clip.file)
        return { clip, label, audio, error: null as string | null }
      } catch (err) {
        return { clip, label, audio: null, error: err instanceof Error ? err.message : String(err) }
      }
    }),
  )

  const results: ClipWaveformSyncResult[] = []
  for (let i = 0; i < extractedClips.length; i++) {
    const { clip, label, audio, error } = extractedClips[i]!
    const clipFailures: string[] = []
    if (error || !audio) {
      const msg = `${label}: failed to extract source audio (${error ?? 'unknown error'})`
      clipFailures.push(msg)
      failures.push(msg)
      results.push({
        file: clip.file,
        label,
        scheduledStartSec: clip.startSec,
        sourceMeanVolumeDb: Number.NEGATIVE_INFINITY,
        sourceMaxVolumeDb: Number.NEGATIVE_INFINITY,
        sourceOnsetMs: null,
        expectedOnsetMs: null,
        measuredOnsetMs: null,
        onsetDriftMs: null,
        xcorrLagMs: 0,
        xcorrLagFrames: 0,
        xcorrPeak: 0,
        ok: false,
        failures: clipFailures,
      })
      continue
    }

    const srcEnv = computeRmsEnvelope(audio.samples)
    const sourceOnsetMs = detectOnsetMs(srcEnv, 0.015)
    if (sourceOnsetMs === null) {
      clipFailures.push(`${label}: source voiceover has no detectable speech onset`)
    }

    const scheduledStartMs = clip.startSec * 1000
    let priorEndMs = 0
    for (let j = 0; j < extractedClips.length; j++) {
      if (j === i) continue
      const other = extractedClips[j]!
      if (!other.audio) continue
      const otherEnd = other.clip.startSec * 1000 + other.audio.durationMs
      if (otherEnd <= scheduledStartMs && otherEnd > priorEndMs) {
        priorEndMs = otherEnd
      }
    }

    const searchBeforeMs = Math.min(150, Math.max(0, scheduledStartMs - priorEndMs))
    const winStartBin = Math.max(0, Math.round((scheduledStartMs - searchBeforeMs) / HOP_MS))
    const winEndBin = Math.min(mp4Env.length, Math.round((scheduledStartMs + audio.durationMs + 150) / HOP_MS))
    const winEnv = winEndBin > winStartBin ? mp4Env.subarray(winStartBin, winEndBin) : new Float64Array(0)
    const minWinThresh = Math.max(0.004, 0.015 * (clip.volume ?? 1) * 0.5)
    const localOnset = detectOnsetMs(winEnv, minWinThresh)
    const measuredOnsetMs = localOnset === null ? null : winStartBin * HOP_MS + localOnset
    const expectedOnsetMs = sourceOnsetMs === null ? null : round2(scheduledStartMs + sourceOnsetMs)
    const onsetDriftMs =
      expectedOnsetMs === null || measuredOnsetMs === null ? null : round2(measuredOnsetMs - expectedOnsetMs)

    if (measuredOnsetMs === null) {
      clipFailures.push(`${label}: no spoken onset detected in MP4 around ${clip.startSec.toFixed(3)}s`)
    } else if (onsetDriftMs !== null && Math.abs(onsetDriftMs) > toleranceMs) {
      clipFailures.push(`${label}: onsetDriftMs=${onsetDriftMs} ms exceeds tolerance ±${toleranceMs} ms`)
    }

    const { xcorrLagMs, xcorrPeak } = crossCorrelateEnvelope(mp4Env, srcEnv, clip.startSec)
    const xcorrLagFrames = round3(xcorrLagMs / (1000 / fps))
    if (Math.abs(xcorrLagMs) > toleranceMs) {
      clipFailures.push(`${label}: xcorrLagMs=${xcorrLagMs} ms (${xcorrLagFrames} frames) exceeds tolerance ±${toleranceMs} ms`)
    }
    if (xcorrPeak < minXcorrPeak) {
      clipFailures.push(`${label}: xcorrPeak=${xcorrPeak} is below minimum ${minXcorrPeak}`)
    }

    failures.push(...clipFailures)
    results.push({
      file: clip.file,
      label,
      scheduledStartSec: clip.startSec,
      sourceMeanVolumeDb: audio.meanVolumeDb,
      sourceMaxVolumeDb: audio.maxVolumeDb,
      sourceOnsetMs,
      expectedOnsetMs,
      measuredOnsetMs,
      onsetDriftMs,
      xcorrLagMs,
      xcorrLagFrames,
      xcorrPeak,
      ok: clipFailures.length === 0,
      failures: clipFailures,
    })
  }

  return {
    ok: failures.length === 0 && results.length === opts.clips.length && results.every((r) => r.ok),
    mp4Path: opts.mp4Path,
    fps,
    toleranceMs,
    meanVolumeDb: mp4Audio.meanVolumeDb,
    maxVolumeDb: mp4Audio.maxVolumeDb,
    results,
    failures,
  }
}

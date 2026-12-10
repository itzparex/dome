#!/usr/bin/env node
// Deterministic multi-recording trim/normalize/concat helper for long DOME Projects (ADR 0009).
// CLI: node skills/dome/slice-footage.mjs --project <dir> --spec <spec.json> [--out footage-base.mp4]
// Export: sliceProjectFootage({ projectDir, spec, out })
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_BUFFER = 64 * 1024 * 1024
const FFPROBE_TIMEOUT_MS = 30_000
const FFMPEG_TIMEOUT_MS = 300_000
const DURATION_TOLERANCE_SEC = 0.05
const DEFAULT_WIDTH = 1920
const DEFAULT_HEIGHT = 1080
const DEFAULT_FPS = 30
const DEFAULT_OUT = 'footage-base.mp4'

let tempSeq = 0
let cachedCfrModeArgs = null

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPositiveEvenInt = (n) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n % 2 === 0

function detectCfrModeArgs() {
  if (cachedCfrModeArgs) return cachedCfrModeArgs
  try {
    const help = execFileSync('ffmpeg', ['-hide_banner', '-h', 'long'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
    cachedCfrModeArgs = help.includes('-fps_mode') ? ['-fps_mode', 'cfr'] : ['-vsync', 'cfr']
  } catch {
    cachedCfrModeArgs = ['-fps_mode', 'cfr']
  }
  return cachedCfrModeArgs
}

function assertRelativeInProjectPath(raw, label) {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be a non-empty relative path inside the Project folder`)
  }
  const normalized = raw.trim().replace(/^\.\//, '')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.includes('\\') ||
    normalized.includes('\0') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    throw new Error(`${label} ${JSON.stringify(raw)} must stay inside the Project folder`)
  }
  const parts = normalized.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`${label} ${JSON.stringify(raw)} must stay inside the Project folder`)
  }
  return normalized
}

function resolveRealProjectDir(projectDir) {
  if (typeof projectDir !== 'string' || !projectDir.trim()) {
    throw new Error('projectDir must be a non-empty directory path')
  }
  const resolved = resolve(projectDir)
  let realRoot
  try {
    realRoot = realpathSync(resolved)
  } catch (err) {
    throw new Error(`Project folder ${projectDir} does not exist or is not readable: ${err.message}`)
  }
  let st
  try {
    st = statSync(realRoot)
  } catch (err) {
    throw new Error(`Project folder ${projectDir} is not accessible: ${err.message}`)
  }
  if (!st.isDirectory()) {
    throw new Error(`Project path ${projectDir} is not a directory`)
  }
  return realRoot
}

function resolveContainedInputFile(realRoot, rawFile, label) {
  const rel = assertRelativeInProjectPath(rawFile, label)
  const candidate = join(realRoot, rel)

  let linkStat = null
  try {
    linkStat = lstatSync(candidate)
  } catch {
    throw new Error(`Source clip "${rel}" is missing from the Project folder`)
  }
  if (!linkStat) {
    throw new Error(`Source clip "${rel}" is missing from the Project folder`)
  }

  let realPath
  try {
    realPath = realpathSync(candidate)
  } catch {
    throw new Error(`Source clip "${rel}" escapes the Project folder or is unreadable`)
  }
  if (!realPath.startsWith(realRoot + sep)) {
    throw new Error(`Source clip "${rel}" escapes the Project folder`)
  }
  const realStat = statSync(realPath)
  if (!realStat.isFile()) {
    throw new Error(`Source clip "${rel}" is not a regular file`)
  }
  return { rel, realPath }
}

function resolveContainedOutputFile(realRoot, rawOut) {
  const rel = assertRelativeInProjectPath(rawOut, 'out')
  const candidate = resolve(realRoot, rel)
  if (!candidate.startsWith(realRoot + sep)) {
    throw new Error(`Output path "${rel}" escapes the Project folder`)
  }

  const segments = rel.split('/')
  let cur = realRoot
  for (const seg of segments) {
    cur = join(cur, seg)
    let lst = null
    try {
      lst = lstatSync(cur)
    } catch {
      lst = null
    }
    if (!lst) continue
    let realSeg
    try {
      realSeg = realpathSync(cur)
    } catch {
      throw new Error(`Output path "${rel}" is a broken or escaping symlink`)
    }
    if (!realSeg.startsWith(realRoot + sep)) {
      throw new Error(`Output path "${rel}" escapes the Project folder via symlink`)
    }
  }

  const parentDir = dirname(candidate)
  mkdirSync(parentDir, { recursive: true })
  const realParent = realpathSync(parentDir)
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
    throw new Error(`Output directory for "${rel}" escapes the Project folder`)
  }

  const outPath = join(realParent, basename(candidate))
  if (!outPath.startsWith(realRoot + sep)) {
    throw new Error(`Output path "${rel}" escapes the Project folder`)
  }
  return { rel, outPath }
}

function probeClip(realPath, relLabel, countFrames = false) {
  let stdout
  try {
    stdout = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        ...(countFrames ? ['-count_frames'] : []),
        '-show_streams',
        '-show_format',
        '-of',
        'json',
        realPath,
      ],
      { encoding: 'utf8', timeout: FFPROBE_TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true },
    )
  } catch (err) {
    const detail = (err.stderr ? String(err.stderr) : err.message).trim()
    throw new Error(`ffprobe failed on clip "${relLabel}": ${detail}`)
  }

  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch (err) {
    throw new Error(`ffprobe returned invalid JSON for "${relLabel}": ${err.message}`)
  }

  const streams = Array.isArray(parsed?.streams) ? parsed.streams : []
  const videoStream = streams.find((s) => s && s.codec_type === 'video')
  if (!videoStream) {
    throw new Error(`Clip "${relLabel}" has no video stream`)
  }

  const vidDur = Number(videoStream.duration)
  const fmtDur = Number(parsed?.format?.duration)
  const probedDuration =
    Number.isFinite(vidDur) && vidDur > 0
      ? vidDur
      : Number.isFinite(fmtDur) && fmtDur > 0
        ? fmtDur
        : Number.NaN
  if (!Number.isFinite(probedDuration) || probedDuration <= 0) {
    throw new Error(`Clip "${relLabel}" has no measurable duration`)
  }

  const nbFramesRaw = Number(videoStream.nb_read_frames ?? videoStream.nb_frames)
  const frames = Number.isFinite(nbFramesRaw) && nbFramesRaw > 0 ? nbFramesRaw : null
  return { probedDuration, videoStream, frames }
}

function loadAndValidateSpec(rawSpec, overrideOut) {
  let spec = rawSpec
  if (typeof rawSpec === 'string') {
    let text
    try {
      text = readFileSync(rawSpec, 'utf8')
    } catch (err) {
      throw new Error(`Cannot read spec file "${rawSpec}": ${err.message}`)
    }
    try {
      spec = JSON.parse(text)
    } catch (err) {
      throw new Error(`Invalid spec JSON in "${rawSpec}": ${err.message}`)
    }
  }

  if (!isPlainObject(spec)) {
    throw new Error('Slice spec must be a JSON object')
  }
  if (!Array.isArray(spec.slices) || spec.slices.length === 0) {
    throw new Error('Slice spec must provide a non-empty "slices" array')
  }

  const sizeRaw = spec.size === undefined ? { w: DEFAULT_WIDTH, h: DEFAULT_HEIGHT } : spec.size
  if (!isPlainObject(sizeRaw) || !isPositiveEvenInt(sizeRaw.w) || !isPositiveEvenInt(sizeRaw.h)) {
    throw new Error(
      `Invalid spec size ${JSON.stringify(spec.size)}: w and h must be positive even integers`,
    )
  }

  const fps = spec.fps === undefined ? DEFAULT_FPS : spec.fps
  if (typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) {
    throw new Error(`Invalid spec fps ${JSON.stringify(spec.fps)}: expected a finite number > 0`)
  }

  const outRaw = overrideOut !== undefined ? overrideOut : spec.out === undefined ? DEFAULT_OUT : spec.out

  const slices = spec.slices.map((item, idx) => {
    const label = `slices[${idx}]`
    if (!isPlainObject(item)) {
      throw new Error(`${label} must be an object { file, start, duration }`)
    }
    if (typeof item.file !== 'string' || !item.file.trim()) {
      throw new Error(`${label}.file must be a non-empty relative path`)
    }
    if (typeof item.start !== 'number' || !Number.isFinite(item.start) || item.start < 0) {
      throw new Error(`${label}.start (${JSON.stringify(item.start)}) must be a finite number >= 0`)
    }
    if (typeof item.duration !== 'number' || !Number.isFinite(item.duration) || item.duration <= 0) {
      throw new Error(`${label}.duration (${JSON.stringify(item.duration)}) must be a finite number > 0`)
    }
    return { file: item.file, start: item.start, duration: item.duration }
  })

  return {
    slices,
    width: sizeRaw.w,
    height: sizeRaw.h,
    fps,
    outRaw,
  }
}

function renameSyncWithRetry(src, dest) {
  for (let i = 0; ; i++) {
    try {
      renameSync(src, dest)
      return
    } catch (err) {
      if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        throw err
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
}

/**
 * Deterministically trims, VFR-to-CFR normalizes, scales/pads, and concatenates multi-clip
 * recordings into one BT.709 H.264 MP4 inside `projectDir`, atomically landing `out`.
 */
export async function sliceProjectFootage({ projectDir, spec, out }) {
  const realRoot = resolveRealProjectDir(projectDir)
  const parsed = loadAndValidateSpec(spec, out)
  const outInfo = resolveContainedOutputFile(realRoot, parsed.outRaw)

  const probeCache = new Map()
  const resolvedSlices = parsed.slices.map((slice, idx) => {
    const { rel, realPath } = resolveContainedInputFile(realRoot, slice.file, `slices[${idx}].file`)
    let probe = probeCache.get(realPath)
    if (!probe) {
      probe = probeClip(realPath, rel, false)
      probeCache.set(realPath, probe)
    }
    if (slice.start + slice.duration > probe.probedDuration + DURATION_TOLERANCE_SEC) {
      throw new Error(
        `Slice "${rel}" [${slice.start}, ${(slice.start + slice.duration).toFixed(3)}s] exceeds probed duration ${probe.probedDuration.toFixed(3)}s`,
      )
    }
    const targetFrames = Math.max(1, Math.round(slice.duration * parsed.fps))
    return {
      ...slice,
      rel,
      realPath,
      targetFrames,
      probedDuration: probe.probedDuration,
    }
  })

  const outTemp = join(
    dirname(outInfo.outPath),
    `.${basename(outInfo.outPath)}.${process.pid}-${++tempSeq}.tmp.mp4`,
  )

  const inputArgs = resolvedSlices.flatMap((s) => {
    const readWindow = Number((s.duration + 0.25).toFixed(6))
    return ['-ss', String(s.start), '-t', String(readWindow), '-i', s.realPath]
  })

  const perSliceFilters = resolvedSlices.map(
    (s, i) =>
      `[${i}:v]fps=${parsed.fps},trim=end_frame=${s.targetFrames},setpts=PTS-STARTPTS,` +
      `scale=${parsed.width}:${parsed.height}:force_original_aspect_ratio=decrease,` +
      `pad=${parsed.width}:${parsed.height}:(ow-iw)/2:(oh-ih)/2:color=#07080B,` +
      `setsar=1,format=yuv420p[s${i}]`,
  )
  const concatFilter = `${resolvedSlices.map((_, i) => `[s${i}]`).join('')}concat=n=${resolvedSlices.length}:v=1:a=0[v]`
  const filterComplex = [...perSliceFilters, concatFilter].join(';')
  const cfrModeArgs = detectCfrModeArgs()

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...inputArgs,
    '-filter_complex',
    filterComplex,
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    '-r',
    String(parsed.fps),
    ...cfrModeArgs,
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-bsf:v',
    'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    outTemp,
  ]

  try {
    execFileSync('ffmpeg', ffmpegArgs, {
      encoding: 'utf8',
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    })

    const tmpStat = statSync(outTemp)
    if (!tmpStat.isFile() || tmpStat.size <= 0) {
      throw new Error(`ffmpeg produced an empty output file for "${outInfo.rel}"`)
    }

    const outProbe = probeClip(outTemp, outInfo.rel, true)
    const expectedFrames = resolvedSlices.reduce((sum, s) => sum + s.targetFrames, 0)
    const actualFrames = outProbe.frames ?? expectedFrames

    renameSyncWithRetry(outTemp, outInfo.outPath)

    return {
      outPath: outInfo.outPath,
      outFile: outInfo.rel,
      width: parsed.width,
      height: parsed.height,
      fps: parsed.fps,
      duration: outProbe.probedDuration,
      frames: actualFrames,
      slices: resolvedSlices.length,
    }
  } catch (err) {
    rmSync(outTemp, { force: true })
    if (err?.stderr) {
      const detail = String(err.stderr).trim()
      if (detail) throw new Error(`ffmpeg failed building "${outInfo.rel}": ${detail}`)
    }
    throw err
  }
}

function parseCliArgs(argv) {
  let projectDir
  let specPath
  let out
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const take = (flag) => {
      if (arg === flag) {
        if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`)
        return argv[++i]
      }
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
      return undefined
    }
    const p = take('--project')
    if (p !== undefined) {
      projectDir = p
      continue
    }
    const s = take('--spec')
    if (s !== undefined) {
      specPath = s
      continue
    }
    const o = take('--out')
    if (o !== undefined) {
      out = o
      continue
    }
    throw new Error(`Unknown or unexpected argument: ${arg}`)
  }
  if (!projectDir || !specPath) {
    throw new Error('Usage: node slice-footage.mjs --project <dir> --spec <spec.json> [--out footage-base.mp4]')
  }
  return { projectDir, specPath, out }
}

const isCliEntry = (() => {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isCliEntry) {
  try {
    const { projectDir, specPath, out } = parseCliArgs(process.argv.slice(2))
    const resolvedSpec = existsSync(resolve(specPath))
      ? resolve(specPath)
      : resolve(projectDir, specPath)
    const result = await sliceProjectFootage({ projectDir, spec: resolvedSpec, out })
    console.log(
      `Wrote ${result.outFile} (${result.frames} frames, ${result.duration.toFixed(3)}s, ${result.width}x${result.height} @ ${result.fps} fps)`,
    )
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = /Usage:|Unknown or unexpected|Missing value/.test(String(err?.message ?? '')) ? 2 : 1
  }
}

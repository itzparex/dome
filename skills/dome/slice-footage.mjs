#!/usr/bin/env node
// Deterministic multi-recording trim/normalize/concat, look/reframe, VO extraction, and ducked audio mixer for DOME Projects (ADR 0009).
// CLI:
//   node skills/dome/slice-footage.mjs --project <dir> --spec <spec.json> [--out footage-base.mp4] [--look <preset>] [--reframe <mode>] [--extract-vo <rel>] [--clean-audio]
//   node skills/dome/slice-footage.mjs --project <dir> --duck-music <music> --vo <vo> --duration <sec> [--clean-vo <rel>] --out <rel>
// Exports: sliceProjectFootage({ projectDir, spec, out, ... }), mixDuckedAudio({ projectDir, musicFile, voFile, duration, out, cleanVoOut })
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
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_BUFFER = 64 * 1024 * 1024
const FFPROBE_TIMEOUT_MS = 30_000
const FFMPEG_TIMEOUT_MS = 300_000
const DURATION_TOLERANCE_SEC = 0.05
const DEFAULT_WIDTH = 1920
const DEFAULT_HEIGHT = 1080
const DEFAULT_FPS = 30
const DEFAULT_OUT = 'footage-base.mp4'

const LOOK_FILTERS = {
  'clean-tech': 'eq=contrast=1.05:saturation=1.06:brightness=0.01,unsharp=3:3:0.35:3:3:0.0',
  'warm-film': 'eq=contrast=1.06:saturation=1.08,colorbalance=rs=0.06:gs=0.02:bs=-0.05:rm=0.04:bm=-0.04',
  'teal-orange': 'colorbalance=rs=-0.08:gs=0.02:bs=0.09:rh=0.08:gh=0.02:bh=-0.06,eq=contrast=1.07:saturation=1.10',
  'cold-noir': 'eq=contrast=1.14:saturation=0.55:brightness=-0.02,colorbalance=rs=-0.05:gs=0.0:bs=0.08:rm=-0.03:bm=0.06',
  'high-contrast-bw': 'hue=s=0,eq=contrast=1.22:brightness=-0.01',
}

const REFRAME_MODES = new Set(['blurred-glass', 'cover-crop', 'stacked-split'])

const AUDIO_ENCODE_BY_EXT = {
  '.wav': ['-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-f', 'wav'],
  '.mp3': ['-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-f', 'mp3'],
  '.m4a': ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart', '-f', 'mp4'],
  '.aac': ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-f', 'adts'],
  '.ogg': ['-c:a', 'libvorbis', '-q:a', '5', '-ar', '48000', '-ac', '2', '-f', 'ogg'],
  '.flac': ['-c:a', 'flac', '-ar', '48000', '-ac', '2', '-f', 'flac'],
}

const CLEAN_SPEECH_CHAIN =
  'highpass=f=80,lowpass=f=12000,afftdn=nf=-25,acompressor=threshold=0.1:ratio=3:attack=5:release=60,alimiter=limit=0.95'

const STEREO_PAN = 'pan=stereo|FL=FL+FC+0.707*SL+0.707*BL|FR=FR+FC+0.707*SR+0.707*BR,aresample=48000'

let tempSeq = 0
let cachedCfrModeArgs = null

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPositiveEvenInt = (n) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n % 2 === 0
const pathCompareKey = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p)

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
  return { rel, realPath, dev: realStat.dev, ino: realStat.ino }
}

function resolveContainedOutputFile(realRoot, rawOut, label = 'out') {
  const rel = assertRelativeInProjectPath(rawOut, label)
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

  let resolvedExisting = null
  let existingStat = null
  if (existsSync(outPath)) {
    try {
      resolvedExisting = realpathSync(outPath)
      existingStat = statSync(resolvedExisting)
    } catch {
      resolvedExisting = null
    }
  }
  return { rel, outPath, resolvedExisting, existingStat }
}

function assertOutputDoesNotCollideWithInputs(outInfo, inputs, label = 'out') {
  const outKey = pathCompareKey(outInfo.outPath)
  const existingKey = outInfo.resolvedExisting ? pathCompareKey(outInfo.resolvedExisting) : null
  for (const inp of inputs) {
    const inpKey = pathCompareKey(inp.realPath)
    if (outKey === inpKey || existingKey === inpKey) {
      throw new Error(
        `Refusing to overwrite input file "${inp.rel}" with ${label} "${outInfo.rel}" (non-destructive collision check)`,
      )
    }
    if (
      outInfo.existingStat &&
      typeof inp.ino === 'number' &&
      inp.ino > 0 &&
      outInfo.existingStat.dev === inp.dev &&
      outInfo.existingStat.ino === inp.ino
    ) {
      throw new Error(
        `Refusing to overwrite input file "${inp.rel}" with ${label} "${outInfo.rel}" (hardlink/inode collision)`,
      )
    }
  }
}

function assertAudioExtension(rel, label) {
  const ext = extname(rel).toLowerCase()
  const encodeArgs = AUDIO_ENCODE_BY_EXT[ext]
  if (!encodeArgs) {
    throw new Error(
      `Unsupported audio extension "${ext}" for ${label} "${rel}": expected ${Object.keys(AUDIO_ENCODE_BY_EXT).join(', ')}`,
    )
  }
  return { ext, encodeArgs }
}

function probeMedia(realPath, relLabel, { requireVideo = false, requireAudio = false, countFrames = false } = {}) {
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
    throw new Error(`ffprobe failed on "${relLabel}": ${detail}`)
  }

  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch (err) {
    throw new Error(`ffprobe returned invalid JSON for "${relLabel}": ${err.message}`)
  }

  const streams = Array.isArray(parsed?.streams) ? parsed.streams : []
  const videoStream = streams.find((s) => s && s.codec_type === 'video') ?? null
  const audioStream = streams.find((s) => s && s.codec_type === 'audio') ?? null
  if (requireVideo && !videoStream) {
    throw new Error(`Clip "${relLabel}" has no video stream`)
  }
  if (requireAudio && !audioStream) {
    throw new Error(`Audio file "${relLabel}" has no audio stream`)
  }

  const primaryStream = requireAudio ? audioStream : (videoStream ?? audioStream)
  const streamDur = Number(primaryStream?.duration)
  const fmtDur = Number(parsed?.format?.duration)
  const probedDuration =
    Number.isFinite(streamDur) && streamDur > 0
      ? streamDur
      : Number.isFinite(fmtDur) && fmtDur > 0
        ? fmtDur
        : Number.NaN
  if (!Number.isFinite(probedDuration) || probedDuration <= 0) {
    throw new Error(`Media "${relLabel}" has no measurable duration`)
  }

  const nbFramesRaw = Number(videoStream?.nb_read_frames ?? videoStream?.nb_frames)
  const frames = Number.isFinite(nbFramesRaw) && nbFramesRaw > 0 ? nbFramesRaw : null
  return { probedDuration, videoStream, audioStream, hasAudio: Boolean(audioStream), frames }
}

function loadAndValidateSpec(rawSpec, overrides = {}) {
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

  const look = overrides.look !== undefined ? overrides.look : spec.look
  if (look !== undefined) {
    if (typeof look !== 'string' || !Object.hasOwn(LOOK_FILTERS, look)) {
      throw new Error(`Invalid look ${JSON.stringify(look)}: expected one of ${Object.keys(LOOK_FILTERS).join(', ')}`)
    }
  }

  let reframeRaw = overrides.reframe !== undefined ? overrides.reframe : spec.reframe
  let topClipRaw = overrides.topClip !== undefined ? overrides.topClip : spec.topClip
  let bottomClipRaw = overrides.bottomClip !== undefined ? overrides.bottomClip : spec.bottomClip
  if (isPlainObject(reframeRaw)) {
    if (topClipRaw === undefined && reframeRaw.topClip !== undefined) topClipRaw = reframeRaw.topClip
    if (bottomClipRaw === undefined && reframeRaw.bottomClip !== undefined) bottomClipRaw = reframeRaw.bottomClip
    reframeRaw = reframeRaw.mode
  }
  if (reframeRaw !== undefined) {
    if (typeof reframeRaw !== 'string' || !REFRAME_MODES.has(reframeRaw)) {
      throw new Error(`Invalid reframe ${JSON.stringify(reframeRaw)}: expected one of ${[...REFRAME_MODES].join(', ')}`)
    }
  }
  if (topClipRaw !== undefined && (typeof topClipRaw !== 'string' || !topClipRaw.trim())) {
    throw new Error('topClip must be a non-empty relative path inside the Project folder')
  }
  if (bottomClipRaw !== undefined && (typeof bottomClipRaw !== 'string' || !bottomClipRaw.trim())) {
    throw new Error('bottomClip must be a non-empty relative path inside the Project folder')
  }

  const extractVoRaw = overrides.extractVo !== undefined ? overrides.extractVo : spec.extractVo
  if (extractVoRaw !== undefined && (typeof extractVoRaw !== 'string' || !extractVoRaw.trim())) {
    throw new Error('extractVo must be a non-empty relative path inside the Project folder')
  }
  const cleanAudioRaw = overrides.cleanAudio !== undefined ? overrides.cleanAudio : spec.cleanAudio
  if (cleanAudioRaw !== undefined && typeof cleanAudioRaw !== 'boolean') {
    throw new Error(`cleanAudio must be a boolean, got ${JSON.stringify(cleanAudioRaw)}`)
  }

  const outRaw = overrides.out !== undefined ? overrides.out : spec.out === undefined ? DEFAULT_OUT : spec.out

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
    look,
    reframe: reframeRaw,
    topClipRaw,
    bottomClipRaw,
    extractVoRaw,
    cleanAudio: Boolean(cleanAudioRaw),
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

function buildReframeVideoStage(i, inputIndex, targetFrames, fps, width, height, reframe, topInputIdx, botInputIdx) {
  const normCore = `fps=${fps},trim=end_frame=${targetFrames},setpts=PTS-STARTPTS`
  if (!reframe) {
    return (
      `[${inputIndex}:v]${normCore},` +
      `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#07080B,` +
      `setsar=1,format=yuv420p[s${i}]`
    )
  }
  if (reframe === 'cover-crop') {
    return (
      `[${inputIndex}:v]${normCore},` +
      `scale=${width}:${height}:force_original_aspect_ratio=increase,` +
      `crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2,` +
      `setsar=1,format=yuv420p[s${i}]`
    )
  }
  if (reframe === 'blurred-glass') {
    return (
      `[${inputIndex}:v]${normCore},split=2[bg${i}_in][fg${i}_in];` +
      `[bg${i}_in]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2,gblur=sigma=28,eq=brightness=-0.12,setsar=1[bg${i}];` +
      `[fg${i}_in]scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fg${i}];` +
      `[bg${i}][fg${i}]overlay=(main_w-overlay_w)/2:(main_h-overlay_h)/2,setsar=1,format=yuv420p[s${i}]`
    )
  }
  // stacked-split
  const topH = 2 * Math.floor(height / 4)
  const botH = height - topH
  if (topInputIdx !== null || botInputIdx !== null) {
    const tIdx = topInputIdx !== null ? topInputIdx : inputIndex
    const bIdx = botInputIdx !== null ? botInputIdx : inputIndex
    return (
      `[${tIdx}:v]${normCore},scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}:(iw-${width})/2:(ih-${topH})/2,setsar=1[top${i}];` +
      `[${bIdx}:v]${normCore},scale=${width}:${botH}:force_original_aspect_ratio=increase,crop=${width}:${botH}:(iw-${width})/2:(ih-${botH})/2,setsar=1[bot${i}];` +
      `[top${i}][bot${i}]vstack=inputs=2,setsar=1,format=yuv420p[s${i}]`
    )
  }
  // Upper/lower crop fallback from the slice itself
  return (
    `[${inputIndex}:v]${normCore},split=2[u${i}_in][l${i}_in];` +
    `[u${i}_in]crop=iw:max(2\\,trunc(ih*0.65/2)*2):0:0,scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}:(iw-${width})/2:(ih-${topH})/2,setsar=1[top${i}];` +
    `[l${i}_in]crop=iw:max(2\\,trunc(ih*0.65/2)*2):0:ih-max(2\\,trunc(ih*0.65/2)*2),scale=${width}:${botH}:force_original_aspect_ratio=increase,crop=${width}:${botH}:(iw-${width})/2:(ih-${botH})/2,setsar=1[bot${i}];` +
    `[top${i}][bot${i}]vstack=inputs=2,setsar=1,format=yuv420p[s${i}]`
  )
}

/**
 * Deterministically trims, VFR-to-CFR normalizes, optionally reframes/grades, concatenates
 * multi-clip recordings into one BT.709 H.264 MP4 inside `projectDir`, and optionally
 * extracts frame-synced concatenated audio (`extractVo`), landing outputs atomically.
 */
export async function sliceProjectFootage({
  projectDir,
  spec,
  out,
  look,
  reframe,
  topClip,
  bottomClip,
  extractVo,
  cleanAudio,
}) {
  const realRoot = resolveRealProjectDir(projectDir)
  const parsed = loadAndValidateSpec(spec, { out, look, reframe, topClip, bottomClip, extractVo, cleanAudio })
  const outInfo = resolveContainedOutputFile(realRoot, parsed.outRaw, 'out')

  let voInfo = null
  let voCodec = null
  if (parsed.extractVoRaw !== undefined) {
    voInfo = resolveContainedOutputFile(realRoot, parsed.extractVoRaw, 'extractVo')
    if (pathCompareKey(voInfo.outPath) === pathCompareKey(outInfo.outPath)) {
      throw new Error(`extractVo "${voInfo.rel}" cannot target the same file as out "${outInfo.rel}"`)
    }
  }

  const probeCache = new Map()
  const probeInputOnce = (rawFile, label) => {
    const inp = resolveContainedInputFile(realRoot, rawFile, label)
    let probe = probeCache.get(inp.realPath)
    if (!probe) {
      probe = probeMedia(inp.realPath, inp.rel, { requireVideo: true })
      probeCache.set(inp.realPath, probe)
    }
    return { ...inp, probe }
  }

  const allInputs = []
  const resolvedSlices = parsed.slices.map((slice, idx) => {
    const { rel, realPath, dev, ino, probe } = probeInputOnce(slice.file, `slices[${idx}].file`)
    allInputs.push({ rel, realPath, dev, ino })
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
      hasAudio: probe.hasAudio,
      probedDuration: probe.probedDuration,
    }
  })

  const maxSliceDur = Math.max(...resolvedSlices.map((s) => s.duration))
  const resolvedTopClip = parsed.topClipRaw ? probeInputOnce(parsed.topClipRaw, 'topClip') : null
  const resolvedBottomClip = parsed.bottomClipRaw ? probeInputOnce(parsed.bottomClipRaw, 'bottomClip') : null
  if (resolvedTopClip) {
    allInputs.push(resolvedTopClip)
    if (resolvedTopClip.probe.probedDuration + DURATION_TOLERANCE_SEC < maxSliceDur) {
      throw new Error(`topClip "${resolvedTopClip.rel}" (${resolvedTopClip.probe.probedDuration.toFixed(3)}s) is shorter than max slice duration ${maxSliceDur.toFixed(3)}s`)
    }
  }
  if (resolvedBottomClip) {
    allInputs.push(resolvedBottomClip)
    if (resolvedBottomClip.probe.probedDuration + DURATION_TOLERANCE_SEC < maxSliceDur) {
      throw new Error(`bottomClip "${resolvedBottomClip.rel}" (${resolvedBottomClip.probe.probedDuration.toFixed(3)}s) is shorter than max slice duration ${maxSliceDur.toFixed(3)}s`)
    }
  }

  assertOutputDoesNotCollideWithInputs(outInfo, allInputs, 'out')
  if (voInfo) {
    assertOutputDoesNotCollideWithInputs(voInfo, allInputs, 'extractVo')
    voCodec = assertAudioExtension(voInfo.rel, 'extractVo')
  }

  const outTemp = join(
    dirname(outInfo.outPath),
    `.${basename(outInfo.outPath)}.${process.pid}-${++tempSeq}.tmp.mp4`,
  )
  const voTemp = voInfo
    ? join(dirname(voInfo.outPath), `.${basename(voInfo.outPath)}.${process.pid}-${++tempSeq}.tmp${voCodec.ext}`)
    : null

  const inputArgs = []
  let nextInputIdx = 0
  const sliceEntries = resolvedSlices.map((s) => {
    const readWindow = Number((s.duration + 0.25).toFixed(6))
    const inputIndex = nextInputIdx++
    inputArgs.push('-ss', String(s.start), '-t', String(readWindow), '-i', s.realPath)
    let topIdx = null
    let botIdx = null
    if (parsed.reframe === 'stacked-split' && resolvedTopClip) {
      topIdx = nextInputIdx++
      inputArgs.push('-ss', '0', '-t', String(readWindow), '-i', resolvedTopClip.realPath)
    }
    if (parsed.reframe === 'stacked-split' && resolvedBottomClip) {
      botIdx = nextInputIdx++
      inputArgs.push('-ss', '0', '-t', String(readWindow), '-i', resolvedBottomClip.realPath)
    }
    return { ...s, inputIndex, topIdx, botIdx }
  })

  const perSliceFilters = sliceEntries.map((s, i) =>
    buildReframeVideoStage(
      i,
      s.inputIndex,
      s.targetFrames,
      parsed.fps,
      parsed.width,
      parsed.height,
      parsed.reframe,
      s.topIdx,
      s.botIdx,
    ),
  )
  const lookChain = parsed.look ? LOOK_FILTERS[parsed.look] : null
  const concatVideoOutLabel = lookChain ? '[v_prelook]' : '[v]'
  const concatFilter = `${sliceEntries.map((_, i) => `[s${i}]`).join('')}concat=n=${sliceEntries.length}:v=1:a=0${concatVideoOutLabel}`
  const filterParts = [...perSliceFilters, concatFilter]
  if (lookChain) {
    filterParts.push(`[v_prelook]${lookChain},format=yuv420p[v]`)
  }

  if (voInfo) {
    for (let i = 0; i < sliceEntries.length; i++) {
      const s = sliceEntries[i]
      const exactDur = Number((s.targetFrames / parsed.fps).toFixed(6))
      if (s.hasAudio) {
        filterParts.push(
          `[${s.inputIndex}:a]${STEREO_PAN},apad,atrim=0:${exactDur},asetpts=PTS-STARTPTS[a${i}]`,
        )
      } else {
        filterParts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${exactDur},asetpts=PTS-STARTPTS[a${i}]`)
      }
    }
    const aoTarget = parsed.cleanAudio ? '[ao_raw]' : '[ao]'
    filterParts.push(
      `${sliceEntries.map((_, i) => `[a${i}]`).join('')}concat=n=${sliceEntries.length}:v=0:a=1${aoTarget}`,
    )
    if (parsed.cleanAudio) {
      filterParts.push(`[ao_raw]${CLEAN_SPEECH_CHAIN}[ao]`)
    }
  }

  const filterComplex = filterParts.join(';')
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
    ...(voInfo && voTemp ? ['-map', '[ao]', ...voCodec.encodeArgs, voTemp] : []),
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

    const outProbe = probeMedia(outTemp, outInfo.rel, { requireVideo: true, countFrames: true })
    const expectedFrames = resolvedSlices.reduce((sum, s) => sum + s.targetFrames, 0)
    const actualFrames = outProbe.frames ?? expectedFrames

    let extractVoDuration
    if (voInfo && voTemp) {
      const voStat = statSync(voTemp)
      if (!voStat.isFile() || voStat.size <= 0) {
        throw new Error(`ffmpeg produced an empty extracted audio file for "${voInfo.rel}"`)
      }
      const voProbe = probeMedia(voTemp, voInfo.rel, { requireAudio: true })
      extractVoDuration = voProbe.probedDuration
    }

    renameSyncWithRetry(outTemp, outInfo.outPath)
    if (voInfo && voTemp) {
      renameSyncWithRetry(voTemp, voInfo.outPath)
    }

    return {
      outPath: outInfo.outPath,
      outFile: outInfo.rel,
      width: parsed.width,
      height: parsed.height,
      fps: parsed.fps,
      duration: outProbe.probedDuration,
      frames: actualFrames,
      slices: resolvedSlices.length,
      ...(voInfo
        ? {
            extractVoPath: voInfo.outPath,
            extractVoFile: voInfo.rel,
            extractVoDuration,
          }
        : {}),
    }
  } catch (err) {
    rmSync(outTemp, { force: true })
    if (voTemp) rmSync(voTemp, { force: true })
    if (err?.stderr) {
      const detail = String(err.stderr).trim()
      if (detail) throw new Error(`ffmpeg failed building "${outInfo.rel}": ${detail}`)
    }
    throw err
  }
}

/**
 * Mixes a music bed (`musicFile`) and voiceover (`voFile`) over `duration` seconds using
 * `afade` + speech-driven `sidechaincompress` ducking, optionally writing cleaned VO to `cleanVoOut`.
 */
export async function mixDuckedAudio({ projectDir, musicFile, voFile, duration, out, cleanVoOut }) {
  const realRoot = resolveRealProjectDir(projectDir)
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Invalid duration ${JSON.stringify(duration)}: expected a finite number > 0`)
  }
  const musicInp = resolveContainedInputFile(realRoot, musicFile, 'musicFile')
  const voInp = resolveContainedInputFile(realRoot, voFile, 'voFile')
  probeMedia(musicInp.realPath, musicInp.rel, { requireAudio: true })
  probeMedia(voInp.realPath, voInp.rel, { requireAudio: true })

  const outInfo = resolveContainedOutputFile(realRoot, out, 'out')
  assertOutputDoesNotCollideWithInputs(outInfo, [musicInp, voInp], 'out')
  const outCodec = assertAudioExtension(outInfo.rel, 'out')

  let cleanVoInfo = null
  let cleanVoCodec = null
  if (cleanVoOut !== undefined) {
    cleanVoInfo = resolveContainedOutputFile(realRoot, cleanVoOut, 'cleanVoOut')
    assertOutputDoesNotCollideWithInputs(cleanVoInfo, [musicInp, voInp], 'cleanVoOut')
    if (pathCompareKey(cleanVoInfo.outPath) === pathCompareKey(outInfo.outPath)) {
      throw new Error(`cleanVoOut "${cleanVoInfo.rel}" cannot target the same file as out "${outInfo.rel}"`)
    }
    cleanVoCodec = assertAudioExtension(cleanVoInfo.rel, 'cleanVoOut')
  }

  const outTemp = join(
    dirname(outInfo.outPath),
    `.${basename(outInfo.outPath)}.${process.pid}-${++tempSeq}.tmp${outCodec.ext}`,
  )
  const cleanTemp = cleanVoInfo
    ? join(
        dirname(cleanVoInfo.outPath),
        `.${basename(cleanVoInfo.outPath)}.${process.pid}-${++tempSeq}.tmp${cleanVoCodec.ext}`,
      )
    : null

  const durStr = Number(duration.toFixed(6))
  const fadeIn = Number(Math.min(0.5, duration / 4).toFixed(4))
  const fadeOut = Number(Math.min(1.0, duration / 3).toFixed(4))
  const fadeOutStart = Number(Math.max(0, duration - fadeOut).toFixed(4))

  const filterParts = [
    `[0:a]${STEREO_PAN},atrim=0:${durStr},asetpts=PTS-STARTPTS,volume=0.35,afade=t=in:st=0:d=${fadeIn}:curve=tri,afade=t=out:st=${fadeOutStart}:d=${fadeOut}:curve=tri[music_bed]`,
    cleanVoInfo
      ? `[1:a]${STEREO_PAN},${CLEAN_SPEECH_CHAIN},asplit=2[vo_clean][vo_norm_src]`
      : `[1:a]${STEREO_PAN},${CLEAN_SPEECH_CHAIN}[vo_norm_src]`,
    `[vo_norm_src]apad,atrim=0:${durStr},asetpts=PTS-STARTPTS,asplit=2[vo_sc_pad][vo_mix_pad]`,
    `[music_bed][vo_sc_pad]sidechaincompress=threshold=0.02:ratio=6:attack=20:release=300:makeup=1[music_ducked]`,
    `[music_ducked][vo_mix_pad]amix=inputs=2:duration=longest:normalize=0,atrim=0:${durStr},alimiter=limit=0.95[mix]`,
  ]

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-stream_loop',
    '-1',
    '-i',
    musicInp.realPath,
    '-i',
    voInp.realPath,
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[mix]',
    ...outCodec.encodeArgs,
    outTemp,
    ...(cleanVoInfo && cleanTemp ? ['-map', '[vo_clean]', ...cleanVoCodec.encodeArgs, cleanTemp] : []),
  ]

  try {
    execFileSync('ffmpeg', ffmpegArgs, {
      encoding: 'utf8',
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    })

    const outStat = statSync(outTemp)
    if (!outStat.isFile() || outStat.size <= 0) {
      throw new Error(`ffmpeg produced an empty output file for "${outInfo.rel}"`)
    }
    const outProbe = probeMedia(outTemp, outInfo.rel, { requireAudio: true })

    if (cleanVoInfo && cleanTemp) {
      const cleanStat = statSync(cleanTemp)
      if (!cleanStat.isFile() || cleanStat.size <= 0) {
        throw new Error(`ffmpeg produced an empty cleaned VO file for "${cleanVoInfo.rel}"`)
      }
      probeMedia(cleanTemp, cleanVoInfo.rel, { requireAudio: true })
    }

    renameSyncWithRetry(outTemp, outInfo.outPath)
    if (cleanVoInfo && cleanTemp) {
      renameSyncWithRetry(cleanTemp, cleanVoInfo.outPath)
    }

    return {
      outPath: outInfo.outPath,
      outFile: outInfo.rel,
      duration: outProbe.probedDuration,
      ...(cleanVoInfo ? { cleanVoPath: cleanVoInfo.outPath, cleanVoFile: cleanVoInfo.rel } : {}),
    }
  } catch (err) {
    rmSync(outTemp, { force: true })
    if (cleanTemp) rmSync(cleanTemp, { force: true })
    if (err?.stderr) {
      const detail = String(err.stderr).trim()
      if (detail) throw new Error(`ffmpeg failed mixing "${outInfo.rel}": ${detail}`)
    }
    throw err
  }
}

const USAGE =
  'Usage:\n' +
  '  node slice-footage.mjs --project <dir> --spec <spec.json> [--out footage-base.mp4] [--look <preset>] [--reframe <mode>] [--top-clip <rel>] [--bottom-clip <rel>] [--extract-vo <rel>] [--clean-audio]\n' +
  '  node slice-footage.mjs --project <dir> --duck-music <music> --vo <vo> --duration <sec> [--clean-vo <rel>] --out <rel>'

function parseCliArgs(argv) {
  let projectDir
  let specPath
  let out
  let look
  let reframe
  let topClip
  let bottomClip
  let extractVo
  let cleanAudio
  let duckMusic
  let vo
  let duration
  let cleanVo
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg === '--clean-audio') {
      cleanAudio = true
      continue
    }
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
    const lk = take('--look')
    if (lk !== undefined) {
      look = lk
      continue
    }
    const rf = take('--reframe')
    if (rf !== undefined) {
      reframe = rf
      continue
    }
    const tc = take('--top-clip')
    if (tc !== undefined) {
      topClip = tc
      continue
    }
    const bc = take('--bottom-clip')
    if (bc !== undefined) {
      bottomClip = bc
      continue
    }
    const ev = take('--extract-vo')
    if (ev !== undefined) {
      extractVo = ev
      continue
    }
    const ca = take('--clean-audio')
    if (ca !== undefined) {
      cleanAudio = ca === 'true'
      continue
    }
    const dm = take('--duck-music')
    if (dm !== undefined) {
      duckMusic = dm
      continue
    }
    const voArg = take('--vo')
    if (voArg !== undefined) {
      vo = voArg
      continue
    }
    const durArg = take('--duration')
    if (durArg !== undefined) {
      duration = Number(durArg)
      continue
    }
    const cv = take('--clean-vo')
    if (cv !== undefined) {
      cleanVo = cv
      continue
    }
    throw new Error(`Unknown or unexpected argument: ${arg}`)
  }

  if (help) return { help: true }
  if (!projectDir) throw new Error(USAGE)
  if (duckMusic !== undefined) {
    if (!vo || !Number.isFinite(duration) || duration <= 0 || !out) {
      throw new Error(USAGE)
    }
    return { mode: 'duck', projectDir, musicFile: duckMusic, voFile: vo, duration, out, cleanVoOut: cleanVo }
  }
  if (!specPath) throw new Error(USAGE)
  return { mode: 'slice', projectDir, specPath, out, look, reframe, topClip, bottomClip, extractVo, cleanAudio }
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
    const parsed = parseCliArgs(process.argv.slice(2))
    if (parsed.help) {
      console.log(USAGE)
    } else if (parsed.mode === 'duck') {
      const result = await mixDuckedAudio(parsed)
      console.log(`Wrote ${result.outFile} (${result.duration.toFixed(3)}s)`)
    } else {
      const resolvedSpec = existsSync(resolve(parsed.specPath))
        ? resolve(parsed.specPath)
        : resolve(parsed.projectDir, parsed.specPath)
      const result = await sliceProjectFootage({
        projectDir: parsed.projectDir,
        spec: resolvedSpec,
        out: parsed.out,
        look: parsed.look,
        reframe: parsed.reframe,
        topClip: parsed.topClip,
        bottomClip: parsed.bottomClip,
        extractVo: parsed.extractVo,
        cleanAudio: parsed.cleanAudio,
      })
      console.log(
        `Wrote ${result.outFile} (${result.frames} frames, ${result.duration.toFixed(3)}s, ${result.width}x${result.height} @ ${result.fps} fps)`,
      )
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(msg)
    process.exitCode = /Usage:|Unknown or unexpected|Missing value/.test(msg) ? 2 : 1
  }
}

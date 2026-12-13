#!/usr/bin/env node
// The skill's final check: node check-scenes.mjs <project folder> [<stills folder>] [--at=<t>,<t>...] [--strict-craft]
// Loads each Scene of project.json by itself (Tier 1 .json browserless with full Verifier schema + blank/audio parity;
// Tier 2 .js/.mjs/.html via Playwright or browser fallback) and prints PASS or FAIL per Scene plus anti-slop craft WARN lines.
// Exits 1 when any hard check fails (or when --strict-craft is passed with craft warnings), 2 on usage/browser error.
import { execFileSync, execSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, delimiter, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STAND_IN = join(HERE, 'dome-video-stand-in.js')
// The length rule lives here, not inline: the app's viewer and Export count Frames the same way, so a Scene
// is judged by the Frames it ships. sceneLength is the only source of the band and its rounding.
const { frameCount, sceneLength, soloSceneLength } = await import('./scene-frames.mjs')
const { resolveDomeHome, verifyProjectPlan } = await import('./manage-style.mjs')
const LIMIT = 15_000 // DOME waits this long for window.ready
const DOME_VIDEO_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["']\/dome-video\.js(?:\?[^"']*)?["']/i
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v'])
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'])
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const SKIP_WALK_DIRS = new Set(['node_modules', 'output'])
const VO_WORDS = new Set(['vo', 'voiceover'])
const SILENT_DB_THRESHOLD = -60
const MIN_WCAG_CONTRAST = 3.0
const DURATION_EPS = 1e-6

const quit = (message) => {
  writeSync(2, `${message}\n`) // sync: process.exit can cut off an async write to a pipe (macOS)
  process.exit(2)
}

const USAGE = 'Usage: node check-scenes.mjs <project folder> [<stills folder>] [--at=<t>,<t>...] [--strict-craft]'
const argv = process.argv.slice(2)
const unknownFlag = argv.find((a) => a.startsWith('--') && !a.startsWith('--at=') && a !== '--strict-craft')
if (unknownFlag) quit(USAGE)
const strictCraft = argv.includes('--strict-craft')
const [dirArg, outArg] = argv.filter((a) => !a.startsWith('--'))
const atArg = argv.find((a) => a.startsWith('--at='))
// Extra still times (the beats a Scene animates), in Scene seconds.
const at = atArg ? atArg.slice(5).split(',').map(Number) : []
if (!dirArg || at.some((t) => !Number.isFinite(t) || t < 0)) quit(USAGE)
const dir = resolve(dirArg)
let realDir
try {
  realDir = realpathSync(dir)
} catch (e) {
  quit(`Cannot access ${dir}: ${e.message}`)
}
const domeHome = resolveDomeHome()

let project
try {
  project = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'))
} catch (e) {
  quit(`Cannot read ${join(dir, 'project.json')}: ${e.message}`)
}
const { size, fps, scenes } = project ?? {}
if (!size || !fps || !Array.isArray(scenes) || !scenes.length) quit('project.json needs size, fps and scenes')
const hasTransitions = Array.isArray(project.transitions) && project.transitions.length === scenes.length - 1
const transitionDuration = (t) => (t && typeof t === 'object' && typeof t.duration === 'number' ? t.duration : Number.NaN)
// DOME's rule (parseProject): every file project.json names stays inside the Project folder.
const outside = (f) => typeof f !== 'string' || !f || f.startsWith('/') || f.includes('\\') || f.split('/').includes('..')
const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (n) => typeof n === 'number' && Number.isFinite(n)
const isEvenPositiveInt = (n) => Number.isInteger(n) && n > 0 && n % 2 === 0
const isTier1SceneFile = (f) => typeof f === 'string' && f.toLowerCase().endsWith('.json')
const isTier2ModuleFile = (f) => typeof f === 'string' && /\.(?:mjs|js)$/i.test(f)
const hasRenderFrameSource = (htmlSource) =>
  /\b(?:window\.|self\.|globalThis\.)?renderFrame\s*=|\bfunction\s+renderFrame\b/.test(htmlSource)
const normalizeRef = (f) => f.trim().replace(/^\.\//, '')

const MAX_TIER2_SCENES = 2
const htmlSources = new Map()
for (const f of scenes) {
  if (typeof f === 'string' && !outside(f) && /\.html?$/i.test(f)) {
    const full = join(dir, f)
    if (existsSync(full)) {
      try {
        htmlSources.set(f, readFileSync(full, 'utf8'))
      } catch {}
    }
  }
}
const RESERVED_APP_JSON_FILES = new Set(['project.json', 'notes.json', 'assets.json'])
const hasTier1Scene = scenes.some((s) => isTier1SceneFile(s) && !RESERVED_APP_JSON_FILES.has(s.toLowerCase()))
const tier2Scenes = hasTier1Scene
  ? scenes.filter((s) => !isTier1SceneFile(s))
  : scenes.filter((s) => isTier2ModuleFile(s) || (htmlSources.has(s) && hasRenderFrameSource(htmlSources.get(s))))
if (tier2Scenes.length > MAX_TIER2_SCENES) {
  console.log(
    `FAIL project.json\n  at most ${MAX_TIER2_SCENES} Tier 2 escape-hatch Scenes are allowed per video (found ${tier2Scenes.length}: ${tier2Scenes.join(', ')})`,
  )
  console.log('1 failed')
  process.exit(1)
}

const PROJECT_STYLES = ['screen-share-promo', 'kinetic-typography', 'aroll-broll-captions']
if (project.style !== undefined) {
  if (typeof project.style !== 'string' || !PROJECT_STYLES.includes(project.style)) {
    console.log(
      `FAIL project.json\n  project.json: "style" must be one of ${PROJECT_STYLES.join(', ')}, got ${JSON.stringify(project.style)}`,
    )
    console.log('1 failed')
    process.exit(1)
  }
}

function resolveInsideFile(raw) {
  if (typeof raw !== 'string') return null
  const ref = normalizeRef(raw)
  if (!ref || outside(ref)) return null
  const full = join(dir, ref)
  try {
    const lst = lstatSync(full)
    if (!lst) return null
    const real = realpathSync(full)
    if (!real.startsWith(realDir + sep)) return null
    const st = statSync(real)
    if (!st.isFile()) return null
    return { ref, real, ext: extname(ref).toLowerCase(), size: st.size }
  } catch {
    return null
  }
}

// --- WCAG Color & Contrast Helpers (matching src/main/presets/preset-catalog.ts) ---
const NAMED_COLORS = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  transparent: { r: 0, g: 0, b: 0, a: 0 },
}
const clampChannel = (n) => Math.min(255, Math.max(0, n))
const clampAlpha = (n) => Math.min(1, Math.max(0, n))

function parseRgbPart(raw) {
  const token = raw.trim()
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1))
    return Number.isFinite(pct) ? clampChannel((pct / 100) * 255) : null
  }
  const n = Number(token)
  return Number.isFinite(n) ? clampChannel(n) : null
}

function parseAlphaPart(raw) {
  const token = raw.trim()
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1))
    return Number.isFinite(pct) ? clampAlpha(pct / 100) : null
  }
  const n = Number(token)
  return Number.isFinite(n) ? clampAlpha(n) : null
}

function parseColor(raw) {
  if (typeof raw !== 'string') return null
  const c = raw.trim().toLowerCase()
  if (!c) return null
  if (c in NAMED_COLORS) return { ...NAMED_COLORS[c] }
  const hex = /^#([0-9a-f]+)$/.exec(c)?.[1]
  if (hex) {
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: parseInt(hex[0] + hex[0], 16),
        g: parseInt(hex[1] + hex[1], 16),
        b: parseInt(hex[2] + hex[2], 16),
        a: hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1,
      }
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
      }
    }
    return null
  }
  const rgbBody = /^rgba?\(([^)]+)\)$/.exec(c)?.[1]
  if (rgbBody) {
    const parts = rgbBody.replace(/\s*\/\s*/g, ' ').split(/[\s,]+/).filter(Boolean)
    if (parts.length !== 3 && parts.length !== 4) return null
    const r = parseRgbPart(parts[0])
    const g = parseRgbPart(parts[1])
    const b = parseRgbPart(parts[2])
    if (r === null || g === null || b === null) return null
    let a = 1
    if (parts.length === 4) {
      const pa = parseAlphaPart(parts[3])
      if (pa === null) return null
      a = pa
    }
    return { r, g, b, a }
  }
  return null
}

function relativeLuminance(rgb) {
  const channel = (v) => {
    const s = clampChannel(v) / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b)
}

function contrastRatio(fg, bg) {
  const effectiveFg =
    fg.a < 1
      ? {
          r: fg.r * fg.a + bg.r * (1 - fg.a),
          g: fg.g * fg.a + bg.g * (1 - fg.a),
          b: fg.b * fg.a + bg.b * (1 - fg.a),
        }
      : fg
  const l1 = relativeLuminance(effectiveFg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

// --- Blank-frame color parity (matching src/main/verifier/verifier.ts) ---
function parseColorChannelToken(token) {
  const t = token.trim()
  if (t.endsWith('%')) {
    const pct = Number(t.slice(0, -1))
    return Number.isFinite(pct) ? pct : null
  }
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function parseColorAlphaToken(token) {
  const t = token.trim()
  if (t.endsWith('%')) {
    const pct = Number(t.slice(0, -1))
    return Number.isFinite(pct) ? pct / 100 : null
  }
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function isInvisibleOrBlackColor(raw) {
  const c = raw.trim().toLowerCase()
  if (!c || c === 'black' || c === 'transparent') return true
  const hex = /^#([0-9a-f]+)$/.exec(c)?.[1]
  if (hex) {
    if (hex.length === 3) return hex === '000'
    if (hex.length === 4) return hex[3] === '0' || hex.slice(0, 3) === '000'
    if (hex.length === 6) return hex === '000000'
    if (hex.length === 8) return hex.slice(6, 8) === '00' || hex.slice(0, 6) === '000000'
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(c)?.[1]
  if (rgb) {
    const parts = rgb.replace(/\s*\/\s*/g, ' ').split(/[\s,]+/).filter(Boolean)
    if (parts.length >= 3) {
      if (parts.length >= 4) {
        const a = parseColorAlphaToken(parts[3])
        if (a !== null && a <= 0) return true
      }
      const r = parseColorChannelToken(parts[0])
      const g = parseColorChannelToken(parts[1])
      const b = parseColorChannelToken(parts[2])
      if (r !== null && g !== null && b !== null && r <= 0 && g <= 0 && b <= 0) return true
    }
  }
  const hsl = /^hsla?\(([^)]+)\)$/.exec(c)?.[1]
  if (hsl) {
    const parts = hsl.replace(/\s*\/\s*/g, ' ').split(/[\s,]+/).filter(Boolean)
    if (parts.length >= 3) {
      if (parts.length >= 4) {
        const a = parseColorAlphaToken(parts[3])
        if (a !== null && a <= 0) return true
      }
      const l = parseColorChannelToken(parts[2])
      if (l !== null && l <= 0) return true
    }
  }
  return false
}

function hasVisibleTier1PrimitiveAt(primitives, t, inheritedActive = false) {
  for (const p of primitives) {
    const active = inheritedActive || (typeof p.from === 'number' && typeof p.to === 'number' && p.from <= t && t < p.to)
    if (!active) continue
    if (p.kind === 'image') return true
    if (p.kind === 'text') {
      if (typeof p.props.color === 'string' && !isInvisibleOrBlackColor(p.props.color)) return true
    } else if (p.kind === 'rect') {
      if (typeof p.props.fill === 'string' && !isInvisibleOrBlackColor(p.props.fill)) return true
    } else if (p.kind === 'caption') {
      if (
        (typeof p.props.color === 'string' && !isInvisibleOrBlackColor(p.props.color)) ||
        (typeof p.props.accent === 'string' && !isInvisibleOrBlackColor(p.props.accent)) ||
        (typeof p.props.bg === 'string' && !isInvisibleOrBlackColor(p.props.bg))
      ) {
        return true
      }
    } else if (p.kind === 'callout') {
      if (
        (typeof p.props.color === 'string' && !isInvisibleOrBlackColor(p.props.color)) ||
        (typeof p.props.accent === 'string' && !isInvisibleOrBlackColor(p.props.accent)) ||
        (typeof p.props.bg === 'string' && !isInvisibleOrBlackColor(p.props.bg))
      ) {
        return true
      }
    } else if (p.kind === 'group') {
      const children = p.props.children
      if (Array.isArray(children) && hasVisibleTier1PrimitiveAt(children, t, true)) return true
    }
  }
  return false
}

// --- Read optional assets.json with containment ---
function readOptionalAssetsManifest() {
  const res = resolveInsideFile('assets.json')
  if (!res) return null
  try {
    const parsed = JSON.parse(readFileSync(res.real, 'utf8'))
    if (isPlainObject(parsed) && Array.isArray(parsed.media)) {
      return parsed
    }
  } catch {}
  return null
}

const assetsManifest = readOptionalAssetsManifest()
const manifestMediaByFile = new Map()
if (assetsManifest) {
  for (const m of assetsManifest.media) {
    if (isPlainObject(m) && typeof m.file === 'string') {
      manifestMediaByFile.set(normalizeRef(m.file), m)
    }
  }
}

function kindOfExt(file) {
  const ext = extname(file).toLowerCase()
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (IMAGE_EXT.has(ext)) return 'image'
  return null
}

const ffprobeMediaCache = new Map()
function probeAssetFallback(realPath, kindHint) {
  const key = `${realPath}:${kindHint}`
  if (ffprobeMediaCache.has(key)) return ffprobeMediaCache.get(key)
  let info = { kind: kindHint, duration: null }
  if (kindHint === 'video' || kindHint === 'audio') {
    try {
      const out = execFileSync(
        'ffprobe',
        ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', realPath],
        { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      )
      const parsed = JSON.parse(out)
      const streams = Array.isArray(parsed?.streams) ? parsed.streams : []
      const match = streams.find((s) => s && s.codec_type === kindHint)
      if (!match) {
        info = { kind: null, duration: null }
      } else {
        const fmtDur = Number(parsed?.format?.duration)
        const streamDur = Number(match.duration)
        const d = Number.isFinite(fmtDur) && fmtDur > 0 ? fmtDur : Number.isFinite(streamDur) && streamDur > 0 ? streamDur : Number.NaN
        info = { kind: kindHint, duration: Number.isFinite(d) && d > 0 ? d : null }
      }
    } catch {
      info = { kind: kindHint, duration: null }
    }
  }
  ffprobeMediaCache.set(key, info)
  return info
}

function walkDiskMediaFiles() {
  const found = []
  const seen = new Set([realDir])
  const visit = (curDir, prefix) => {
    let entries
    try {
      entries = readdirSync(curDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of entries) {
      if (d.name.startsWith('.') || SKIP_WALK_DIRS.has(d.name)) continue
      const rel = prefix ? `${prefix}/${d.name}` : d.name
      const full = join(curDir, d.name)
      if (d.isSymbolicLink()) {
        try {
          const st = statSync(full)
          const real = realpathSync(full)
          if (!real.startsWith(realDir + sep)) continue
          if (st.isDirectory()) {
            if (!seen.has(real)) {
              seen.add(real)
              visit(full, rel)
            }
          } else if (st.isFile() && kindOfExt(rel)) {
            found.push(rel)
          }
        } catch {}
      } else if (d.isDirectory()) {
        try {
          const real = realpathSync(full)
          if (!real.startsWith(realDir + sep) || seen.has(real)) continue
          seen.add(real)
          visit(full, rel)
        } catch {}
      } else if (d.isFile() && kindOfExt(rel)) {
        found.push(rel)
      }
    }
  }
  visit(realDir, '')
  return found.sort()
}

function checkVolumedetectSilence(realPath) {
  try {
    const r = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-i', realPath, '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    )
    if (r.error) return `volumedetect failed: ${r.error.message}`
    const combined = `${r.stderr ?? ''}\n${r.stdout ?? ''}`
    if (r.status !== 0) {
      return `volumedetect failed: ${combined.trim() || `ffmpeg exited with status ${r.status}`}`
    }
    const match = /max_volume:\s*([-\d.]+|-inf)\s*dB/i.exec(combined)
    if (!match) return 'volumedetect produced no max_volume reading'
    const raw = match[1].toLowerCase()
    const peakDb = raw === '-inf' ? Number.NEGATIVE_INFINITY : Number(raw)
    if (!Number.isFinite(peakDb) || peakDb <= SILENT_DB_THRESHOLD) {
      return `max_volume ${match[1]} dB <= ${SILENT_DB_THRESHOLD} dB`
    }
    return null
  } catch (err) {
    return `volumedetect failed: ${err instanceof Error ? err.message : String(err)}`
  }
}

function validateProjectTopLevelAndAudio() {
  const errors = []
  for (const key of ['resolutions', 'outputs', 'targets', 'outputSize']) {
    if (key in project) {
      errors.push(`[multi_resolution_plan] plan: one output resolution per plan — forbidden multi-output key "${key}" in project.json`)
    }
  }
  if (!isEvenPositiveInt(size?.w) || !isEvenPositiveInt(size?.h)) {
    errors.push('[project_invalid] project.json: size {w, h} must be positive even numbers')
  }
  if (fps !== 30 && fps !== 60) {
    errors.push(`[project_invalid] project.json: fps must be 30 or 60, got ${JSON.stringify(fps)}`)
  }
  if (project.transitions !== undefined) {
    if (!Array.isArray(project.transitions) || project.transitions.length !== scenes.length - 1) {
      errors.push(
        `[project_invalid] project.json: "transitions" must have ${scenes.length - 1} entries for ${scenes.length} Scenes`,
      )
    } else {
      project.transitions.forEach((t, i) => {
        if (!isPlainObject(t)) {
          errors.push(`[project_invalid] transitions[${i}] must be {kind, duration}`)
          return
        }
        for (const k of Object.keys(t)) {
          if (k !== 'kind' && k !== 'duration') {
            errors.push(`[project_invalid] transitions[${i}] only allows "kind" and "duration", got "${k}"`)
          }
        }
        if (t.kind !== 'crossfade') {
          errors.push(`[project_invalid] transitions[${i}].kind must be "crossfade"`)
        }
        if (!isNum(t.duration) || t.duration <= 0) {
          errors.push(`[project_invalid] transitions[${i}].duration must be a positive number of seconds`)
        }
      })
    }
  }
  if (project.footage !== undefined) {
    if (typeof project.footage !== 'string' || !project.footage.trim() || outside(project.footage)) {
      errors.push(`[project_invalid] project.json: footage "${project.footage}" must be a file inside the Project folder`)
    } else if (!resolveInsideFile(project.footage)) {
      errors.push(`[missing_asset] footage "${project.footage}" is missing from the Project folder`)
    }
  }

  // Audio wiring & silence parity (unwired_voiceover, silent_audio)
  const wiredAudioRefs = new Set()
  for (const a of Array.isArray(project.audio) ? project.audio : []) {
    const res = resolveInsideFile(a?.file)
    if (!res || !AUDIO_EXT.has(res.ext)) continue
    wiredAudioRefs.add(res.ref)
    const entry = manifestMediaByFile.get(res.ref)
    if (entry && entry.kind === 'audio' && typeof entry.loudnessLufs === 'number') {
      if (entry.loudnessLufs <= SILENT_DB_THRESHOLD) {
        errors.push(`[silent_audio] Wired audio "${res.ref}" is silent (${entry.loudnessLufs} LUFS <= ${SILENT_DB_THRESHOLD} LUFS)`)
      }
    } else {
      const reason = checkVolumedetectSilence(res.real)
      if (reason !== null) {
        errors.push(`[silent_audio] Wired audio "${res.ref}" is silent (${reason})`)
      }
    }
  }

  const diskMedia = walkDiskMediaFiles()
  const audioCandidates = new Set(diskMedia.filter((f) => kindOfExt(f) === 'audio'))
  for (const [f, entry] of manifestMediaByFile) {
    if (entry.kind === 'audio') audioCandidates.add(f)
  }
  for (const rel of [...audioCandidates].sort()) {
    const words = basename(rel, extname(rel)).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    if (words.some((w) => VO_WORDS.has(w)) && !wiredAudioRefs.has(rel)) {
      errors.push(`[unwired_voiceover] Voiceover "${rel}" is present in the Project folder but not wired in project.json audio`)
    }
  }
  return errors
}

function validateStyleGatesOnDisk() {
  if (project.style === undefined) return []
  const wiredVideos = new Set()
  const wiredImages = new Set()
  const wiredAudio = new Set()
  const wiredVoiceovers = new Set()
  let hasCaptions = false

  for (const a of Array.isArray(project.audio) ? project.audio : []) {
    const res = resolveInsideFile(a?.file)
    if (!res || !AUDIO_EXT.has(res.ext) || res.size <= 0) continue
    wiredAudio.add(res.ref)
    const words = basename(res.ref, res.ext).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    if (words.some((w) => VO_WORDS.has(w))) wiredVoiceovers.add(res.ref)
  }

  const recordVisual = (raw) => {
    const res = resolveInsideFile(raw)
    if (!res || res.size <= 0) return
    if (VIDEO_EXT.has(res.ext)) wiredVideos.add(res.ref)
    else if (IMAGE_EXT.has(res.ext)) wiredImages.add(res.ref)
  }

  if (typeof project.footage === 'string' && project.footage.trim().length > 0) {
    const res = resolveInsideFile(project.footage)
    if (res && res.size > 0 && VIDEO_EXT.has(res.ext)) wiredVideos.add(res.ref)
  }

  const walkPrimitives = (list) => {
    for (const p of list) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue
      if (p.kind === 'image' && typeof p.props?.src === 'string') {
        recordVisual(p.props.src)
      } else if (p.kind === 'text' && typeof p.props?.text === 'string' && p.props.text.trim().length > 0) {
        hasCaptions = true
      } else if (p.kind === 'caption' && Array.isArray(p.props?.words) && p.props.words.length > 0) {
        hasCaptions = true
      } else if (p.kind === 'callout' && typeof p.props?.title === 'string' && p.props.title.trim().length > 0) {
        hasCaptions = true
      } else if (p.kind === 'group' && Array.isArray(p.props?.children)) {
        walkPrimitives(p.props.children)
      }
    }
  }

  for (const file of scenes) {
    const sceneRes = resolveInsideFile(file)
    if (!sceneRes || sceneRes.size <= 0) continue
    if (isTier1SceneFile(file)) {
      try {
        const parsed = JSON.parse(readFileSync(sceneRes.real, 'utf8'))
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.primitives)) {
          walkPrimitives(parsed.primitives)
        }
      } catch {}
    } else {
      try {
        const src = readFileSync(sceneRes.real, 'utf8')
        for (const m of src.matchAll(/\bdomeVideo\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        for (const m of src.matchAll(/\bopenVideo\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        for (const m of src.matchAll(/\bloadImage\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        if (/\.(?:fillText|strokeText)\s*\(/.test(src)) hasCaptions = true
      } catch {}
    }
  }

  const distinctVisuals = new Set([...wiredVideos, ...wiredImages])
  const errors = []
  if (project.style === 'screen-share-promo') {
    if (wiredVideos.size === 0) {
      errors.push('style "screen-share-promo" requires at least 1 wired video recording/clip via openVideo, domeVideo, Tier 1 image.src, or project.footage')
    }
  } else if (project.style === 'kinetic-typography') {
    if (wiredAudio.size === 0) {
      errors.push('style "kinetic-typography" requires at least 1 wired audio track in project.audio')
    }
    if (!hasCaptions) {
      errors.push('style "kinetic-typography" requires typography/caption text in Scenes (Tier 1 text primitive or Tier 2 fillText/strokeText)')
    }
    if (project.footage !== undefined || wiredVideos.size > 0) {
      errors.push('style "kinetic-typography" forbids video footage — remove project.footage and any video scene references')
    }
  } else if (project.style === 'aroll-broll-captions') {
    if (wiredVoiceovers.size === 0) {
      errors.push('style "aroll-broll-captions" requires at least 1 wired voiceover audio track (filename containing whole word "vo" or "voiceover") in project.audio')
    }
    if (wiredVideos.size === 0) {
      errors.push('style "aroll-broll-captions" requires at least 1 wired A-roll video asset')
    }
    if (distinctVisuals.size < 2) {
      errors.push(`style "aroll-broll-captions" requires at least 2 distinct wired visual assets (A-roll video + at least 1 B-roll video or image cutaway), found ${distinctVisuals.size}`)
    }
    if (!hasCaptions) {
      errors.push('style "aroll-broll-captions" requires captions/text in Scenes (Tier 1 text primitive or Tier 2 fillText/strokeText)')
    }
  }
  return errors
}

const hasDomeVideoScript = (htmlPath) => {
  try {
    return DOME_VIDEO_SCRIPT.test(readFileSync(htmlPath, 'utf8'))
  } catch {
    return false
  }
}

function checkDurationRules(total, index) {
  const errors = []
  const length = sceneLength(total, fps)
  if (!length.ok) {
    errors.push(`${total} s is ${length.frames} Frames; Scenes run 2–6 s (${length.min}–${length.max} F)`)
  } else if (hasTransitions) {
    const overlapIn = index > 0 ? transitionDuration(project.transitions[index - 1]) : 0
    const overlapOut = index < scenes.length - 1 ? transitionDuration(project.transitions[index]) : 0
    const solo = soloSceneLength(total, overlapIn, overlapOut, fps)
    if (!solo.ok) {
      errors.push(
        `${total} s leaves ${solo.solo} s (${solo.soloFrames} solo Frames) after transition overlaps (${overlapIn} s in, ${overlapOut} s out); solo time must be at least ${solo.min} F`,
      )
    }
  }
  return errors
}

// --- Full Tier 1 Scene Schema Validator (matching src/renderer/scene-schema/scene-schema.ts) ---
const CAPTION_PRESETS = ['pop', 'highlight', 'karaoke', 'kinetic-stack', 'keyword-emphasis', 'editorial']
const ENTRANCE_PRESETS = ['slide-snap', 'spring-scale', 'pop']
const MOTION_DIRECTIONS = ['up', 'down', 'left', 'right']
const MOTION_PRESETS = [...ENTRANCE_PRESETS, 'punch-in']
const NON_POP_ENTRANCE_SET = new Set(['slide-snap', 'spring-scale'])
const KINDS = new Set(['text', 'rect', 'image', 'group', 'caption', 'callout'])
const TOP_KEYS = ['version', 'id', 'duration', 'size', 'primitives']
const PRIM_KEYS = ['id', 'kind', 'from', 'to', 'props', 'motion']
const PROP_SPEC = {
  text: { required: ['text', 'x', 'y', 'size', 'color'], optional: [] },
  rect: { required: ['x', 'y', 'w', 'h', 'fill'], optional: [] },
  image: { required: ['src', 'x', 'y', 'w', 'h'], optional: ['trimStart'] },
  group: { required: ['children'], optional: [] },
  caption: { required: ['preset', 'words', 'x', 'y', 'w', 'size', 'color', 'accent'], optional: ['bg', 'align'] },
  callout: { required: ['title', 'x', 'y', 'w', 'color', 'accent', 'bg'], optional: ['subtitle', 'badge', 'h'] },
}
const WORD_REQ_KEYS = ['word', 'start', 'end']
const WORD_ALL_KEYS = new Set([...WORD_REQ_KEYS, 'emphasis'])

const projectCaptionPresets = []
const parsedTier1Scenes = new Map()
const sceneDurations = []

function validateMotion(motion, kind, path, errors, clutter) {
  const push = (at, code, msg) => errors.push({ path: at, code, message: msg })
  if (!isPlainObject(motion)) {
    push(`${path}.motion`, 'bad_motion', 'motion must be an object')
    return
  }
  if (!('preset' in motion) || motion.preset === undefined) {
    push(`${path}.motion.preset`, 'missing_prop', 'motion: required prop "preset" is missing')
    for (const k of Object.keys(motion)) {
      if (k !== 'preset') push(`${path}.motion.${k}`, 'unknown_prop', `motion: unknown prop "${k}"`)
    }
    return
  }
  const preset = motion.preset
  if (typeof preset !== 'string' || !MOTION_PRESETS.includes(preset)) {
    push(
      `${path}.motion.preset`,
      'unknown_preset',
      `motion.preset must be one of ${MOTION_PRESETS.join(', ')}, got ${JSON.stringify(preset)}`,
    )
    return
  }
  if (preset === 'punch-in' && kind !== 'image') {
    push(`${path}.motion`, 'bad_motion_target', 'motion preset "punch-in" is only allowed on image primitives')
  }
  if (NON_POP_ENTRANCE_SET.has(preset)) {
    if (clutter.firstNonPopEntrance === null) {
      clutter.firstNonPopEntrance = preset
    } else if (clutter.firstNonPopEntrance !== preset) {
      push(
        `${path}.motion.preset`,
        'excess_motion_clutter',
        `Scene mixes entrance motions "${clutter.firstNonPopEntrance}" and "${preset}" (at most 1 non-"pop" entrance preset per Scene)`,
      )
    }
  }
  const allowedKeys =
    preset === 'slide-snap'
      ? ['preset', 'direction']
      : preset === 'punch-in'
        ? ['preset', 'zoom', 'focusX', 'focusY']
        : ['preset']
  for (const k of Object.keys(motion)) {
    if (!allowedKeys.includes(k)) {
      push(`${path}.motion.${k}`, 'unknown_prop', `motion(${preset}): unknown prop "${k}"`)
    }
  }
  if (preset === 'slide-snap' && 'direction' in motion && motion.direction !== undefined) {
    if (typeof motion.direction !== 'string' || !MOTION_DIRECTIONS.includes(motion.direction)) {
      push(
        `${path}.motion.direction`,
        'bad_direction',
        `motion.direction must be one of ${MOTION_DIRECTIONS.join(', ')}, got ${JSON.stringify(motion.direction)}`,
      )
    }
  }
  if (preset === 'punch-in') {
    if ('zoom' in motion && motion.zoom !== undefined) {
      if (!isNum(motion.zoom) || motion.zoom <= 1 || motion.zoom > 1.5) {
        push(`${path}.motion.zoom`, 'bad_number', 'motion.zoom must be a finite number in (1, 1.5]')
      }
    }
    for (const axis of ['focusX', 'focusY']) {
      if (axis in motion && motion[axis] !== undefined) {
        const v = motion[axis]
        if (!isNum(v) || v < 0 || v > 1) {
          push(`${path}.motion.${axis}`, 'bad_number', `motion.${axis} must be a finite number in [0, 1]`)
        }
      }
    }
  }
}

function validateCaptionWords(rawWords, path, duration, errors) {
  const push = (at, msg) => errors.push({ path: at, code: 'bad_words', message: msg })
  if (!Array.isArray(rawWords) || rawWords.length === 0) {
    push(`${path}.props.words`, 'words must be a non-empty array of {word, start, end}')
    return
  }
  let prevStart = -Infinity
  rawWords.forEach((item, i) => {
    const itemPath = `${path}.props.words[${i}]`
    if (!isPlainObject(item)) {
      push(itemPath, 'word entry must be an object')
      return
    }
    for (const k of Object.keys(item)) {
      if (!WORD_ALL_KEYS.has(k)) push(`${itemPath}.${k}`, `words[${i}]: unknown key "${k}"`)
    }
    for (const req of WORD_REQ_KEYS) {
      if (!(req in item) || item[req] === undefined) push(`${itemPath}.${req}`, `words[${i}]: missing "${req}"`)
    }
    if ('word' in item && item.word !== undefined && (typeof item.word !== 'string' || !item.word.trim())) {
      push(`${itemPath}.word`, `words[${i}].word must be non-empty text`)
    }
    const start = item.start
    const end = item.end
    const startOk = isNum(start) && start >= 0
    const endOk = isNum(end)
    if ('start' in item && item.start !== undefined && !startOk) {
      push(`${itemPath}.start`, `words[${i}].start must be a finite number >= 0`)
    }
    if ('end' in item && item.end !== undefined && !endOk) {
      push(`${itemPath}.end`, `words[${i}].end must be a finite number`)
    }
    if (startOk && endOk) {
      if (start >= end) {
        push(`${itemPath}.end`, `words[${i}].start (${start}) must be strictly before end (${end})`)
      }
      if (duration !== null && end > duration) {
        push(`${itemPath}.end`, `words[${i}].end (${end}) exceeds Scene duration (${duration})`)
      }
      if (start < prevStart) {
        push(`${itemPath}.start`, `words[${i}].start (${start}) must be monotonic (>= ${prevStart})`)
      }
      prevStart = start
    }
    if ('emphasis' in item && item.emphasis !== undefined && typeof item.emphasis !== 'boolean') {
      push(`${itemPath}.emphasis`, `words[${i}].emphasis must be a boolean`)
    }
  })
}

function validatePrimitive(p, path, sceneFile, errors, seen, clutter, walk) {
  const push = (at, code, msg) => errors.push({ path: at, code, message: msg })
  if (!isPlainObject(p)) {
    push(path, 'bad_primitive', 'primitive must be an object')
    return
  }
  const { id, kind, props } = p
  for (const k of Object.keys(p)) {
    if (!PRIM_KEYS.includes(k)) push(`${path}.${k}`, 'unknown_key', `primitive: unknown key "${k}"`)
  }
  if (typeof id !== 'string' || !id.trim()) {
    push(`${path}.id`, 'bad_id', 'primitive: id must be non-empty text')
  } else {
    const first = seen.get(id)
    if (first !== undefined) push(`${path}.id`, 'duplicate_id', `id "${id}" is already used at ${first}`)
    else seen.set(id, `${path}.id`)
  }
  if (typeof kind !== 'string' || !KINDS.has(kind)) {
    push(`${path}.kind`, 'unknown_kind', `kind must be one of ${[...KINDS].join(', ')}, got ${JSON.stringify(kind)}`)
    return
  }

  let range = walk.range
  if (walk.range) {
    if (p.from !== undefined) push(`${path}.from`, 'inherited_range', 'a group child inherits the group range; drop from')
    if (p.to !== undefined) push(`${path}.to`, 'inherited_range', 'a group child inherits the group range; drop to')
  } else {
    const from = p.from
    const to = p.to
    if (!isNum(from) || from < 0) push(`${path}.from`, 'bad_range', 'from must be seconds, 0 or more')
    if (!isNum(to)) push(`${path}.to`, 'bad_range', 'to must be seconds')
    else {
      if (isNum(from) && from >= to) push(`${path}.to`, 'bad_range', `from (${from}) must be strictly before to (${to})`)
      if (walk.duration !== null && to > walk.duration) {
        push(`${path}.to`, 'time_out_of_range', `to (${to}) is beyond the Scene duration (${walk.duration})`)
      }
      if (isNum(from) && isNum(to) && from >= 0 && from < to) range = [from, to]
    }
  }

  if ('motion' in p && p.motion !== undefined) {
    validateMotion(p.motion, kind, path, errors, clutter)
  }

  if (!isPlainObject(props)) {
    push(`${path}.props`, 'bad_props', 'props must be an object')
    return
  }

  const spec = PROP_SPEC[kind]
  const allowed = new Set([...spec.required, ...spec.optional])
  for (const k of Object.keys(props)) {
    if (!allowed.has(k)) push(`${path}.props.${k}`, 'unknown_prop', `${kind}: unknown prop "${k}"`)
  }
  for (const k of spec.required) {
    if (!(k in props) || props[k] === undefined) {
      push(`${path}.props.${k}`, 'missing_prop', `${kind}: required prop "${k}" is missing`)
    }
  }

  const numProp = (key, positive = false) => {
    if (!(key in props) || props[key] === undefined) return
    const v = props[key]
    if (!isNum(v)) push(`${path}.props.${key}`, 'bad_number', `${key} must be a finite number`)
    else if (positive && v <= 0) push(`${path}.props.${key}`, 'non_positive', `${key} must be greater than 0`)
  }
  const colorProp = (key, required = true) => {
    if (!(key in props) || props[key] === undefined) return
    const v = props[key]
    if (typeof v !== 'string' || !v.trim()) {
      if (required || props[key] !== undefined) push(`${path}.props.${key}`, 'bad_color', `${key} must be non-empty text`)
    }
  }
  const textProp = (key) => {
    if (!(key in props) || props[key] === undefined) return
    const v = props[key]
    if (typeof v !== 'string' || !v.trim()) push(`${path}.props.${key}`, 'bad_text', `${key} must be non-empty text`)
  }

  if (kind === 'text') {
    textProp('text')
    numProp('x')
    numProp('y')
    numProp('size', true)
    colorProp('color')
  } else if (kind === 'rect') {
    numProp('x')
    numProp('y')
    numProp('w', true)
    numProp('h', true)
    colorProp('fill')
  } else if (kind === 'image') {
    numProp('x')
    numProp('y')
    numProp('w', true)
    numProp('h', true)
    let trimStart = 0
    let trimStartValid = true
    if ('trimStart' in props && props.trimStart !== undefined) {
      if (!isNum(props.trimStart) || props.trimStart < 0) {
        push(`${path}.props.trimStart`, 'bad_trim_start', 'trimStart must be a finite number >= 0')
        trimStartValid = false
      } else {
        trimStart = props.trimStart
      }
    }
    if ('src' in props && props.src !== undefined) {
      const src = props.src
      if (typeof src !== 'string' || !src.trim() || outside(src)) {
        push(`${path}.props.src`, 'bad_src', 'src must be a relative path inside the Project folder')
      } else {
        const ref = normalizeRef(src)
        let entry = null
        if (assetsManifest) {
          const m = manifestMediaByFile.get(ref)
          if (!m) {
            push(`${path}.props.src`, 'missing_asset', `src "${src}" is not in the manifest (assets.json)`)
          } else {
            entry = { kind: m.kind, duration: m.duration ?? null }
          }
        } else {
          const resolvedAsset = resolveInsideFile(src)
          if (!resolvedAsset) {
            push(`${path}.props.src`, 'missing_asset', `${path}.props.src "${src}" is missing`)
          } else {
            const k = kindOfExt(resolvedAsset.ref)
            entry = probeAssetFallback(resolvedAsset.real, k)
          }
        }
        if (entry) {
          if (entry.kind !== 'image' && entry.kind !== 'video') {
            push(`${path}.props.src`, 'bad_asset_kind', `src "${src}" is a ${entry.kind ?? 'non-media file'}, expected an image or video`)
          } else if (entry.kind === 'image' && trimStartValid && trimStart > 0) {
            push(`${path}.props.trimStart`, 'bad_trim_start', `still image "${src}" cannot use non-zero trimStart (${trimStart} s)`)
          } else if (
            entry.kind === 'video' &&
            range !== null &&
            (!isNum(entry.duration) || entry.duration + DURATION_EPS < trimStart + (range[1] - range[0]))
          ) {
            const span = range[1] - range[0]
            const need = trimStart + span
            push(
              `${path}.props.src`,
              'asset_too_short',
              isNum(entry.duration)
                ? trimStart > 0
                  ? `video "${src}" runs ${entry.duration} s, shorter than trimStart (${trimStart} s) + primitive length (${span} s) = ${need} s`
                  : `video "${src}" runs ${entry.duration} s, shorter than the primitive's ${span} s`
                : `video "${src}" has no measurable duration; coverage cannot be proven`,
            )
          }
        }
      }
    }
  } else if (kind === 'caption') {
    if ('preset' in props && props.preset !== undefined) {
      const preset = props.preset
      if (typeof preset !== 'string' || !CAPTION_PRESETS.includes(preset)) {
        push(
          `${path}.props.preset`,
          'unknown_preset',
          `caption.preset must be one of ${CAPTION_PRESETS.join(', ')}, got ${JSON.stringify(preset)}`,
        )
      } else {
        projectCaptionPresets.push({ sceneFile, path: `${path}.props.preset`, preset })
        if (clutter.firstCaptionPreset === null) {
          clutter.firstCaptionPreset = preset
        } else if (clutter.firstCaptionPreset !== preset) {
          push(
            `${path}.props.preset`,
            'mixed_caption_presets',
            `Scene mixes caption presets "${clutter.firstCaptionPreset}" and "${preset}" — use one caption preset per Scene`,
          )
        }
      }
    }
    if ('words' in props && props.words !== undefined) {
      validateCaptionWords(props.words, path, walk.duration, errors)
    }
    numProp('x')
    numProp('y')
    numProp('w', true)
    numProp('size', true)
    colorProp('color')
    colorProp('accent')
    colorProp('bg', false)
    if ('align' in props && props.align !== undefined && props.align !== 'left' && props.align !== 'center') {
      push(`${path}.props.align`, 'bad_align', `caption.align must be "left" or "center", got ${JSON.stringify(props.align)}`)
    }
    if (typeof props.color === 'string' && typeof props.bg === 'string') {
      const fg = parseColor(props.color)
      const bg = parseColor(props.bg)
      if (fg && bg && bg.a >= 0.5) {
        const ratio = contrastRatio(fg, bg)
        if (ratio < MIN_WCAG_CONTRAST) {
          push(
            `${path}.props.color`,
            'low_contrast',
            `caption contrast ratio ${ratio.toFixed(2)} between color (${props.color}) and bg (${props.bg}) is below ${MIN_WCAG_CONTRAST.toFixed(1)}`,
          )
        }
      }
    }
  } else if (kind === 'callout') {
    textProp('title')
    textProp('subtitle')
    textProp('badge')
    numProp('x')
    numProp('y')
    numProp('w', true)
    numProp('h', true)
    colorProp('color')
    colorProp('accent')
    colorProp('bg')
    if (typeof props.color === 'string' && typeof props.bg === 'string') {
      const fg = parseColor(props.color)
      const bg = parseColor(props.bg)
      if (fg && bg) {
        const ratio = bg.a === 0 ? 1 : contrastRatio(fg, bg)
        if (ratio < MIN_WCAG_CONTRAST) {
          push(
            `${path}.props.color`,
            'low_contrast',
            `callout contrast ratio ${ratio.toFixed(2)} between color (${props.color}) and bg (${props.bg}) is below ${MIN_WCAG_CONTRAST.toFixed(1)}`,
          )
        }
      }
    }
  } else if (kind === 'group') {
    if ('children' in props) {
      const children = props.children
      if (!Array.isArray(children)) {
        push(`${path}.props.children`, 'bad_children', 'children must be a non-empty array of primitives')
      } else if (children.length === 0) {
        push(`${path}.props.children`, 'empty_group', 'a group must have at least one child')
      } else {
        children.forEach((c, i) =>
          validatePrimitive(c, `${path}.props.children[${i}]`, sceneFile, errors, seen, clutter, {
            duration: walk.duration,
            range,
          }),
        )
      }
    }
  }
}

function coverageGaps(primitives, duration) {
  const intervals = []
  for (const p of primitives) {
    if (!isPlainObject(p)) continue
    const { from, to } = p
    if (isNum(from) && isNum(to) && from >= 0 && from < to && to <= duration) intervals.push([from, to])
  }
  intervals.sort((a, b) => a[0] - b[0])
  const gaps = []
  let cursor = 0
  for (const [start, end] of intervals) {
    if (start > cursor) gaps.push([cursor, start])
    cursor = Math.max(cursor, end)
  }
  if (cursor < duration) gaps.push([cursor, duration])
  return gaps
}

function checkJsonScene(jsonPath, index, sceneFile) {
  const sceneRes = resolveInsideFile(sceneFile)
  if (!sceneRes) return [`${sceneFile} escapes the Project folder or is missing`]
  let scene
  try {
    scene = JSON.parse(readFileSync(sceneRes.real, 'utf8'))
  } catch (e) {
    return [`invalid JSON: ${e.message}`]
  }
  if (!isPlainObject(scene)) {
    return ['[not_object] scene must be a JSON object']
  }

  const schemaErrors = []
  const push = (path, code, message) => schemaErrors.push({ path, code, message })

  for (const k of Object.keys(scene)) {
    if (!TOP_KEYS.includes(k)) push(k, 'unknown_key', `scene: unknown top-level key "${k}"`)
  }
  if (scene.version !== 1) push('version', 'bad_version', `version must be 1, got ${JSON.stringify(scene.version)}`)
  if (typeof scene.id !== 'string' || !scene.id.trim()) push('id', 'bad_id', 'scene: id must be non-empty text')

  const durationOk = isNum(scene.duration) && scene.duration > 0
  if (!durationOk) {
    push('duration', 'bad_duration', 'duration must be a positive finite number of seconds')
  } else {
    sceneDurations.push(scene.duration)
  }

  if (!isPlainObject(scene.size) || !isNum(scene.size.w) || !isNum(scene.size.h) || scene.size.w <= 0 || scene.size.h <= 0) {
    push('size', 'bad_size', 'scene: size must be {w, h} in pixels')
  } else if (scene.size.w !== size.w || scene.size.h !== size.h) {
    push('size', 'size_mismatch', `size must equal Project Design size ${size.w}x${size.h}`)
  }

  if (!Array.isArray(scene.primitives) || scene.primitives.length === 0) {
    push('primitives', 'bad_primitives', 'primitives must list at least one primitive')
  } else {
    const seenIds = new Map()
    const clutter = { firstCaptionPreset: null, firstNonPopEntrance: null }
    scene.primitives.forEach((p, i) =>
      validatePrimitive(p, `primitives[${i}]`, sceneFile, schemaErrors, seenIds, clutter, {
        duration: durationOk ? scene.duration : null,
        range: null,
      }),
    )
    if (durationOk) {
      for (const [from, to] of coverageGaps(scene.primitives, scene.duration)) {
        push('primitives', 'temporal_gap', `no primitive covers ${from}–${to} s`)
      }
    }
  }

  schemaErrors.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const messages = schemaErrors.map((e) => `[${e.code}] ${e.path ? `${e.path}: ` : ''}${e.message}`)

  if (durationOk) {
    messages.push(...checkDurationRules(scene.duration, index))
  }

  if (schemaErrors.length === 0) {
    parsedTier1Scenes.set(sceneFile, scene)
    const end = Math.max(0, (frameCount(scene.duration, fps) - 1) / fps)
    for (const [sampleName, t] of [['start', 0], ['middle', scene.duration / 2], ['end', end]]) {
      if (!hasVisibleTier1PrimitiveAt(scene.primitives, t)) {
        messages.push(`[blank_frame] Scene "${sceneFile}" has no visibly non-blank primitive at ${sampleName} (t=${t})`)
      }
    }
  }

  return messages
}

// --- Anti-Slop Craft Warnings (7 rules) ---
function isFullCanvasBgRect(p) {
  if (p.kind !== 'rect' || !isPlainObject(p.props)) return false
  const { w, h } = p.props
  return isNum(w) && isNum(h) && w >= size.w * 0.9 && h >= size.h * 0.9
}

function flattenTier1Leaves(primitives, parentRange = null, out = []) {
  for (const p of primitives) {
    if (!isPlainObject(p)) continue
    const from = parentRange ? parentRange[0] : p.from
    const to = parentRange ? parentRange[1] : p.to
    if (!isNum(from) || !isNum(to)) continue
    if (p.kind === 'group' && Array.isArray(p.props?.children)) {
      flattenTier1Leaves(p.props.children, [from, to], out)
    } else {
      out.push({ primitive: p, from, to })
    }
  }
  return out
}

function layoutSignature(scene) {
  const q = (n) => (isNum(n) ? Math.round(n / 20) * 20 : 0)
  const leaves = flattenTier1Leaves(scene.primitives)
    .map((l) => l.primitive)
    .filter((p) => !isFullCanvasBgRect(p))
  if (leaves.length === 0) return null
  const items = leaves.map((p) => {
    const pr = p.props ?? {}
    if (p.kind === 'text') {
      return `text:${q(pr.x)}:${q(pr.y)}:${q(pr.size)}`
    }
    if (p.kind === 'caption') {
      return `caption:${pr.preset ?? ''}:${q(pr.x)}:${q(pr.y)}:${q(pr.w)}:${q(pr.size)}`
    }
    return `${p.kind}:${q(pr.x)}:${q(pr.y)}:${q(pr.w)}:${q(pr.h ?? 120)}`
  })
  items.sort()
  return items.join('|')
}

function textBoxForPrimitive(p) {
  const pr = p.props ?? {}
  if (p.kind === 'text') {
    const txt = String(pr.text ?? '')
    const sz = isNum(pr.size) ? pr.size : 40
    return {
      box: { x: pr.x ?? 0, y: pr.y ?? 0, w: Math.max(sz, txt.length * sz * 0.56), h: sz * 1.2 },
      norm: txt.toLowerCase().replace(/\s+/g, ' ').trim(),
    }
  }
  if (p.kind === 'caption') {
    const sz = isNum(pr.size) ? pr.size : 40
    const words = Array.isArray(pr.words) ? pr.words : []
    const txt = words.map((w) => w.word).join(' ')
    const h = pr.preset === 'kinetic-stack' ? Math.min(4, Math.max(1, words.length)) * sz * 1.24 + sz * 0.84 : Math.max(sz * 1.8, 60)
    return {
      box: { x: pr.x ?? 0, y: pr.y ?? 0, w: pr.w ?? 400, h },
      norm: txt.toLowerCase().replace(/\s+/g, ' ').trim(),
    }
  }
  if (p.kind === 'callout') {
    const h = isNum(pr.h) ? pr.h : 120
    const txt = `${pr.title ?? ''}`.trim()
    return {
      box: { x: pr.x ?? 0, y: pr.y ?? 0, w: pr.w ?? 400, h },
      norm: txt.toLowerCase().replace(/\s+/g, ' ').trim(),
    }
  }
  return null
}

function collectAntiSlopCraftWarnings() {
  const warnings = []
  const warn = (code, message) => warnings.push({ code, message })

  // 1. clone_layout across adjacent Tier 1 .json scenes
  for (let i = 1; i < scenes.length; i++) {
    const prevFile = scenes[i - 1]
    const currFile = scenes[i]
    const prevScene = parsedTier1Scenes.get(prevFile)
    const currScene = parsedTier1Scenes.get(currFile)
    if (!prevScene || !currScene) continue
    const sigA = layoutSignature(prevScene)
    const sigB = layoutSignature(currScene)
    if (sigA && sigB && sigA === sigB) {
      warn('clone_layout', `${prevFile} and ${currFile} share an identical layout geometry — vary placement or layout across adjacent Scenes`)
    }
  }

  for (let i = 0; i < scenes.length; i++) {
    const sceneFile = scenes[i]
    const scene = parsedTier1Scenes.get(sceneFile)
    if (!scene) continue
    const leaves = flattenTier1Leaves(scene.primitives)

    // 2. double_text within the same Scene
    const textItems = []
    for (const leaf of leaves) {
      const info = textBoxForPrimitive(leaf.primitive)
      if (!info) continue
      textItems.push({ id: leaf.primitive.id, from: leaf.from, to: leaf.to, ...info })
    }
    for (let aIdx = 0; aIdx < textItems.length; aIdx++) {
      for (let bIdx = aIdx + 1; bIdx < textItems.length; bIdx++) {
        const a = textItems[aIdx]
        const b = textItems[bIdx]
        if (Math.min(a.to, b.to) <= Math.max(a.from, b.from) + DURATION_EPS) continue
        const overlapX = Math.min(a.box.x + a.box.w, b.box.x + b.box.w) - Math.max(a.box.x, b.box.x)
        const overlapY = Math.min(a.box.y + a.box.h, b.box.y + b.box.h) - Math.max(a.box.y, b.box.y)
        const spatialCollision = overlapX > 4 && overlapY > 4
        const wordDup =
          a.norm.length >= 8 &&
          b.norm.length >= 8 &&
          a.norm.includes(' ') &&
          b.norm.includes(' ') &&
          (a.norm === b.norm || a.norm.includes(b.norm) || b.norm.includes(a.norm))
        if (spatialCollision || wordDup) {
          warn('double_text', `${sceneFile}: "${a.id}" and "${b.id}" overlap or duplicate on-screen text`)
        }
      }
    }

    const overlapIn = hasTransitions && i > 0 ? transitionDuration(project.transitions[i - 1]) : 0
    const overlapOut = hasTransitions && i < scenes.length - 1 ? transitionDuration(project.transitions[i]) : 0
    const prevScene = i > 0 ? parsedTier1Scenes.get(scenes[i - 1]) : null
    const prevCaptions = prevScene ? flattenTier1Leaves(prevScene.primitives).filter((l) => l.primitive.kind === 'caption') : []

    for (const leaf of leaves) {
      if (leaf.primitive.kind !== 'caption') continue
      const words = leaf.primitive.props?.words ?? []
      if (!words.length) continue
      const span = leaf.to - leaf.from
      const first = words[0]
      const last = words[words.length - 1]

      // 3. frozen_caption
      const maxWordDur = Math.max(...words.map((w) => w.end - w.start))
      let maxGap = 0
      for (let wi = 1; wi < words.length; wi++) {
        maxGap = Math.max(maxGap, words[wi].start - words[wi - 1].end)
      }
      if (
        (words.length === 1 && span > 1.5) ||
        first.start - leaf.from > 1.0 ||
        leaf.to - last.end > 1.0 ||
        maxWordDur > 1.8 ||
        maxGap > 1.5
      ) {
        warn('frozen_caption', `${sceneFile} (${leaf.primitive.id}): caption holds statically too long without word progression`)
      }

      // 4. clamped_word
      for (const w of words) {
        if (w.end - w.start < 0.1 - DURATION_EPS) {
          warn('clamped_word', `${sceneFile} (${leaf.primitive.id}): word "${w.word}" duration ${(w.end - w.start).toFixed(3)}s is < 0.10s`)
          break
        }
      }

      // 5. high_cps
      const text = words.map((w) => w.word).join(' ').trim()
      const cps = text.length / Math.max(0.05, span)
      if (cps > 17) {
        warn('high_cps', `${sceneFile} (${leaf.primitive.id}): caption reading speed ${cps.toFixed(1)} CPS exceeds 17 CPS`)
      }

      // 7. crossfade_ghost
      if (hasTransitions && (overlapIn > 0 || overlapOut > 0)) {
        const adjOverlap =
          overlapIn > 0 &&
          leaf.from <= 0.05 &&
          prevCaptions.some((pc) => pc.to >= prevScene.duration - 0.05)
        const midIntrusion =
          (overlapIn > 0 && first.start < overlapIn * 0.5 - 0.02) ||
          (overlapOut > 0 && last.end > scene.duration - overlapOut * 0.5 + 0.02)
        if (adjOverlap || midIntrusion) {
          warn('crossfade_ghost', `${sceneFile} (${leaf.primitive.id}): caption overlaps active crossfade transition window`)
        }
      }
    }
  }

  // 6. metronome_pacing
  if (sceneDurations.length >= 3) {
    const spread = Math.max(...sceneDurations) - Math.min(...sceneDurations)
    if (spread <= 0.1) {
      warn(
        'metronome_pacing',
        `All ${sceneDurations.length} Scenes share nearly identical duration (~${sceneDurations[0].toFixed(2)}s, spread ${spread.toFixed(2)}s) — vary beat durations`,
      )
    }
  }

  return warnings
}

// Playwright from the Project, the current folder, this skill's folder, then the global npm folder.
function findPlaywright() {
  const from = (folder) => {
    try {
      return createRequire(join(folder, 'x.js'))('playwright')
    } catch {
      return null
    }
  }
  for (const folder of [dir, process.cwd(), HERE]) {
    const pw = from(folder)
    if (pw) return pw
  }
  try {
    return from(execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim())
  } catch {
    return null
  }
}

function createTier2ModuleRunner(jsPath) {
  const runnerDir = mkdtempSync(join(tmpdir(), 'dome-tier2-check-'))
  const runnerPath = join(runnerDir, 'runner.html')
  const projectRootUrl = pathToFileURL(resolve(dir)).href.replace(/\/?$/, '/')
  const moduleUrl = pathToFileURL(jsPath).href
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<base href="${projectRootUrl}" />
</head>
<body>
<canvas id="c" width="${size.w}" height="${size.h}"></canvas>
<script type="module">
const projectRootUrl = ${JSON.stringify(projectRootUrl)};
const moduleUrl = ${JSON.stringify(moduleUrl)};
const c = document.getElementById('c');
const resolveProjectAsset = (src) => {
  if (typeof src !== 'string' || !src.trim()) {
    throw new Error('Tier 2 asset path must stay inside the Project folder');
  }
  if (src.includes('\\\\')) {
    throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
  }
  let target;
  if (src.startsWith('/project/')) {
    const rel = src.slice('/project/'.length);
    if (rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
    }
    target = new URL(rel, projectRootUrl);
  } else if (src.startsWith('/')) {
    throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
  } else {
    target = new URL(src, moduleUrl);
  }
  if (!target.href.startsWith(projectRootUrl)) {
    throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
  }
  return target;
};

const loadImage = async (src) => {
  const target = resolveProjectAsset(src);
  const img = new Image();
  img.src = target.href;
  await img.decode();
  if (img.naturalWidth === 0 || img.naturalHeight === 0) {
    throw new Error(\`Image \${src} decoded with zero dimensions\`);
  }
  return img;
};

const openVideo = (src) => {
  const target = resolveProjectAsset(src);
  if (typeof window.domeVideo !== 'function') {
    throw new Error('draws a video (domeVideo): install Playwright to check it');
  }
  return window.domeVideo(target.href);
};

const readyPromise = (async () => {
  const mod = await import(moduleUrl);
  const total = mod.duration ?? mod.TOTAL ?? self.duration ?? self.TOTAL;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
    throw new Error('Tier 2 Scene must export duration (or TOTAL) in seconds');
  }
  const fn = mod.renderFrame ?? self.renderFrame;
  if (typeof fn !== 'function') {
    throw new Error('Tier 2 Scene must export renderFrame(ctx, state)');
  }
  window.TOTAL = total;
  const setupData = typeof mod.setup === 'function'
    ? await mod.setup({ width: ${size.w}, height: ${size.h}, scale: 1, fps: ${fps}, duration: total, loadImage, openVideo })
    : undefined;
  await document.fonts?.ready;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Tier 2 Scene canvas has no 2D context');
  window.renderAt = async (t) => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.save();
    try {
      const state = Object.freeze({
        t,
        frame: Math.round(t * ${fps}),
        fps: ${fps},
        duration: total,
        progress: total > 0 ? Math.min(1, Math.max(0, t / total)) : 0,
        width: ${size.w},
        height: ${size.h},
        scale: 1,
        data: setupData,
      });
      await fn(ctx, state);
    } finally {
      ctx.restore();
    }
  };
  const qp = new URLSearchParams(location.search);
  if (qp.has('t')) {
    await window.renderAt(Number(qp.get('t')) || 0);
  }
})().catch((err) => {
  const msg = err && err.message ? err.message : String(err);
  document.body.append(document.createTextNode('window.ready failed: ' + msg));
  throw err;
});
void readyPromise.catch(() => {});
window.ready = readyPromise;
</script>
</body>
</html>`
  writeFileSync(runnerPath, html)
  return {
    runnerPath,
    cleanup: () => {
      try {
        rmSync(runnerDir, { recursive: true, force: true })
      } catch {}
    },
  }
}

async function checkScene(browser, scenePath, out, index, isModule = false) {
  let runner
  const htmlPath = isModule ? (runner = createTier2ModuleRunner(scenePath)).runnerPath : scenePath
  const url = pathToFileURL(htmlPath).href
  const loadsDomeVideo = isModule || hasDomeVideoScript(htmlPath)
  const page = await browser.newPage()
  const errors = []
  if (loadsDomeVideo) await page.addInitScript({ path: STAND_IN })
  page.on('pageerror', (e) => errors.push(e.message))
  page.on(
    'console',
    (m) => m.type() === 'error' && !(loadsDomeVideo && /\/dome-video\.js(?:\?|$)/.test(m.location().url)) && errors.push(m.text()),
  )
  try {
    await page.goto(url)
    const total = await page.evaluate(
      async ({ w, h, fps, limit }) => {
        const late = new Promise((_, reject) => setTimeout(() => reject(new Error(`window.ready never resolved (waited ${limit / 1000}s)`)), limit))
        await Promise.race([window.ready ?? document.fonts.ready, late])
        const c = document.getElementById('c')
        if (typeof window.renderFrame === 'function' && typeof window.renderAt !== 'function' && c) {
          c.width = w
          c.height = h
          const ctx = c.getContext('2d')
          const fn = window.renderFrame
          window.renderAt = async (rt) => {
            ctx.setTransform(1, 0, 0, 1, 0, 0)
            ctx.clearRect(0, 0, c.width, c.height)
            ctx.save()
            try {
              const dur = window.TOTAL
              const safeDur = typeof dur === 'number' && Number.isFinite(dur) && dur > 0 ? dur : 0
              await fn(ctx, Object.freeze({
                t: rt,
                frame: Math.round(rt * fps),
                fps,
                duration: dur,
                progress: safeDur > 0 ? Math.min(1, Math.max(0, rt / safeDur)) : 0,
                width: w,
                height: h,
                scale: 1,
                data: undefined,
              }))
            } finally {
              ctx.restore()
            }
          }
        }
        if (typeof window.renderAt !== 'function') throw new Error('no window.renderAt(t)')
        if (!c || c.width !== w || c.height !== h) throw new Error(`no <canvas id="c"> of ${w}x${h}`)
        const T = window.TOTAL
        if (typeof T !== 'number' || !(T >= 0) || T === Infinity) throw new Error('no window.TOTAL length in seconds')
        return T
      },
      { ...size, fps, limit: LIMIT },
    )
    if (isNum(total) && total > 0) sceneDurations.push(total)
    const end = Math.max(0, (frameCount(total, fps) - 1) / fps)
    errors.push(...checkDurationRules(total, index))
    for (const [name, t] of [['start', 0], ['middle', total / 2], ['end', end], ...at.map((t) => [`t${t}`, t])]) {
      const draw = ({ t, limit }) => {
        const late = new Promise((_, reject) => setTimeout(() => reject(new Error(`renderAt(${t}) never returned (waited ${limit / 1000}s)`)), limit))
        return Promise.race([window.renderAt(t), late])
      }
      await page.evaluate(draw, { t, limit: LIMIT })
      await page.locator('#c').screenshot({ path: `${out}-${name}.png`, omitBackground: true })
    }
  } catch (e) {
    errors.push(e.message.split('\n')[0].replace(/^page\.evaluate: (Error: )?/, ''))
  } finally {
    await page.close()
    runner?.cleanup()
  }
  return errors
}

function findBrowser() {
  const env = process.env
  if (process.platform === 'win32')
    return [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA]
      .filter(Boolean)
      .flatMap((root) => ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'].map((b) => join(root, b)))
      .find((p) => existsSync(p))
  if (process.platform === 'darwin')
    return ['/Applications', join(homedir(), 'Applications')]
      .flatMap((apps) => ['Google Chrome', 'Microsoft Edge', 'Chromium'].map((b) => `${apps}/${b}.app/Contents/MacOS/${b}`))
      .find((p) => existsSync(p))
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'com.google.Chrome', 'org.chromium.Chromium', 'com.microsoft.Edge']
  return (env.PATH ?? '').split(delimiter).flatMap((d) => names.map((b) => join(d, b))).find((p) => existsSync(p))
}

function stillCheck(exe, scenePath, isModule = false) {
  let runner
  try {
    const htmlPath = isModule ? (runner = createTier2ModuleRunner(scenePath)).runnerPath : scenePath
    const url = pathToFileURL(htmlPath).href
    const loadsDomeVideo = isModule || hasDomeVideoScript(htmlPath)
    const profile = mkdtempSync(join(tmpdir(), 'dome-check-'))
    const args = ['--headless', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${profile}`, '--enable-logging=stderr', '--virtual-time-budget=3000', '--dump-dom', `${url}?t=0`]
    const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 2 * LIMIT, maxBuffer: 64 << 20 })
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    } catch {}
    if (r.error || r.signal) return [`the browser did not finish the Scene (${r.error?.message ?? r.signal}): it may hang`]
    const log = `${r.stdout ?? ''}${r.stderr ?? ''}`
    const uncaught = log.split(/\r?\n/).filter((l) => /CONSOLE.*"Uncaught/.test(l) && l.includes('source: file:')).map((l) => /"(.*)", source/.exec(l)?.[1] ?? l)
    if (loadsDomeVideo && (uncaught.some((e) => e.includes('domeVideo is not defined')) || log.includes('draws a video (domeVideo): install Playwright'))) {
      return ['draws a video (domeVideo): install Playwright to check it']
    }
    const ready = /window\.ready failed[^<]*/.exec(log)
    return ready ? [...uncaught, ready[0]] : uncaught
  } finally {
    runner?.cleanup()
  }
}

const needsBrowser = scenes.some((f) => typeof f === 'string' && !f.toLowerCase().endsWith('.json'))
const pw = needsBrowser ? findPlaywright() : null
let browser = null
let exe = null
let out = null
if (needsBrowser) {
  try {
    const realHome = userInfo().homedir
    if (realHome) {
      process.env.HOME = realHome
      if (process.platform === 'win32') process.env.USERPROFILE = realHome
    }
  } catch {}
  if (pw) {
    const opts = { args: ['--allow-file-access-from-files'] }
    const launchErrors = []
    const launch = (channel) => () =>
      pw.chromium.launch({ ...opts, channel }).catch((err) => {
        launchErrors.push(`${channel ?? 'chromium'}: ${err instanceof Error ? err.message : String(err)}`)
        throw err
      })
    browser = await launch('chrome')().catch(launch('msedge')).catch(launch(undefined)).catch(() => null)
    if (!browser) {
      const detail = launchErrors.length ? `\n${launchErrors.join('\n')}` : ''
      quit(`Playwright found no browser to launch: install Google Chrome, or run npx playwright install chromium${detail}`)
    }
    out = outArg ? resolve(outArg) : mkdtempSync(join(tmpdir(), 'dome-stills-'))
  } else {
    console.log('Playwright is not installed, so this runs the still check fallback. It catches less: no console.error, Scene contract, renderAt or hanging window.ready checks.')
    console.log('For the full check: npm install playwright, in the Project folder or with -g, then run this again. It uses your Chrome or Edge.')
    exe = findBrowser()
    if (!exe) quit('No Chrome or Edge found for the still check: install Google Chrome or Microsoft Edge')
  }
}

let failed = 0
for (const [i, file] of scenes.entries()) {
  const path = join(dir, String(file))
  const isJson = isTier1SceneFile(file)
  const isModule = isTier2ModuleFile(file)
  const errors = outside(file)
    ? [`${file} must be a file inside the Project folder`]
    : !existsSync(path)
      ? [`${file} is missing`]
      : isJson
        ? checkJsonScene(path, i, file)
        : browser
          ? await checkScene(browser, path, join(out, `scene-${i + 1}`), i, isModule)
          : stillCheck(exe, path, isModule)
  if (errors.length) failed++
  console.log(`${errors.length ? 'FAIL' : 'PASS'} ${file}`)
  for (const e of errors) console.log(`  ${e}`)
}
await browser?.close()

for (const a of Array.isArray(project.audio) ? project.audio : []) {
  const file = a?.file
  const problem = outside(file)
    ? 'must be a file inside the Project folder'
    : !existsSync(join(dir, file))
      ? 'is missing'
      : !resolveInsideFile(file)
        ? 'must be a file inside the Project folder'
        : null
  if (problem) failed++, console.log(`FAIL audio ${file}\n  ${file} ${problem}`)
}

const projectErrors = [...validateProjectTopLevelAndAudio()]
if (projectCaptionPresets.length > 1) {
  const first = projectCaptionPresets[0]
  const conflicts = projectCaptionPresets.filter((c) => c.preset !== first.preset)
  for (const c of conflicts) {
    projectErrors.push(
      `[mixed_caption_presets] Project mixes caption presets ("${first.preset}" in ${first.sceneFile} vs "${c.preset}" in ${c.sceneFile})`,
    )
  }
}
for (const e of validateStyleGatesOnDisk()) {
  projectErrors.push(`[style_source_gate] ${e}`)
}

if (projectErrors.length) {
  failed++
  console.log('FAIL project.json')
  for (const e of projectErrors) console.log(`  ${e}`)
}

const planCheck = verifyProjectPlan(dir, domeHome)
if (!planCheck.ok) {
  failed++
  console.log('FAIL .dome/plan.json')
  for (const err of planCheck.errors) {
    console.log(`  [${err.code}] ${err.message}`)
  }
}

const craftWarnings = collectAntiSlopCraftWarnings()
for (const w of craftWarnings) {
  console.log(`WARN [craft:${w.code}] ${w.message}`)
}

if (browser) console.log(`Stills (start, middle, end of each Scene): ${out}`)
if (failed) {
  console.log(`${failed} failed`)
  process.exitCode = 1
} else if (strictCraft && craftWarnings.length > 0) {
  console.log(`${craftWarnings.length} craft warning(s) failed (--strict-craft)`)
  process.exitCode = 1
} else {
  console.log(`All ${scenes.length} Scenes pass`)
  process.exitCode = 0
}

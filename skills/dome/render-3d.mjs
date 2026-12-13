#!/usr/bin/env node
// Standalone 3D Asset & Cutout Helper for DOME Projects (pure Node built-ins; wraps external sculta CLI / sculta-3d).
// Never imported by DOME app bundles; copies offline MIT three-gltf.bundle.js into <project>/vendor/.
// Exit codes: 0 = success, 1 = sculta eval/I/O error, 2 = usage/containment error,
//             3 = strict manifold or lint failure, 4 = SCULTA_NOT_INSTALLED
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const VENDOR_SRC_DIR = join(HERE, 'vendor')
const VENDOR_BUNDLE_NAME = 'three-gltf.bundle.js'
const VENDOR_LICENSE_NAME = 'three.LICENSE.txt'
const VENDOR_BUNDLE_PATH = join(VENDOR_SRC_DIR, VENDOR_BUNDLE_NAME)
const VENDOR_LICENSE_PATH = join(VENDOR_SRC_DIR, VENDOR_LICENSE_NAME)

const VALID_VIEWS = new Set(['quad', 'front', 'back', 'right', 'left', 'top', 'iso'])
const VALID_UNITS = new Set(['m', 'cm', 'mm', 'um', 'in', 'ft'])
const ALLOWED_MESH_INPUT_EXTS = new Set(['.glb', '.stl', '.obj'])
const BLOCKED_LINT_CODES = new Set([
  'INVALID_SOLID',
  'PART_INTERSECTION',
  'SELF_INTERSECTION',
  'OVERLAPPING_SHELLS',
  'FLOATING_SHELL',
  'SCULTA_BOOLEAN_APPROXIMATE',
])

const MIN_SIZE = 64
const MAX_SIZE = 2048
const DEFAULT_SIZE = 512
const DEFAULT_VIEW = 'iso'
const MIN_DECIMATE = 0.05
const MAX_DECIMATE = 1.0
const MAX_BUFFER = 64 * 1024 * 1024
const SCULTA_TIMEOUT_MS = 120_000

const USAGE = [
  'Usage:',
  '  node render-3d.mjs --probe [--json]',
  '  node render-3d.mjs --project <dir> --copy-vendor',
  '  node render-3d.mjs --project <dir> (--script <rel.sculta> | --code "<Sculta-Pipe>") [--glb <rel.glb>] [--cutout <rel.png>] [--view <iso|front|back|right|left|top|quad>] [--views <csv> --cutouts-dir <relDir>] [--blueprint <rel.svg>] [--quad <out.png>] [--size <64..2048>] [--unit <m|cm|mm|um|in|ft>] [--copy-vendor|--no-copy-vendor] [--allow-lint-warn] [--json]',
  '  node render-3d.mjs --project <dir> --optimize-mesh <relIn.glb|stl|obj> --glb <relOut.glb> [--decimate <0.05..1.0>] [--mat "<clause>"] [--cutout <relOut.png>] [--view <view>] [--size <px>] [--copy-vendor|--no-copy-vendor] [--allow-lint-warn] [--json]',
].join('\n')

class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

class LintOrStrictError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LintOrStrictError'
  }
}

const pathCompareKey = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p)

function staysUnder(root, target) {
  const r = pathCompareKey(root)
  const t = pathCompareKey(target)
  const prefix = r.endsWith(sep) ? r : r + sep
  return t === r || t.startsWith(prefix)
}

function isFile(p) {
  try {
    return Boolean(statSync(p, { throwIfNoEntry: false })?.isFile())
  } catch {
    return false
  }
}

function canRun(p) {
  if (process.platform === 'win32') return isFile(p)
  try {
    accessSync(p, constants.X_OK)
    return isFile(p)
  } catch {
    return false
  }
}

function withNodeDirInEnv(env = process.env) {
  const nodeBinDir = dirname(process.execPath)
  const raw = env.PATH ?? env.Path ?? ''
  const parts = raw.split(delimiter).filter(Boolean)
  if (!parts.some((p) => pathCompareKey(p) === pathCompareKey(nodeBinDir))) {
    parts.push(nodeBinDir)
  }
  const merged = parts.join(delimiter)
  return process.platform === 'win32' ? { ...env, PATH: merged, Path: merged } : { ...env, PATH: merged }
}

function runScultaBinary(scultaPath, args, opts = {}) {
  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(scultaPath)
  return spawnSync(scultaPath, args, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    timeout: opts.timeout ?? SCULTA_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    env: withNodeDirInEnv(opts.env ?? process.env),
    shell: isWinCmd,
    windowsHide: true,
  })
}

function findSculta(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir()
  const pathDirs = (env.PATH ?? env.Path ?? '')
    .split(delimiter)
    .map((d) => d.replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean)
  const standardDirs =
    process.platform === 'win32'
      ? [
          join(home, '.local', 'bin'),
          join(home, '.npm-global', 'bin'),
          join(home, '.cargo', 'bin'),
          env.APPDATA ? join(env.APPDATA, 'npm') : '',
        ].filter(Boolean)
      : ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.cargo', 'bin')]

  const searchDirs = []
  const seen = new Set()
  for (const d of [...pathDirs, ...standardDirs]) {
    const key = pathCompareKey(d)
    if (!seen.has(key)) {
      seen.add(key)
      searchDirs.push(d)
    }
  }

  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
      : ['']

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = join(dir, 'sculta' + ext)
      if (!canRun(candidate)) continue
      const verRes = runScultaBinary(candidate, ['--version'], { env, timeout: 10_000 })
      if (verRes.error || verRes.status !== 0) continue
      const rawOut = `${verRes.stdout ?? ''}`.trim()
      const m = /(\d+\.\d+\.\d+[^\s]*)/.exec(rawOut)
      return {
        path: candidate,
        version: m ? m[1] : rawOut || 'unknown',
      }
    }
  }
  return null
}

function findScultaPackageLib(scultaPath) {
  let realSculta = scultaPath
  try {
    realSculta = realpathSync(scultaPath)
  } catch {}
  const candidates = [
    join(dirname(dirname(realSculta)), 'lib', 'index.mjs'),
    join(dirname(scultaPath), 'node_modules', 'sculta-3d', 'lib', 'index.mjs'),
    join(dirname(scultaPath), '..', 'lib', 'node_modules', 'sculta-3d', 'lib', 'index.mjs'),
    join(dirname(realSculta), '..', 'lib', 'node_modules', 'sculta-3d', 'lib', 'index.mjs'),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return null
}

function resolveRealProjectDir(rawDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) {
    throw new UsageError('--project requires a valid directory path')
  }
  const abs = resolve(rawDir)
  let realRoot
  try {
    realRoot = realpathSync(abs)
  } catch (err) {
    throw new UsageError(`Project folder "${rawDir}" does not exist or is not readable: ${err.message}`)
  }
  if (!statSync(realRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`Project path "${rawDir}" is not a directory`)
  }
  return realRoot
}

const RESERVED_PROJECT_DIRS = new Set(['.dome', '.dome-cache'])

function assertRealTargetNotInReservedDir(realRoot, realTarget, label) {
  if (!staysUnder(realRoot, realTarget)) return
  const relFromProject = realTarget.slice(realRoot.length).replace(/^[/\\]+/, '')
  const relSegs = relFromProject.split(/[/\\]/).filter(Boolean)
  if (relSegs.some((s) => RESERVED_PROJECT_DIRS.has(s.toLowerCase()))) {
    throw new UsageError(`${label} cannot point inside .dome/ or .dome-cache/`)
  }
}

function assertRelativeInProjectPath(raw, label) {
  if (typeof raw !== 'string') {
    throw new UsageError(`${label} must be a non-empty relative path inside the Project folder`)
  }
  const trimmed = raw.trim().replace(/^\.\//, '')
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new UsageError(`${label} ${JSON.stringify(raw)} must stay inside the Project folder`)
  }
  const parts = trimmed.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..' || RESERVED_PROJECT_DIRS.has(seg.toLowerCase()))) {
    throw new UsageError(`${label} ${JSON.stringify(raw)} must stay inside the Project folder (and outside .dome/)`)
  }
  return trimmed
}

function resolveContainedInputFile(realRoot, raw, label) {
  const rel = assertRelativeInProjectPath(raw, label)
  const parts = rel.split('/')
  let cur = realRoot
  for (const seg of parts) {
    cur = join(cur, seg)
    let lst
    try {
      lst = lstatSync(cur)
    } catch {
      throw new UsageError(`${label} "${rel}" does not exist inside the Project folder`)
    }
    let realCur
    try {
      realCur = realpathSync(cur)
    } catch {
      throw new UsageError(`${label} "${rel}" is an invalid or escaping symlink`)
    }
    if (!staysUnder(realRoot, realCur) || pathCompareKey(realCur) === pathCompareKey(realRoot)) {
      throw new UsageError(`${label} "${rel}" escapes the Project folder`)
    }
    assertRealTargetNotInReservedDir(realRoot, realCur, label)
    if (lst && !lst.isFile() && !lst.isDirectory() && !lst.isSymbolicLink()) {
      throw new UsageError(`${label} "${rel}" has unsupported file type`)
    }
  }
  const finalReal = realpathSync(cur)
  assertRealTargetNotInReservedDir(realRoot, finalReal, label)
  if (!statSync(finalReal, { throwIfNoEntry: false })?.isFile()) {
    throw new UsageError(`${label} "${rel}" is not a regular file`)
  }
  return { rel, abs: finalReal }
}

function resolveContainedOutputPath(realRoot, raw, label, expectDir = false) {
  const rel = assertRelativeInProjectPath(raw, label)
  const parts = rel.split('/')
  let cur = realRoot
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i])
    let lst = null
    try {
      lst = lstatSync(cur)
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        // Remaining segments do not exist yet; current ancestor is already verified inside realRoot
        const remaining = parts.slice(i)
        const target = join(realpathSync(dirname(cur)), ...remaining)
        if (!staysUnder(realRoot, target)) {
          throw new UsageError(`${label} "${rel}" escapes the Project folder`)
        }
        assertRealTargetNotInReservedDir(realRoot, target, label)
        return { rel, abs: target }
      }
      throw new UsageError(`${label} "${rel}" cannot be inspected: ${err.message}`)
    }
    let realCur
    try {
      realCur = realpathSync(cur)
    } catch {
      throw new UsageError(`${label} "${rel}" is a broken or escaping symlink`)
    }
    if (!staysUnder(realRoot, realCur) || pathCompareKey(realCur) === pathCompareKey(realRoot)) {
      throw new UsageError(`${label} "${rel}" escapes the Project folder`)
    }
    assertRealTargetNotInReservedDir(realRoot, realCur, label)
    if (lst.isSymbolicLink()) {
      const targetStat = statSync(realCur, { throwIfNoEntry: false })
      if (!targetStat) throw new UsageError(`${label} "${rel}" has broken symlink`)
    }
    if (i < parts.length - 1 && !statSync(realCur).isDirectory()) {
      throw new UsageError(`${label} "${rel}" parent is not a directory`)
    }
    if (i === parts.length - 1) {
      const st = statSync(realCur)
      if (expectDir && !st.isDirectory()) throw new UsageError(`${label} "${rel}" exists and is not a directory`)
      if (!expectDir && st.isDirectory()) throw new UsageError(`${label} "${rel}" exists as a directory`)
      return { rel, abs: realCur }
    }
  }
  throw new UsageError(`${label} "${rel}" is invalid`)
}

function resolveQuadOutputPath(realRoot, raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) {
    throw new UsageError('--quad requires a valid output PNG path')
  }
  const trimmed = raw.trim()
  const isWindowsAbs = process.platform === 'win32' && /^[a-zA-Z]:/.test(trimmed)
  if (!trimmed.startsWith('/') && !isWindowsAbs && !trimmed.includes('\\')) {
    // Check if relative path starts with .. or hits .dome when resolved against project vs cwd
    const normalized = trimmed.replace(/^\.\//, '')
    const segs = normalized.split('/')
    if (segs.some((s) => RESERVED_PROJECT_DIRS.has(s.toLowerCase()))) {
      throw new UsageError(`--quad ${JSON.stringify(raw)} cannot write inside .dome/`)
    }
  }

  const candidate = resolve(realRoot, trimmed)
  // Walk back to deepest existing ancestor to resolve symlinks safely
  const missing = []
  let probe = candidate
  while (!lstatExists(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    missing.unshift(basename(probe))
    probe = parent
  }
  let realBase
  try {
    realBase = realpathSync(probe)
  } catch (err) {
    throw new UsageError(`--quad path "${raw}" cannot be resolved: ${err.message}`)
  }
  const realTarget = join(realBase, ...missing)
  assertRealTargetNotInReservedDir(realRoot, realTarget, '--quad')
  if (statSync(realTarget, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`--quad "${raw}" points to a directory`)
  }
  return realTarget
}

function lstatExists(p) {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

function buildMatStage(rawMat) {
  if (typeof rawMat !== 'string') {
    throw new UsageError('--mat requires a non-empty material clause')
  }
  const trimmed = rawMat.trim()
  if (!trimmed || /[\r\n\0;|]/.test(trimmed)) {
    throw new UsageError('--mat must be a single material clause without ";", "|", or newlines')
  }
  const expr = /^mat\s*\(/i.test(trimmed) ? trimmed.replace(/^mat\s*\(/i, 'mat(') : `mat(${trimmed})`
  const openIdx = expr.indexOf('(')
  let depth = 0
  let quote = null
  let escaped = false
  for (let i = openIdx; i < expr.length; i++) {
    const ch = expr[i]
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth--
      if (depth < 0) throw new UsageError('--mat has unbalanced parentheses')
      if (depth === 0 && i !== expr.length - 1) {
        throw new UsageError('--mat must contain a single mat(...) call with no trailing expressions')
      }
    }
  }
  if (quote || depth !== 0) {
    throw new UsageError('--mat has unterminated string or unbalanced parentheses')
  }
  return expr
}

function copyVendorFiles(realRoot) {
  if (!isFile(VENDOR_BUNDLE_PATH) || !isFile(VENDOR_LICENSE_PATH)) {
    throw new Error(`Vendor files missing under ${VENDOR_SRC_DIR}; run scripts/build-three-vendor.mjs first`)
  }
  const vendorDir = resolveContainedOutputPath(realRoot, 'vendor', '--copy-vendor vendor', true)
  mkdirSync(vendorDir.abs, { recursive: true })
  const bundleDest = resolveContainedOutputPath(realRoot, `vendor/${VENDOR_BUNDLE_NAME}`, '--copy-vendor bundle')
  const licenseDest = resolveContainedOutputPath(realRoot, `vendor/${VENDOR_LICENSE_NAME}`, '--copy-vendor license')
  copyFileSync(VENDOR_BUNDLE_PATH, bundleDest.abs)
  copyFileSync(VENDOR_LICENSE_PATH, licenseDest.abs)
  return [bundleDest.rel, licenseDest.rel]
}

// --- Pure-Node RGBA PNG decoder/encoder for converting studio RGB PNGs to transparent RGBA cutouts ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function decodePng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Invalid PNG output from sculta')
  }
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idat = []
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buf.subarray(offset + 8, offset + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + len
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || width <= 0 || height <= 0) {
    throw new Error(`Unsupported PNG format (depth=${bitDepth}, colorType=${colorType})`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const pixels = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const rowStart = y * (stride + 1) + 1
    const outStart = y * stride
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + i]
      const a = i >= bpp ? pixels[outStart + i - bpp] : 0
      const b = y > 0 ? pixels[outStart - stride + i] : 0
      const c = y > 0 && i >= bpp ? pixels[outStart - stride + i - bpp] : 0
      let val = x
      if (filter === 1) val = (x + a) & 0xff
      else if (filter === 2) val = (x + b) & 0xff
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
      }
      pixels[outStart + i] = val
    }
  }
  return { width, height, colorType, pixels, bpp }
}

function encodeRgbaPng(width, height, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * 4
  const scanlines = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const srcStart = y * stride
    const dstStart = y * (stride + 1)
    scanlines[dstStart] = 1 // Sub filter
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? rgba[srcStart + i - 4] : 0
      scanlines[dstStart + 1 + i] = (rgba[srcStart + i] - left) & 0xff
    }
  }
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(scanlines)), pngChunk('IEND', Buffer.alloc(0))])
}

function toTransparentCutoutPng(pngBuf) {
  const { width, height, colorType, pixels, bpp } = decodePng(pngBuf)
  if (colorType === 6) {
    const corners = [
      pixels[3],
      pixels[(width - 1) * 4 + 3],
      pixels[(height - 1) * width * 4 + 3],
      pixels[((height - 1) * width + width - 1) * 4 + 3],
    ]
    if (corners.every((a) => a === 0)) return pngBuf
  }

  // Sample clean left/right border studio background color per scanline row
  const rowBg = new Uint8Array(height * 3)
  const sampleCols = [0, 1, 2, width - 3, width - 2, width - 1].filter((x) => x >= 0 && x < width)
  for (let y = 0; y < height; y++) {
    const rVals = []
    const gVals = []
    const bVals = []
    for (const x of sampleCols) {
      const i = (y * width + x) * bpp
      rVals.push(pixels[i])
      gVals.push(pixels[i + 1])
      bVals.push(pixels[i + 2])
    }
    rVals.sort((a, b) => a - b)
    gVals.sort((a, b) => a - b)
    bVals.sort((a, b) => a - b)
    const mid = rVals.length >> 1
    rowBg[y * 3] = rVals[mid]
    rowBg[y * 3 + 1] = gVals[mid]
    rowBg[y * 3 + 2] = bVals[mid]
  }

  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * bpp
      const dst = (y * width + x) * 4
      rgba[dst] = pixels[src]
      rgba[dst + 1] = pixels[src + 1]
      rgba[dst + 2] = pixels[src + 2]
      rgba[dst + 3] = bpp === 4 ? pixels[src + 3] : 255
    }
  }

  const maxRowDiff = (x, y) => {
    const dst = (y * width + x) * 4
    const bg = y * 3
    return Math.max(
      Math.abs(rgba[dst] - rowBg[bg]),
      Math.abs(rgba[dst + 1] - rowBg[bg + 1]),
      Math.abs(rgba[dst + 2] - rowBg[bg + 2]),
    )
  }

  // Strip isolated top-left studio view label (color ~ (70, 82, 102) inside top-left margin)
  const labelBoxW = Math.min(width, 130)
  const labelBoxH = Math.min(height, 28)
  const isLabelRgb = (x, y) => {
    const i = (y * width + x) * 4
    return Math.abs(rgba[i] - 70) <= 5 && Math.abs(rgba[i + 1] - 82) <= 5 && Math.abs(rgba[i + 2] - 102) <= 5
  }
  const labelVisited = new Uint8Array(labelBoxW * labelBoxH)
  for (let sy = 0; sy < labelBoxH; sy++) {
    for (let sx = 0; sx < labelBoxW; sx++) {
      if (labelVisited[sy * labelBoxW + sx] || !isLabelRgb(sx, sy)) continue
      const comp = []
      const q = [sx, sy]
      labelVisited[sy * labelBoxW + sx] = 1
      let touchesOutsideBox = false
      let touchesOtherObject = false
      while (q.length) {
        const cy = q.pop()
        const cx = q.pop()
        comp.push([cx, cy])
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = cx + dx
            const ny = cy + dy
            if (nx < 0 || ny < 0) continue
            if (nx >= labelBoxW || ny >= labelBoxH) {
              if (nx < width && ny < height && maxRowDiff(nx, ny) > 5) touchesOutsideBox = true
              continue
            }
            if (labelVisited[ny * labelBoxW + nx]) continue
            if (isLabelRgb(nx, ny)) {
              labelVisited[ny * labelBoxW + nx] = 1
              q.push(nx, ny)
            } else if (maxRowDiff(nx, ny) > 6) {
              touchesOtherObject = true
            }
          }
        }
      }
      if (!touchesOutsideBox && !touchesOtherObject) {
        for (const [cx, cy] of comp) {
          const dst = (cy * width + cx) * 4
          const bg = cy * 3
          rgba[dst] = rowBg[bg]
          rgba[dst + 1] = rowBg[bg + 1]
          rgba[dst + 2] = rowBg[bg + 2]
        }
      }
    }
  }

  // Border flood-fill for exterior studio background + exact bluish-gray interior holes (torus/handles)
  const bgMask = new Uint8Array(width * height)
  const queue = new Int32Array(width * height)
  let head = 0
  let tail = 0
  const tryPush = (x, y) => {
    const idx = y * width + x
    if (bgMask[idx]) return
    if (maxRowDiff(x, y) <= 5) {
      bgMask[idx] = 1
      queue[tail++] = idx
    }
  }

  for (let x = 0; x < width; x++) {
    tryPush(x, 0)
    tryPush(x, height - 1)
  }
  for (let y = 0; y < height; y++) {
    tryPush(0, y)
    tryPush(width - 1, y)
  }
  while (head < tail) {
    const idx = queue[head++]
    const x = idx % width
    const y = (idx / width) | 0
    if (x > 0) tryPush(x - 1, y)
    if (x + 1 < width) tryPush(x + 1, y)
    if (y > 0) tryPush(x, y - 1)
    if (y + 1 < height) tryPush(x, y + 1)
  }

  for (let y = 0; y < height; y++) {
    const bg = y * 3
    const bgBlueTint = rowBg[bg + 2] - rowBg[bg]
    for (let x = 0; x < width; x++) {
      const idx = y * width + x
      const dst = idx * 4
      const isHoleBg = bgBlueTint >= 4 && maxRowDiff(x, y) <= 3 && rgba[dst + 2] - rgba[dst] >= 4
      if (bgMask[idx] || isHoleBg) {
        rgba[dst + 3] = 0
      }
    }
  }

  return encodeRgbaPng(width, height, rgba)
}

function scanLoadAssetRefs(code) {
  const refs = []
  const seen = new Set()
  const re = /\bload\s*\(\s*(['"])([^'"]+)\1/g
  let m
  while ((m = re.exec(code)) !== null) {
    const ref = m[2]
    if (!seen.has(ref)) {
      seen.add(ref)
      refs.push(ref)
    }
  }
  return refs
}

function runScultaPackageSubprocess(libIndexMjs, payload) {
  const runnerScript = `
import { readFileSync } from 'node:fs';
import { loadSculta } from ${JSON.stringify(pathToFileURL(libIndexMjs).href)};

const req = JSON.parse(readFileSync(0, 'utf8'));
const engine = await loadSculta();
const session = engine.createSession();
try {
  if (req.unit) session.setUnit(req.unit);
  for (const asset of req.assets ?? []) {
    session.insertAsset(asset.name, readFileSync(asset.absPath));
  }
  let obs;
  try {
    obs = session.eval(req.code, { strict: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.includes("invariant violation on '") ? 3 : 1;
    process.stdout.write(JSON.stringify({ ok: false, exitCode: code, error: msg }));
    process.exit(0);
  }
  if (!obs || obs.ok === false) {
    process.stdout.write(JSON.stringify({ ok: false, exitCode: 3, error: obs?.text ?? 'strict check failed', obs }));
    process.exit(0);
  }
  const lint = session.lint();
  const out = {
    ok: true,
    obs,
    lint,
    glbBase64: req.wantGlb ? Buffer.from(session.exportSceneBytes('glb')).toString('base64') : null,
    svg: req.wantSvg ? session.exportSceneSvg() : null,
    quadBase64: req.wantQuad ? Buffer.from(session.exportScenePngBytes(req.size, 'quad')).toString('base64') : null,
    views: {},
  };
  for (const v of req.views ?? []) {
    const bytes = session.exportViewPngBytes({ view: v, size: req.size, scene: true, transparent: true, labels: false });
    out.views[v] = Buffer.from(bytes).toString('base64');
  }
  process.stdout.write(JSON.stringify(out));
} finally {
  session.free();
}
`
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', runnerScript], {
    cwd: payload.cwd,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: SCULTA_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  })
  if (res.error) {
    throw new Error(`Failed running sculta-3d package helper: ${res.error.message}`)
  }
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || `sculta-3d helper exited ${res.status}`).trim())
  }
  return JSON.parse(res.stdout)
}

function checkLintFindings(findings, allowLintWarn) {
  if (allowLintWarn || !Array.isArray(findings) || !findings.length) return
  const blocking = findings.filter((f) => f && BLOCKED_LINT_CODES.has(f.code))
  if (!blocking.length) return
  const summary = blocking.map((f) => `[${f.code}] ${f.part}: ${f.message}`).join('\n')
  throw new LintOrStrictError(`Sculta lint failed:\n${summary}`)
}

function parseCliArgs(argv) {
  const opts = {
    probe: false,
    json: false,
    project: null,
    copyVendor: null, // null = auto on --glb; true = force copy; false = --no-copy-vendor
    script: null,
    code: null,
    glb: null,
    cutout: null,
    view: DEFAULT_VIEW,
    views: null,
    cutoutsDir: null,
    blueprint: null,
    quad: null,
    size: DEFAULT_SIZE,
    unit: null,
    allowLintWarn: false,
    optimizeMesh: null,
    decimate: null,
    mat: null,
    help: false,
  }

  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length) throw new UsageError(`${flag} requires a value`)
    return argv[i + 1]
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    switch (a) {
      case '-h':
      case '--help':
        opts.help = true
        break
      case '--probe':
        opts.probe = true
        break
      case '--json':
        opts.json = true
        break
      case '--copy-vendor':
        if (opts.copyVendor === false) throw new UsageError('Cannot combine --copy-vendor and --no-copy-vendor')
        opts.copyVendor = true
        break
      case '--no-copy-vendor':
        if (opts.copyVendor === true) throw new UsageError('Cannot combine --copy-vendor and --no-copy-vendor')
        opts.copyVendor = false
        break
      case '--allow-lint-warn':
        opts.allowLintWarn = true
        break
      case '--project':
        opts.project = nextVal(i++, a)
        break
      case '--script':
        opts.script = nextVal(i++, a)
        break
      case '--code':
        opts.code = nextVal(i++, a)
        break
      case '--glb':
        opts.glb = nextVal(i++, a)
        break
      case '--cutout':
        opts.cutout = nextVal(i++, a)
        break
      case '--view': {
        const v = nextVal(i++, a).trim().toLowerCase()
        if (!VALID_VIEWS.has(v)) throw new UsageError(`Invalid --view "${v}". Expected one of ${[...VALID_VIEWS].join('|')}`)
        opts.view = v
        break
      }
      case '--views': {
        const raw = nextVal(i++, a)
        const list = raw
          .split(',')
          .map((v) => v.trim().toLowerCase())
          .filter(Boolean)
        if (!list.length || list.some((v) => !VALID_VIEWS.has(v))) {
          throw new UsageError(`Invalid --views "${raw}". Expected comma-separated values from ${[...VALID_VIEWS].join('|')}`)
        }
        opts.views = [...new Set(list)]
        break
      }
      case '--cutouts-dir':
        opts.cutoutsDir = nextVal(i++, a)
        break
      case '--blueprint':
        opts.blueprint = nextVal(i++, a)
        break
      case '--quad':
        opts.quad = nextVal(i++, a)
        break
      case '--size': {
        const raw = nextVal(i++, a)
        const n = Number(raw)
        if (!Number.isInteger(n) || String(n) !== raw.trim() || n < MIN_SIZE || n > MAX_SIZE) {
          throw new UsageError(`Invalid --size "${raw}". Expected integer in ${MIN_SIZE}..${MAX_SIZE}`)
        }
        opts.size = n
        break
      }
      case '--unit': {
        const u = nextVal(i++, a).trim().toLowerCase()
        if (!VALID_UNITS.has(u)) throw new UsageError(`Invalid --unit "${u}". Expected one of ${[...VALID_UNITS].join('|')}`)
        opts.unit = u
        break
      }
      case '--optimize-mesh':
        opts.optimizeMesh = nextVal(i++, a)
        break
      case '--decimate': {
        const raw = nextVal(i++, a)
        const r = Number(raw)
        if (!Number.isFinite(r) || r < MIN_DECIMATE || r > MAX_DECIMATE) {
          throw new UsageError(`Invalid --decimate "${raw}". Expected number in ${MIN_DECIMATE}..${MAX_DECIMATE}`)
        }
        opts.decimate = r
        break
      }
      case '--mat':
        opts.mat = nextVal(i++, a)
        break
      default:
        throw new UsageError(`Unknown argument "${a}".\n${USAGE}`)
    }
  }

  if (opts.help) return opts
  if (opts.probe) {
    const disallowed =
      opts.project ||
      opts.script ||
      opts.code !== null ||
      opts.glb ||
      opts.cutout ||
      opts.views ||
      opts.cutoutsDir ||
      opts.blueprint ||
      opts.quad ||
      opts.optimizeMesh ||
      opts.copyVendor !== null
    if (disallowed) throw new UsageError('--probe cannot be combined with project or build flags')
    return opts
  }

  if (!opts.project) throw new UsageError(`--project <dir> is required.\n${USAGE}`)
  if ((opts.views && !opts.cutoutsDir) || (!opts.views && opts.cutoutsDir)) {
    throw new UsageError('--views and --cutouts-dir must be provided together')
  }
  if (opts.script && opts.code !== null) {
    throw new UsageError('Pass either --script or --code, not both')
  }
  if (opts.optimizeMesh && (opts.script || opts.code !== null)) {
    throw new UsageError('Cannot combine --optimize-mesh with --script or --code')
  }
  if (!opts.optimizeMesh && (opts.decimate !== null || opts.mat !== null)) {
    throw new UsageError('--decimate and --mat require --optimize-mesh')
  }
  const hasBuildMode = Boolean(opts.script || opts.code !== null || opts.optimizeMesh)
  if (!hasBuildMode && opts.copyVendor !== true) {
    throw new UsageError(`Specify --copy-vendor, --script, --code, or --optimize-mesh.\n${USAGE}`)
  }
  return opts
}

function ensureParentDir(filePath) {
  mkdirSync(dirname(filePath), { recursive: true })
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  if (opts.probe) {
    const found = findSculta()
    const payload = {
      ok: true,
      scultaInstalled: Boolean(found),
      scultaPath: found ? found.path : null,
      scultaVersion: found ? found.version : null,
      threeVendorPath: isFile(VENDOR_BUNDLE_PATH) ? VENDOR_BUNDLE_PATH : null,
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload)}\n`)
    } else {
      const status = found ? `installed (${found.version} at ${found.path})` : 'not installed'
      process.stdout.write(
        `sculta: ${status}\nthreeVendorPath: ${payload.threeVendorPath ?? 'missing'}\n`,
      )
    }
    return 0
  }

  const realProject = resolveRealProjectDir(opts.project)
  const hasBuildMode = Boolean(opts.script || opts.code !== null || opts.optimizeMesh)

  if (!hasBuildMode && opts.copyVendor === true) {
    const copied = copyVendorFiles(realProject)
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, copiedVendor: copied })}\n`)
    } else {
      process.stdout.write(`Copied vendor files: ${copied.join(', ')}\n`)
    }
    return 0
  }

  // Validate all Project inputs/outputs BEFORE checking sculta or spawning anything
  let code = ''
  const referencedAssets = []

  if (opts.script) {
    const scriptIn = resolveContainedInputFile(realProject, opts.script, '--script')
    code = readFileSync(scriptIn.abs, 'utf8')
  } else if (opts.code !== null) {
    if (!opts.code.trim()) throw new UsageError('--code must be non-empty')
    code = opts.code
  } else if (opts.optimizeMesh) {
    const meshIn = resolveContainedInputFile(realProject, opts.optimizeMesh, '--optimize-mesh')
    const ext = extname(meshIn.rel).toLowerCase()
    if (!ALLOWED_MESH_INPUT_EXTS.has(ext)) {
      throw new UsageError(`--optimize-mesh expects .glb, .stl, or .obj, got ${ext || 'none'}`)
    }
    if (meshIn.rel.includes('"') || /[\r\n\0]/.test(meshIn.rel)) {
      throw new UsageError(`--optimize-mesh path ${JSON.stringify(meshIn.rel)} contains unsupported characters`)
    }
    referencedAssets.push({ name: meshIn.rel, absPath: meshIn.abs, isOptimizeInput: true })
    const stages = [`part = load(${JSON.stringify(meshIn.rel)})`]
    if (opts.decimate !== null) stages.push(`decimate(ratio=${opts.decimate})`)
    if (opts.mat !== null) stages.push(buildMatStage(opts.mat))
    code = stages.join(' | ')
  }

  for (const ref of scanLoadAssetRefs(code)) {
    const resolvedRef = resolveContainedInputFile(realProject, ref, 'load() asset')
    if (!referencedAssets.some((a) => pathCompareKey(a.absPath) === pathCompareKey(resolvedRef.abs))) {
      referencedAssets.push({ name: ref, absPath: resolvedRef.abs, isOptimizeInput: false })
    }
  }

  const outGlb = opts.glb ? resolveContainedOutputPath(realProject, opts.glb, '--glb') : null
  if (opts.optimizeMesh && outGlb && pathCompareKey(outGlb.abs) === pathCompareKey(referencedAssets[0].absPath)) {
    throw new UsageError('--glb output cannot overwrite the --optimize-mesh input file')
  }
  const outCutout = opts.cutout ? resolveContainedOutputPath(realProject, opts.cutout, '--cutout') : null
  const outCutoutsDir = opts.cutoutsDir ? resolveContainedOutputPath(realProject, opts.cutoutsDir, '--cutouts-dir', true) : null
  const outViewFiles = (opts.views ?? []).map((v) => ({
    view: v,
    out: resolveContainedOutputPath(realProject, `${outCutoutsDir.rel}/${v}.png`, `--cutouts-dir/${v}.png`),
  }))
  const outBlueprint = opts.blueprint ? resolveContainedOutputPath(realProject, opts.blueprint, '--blueprint') : null
  const outQuad = opts.quad ? resolveQuadOutputPath(realProject, opts.quad) : null

  const found = findSculta()
  if (!found) {
    process.stderr.write(
      'SCULTA_NOT_INSTALLED: sculta CLI was not found on PATH. Do NOT block or ask the user to install software during a video run; fall back to vendor/three-gltf.bundle.js procedural geometry or Tier 1 2D scenes.\n',
    )
    return 4
  }

  const libIndexMjs = findScultaPackageLib(found.path)
  const needsAssetUpload = referencedAssets.length > 0
  const requestedCutoutViews = []
  if (outCutout) requestedCutoutViews.push(opts.view)
  for (const item of outViewFiles) {
    if (!requestedCutoutViews.includes(item.view)) requestedCutoutViews.push(item.view)
  }

  const writtenFiles = []

  // When load() is present and sculta-3d WASM lib/index.mjs exists, run the whole pipeline via ScultaSession + insertAsset
  // because `sculta` CLI sandbox disables filesystem load() without insertAsset.
  if (needsAssetUpload && libIndexMjs) {
    const res = runScultaPackageSubprocess(libIndexMjs, {
      cwd: realProject,
      unit: opts.unit,
      code,
      assets: referencedAssets.map((a) => ({ name: a.name, absPath: a.absPath })),
      wantGlb: Boolean(outGlb),
      wantSvg: Boolean(outBlueprint),
      wantQuad: Boolean(outQuad),
      views: requestedCutoutViews,
      size: opts.size,
    })
    if (!res.ok) {
      process.stderr.write(`${res.error || 'Sculta evaluation failed'}\n`)
      return res.exitCode === 3 ? 3 : 1
    }
    checkLintFindings(res.lint?.findings, opts.allowLintWarn)

    if (outGlb && res.glbBase64) {
      ensureParentDir(outGlb.abs)
      writeFileSync(outGlb.abs, Buffer.from(res.glbBase64, 'base64'))
      writtenFiles.push(outGlb.rel)
    }
    if (outBlueprint && res.svg != null) {
      ensureParentDir(outBlueprint.abs)
      writeFileSync(outBlueprint.abs, res.svg, 'utf8')
      writtenFiles.push(outBlueprint.rel)
    }
    if (outQuad && res.quadBase64) {
      ensureParentDir(outQuad)
      writeFileSync(outQuad, Buffer.from(res.quadBase64, 'base64'))
      writtenFiles.push(outQuad)
    }
    if (outCutout && res.views[opts.view]) {
      ensureParentDir(outCutout.abs)
      writeFileSync(outCutout.abs, toTransparentCutoutPng(Buffer.from(res.views[opts.view], 'base64')))
      writtenFiles.push(outCutout.rel)
    }
    for (const item of outViewFiles) {
      if (res.views[item.view]) {
        ensureParentDir(item.out.abs)
        writeFileSync(item.out.abs, toTransparentCutoutPng(Buffer.from(res.views[item.view], 'base64')))
        writtenFiles.push(item.out.rel)
      }
    }
  } else {
    // 1. Run external `sculta lint --json`
    const lintArgs = ['lint', '--json']
    if (opts.unit) lintArgs.push('--unit', opts.unit)
    lintArgs.push('-')
    const lintRes = runScultaBinary(found.path, lintArgs, { cwd: realProject, input: code })
    if (lintRes.error) throw lintRes.error
    let lintJson = null
    try {
      lintJson = JSON.parse((lintRes.stdout ?? '').trim() || '{}')
    } catch {}
    if (lintRes.status === 3 || (lintJson && lintJson.ok === false && String(lintJson.error || '').includes("invariant violation on '"))) {
      process.stderr.write(`${lintJson?.error || lintRes.stderr || lintRes.stdout || 'Strict invariant failed'}\n`)
      return 3
    }
    if (lintRes.status !== 0 || (lintJson && lintJson.ok === false)) {
      process.stderr.write(`${lintJson?.error || lintRes.stderr || lintRes.stdout || 'Sculta lint failed'}\n`)
      return 1
    }
    checkLintFindings(lintJson?.findings, opts.allowLintWarn)

    // 2. Run external `sculta eval --strict --scene` for .glb / .svg / --quad (or dry validation if no outputs)
    if (outGlb || outBlueprint || outQuad || requestedCutoutViews.length === 0) {
      const evalArgs = ['eval', '--strict', '--scene', '--json']
      if (opts.unit) evalArgs.push('--unit', opts.unit)
      if (outGlb) {
        ensureParentDir(outGlb.abs)
        evalArgs.push('--out', outGlb.abs)
      }
      if (outBlueprint) {
        ensureParentDir(outBlueprint.abs)
        evalArgs.push('--draw', outBlueprint.abs)
      }
      if (outQuad) {
        ensureParentDir(outQuad)
        evalArgs.push('--render', outQuad, '--view', 'quad', '--size', String(opts.size))
      }
      evalArgs.push('-')

      const evalRes = runScultaBinary(found.path, evalArgs, { cwd: realProject, input: code })
      if (evalRes.error) throw evalRes.error
      let evalJson = null
      try {
        evalJson = JSON.parse((evalRes.stdout ?? '').trim() || '{}')
      } catch {}
      if (evalRes.status === 3 || (evalJson && evalJson.ok === false && String(evalJson.error || '').includes("invariant violation on '"))) {
        process.stderr.write(`${evalJson?.error || evalRes.stderr || evalRes.stdout || 'Strict invariant failed'}\n`)
        return 3
      }
      if (evalRes.status !== 0 || !evalJson || evalJson.ok === false) {
        process.stderr.write(`${evalJson?.error || evalRes.stderr || evalRes.stdout || 'Sculta eval failed'}\n`)
        return 1
      }
      if (outGlb) writtenFiles.push(outGlb.rel)
      if (outBlueprint) writtenFiles.push(outBlueprint.rel)
      if (outQuad) writtenFiles.push(outQuad)
    }

    // 3. Render transparent RGBA cutouts via external sculta-3d package subprocess (or fallback to `sculta render`)
    if (requestedCutoutViews.length > 0) {
      const renderedByView = new Map()
      if (libIndexMjs) {
        const sub = runScultaPackageSubprocess(libIndexMjs, {
          cwd: realProject,
          unit: opts.unit,
          code,
          assets: [],
          wantGlb: false,
          wantSvg: false,
          wantQuad: false,
          views: requestedCutoutViews,
          size: opts.size,
        })
        if (!sub.ok) {
          process.stderr.write(`${sub.error || 'Cutout render failed'}\n`)
          return sub.exitCode === 3 ? 3 : 1
        }
        for (const v of requestedCutoutViews) {
          if (sub.views[v]) {
            renderedByView.set(v, toTransparentCutoutPng(Buffer.from(sub.views[v], 'base64')))
          }
        }
      } else {
        const tmpRenderDir = mkdtempSync(join(tmpdir(), 'dome-sculta-render-'))
        try {
          for (const v of requestedCutoutViews) {
            const tmpPng = join(tmpRenderDir, `${v}.png`)
            const rArgs = ['render', '--scene', '--view', v, '--size', String(opts.size), '--out', tmpPng]
            if (opts.unit) rArgs.push('--unit', opts.unit)
            rArgs.push('-')
            const rRes = runScultaBinary(found.path, rArgs, { cwd: realProject, input: code })
            if (rRes.error || rRes.status !== 0) {
              process.stderr.write(`${rRes.stderr || rRes.stdout || 'sculta render failed'}\n`)
              return rRes.status === 3 ? 3 : 1
            }
            renderedByView.set(v, toTransparentCutoutPng(readFileSync(tmpPng)))
          }
        } finally {
          rmSync(tmpRenderDir, { recursive: true, force: true })
        }
      }

      if (outCutout && renderedByView.has(opts.view)) {
        ensureParentDir(outCutout.abs)
        writeFileSync(outCutout.abs, renderedByView.get(opts.view))
        writtenFiles.push(outCutout.rel)
      }
      for (const item of outViewFiles) {
        if (renderedByView.has(item.view)) {
          ensureParentDir(item.out.abs)
          writeFileSync(item.out.abs, renderedByView.get(item.view))
          writtenFiles.push(item.out.rel)
        }
      }
    }
  }

  let copiedVendor = []
  const shouldCopyVendor = opts.copyVendor === true || (opts.copyVendor === null && Boolean(outGlb))
  if (shouldCopyVendor) {
    copiedVendor = copyVendorFiles(realProject)
  }

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, scultaVersion: found.version, written: writtenFiles, copiedVendor })}\n`,
    )
  } else {
    process.stdout.write(
      `OK (sculta ${found.version}): ${writtenFiles.length ? writtenFiles.join(', ') : 'lint + strict eval passed'}${copiedVendor.length ? `; vendor: ${copiedVendor.join(', ')}` : ''}\n`,
    )
  }
  return 0
}

try {
  process.exitCode = main()
} catch (err) {
  if (err instanceof UsageError) {
    process.stderr.write(`USAGE_ERROR: ${err.message}\n`)
    process.exitCode = 2
  } else if (err instanceof LintOrStrictError) {
    process.stderr.write(`${err.message}\n`)
    process.exitCode = 3
  } else {
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}

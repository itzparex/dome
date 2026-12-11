#!/usr/bin/env node
// Deterministic Director beat planner: infers format/safe-zone/presets, verifies WCAG palette
// contrast, and segments Whisper word timings strictly at phrase boundaries with xfade clock sync.
// Standalone: pure Node built-ins + sibling ./scene-frames.mjs only (zero npm or src/ imports).
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const { frameCount, sceneLength, soloSceneLength } = await import('./scene-frames.mjs')

const ASPECT_SIZES = {
  '9:16': { w: 1080, h: 1920 },
  '16:9': { w: 1920, h: 1080 },
  '1:1': { w: 1080, h: 1080 },
}

const VALID_ASPECTS = new Set(['9:16', '16:9', '1:1'])
const VALID_FPS = new Set([30, 60])
const DEFAULT_CROSSFADE_SEC = 0.4
const DEFAULT_TARGET_BEAT_SEC = 3.6
const MIN_WCAG_CONTRAST = 3.0
const MIN_TEXT_CONTRAST = 4.5

const DEFAULT_PALETTE = {
  bg: '#0f172a',
  surface: '#1e293b',
  text: '#f8fafc',
  accent: '#38bdf8',
  pillBg: '#020617',
}

const QUADRANTS = ['top-left', 'top-right', 'bottom-right', 'bottom-left']
const MIDDLE_ROLES = ['setup', 'body', 'proof']
const MIDDLE_LAYOUTS = ['split-callout', 'media-focus', 'stat-proof', 'caption-overlay']
const PACING_VARIATION = [0.88, 1.14, 0.95, 1.18, 0.84]

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v)
const round2 = (n) => Math.round(n * 100) / 100
const round3 = (n) => Math.round(n * 1000) / 1000
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))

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
  const st = statSync(realRoot)
  if (!st.isDirectory()) {
    throw new Error(`Project path ${projectDir} is not a directory`)
  }
  return realRoot
}

function assertContainedSegments(realRoot, relSegments, label) {
  let cur = realRoot
  for (const seg of relSegments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      throw new Error(`${label} escapes the Project folder`)
    }
    cur = join(cur, seg)
    let lst
    try {
      lst = lstatSync(cur)
    } catch (err) {
      if (err && err.code === 'ENOENT') return null
      throw err
    }
    let realCur
    try {
      realCur = realpathSync(cur)
    } catch {
      throw new Error(`${label} is a broken or escaping symlink outside the Project folder`)
    }
    if (!realCur.startsWith(realRoot + sep)) {
      throw new Error(`${label} escapes the Project folder`)
    }
    if (lst && !lst.isFile() && !lst.isDirectory() && !lst.isSymbolicLink()) {
      throw new Error(`${label} is not a regular file or directory`)
    }
  }
  return cur
}

function readContainedJson(realRoot, relSegments, label) {
  const path = assertContainedSegments(realRoot, relSegments, label)
  if (!path) return { exists: false, data: null }
  const st = statSync(realpathSync(path))
  if (!st.isFile()) return { exists: false, data: null }
  try {
    return { exists: true, data: JSON.parse(readFileSync(path, 'utf8')) }
  } catch {
    return { exists: true, data: null }
  }
}

function readContainedWhisperTranscripts(realRoot) {
  const dirPath = assertContainedSegments(realRoot, ['.dome-cache', 'whisper'], '.dome-cache/whisper')
  if (!dirPath) return []
  const realDir = realpathSync(dirPath)
  if (!statSync(realDir).isDirectory()) return []
  const files = readdirSync(realDir).filter((f) => f.endsWith('.json')).sort()
  const transcripts = []
  for (const file of files) {
    const res = readContainedJson(realRoot, ['.dome-cache', 'whisper', file], `.dome-cache/whisper/${file}`)
    if (!res.data || !isPlainObject(res.data) || !Array.isArray(res.data.words)) continue
    const words = []
    let prevStart = 0
    for (const raw of res.data.words) {
      if (!isPlainObject(raw) || typeof raw.word !== 'string' || !raw.word.trim()) continue
      if (!isFiniteNum(raw.start) || raw.start < 0 || !isFiniteNum(raw.end)) continue
      const start = Math.max(prevStart, raw.start)
      const end = Math.max(start + 0.01, raw.end)
      prevStart = start
      words.push({ word: raw.word.trim(), start, end })
    }
    if (words.length > 0) {
      transcripts.push({
        file: typeof res.data.file === 'string' ? res.data.file : file,
        words,
      })
    }
  }
  return transcripts
}

// --- WCAG 2.1 Color & Contrast Helpers (matching preset-catalog.ts) ---
const NAMED_COLORS = {
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  transparent: { r: 0, g: 0, b: 0, a: 0 },
}
const clamp255 = (n) => Math.min(255, Math.max(0, n))
const clampAlpha = (n) => Math.min(1, Math.max(0, n))

function parseRgbPart(raw) {
  const t = raw.trim()
  if (t.endsWith('%')) {
    const pct = Number(t.slice(0, -1))
    return Number.isFinite(pct) ? clamp255((pct / 100) * 255) : null
  }
  const n = Number(t)
  return Number.isFinite(n) ? clamp255(n) : null
}

function parseAlphaPart(raw) {
  const t = raw.trim()
  if (t.endsWith('%')) {
    const pct = Number(t.slice(0, -1))
    return Number.isFinite(pct) ? clampAlpha(pct / 100) : null
  }
  const n = Number(t)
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
  const ch = (v) => {
    const s = clamp255(v) / 255
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * ch(rgb.r) + 0.7152 * ch(rgb.g) + 0.0722 * ch(rgb.b)
}

function contrastRatio(fg, bg) {
  const eff =
    fg.a < 1
      ? {
          r: fg.r * fg.a + bg.r * (1 - fg.a),
          g: fg.g * fg.a + bg.g * (1 - fg.a),
          b: fg.b * fg.a + bg.b * (1 - fg.a),
        }
      : fg
  const l1 = relativeLuminance(eff)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function ratioOf(fgStr, bgStr) {
  const fg = parseColor(fgStr)
  const bg = parseColor(bgStr)
  if (!fg || !bg || fg.a <= 0 || bg.a < 0.5) return 0
  return contrastRatio(fg, bg)
}

function validColor(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const c = parseColor(raw.trim())
  return c && c.a > 0 ? raw.trim() : null
}

function buildVerifiedPalette(brandData, reviewData) {
  const brandObj = isPlainObject(brandData) ? brandData : {}
  const presetSel = isPlainObject(reviewData?.presetSelection) ? reviewData.presetSelection : {}

  const rawBg = validColor(brandObj.bg ?? brandObj.background ?? presetSel.brandBg)
  const rawSurface = validColor(brandObj.surface)
  const rawText = validColor(brandObj.text ?? brandObj.color ?? presetSel.brandText)
  const rawAccent = validColor(brandObj.accent ?? presetSel.brandAccent)
  const rawPillBg = validColor(brandObj.pillBg ?? brandObj.pill_bg)

  const adjusted = []
  let bg = rawBg ?? DEFAULT_PALETTE.bg
  const bgParsed = parseColor(bg)
  if (!bgParsed || bgParsed.a < 0.5) {
    bg = DEFAULT_PALETTE.bg
    if (rawBg) adjusted.push('bg')
  }
  const bgDark = relativeLuminance(parseColor(bg)) < 0.35

  let text = rawText ?? (bgDark ? '#f8fafc' : '#0f172a')
  if (ratioOf(text, bg) < MIN_TEXT_CONTRAST) {
    const lightRatio = ratioOf('#f8fafc', bg)
    const darkRatio = ratioOf('#0f172a', bg)
    if (lightRatio >= MIN_TEXT_CONTRAST || darkRatio >= MIN_TEXT_CONTRAST) {
      text = lightRatio >= darkRatio ? '#f8fafc' : '#0f172a'
    } else {
      bg = DEFAULT_PALETTE.bg
      text = DEFAULT_PALETTE.text
      adjusted.push('bg')
    }
    if (rawText) adjusted.push('text')
  }

  const textIsLight = relativeLuminance(parseColor(text)) > 0.35
  const defaultSurfaceForText = textIsLight ? '#1e293b' : '#e2e8f0'
  const defaultPillBgForText = textIsLight ? '#020617' : '#f1f5f9'

  let surface = rawSurface ?? defaultSurfaceForText
  if (ratioOf(text, surface) < MIN_TEXT_CONTRAST) {
    surface = defaultSurfaceForText
    if (rawSurface) adjusted.push('surface')
  }

  let pillBg = rawPillBg ?? defaultPillBgForText
  if (ratioOf(text, pillBg) < MIN_TEXT_CONTRAST) {
    pillBg = defaultPillBgForText
    if (rawPillBg) adjusted.push('pillBg')
  }

  const accentMeetsAll = (cand) =>
    ratioOf(cand, bg) >= MIN_WCAG_CONTRAST &&
    ratioOf(cand, surface) >= MIN_WCAG_CONTRAST &&
    ratioOf(cand, pillBg) >= MIN_WCAG_CONTRAST

  let accent = rawAccent ?? (textIsLight ? '#38bdf8' : '#0369a1')
  if (!accentMeetsAll(accent)) {
    const fallbackCandidates = textIsLight
      ? ['#38bdf8', '#f0a726', text]
      : ['#0369a1', '#0f172a', text]
    accent = fallbackCandidates.find(accentMeetsAll) ?? text
    if (rawAccent) adjusted.push('accent')
  }

  const uniqueAdjusted = [...new Set(adjusted)]
  const paletteNote = uniqueAdjusted.length
    ? `Adjusted low-contrast brand.json colors (${uniqueAdjusted.join(', ')}) to satisfy WCAG >= 3.0 contrast.`
    : null

  return {
    palette: { bg, surface, text, accent, pillBg },
    paletteNote,
  }
}

function inferAspectFromAssets(assetsData) {
  const media = Array.isArray(assetsData?.media) ? assetsData.media : []
  const weights = { '9:16': 0, '16:9': 0, '1:1': 0 }
  let totalWeight = 0
  for (const item of media) {
    if (!isPlainObject(item) || item.kind !== 'video') continue
    if (!isFiniteNum(item.width) || !isFiniteNum(item.height) || item.width <= 0 || item.height <= 0) continue
    const w = isFiniteNum(item.duration) && item.duration > 0 ? item.duration : 1
    const label = item.width === item.height ? '1:1' : item.width > item.height ? '16:9' : '9:16'
    weights[label] += w
    totalWeight += w
  }
  if (totalWeight <= 0) return '9:16'
  let best = '9:16'
  let bestW = -1
  for (const candidate of ['16:9', '9:16', '1:1']) {
    if (weights[candidate] > bestW) {
      bestW = weights[candidate]
      best = candidate
    }
  }
  return best
}

function inferMediaDuration(assetsData, preferredVoFile) {
  const media = Array.isArray(assetsData?.media) ? assetsData.media : []
  if (preferredVoFile) {
    const match = media.find((m) => isPlainObject(m) && m.file === preferredVoFile && isFiniteNum(m.duration))
    if (match) return match.duration
  }
  let voMax = 0
  let anyMax = 0
  for (const m of media) {
    if (!isPlainObject(m) || !isFiniteNum(m.duration) || m.duration <= 0) continue
    anyMax = Math.max(anyMax, m.duration)
    if (m.role === 'voiceover') voMax = Math.max(voMax, m.duration)
  }
  return voMax > 0 ? voMax : anyMax
}

function buildSafeZone(aspect, size, enabled) {
  if (aspect === '9:16') {
    return { enabled, xMin: 90, xMax: 890, yMin: 260, yMax: 1420 }
  }
  return {
    enabled,
    xMin: Math.round(0.08 * size.w),
    xMax: Math.round(0.92 * size.w),
    yMin: Math.round(0.08 * size.h),
    yMax: Math.round(0.92 * size.h),
  }
}

function assignRolesAndLayouts(count) {
  const parts = []
  const layouts = []
  const quadrants = []
  for (let i = 0; i < count; i++) {
    let part
    if (i === 0) part = 'hook'
    else if (i === count - 1) part = 'cta'
    else part = MIDDLE_ROLES[(i - 1) % MIDDLE_ROLES.length]
    parts.push(part)

    let layout
    if (part === 'hook') layout = 'hero-headline'
    else if (part === 'cta') layout = 'cta-endcard'
    else layout = MIDDLE_LAYOUTS[(i - 1) % MIDDLE_LAYOUTS.length]
    if (i > 0 && layout === layouts[i - 1]) {
      layout = MIDDLE_LAYOUTS[(MIDDLE_LAYOUTS.indexOf(layout) + 1) % MIDDLE_LAYOUTS.length]
    }
    layouts.push(layout)
    quadrants.push(QUADRANTS[i % QUADRANTS.length])
  }
  return { parts, layouts, quadrants }
}

function boundaryPenalty(words, idx) {
  const prev = words[idx - 1]
  const next = words[idx]
  const gap = next.start - prev.end
  if (gap < -1e-6) return Number.POSITIVE_INFINITY
  const trimmed = prev.word.trim()
  const strongPunct = /[.!?…]["')\]]*$/.test(trimmed)
  const softPunct = /[,;:—–-]["')\]]*$/.test(trimmed)
  const isPause = gap >= 0.18

  if (strongPunct && isPause) return 0
  if (isPause && softPunct) return 0.5
  if (isPause) return 1.5
  if (strongPunct) return 2.0
  if (softPunct && gap >= 0.04) return 8.0
  if (softPunct) return 14.0
  return 100.0 - Math.min(20, Math.max(0, gap) * 100)
}

function segmentSilentDuration(totalSec, fps, crossfadeSec, targetBeatSec) {
  const safeTotal = Math.max(2.0, round3(totalSec > 0 ? totalSec : 12.0))
  if (safeTotal <= 6.0 && (safeTotal < 4.0 + crossfadeSec || targetBeatSec >= safeTotal * 0.7)) {
    return [safeTotal]
  }
  const minN = Math.max(1, Math.ceil((safeTotal + crossfadeSec) / (6.0 + crossfadeSec)))
  const stepApprox = Math.max(2.0 + crossfadeSec, targetBeatSec - crossfadeSec * 0.5)
  const maxN = Math.max(minN, Math.floor((safeTotal + crossfadeSec) / (2.0 + crossfadeSec)))
  const n = clamp(Math.round((safeTotal + crossfadeSec) / stepApprox), minN, maxN)
  if (n <= 1) return [clamp(safeTotal, 2.0, 6.0)]

  const rawWeights = Array.from({ length: n }, (_, i) => PACING_VARIATION[i % PACING_VARIATION.length])
  const sumW = rawWeights.reduce((a, b) => a + b, 0)
  const totalWithOverlaps = safeTotal + (n - 1) * crossfadeSec
  const durs = rawWeights.map((w, i) => {
    const minD = i === 0 || i === n - 1 ? 2.0 + crossfadeSec : 2.0 + 2 * crossfadeSec
    return clamp(round3((totalWithOverlaps * w) / sumW), minD, 6.0)
  })
  // Adjust rounding discrepancy into longest feasible slot
  const targetSum = round3(totalWithOverlaps)
  let diff = round3(targetSum - durs.reduce((a, b) => a + b, 0))
  for (let pass = 0; pass < n && Math.abs(diff) > 0.001; pass++) {
    const idx = pass % n
    const minD = idx === 0 || idx === n - 1 ? 2.0 + crossfadeSec : 2.0 + 2 * crossfadeSec
    const cand = round3(durs[idx] + diff)
    const clamped = clamp(cand, minD, 6.0)
    diff = round3(diff - (clamped - durs[idx]))
    durs[idx] = clamped
  }
  // Final verification against scene-frames
  for (let i = 0; i < durs.length; i++) {
    const ovIn = i > 0 ? crossfadeSec : 0
    const ovOut = i < durs.length - 1 ? crossfadeSec : 0
    if (!soloSceneLength(durs[i], ovIn, ovOut, fps).ok) {
      durs[i] = clamp(2.0 + ovIn + ovOut + 0.05, 2.0, 6.0)
    }
  }
  return durs
}

function segmentTailWithLeadingCrossfade(rem, fps, crossfadeSec, targetBeatSec) {
  const c = crossfadeSec
  const minSpanFor = (ovIn, ovOut) => round3(2.0 + (ovIn + ovOut) / 2)
  const maxSpanFor = (ovIn, ovOut) => round3(6.0 - (ovIn + ovOut) / 2)

  const feasibleKs = []
  const maxPossibleK = Math.max(1, Math.floor(rem / Math.max(1.5, 2.0 + c * 0.5)) + 2)
  for (let k = 1; k <= maxPossibleK; k++) {
    let minSum = 0
    let maxSum = 0
    for (let m = 0; m < k; m++) {
      const ovIn = c
      const ovOut = m < k - 1 ? c : 0
      minSum += minSpanFor(ovIn, ovOut)
      maxSum += maxSpanFor(ovIn, ovOut)
    }
    if (rem >= minSum - 1e-6 && rem <= maxSum + 1e-6) {
      feasibleKs.push(k)
    }
  }
  if (feasibleKs.length === 0) return null

  const bestK = feasibleKs.reduce((best, k) => {
    const est = Math.max(1, Math.round((rem + k * c) / targetBeatSec))
    const dK = Math.abs(k - est)
    const dBest = Math.abs(best - est)
    if (dK !== dBest) return dK < dBest ? k : best
    return k > best ? k : best
  }, feasibleKs[0])

  const buildForK = (k) => {
    const ovIns = Array.from({ length: k }, () => c)
    const ovOuts = Array.from({ length: k }, (_, m) => (m < k - 1 ? c : 0))
    const minSpans = ovIns.map((ovIn, m) => minSpanFor(ovIn, ovOuts[m]))
    const maxSpans = ovIns.map((ovIn, m) => maxSpanFor(ovIn, ovOuts[m]))
    const weights = Array.from({ length: k }, (_, m) => PACING_VARIATION[(m + 1) % PACING_VARIATION.length])
    const sumW = weights.reduce((a, b) => a + b, 0)
    const spans = weights.map((w, m) => clamp(round3((rem * w) / sumW), minSpans[m], maxSpans[m]))

    let diff = round3(rem - spans.reduce((a, b) => a + b, 0))
    for (let pass = 0; pass < k * 3 && Math.abs(diff) > 0.0005; pass++) {
      const idx = pass % k
      const next = clamp(round3(spans[idx] + diff), minSpans[idx], maxSpans[idx])
      diff = round3(diff - (next - spans[idx]))
      spans[idx] = next
    }
    if (Math.abs(diff) > 0.002) return null

    const out = []
    for (let m = 0; m < k; m++) {
      const ovIn = ovIns[m]
      const ovOut = ovOuts[m]
      const dur = round3(spans[m] + (ovIn + ovOut) / 2)
      if (!sceneLength(dur, fps).ok || !soloSceneLength(dur, ovIn, ovOut, fps).ok) {
        return null
      }
      out.push({ span: spans[m], duration: dur, overlapIn: ovIn, overlapOut: ovOut })
    }
    return out
  }

  return buildForK(bestK) ?? feasibleKs.map(buildForK).find(Boolean) ?? null
}

function segmentSpeechWords(words, totalAudioEnd, fps, crossfadeSec, targetBeatSec, hasTail = false) {
  const W = words.length
  const minLastTail = hasTail ? 2.0 + crossfadeSec / 2 : 2.0
  const tailEnd = round3(Math.max(words[W - 1].end + 0.25, totalAudioEnd || 0, minLastTail))
  const boundaries = Array.from({ length: W + 1 }, (_, idx) => {
    if (idx === 0) return 0
    if (idx === W) return tailEnd
    const prevEnd = words[idx - 1].end
    const nextStart = words[idx].start
    if (nextStart >= prevEnd) {
      const mid = round3((prevEnd + nextStart) / 2)
      return mid >= prevEnd && mid <= nextStart ? mid : nextStart
    }
    return prevEnd
  })

  const penalties = Array.from({ length: W + 1 }, (_, idx) =>
    idx === 0 || idx === W ? 0 : boundaryPenalty(words, idx),
  )

  // DP: best state at index idx stores { cost, prevIdx, stepCount, lastDur }
  const dp = Array.from({ length: W + 1 }, () => null)
  dp[0] = { cost: 0, prevIdx: -1, stepCount: 0, lastDur: null }

  const maxStepSpan = 6.0
  for (let i = 0; i < W; i++) {
    const state = dp[i]
    if (!state) continue
    for (let j = i + 1; j <= W; j++) {
      if (j < W && !Number.isFinite(penalties[j])) continue
      const isSingle = i === 0 && j === W && !hasTail
      const ovIn = isSingle ? 0 : i === 0 ? 0 : crossfadeSec
      const ovOut = isSingle ? 0 : j < W || hasTail ? crossfadeSec : 0
      const dur = round3(boundaries[j] - boundaries[i] + (ovIn + ovOut) / 2)
      if (dur > maxStepSpan + 0.1) break
      if (!sceneLength(dur, fps).ok) continue
      if (!soloSceneLength(dur, ovIn, ovOut, fps).ok) continue

      const desired = clamp(
        targetBeatSec * PACING_VARIATION[state.stepCount % PACING_VARIATION.length],
        2.0 + ovIn + ovOut + 0.05,
        5.8,
      )
      const durPenalty = Math.pow(dur - desired, 2) * 1.5
      const metroPenalty =
        state.lastDur !== null && Math.abs(dur - state.lastDur) < 0.25
          ? (0.25 - Math.abs(dur - state.lastDur)) * 4.0
          : 0
      const totalCost = state.cost + penalties[j] + durPenalty + metroPenalty

      const cur = dp[j]
      if (!cur || totalCost < cur.cost) {
        dp[j] = { cost: totalCost, prevIdx: i, stepCount: state.stepCount + 1, lastDur: dur }
      }
    }
  }

  if (!dp[W]) {
    if (hasTail) return null
    // Fallback: single clamped scene if total length cannot accommodate overlaps
    const safeDur = clamp(tailEnd, 2.0, 6.0)
    return [{ startIdx: 0, endIdx: W, boundaryStart: 0, boundaryEnd: safeDur, duration: safeDur, overlapIn: 0, overlapOut: 0 }]
  }

  const indices = []
  let cursor = W
  while (cursor > 0) {
    const prev = dp[cursor].prevIdx
    indices.push([prev, cursor])
    cursor = prev
  }
  indices.reverse()

  const n = indices.length
  return indices.map(([startIdx, endIdx], idx) => {
    const isSingle = n === 1 && !hasTail
    const ovIn = isSingle ? 0 : idx > 0 ? crossfadeSec : 0
    const ovOut = isSingle ? 0 : idx < n - 1 || hasTail ? crossfadeSec : 0
    const bStart = boundaries[startIdx]
    const bEnd = boundaries[endIdx]
    const duration = round3(bEnd - bStart + (ovIn + ovOut) / 2)
    return {
      startIdx,
      endIdx,
      boundaryStart: bStart,
      boundaryEnd: bEnd,
      duration,
      overlapIn: ovIn,
      overlapOut: ovOut,
    }
  })
}

/**
 * Computes a deterministic beat plan for a DOME Project folder using Locked > Override > Auto priority,
 * WCAG palette verification, and phrase-boundary Whisper cut segmentation on the xfade clock.
 */
export async function planProjectBeats({
  projectDir,
  fps: overrideFps,
  aspect: overrideAspect,
  crossfadeSec: overrideCrossfadeSec,
  targetBeatSec: overrideTargetBeatSec,
} = {}) {
  const realRoot = resolveRealProjectDir(projectDir)

  if (overrideFps !== undefined && !VALID_FPS.has(overrideFps)) {
    throw new Error(`Invalid fps ${JSON.stringify(overrideFps)}: expected 30 or 60`)
  }
  if (overrideAspect !== undefined && !VALID_ASPECTS.has(overrideAspect)) {
    throw new Error(`Invalid aspect ${JSON.stringify(overrideAspect)}: expected 9:16, 16:9, or 1:1`)
  }
  if (
    overrideCrossfadeSec !== undefined &&
    (!isFiniteNum(overrideCrossfadeSec) || overrideCrossfadeSec < 0 || overrideCrossfadeSec > 1.0)
  ) {
    throw new Error(`Invalid crossfadeSec ${JSON.stringify(overrideCrossfadeSec)}: expected number in [0, 1]`)
  }
  if (
    overrideTargetBeatSec !== undefined &&
    (!isFiniteNum(overrideTargetBeatSec) || overrideTargetBeatSec <= 0)
  ) {
    throw new Error(`Invalid targetBeatSec ${JSON.stringify(overrideTargetBeatSec)}: expected finite number > 0`)
  }

  const assetsRes = readContainedJson(realRoot, ['assets.json'], 'assets.json')
  const reviewRes = readContainedJson(realRoot, ['.dome', 'review.json'], '.dome/review.json')
  const brandRes = readContainedJson(realRoot, ['brand.json'], 'brand.json')
  const transcripts = readContainedWhisperTranscripts(realRoot)

  const review = isPlainObject(reviewRes.data) ? reviewRes.data : null
  const isLocked = review?.locked === true
  const reviewKnobs = isPlainObject(review?.knobs) ? review.knobs : {}

  // Priority: Locked (.dome/review.json) > Override > Auto inference
  const autoAspect = inferAspectFromAssets(assetsRes.data)
  const lockedAspect = isLocked && VALID_ASPECTS.has(reviewKnobs.aspect) ? reviewKnobs.aspect : null
  const aspect = lockedAspect ?? overrideAspect ?? (VALID_ASPECTS.has(reviewKnobs.aspect) ? reviewKnobs.aspect : null) ?? autoAspect
  const size = { ...ASPECT_SIZES[aspect] }

  const lockedFps = isLocked && VALID_FPS.has(reviewKnobs.fps) ? reviewKnobs.fps : null
  const fps = lockedFps ?? overrideFps ?? (VALID_FPS.has(reviewKnobs.fps) ? reviewKnobs.fps : null) ?? 30

  const lockedSafeZone = isLocked && typeof reviewKnobs.safeZone === 'boolean' ? reviewKnobs.safeZone : null
  const safeZoneEnabled = lockedSafeZone ?? (aspect === '9:16')
  const safeZone = buildSafeZone(aspect, size, safeZoneEnabled)

  const lockedCrossfade =
    isLocked && isFiniteNum(reviewKnobs.crossfadeSec) && reviewKnobs.crossfadeSec >= 0 && reviewKnobs.crossfadeSec <= 1.0
      ? round3(reviewKnobs.crossfadeSec)
      : null
  const baseCrossfade =
    lockedCrossfade ??
    (overrideCrossfadeSec !== undefined ? round3(overrideCrossfadeSec) : null) ??
    (isFiniteNum(reviewKnobs.crossfadeSec) ? round3(reviewKnobs.crossfadeSec) : DEFAULT_CROSSFADE_SEC)

  const lockedTargetBeat =
    isLocked && isFiniteNum(review?.variant?.targetBeatSec) && review.variant.targetBeatSec > 0
      ? review.variant.targetBeatSec
      : null
  const targetBeatSec = clamp(
    lockedTargetBeat ?? overrideTargetBeatSec ?? DEFAULT_TARGET_BEAT_SEC,
    2.2,
    5.8,
  )

  const { palette, paletteNote } = buildVerifiedPalette(brandRes.data, review)

  const primaryTranscript = transcripts[0] ?? null
  const words = primaryTranscript?.words ?? []
  const mediaDur = inferMediaDuration(assetsRes.data, primaryTranscript?.file)

  let segments
  if (words.length > 0) {
    const speechEnd = words[words.length - 1].end
    const speechTailAnchor = round3(Math.max(speechEnd + 0.25, 2.0 + baseCrossfade / 2))
    const wantsTail = mediaDur > speechEnd + 2.5 && mediaDur - speechTailAnchor >= 2.0 + baseCrossfade / 2
    let plannedWithTail = null
    if (wantsTail) {
      const speechSegs = segmentSpeechWords(words, speechTailAnchor, fps, baseCrossfade, targetBeatSec, true)
      if (speechSegs) {
        const rem = round3(mediaDur - speechSegs[speechSegs.length - 1].boundaryEnd)
        const tailBeats = rem >= 2.0 + baseCrossfade / 2 ? segmentTailWithLeadingCrossfade(rem, fps, baseCrossfade, targetBeatSec) : null
        if (tailBeats) {
          for (const tb of tailBeats) {
            const prevEnd = speechSegs[speechSegs.length - 1].boundaryEnd
            speechSegs.push({
              startIdx: words.length,
              endIdx: words.length,
              boundaryStart: prevEnd,
              boundaryEnd: round3(prevEnd + tb.span),
              duration: tb.duration,
              overlapIn: tb.overlapIn,
              overlapOut: tb.overlapOut,
            })
          }
          plannedWithTail = speechSegs
        }
      }
    }
    if (plannedWithTail) {
      segments = plannedWithTail
    } else {
      const audioTarget = mediaDur > speechEnd && mediaDur <= speechEnd + 2.0 ? mediaDur : speechEnd + 0.25
      segments = segmentSpeechWords(words, audioTarget, fps, baseCrossfade, targetBeatSec, false)
    }
  } else {
    const silentDurs = segmentSilentDuration(mediaDur, fps, baseCrossfade, targetBeatSec)
    let cursor = 0
    segments = silentDurs.map((d, idx) => {
      const ovIn = silentDurs.length > 1 && idx > 0 ? baseCrossfade : 0
      const ovOut = silentDurs.length > 1 && idx < silentDurs.length - 1 ? baseCrossfade : 0
      const start = cursor
      cursor = round3(cursor + d - ovOut)
      return {
        startIdx: 0,
        endIdx: 0,
        boundaryStart: start,
        boundaryEnd: round3(start + d),
        duration: d,
        overlapIn: ovIn,
        overlapOut: ovOut,
      }
    })
  }

  const effectiveCrossfade = segments.length > 1 ? segments[0].overlapOut : 0
  const { parts, layouts, quadrants } = assignRolesAndLayouts(segments.length)

  let timelineCursor = 0
  const scenes = segments.map((seg, idx) => {
    const sceneTimelineStart = round3(timelineCursor)
    const sceneTimelineEnd = round3(sceneTimelineStart + seg.duration)
    timelineCursor = round3(sceneTimelineStart + seg.duration - seg.overlapOut)

    const sliceWords = words.slice(seg.startIdx, seg.endIdx).map((w) => {
      const localStart = round3(Math.max(0, w.start - sceneTimelineStart))
      const localEnd = round3(Math.min(seg.duration, w.end - sceneTimelineStart))
      return { word: w.word, start: localStart, end: localEnd }
    })

    let captionFrom = null
    let captionTo = null
    let cps = 0
    let cpsWarning = false
    if (sliceWords.length > 0) {
      const first = sliceWords[0]
      const last = sliceWords[sliceWords.length - 1]
      captionFrom = round3(Math.max(0, first.start - 0.08))
      captionTo = round3(Math.min(seg.duration, last.end + 0.25))
      const text = sliceWords.map((w) => w.word).join(' ').trim()
      const visibleSec = Math.max(0.1, captionTo - captionFrom)
      cps = round2(text.length / visibleSec)
      cpsWarning = cps > 17
    }

    const part = parts[idx]
    const soloDuration = round3(seg.duration - seg.overlapIn - seg.overlapOut)
    return {
      index: idx,
      id: `scene-${idx + 1}`,
      part,
      layout: layouts[idx],
      calloutQuadrant: quadrants[idx],
      suppressCaption: part === 'hook' || part === 'cta',
      duration: seg.duration,
      frames: frameCount(seg.duration, fps),
      overlapIn: seg.overlapIn,
      overlapOut: seg.overlapOut,
      soloDuration,
      soloFrames: frameCount(soloDuration, fps),
      sceneTimelineStart,
      sceneTimelineEnd,
      words: sliceWords,
      captionFrom,
      captionTo,
      cps,
      cpsWarning,
    }
  })

  const totalDurationSec = scenes.length > 0 ? scenes[scenes.length - 1].sceneTimelineEnd : 0
  const transitions =
    scenes.length > 1 && effectiveCrossfade > 0
      ? Array.from({ length: scenes.length - 1 }, (_, i) => ({ kind: 'crossfade', duration: scenes[i].overlapOut }))
      : []

  return {
    version: 1,
    projectDir: realRoot,
    aspect,
    size,
    fps,
    safeZone,
    crossfadeSec: effectiveCrossfade,
    targetBeatSec,
    totalDurationSec,
    sourcePriority: {
      aspect: lockedAspect ? 'locked' : overrideAspect ? 'override' : 'auto',
      fps: lockedFps ? 'locked' : overrideFps ? 'override' : 'auto',
      safeZone: lockedSafeZone !== null ? 'locked' : 'auto',
      crossfadeSec: lockedCrossfade !== null ? 'locked' : overrideCrossfadeSec !== undefined ? 'override' : 'auto',
    },
    palette,
    paletteNote,
    transitions,
    scenes,
  }
}

const USAGE =
  'Usage: node plan-beats.mjs --project <dir> [--fps 30|60] [--aspect 9:16|16:9|1:1] [--crossfade <sec>] [--target-beat <sec>]'

function parseCliArgs(argv) {
  let projectDir
  let fps
  let aspect
  let crossfadeSec
  let targetBeatSec
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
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
    const f = take('--fps')
    if (f !== undefined) {
      const n = Number(f)
      if (!VALID_FPS.has(n)) throw new Error(`Invalid --fps value ${JSON.stringify(f)}: expected 30 or 60`)
      fps = n
      continue
    }
    const a = take('--aspect')
    if (a !== undefined) {
      if (!VALID_ASPECTS.has(a)) throw new Error(`Invalid --aspect value ${JSON.stringify(a)}: expected 9:16, 16:9, or 1:1`)
      aspect = a
      continue
    }
    const c = take('--crossfade')
    if (c !== undefined) {
      const n = Number(c)
      if (!Number.isFinite(n) || n < 0 || n > 1.0) {
        throw new Error(`Invalid --crossfade value ${JSON.stringify(c)}: expected number in [0, 1]`)
      }
      crossfadeSec = n
      continue
    }
    const tb = take('--target-beat')
    if (tb !== undefined) {
      const n = Number(tb)
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --target-beat value ${JSON.stringify(tb)}: expected number > 0`)
      }
      targetBeatSec = n
      continue
    }
    throw new Error(`Unknown or unexpected argument: ${arg}`)
  }

  if (help) return { help: true }
  if (!projectDir) throw new Error(USAGE)
  return { help: false, projectDir, fps, aspect, crossfadeSec, targetBeatSec }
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
    } else {
      const plan = await planProjectBeats(parsed)
      console.log(JSON.stringify(plan, null, 2))
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(msg)
    process.exitCode = /Usage:|Unknown or unexpected|Missing value|Invalid --/.test(msg) ? 2 : 1
  }
}

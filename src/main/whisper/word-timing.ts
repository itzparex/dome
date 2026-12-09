const CONTROL_TOKEN_RE = /^\[_[^\]]*\]$/
const VOCAB_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_.'-]{1,}/g
const MAX_PROMPT_CHARS = 220

const COMMON_TITLE_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'that',
  'this',
  'with',
  'from',
  'into',
  'your',
  'our',
  'they',
  'them',
  'their',
  'there',
  'here',
  'when',
  'where',
  'what',
  'which',
  'while',
  'who',
  'why',
  'how',
  'are',
  'was',
  'were',
  'been',
  'have',
  'has',
  'had',
  'not',
  'but',
  'you',
  'she',
  'his',
  'her',
  'its',
  'all',
  'one',
  'two',
  'now',
  'just',
  'then',
  'than',
  'also',
  'only',
  'very',
  'can',
  'will',
  'would',
  'could',
  'should',
])

export type WhisperWord = { word: string; start: number; end: number }
export type WhisperTokenInput = { text: string; fromMs: number; toMs: number }

const nonNegativeSec = (ms: number, floor = 0): number => (Number.isFinite(ms) ? Math.max(floor, ms / 1000) : floor)

/**
 * Merges Whisper `-ojf` subword/punctuation tokens into monotonic whole words,
 * ignoring control tokens (`[_BEG_]`, `[_TT_*]`, `[_EOT_]`) and empty tokens.
 * Falls back to evenly splitting `segmentFallback` when no visible tokens exist.
 */
export function mergeWhisperTokens(
  tokens: WhisperTokenInput[],
  segmentFallback?: { text: string; start: number; end: number },
): WhisperWord[] {
  const words: WhisperWord[] = []

  for (const token of tokens) {
    const trimmed = token.text.trim()
    if (!trimmed || CONTROL_TOKEN_RE.test(trimmed)) continue

    const rawStart = nonNegativeSec(token.fromMs)
    const rawEnd = Math.max(rawStart, nonNegativeSec(token.toMs, rawStart))
    const startsWithSpace = /^\s/.test(token.text)

    if (words.length === 0 || startsWithSpace) {
      const prevStart = words.length > 0 ? words[words.length - 1].start : 0
      const start = Math.max(prevStart, rawStart)
      words.push({ word: trimmed, start, end: Math.max(start, rawEnd) })
    } else {
      const prev = words[words.length - 1]
      prev.word += trimmed
      prev.end = Math.max(prev.end, rawEnd)
    }
  }

  if (words.length === 0 && segmentFallback) {
    const parts = segmentFallback.text.trim().split(/\s+/).filter(Boolean)
    if (parts.length > 0) {
      const segStart = Number.isFinite(segmentFallback.start) ? Math.max(0, segmentFallback.start) : 0
      const segEnd = Number.isFinite(segmentFallback.end) ? Math.max(segStart, segmentFallback.end) : segStart
      const step = (segEnd - segStart) / parts.length
      for (let i = 0; i < parts.length; i++) {
        const prevStart = words.length > 0 ? words[words.length - 1].start : 0
        const start = Math.max(prevStart, segStart + i * step)
        const end = i === parts.length - 1 ? Math.max(start, segEnd) : Math.max(start, segStart + (i + 1) * step)
        words.push({ word: parts[i], start, end })
      }
    }
  }

  return words
}

function extractVocabTerms(scriptText: string): string[] {
  const strong: string[] = []
  const regular: string[] = []
  const seen = new Set<string>()

  for (const match of scriptText.matchAll(VOCAB_TOKEN_RE)) {
    const term = match[0].replace(/[.'-]+$/, '')
    if (term.length < 2 || !/[A-Za-z]/.test(term)) continue
    const lower = term.toLowerCase()
    if (seen.has(lower)) continue

    const isStrong = /[A-Z].*[A-Z]/.test(term) || /[a-z][A-Z]/.test(term) || /[0-9_.]/.test(term) || /[A-Z].*-/.test(term)
    if (isStrong) {
      seen.add(lower)
      strong.push(term)
      continue
    }
    if (/^[A-Z]/.test(term) && !COMMON_TITLE_STOPWORDS.has(lower)) {
      seen.add(lower)
      regular.push(term)
    }
  }

  return [...strong, ...regular]
}

const containsWholeTerm = (haystackLower: string, termLower: string): boolean => {
  const idx = haystackLower.indexOf(termLower)
  if (idx === -1) return false
  const before = idx === 0 ? '' : haystackLower[idx - 1]
  const after = idx + termLower.length >= haystackLower.length ? '' : haystackLower[idx + termLower.length]
  return !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)
}

/**
 * Builds a compact `--prompt` vocabulary bias string (up to ~220 chars) from explicit prompt,
 * project name, and distinct capitalized/camelCase/acronym/rare terms extracted from `scriptText`.
 */
export function buildWhisperPrompt(opts: { prompt?: string; projectName?: string; scriptText?: string }): string | undefined {
  const parts: string[] = []
  const explicitPrompt = opts.prompt?.trim().replace(/\s+/g, ' ')
  if (explicitPrompt) parts.push(explicitPrompt)

  const projectName = opts.projectName?.trim().replace(/\s+/g, ' ')
  if (projectName) {
    const joinedLower = parts.join(', ').toLowerCase()
    if (!joinedLower.includes(projectName.toLowerCase())) {
      parts.push(projectName)
    }
  }

  let out = parts.join(', ')
  if (out.length > MAX_PROMPT_CHARS) {
    return out.slice(0, MAX_PROMPT_CHARS).trim()
  }

  if (opts.scriptText) {
    let outLower = out.toLowerCase()
    for (const term of extractVocabTerms(opts.scriptText)) {
      if (containsWholeTerm(outLower, term.toLowerCase())) continue
      const candidate = out ? `${out}, ${term}` : term
      if (candidate.length > MAX_PROMPT_CHARS) continue
      out = candidate
      outLower = out.toLowerCase()
    }
  }

  return out || undefined
}

const normalizeWord = (word: string): string => word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

function phoneticKey(norm: string): string {
  if (norm.length <= 1) return norm
  const mapped = norm
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/[cq]/g, 'k')
    .replace(/kn/g, 'n')
    .replace(/wr/g, 'r')
    .replace(/wh/g, 'w')
    .replace(/z/g, 's')
    .replace(/x/g, 'ks')
    .replace(/(.)\1+/g, '$1')
  return mapped[0] + mapped.slice(1).replace(/[aeiouy]/g, '')
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length

  const prev = new Int32Array(b.length + 1)
  const curr = new Int32Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    prev.set(curr)
  }
  return prev[b.length]
}

function commonPrefixLen(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let n = 0
  while (n < limit && a[n] === b[n]) n++
  return n
}

const GAP_PENALTY = -300

function pairScore(sNorm: string, wNorm: string): number {
  if (!sNorm || !wNorm) return -1000
  if (sNorm === wNorm) return 1000
  if (sNorm.length === 1 || wNorm.length === 1) return -700

  const maxLen = Math.max(sNorm.length, wNorm.length)
  const editSim = 1 - editDistance(sNorm, wNorm) / maxLen
  const prefixSim = commonPrefixLen(sNorm, wNorm) / maxLen
  const pS = phoneticKey(sNorm)
  const pW = phoneticKey(wNorm)
  const phoneticSim = 1 - editDistance(pS, pW) / Math.max(pS.length, pW.length, 1)
  const sim = 0.5 * editSim + 0.25 * prefixSim + 0.25 * phoneticSim
  return sim >= 0.45 ? Math.round(sim * 1000) : -700
}

function needlemanWunschMatch(scriptNorms: string[], whisperNorms: string[]): Int32Array {
  const n = scriptNorms.length
  const m = whisperNorms.length
  const matched = new Int32Array(n).fill(-1)
  if (n === 0 || m === 0) return matched

  const stride = m + 1
  const dp = new Int32Array((n + 1) * stride)
  const dir = new Uint8Array((n + 1) * stride) // 1 = diag, 2 = up (skip script), 3 = left (skip whisper)

  for (let i = 1; i <= n; i++) {
    dp[i * stride] = i * GAP_PENALTY
    dir[i * stride] = 2
  }
  for (let j = 1; j <= m; j++) {
    dp[j] = j * GAP_PENALTY
    dir[j] = 3
  }

  for (let i = 1; i <= n; i++) {
    const row = i * stride
    const prevRow = (i - 1) * stride
    const sNorm = scriptNorms[i - 1]
    for (let j = 1; j <= m; j++) {
      const diag = dp[prevRow + (j - 1)] + pairScore(sNorm, whisperNorms[j - 1])
      const up = dp[prevRow + j] + GAP_PENALTY
      const left = dp[row + (j - 1)] + GAP_PENALTY

      if (diag >= up && diag >= left) {
        dp[row + j] = diag
        dir[row + j] = 1
      } else if (up >= left) {
        dp[row + j] = up
        dir[row + j] = 2
      } else {
        dp[row + j] = left
        dir[row + j] = 3
      }
    }
  }

  let i = n
  let j = m
  while (i > 0 || j > 0) {
    const step = dir[i * stride + j]
    if (step === 1 && i > 0 && j > 0) {
      matched[i - 1] = j - 1
      i--
      j--
    } else if (step === 2 && i > 0) {
      i--
    } else {
      j--
    }
  }

  return matched
}

/**
 * Aligns spoken Whisper words to an authoritative script using deterministic Needleman-Wunsch,
 * preserving exact script casing/punctuation, inheriting spoken `[start, end]` on matched anchors,
 * and smoothly interpolating monotonic `[start, end]` across unmatched spans.
 */
export function alignWordsToScript(
  whisperWords: WhisperWord[],
  scriptText: string,
  totalDuration?: number,
): WhisperWord[] {
  const scriptTokens = scriptText.trim().split(/\s+/).filter(Boolean)
  if (scriptTokens.length === 0) return []

  const scriptNorms = scriptTokens.map(normalizeWord)
  const whisperNorms = whisperWords.map((w) => normalizeWord(w.word))
  const matchIdx = needlemanWunschMatch(scriptNorms, whisperNorms)

  const out: Array<WhisperWord | null> = scriptTokens.map((word, i) => {
    const wIdx = matchIdx[i]
    if (wIdx < 0) return null
    const start = Math.max(0, whisperWords[wIdx].start)
    const end = Math.max(start, whisperWords[wIdx].end)
    return { word, start, end }
  })

  const lastWhisperEnd = whisperWords.length > 0 ? Math.max(0, whisperWords[whisperWords.length - 1].end) : 0
  let i = 0
  while (i < out.length) {
    if (out[i] !== null) {
      i++
      continue
    }
    const lo = i
    while (i < out.length && out[i] === null) i++
    const hi = i - 1

    const nextAnchor = i < out.length ? out[i]!.start : undefined
    let boundEnd: number
    if (nextAnchor !== undefined) {
      boundEnd = nextAnchor
    } else if (totalDuration !== undefined && Number.isFinite(totalDuration) && totalDuration >= 0) {
      boundEnd = totalDuration
    } else {
      boundEnd = lastWhisperEnd
    }

    const prevAnchor = lo > 0 ? out[lo - 1]! : null
    const minStart = prevAnchor ? prevAnchor.start : 0
    const rawStart = prevAnchor ? prevAnchor.end : 0
    boundEnd = Math.max(minStart, rawStart, boundEnd)
    const boundStart = Math.max(minStart, Math.min(rawStart, boundEnd))

    const weights = scriptTokens.slice(lo, hi + 1).map((t, idx) => Math.max(1, scriptNorms[lo + idx].length || t.length))
    const totalWeight = weights.reduce((a, b) => a + b, 0)
    const span = Math.max(0, boundEnd - boundStart)

    let acc = 0
    for (let k = lo; k <= hi; k++) {
      const w = weights[k - lo]
      const start = boundStart + span * (acc / totalWeight)
      acc += w
      const end = k === hi ? boundEnd : boundStart + span * (acc / totalWeight)
      out[k] = { word: scriptTokens[k], start, end: Math.max(start, end) }
    }
  }

  let prevStart = 0
  return out.map((entry) => {
    const item = entry!
    const start = Math.max(0, prevStart, item.start)
    const end = Math.max(start, item.end)
    prevStart = start
    return { word: item.word, start, end }
  })
}

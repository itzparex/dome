import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function splitCleanSegments(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  const slashed = trimmed.replaceAll('\\', '/')
  if (slashed.startsWith('/') || /^[a-zA-Z]:\//.test(slashed)) return null
  const segments = []
  for (const seg of slashed.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') return null
    segments.push(seg)
  }
  if (segments.length === 0) return null
  return { segments, isDirPrefix: slashed.endsWith('/') }
}

/**
 * Normalizes a repository-relative file path to POSIX forward slashes.
 * Rejects empty strings, null bytes, absolute paths, Windows drive letters,
 * and any path containing `..` traversal segments by returning `null`.
 */
export function normalizeRepoPath(rawPath) {
  const parsed = splitCleanSegments(rawPath)
  return parsed ? parsed.segments.join('/') : null
}

function normalizeScopePattern(rawPattern) {
  const parsed = splitCleanSegments(rawPattern)
  if (!parsed) return null
  const { segments, isDirPrefix } = parsed
  if (isDirPrefix && segments[segments.length - 1] !== '**') {
    segments.push('**')
  }
  const collapsed = []
  for (const seg of segments) {
    if (seg === '**' && collapsed[collapsed.length - 1] === '**') continue
    collapsed.push(seg)
  }
  const trailingDirMustBeNonEmpty = collapsed.length > 1 && collapsed[collapsed.length - 1] === '**'
  return { segments: collapsed, trailingDirMustBeNonEmpty }
}

function matchSegment(segment, patSegment) {
  if (!patSegment.includes('*')) return segment === patSegment
  const collapsed = patSegment.replace(/\*+/g, '*')
  const regexSrc = '^' + collapsed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
  return new RegExp(regexSrc).test(segment)
}

/**
 * Matches a repo path against a single scope pattern supporting exact files,
 * directory-prefix globs (`dir/`), `*` within one segment, and `**` across segments.
 * Safely rejects traversal (`..`), absolute paths, and malformed inputs.
 */
export function matchScopeGlob(filePath, pattern) {
  const normalizedPath = normalizeRepoPath(filePath)
  if (!normalizedPath) return false
  const parsedPattern = normalizeScopePattern(pattern)
  if (!parsedPattern) return false

  const pathSegs = normalizedPath.split('/')
  const { segments: patSegs, trailingDirMustBeNonEmpty } = parsedPattern
  const P = patSegs.length
  const S = pathSegs.length

  const dp = Array.from({ length: P + 1 }, () => Array(S + 1).fill(false))
  dp[P][S] = true

  for (let p = P - 1; p >= 0; p--) {
    const pat = patSegs[p]
    for (let s = S; s >= 0; s--) {
      if (pat === '**') {
        const allowZero = !(trailingDirMustBeNonEmpty && p === P - 1)
        const zeroMatch = allowZero && dp[p + 1][s]
        const oneOrMoreMatch = s < S && (dp[p + 1][s + 1] || dp[p][s + 1])
        dp[p][s] = zeroMatch || oneOrMoreMatch
      } else if (s < S && matchSegment(pathSegs[s], pat)) {
        dp[p][s] = dp[p + 1][s + 1]
      }
    }
  }

  return dp[0][0]
}

/**
 * Validates that every file in `files` is a safe repo-relative path matching at least
 * one glob in `allowPatterns`.
 */
export function checkFilesAgainstScope(files, allowPatterns) {
  if (!Array.isArray(files) || !Array.isArray(allowPatterns)) {
    return {
      ok: false,
      checked: [],
      violations: [{ file: '<input>', normalized: null, reason: 'files and allowPatterns must be arrays' }],
    }
  }

  const checked = []
  const seenChecked = new Set()
  const violations = []

  for (const rawFile of files) {
    const norm = normalizeRepoPath(rawFile)
    if (!norm) {
      violations.push({
        file: String(rawFile),
        normalized: null,
        reason: 'invalid or path-traversal path',
      })
      continue
    }
    if (!seenChecked.has(norm)) {
      seenChecked.add(norm)
      checked.push(norm)
    }
    const allowed = allowPatterns.some((pattern) => matchScopeGlob(norm, pattern))
    if (!allowed) {
      violations.push({
        file: String(rawFile),
        normalized: norm,
        reason: 'outside allowed scope',
      })
    }
  }

  return {
    ok: violations.length === 0,
    checked,
    violations,
  }
}

/**
 * Validates a multi-worker manifest of `{ name, allow, files }` lanes:
 * 1) Each lane's files stay strictly within its own `allow` globs.
 * 2) No normalized file path is touched by more than one lane.
 */
export function checkDisjointLaneManifest(lanes) {
  if (!Array.isArray(lanes)) {
    return {
      ok: false,
      lanes: [],
      overlaps: [],
      errors: ['manifest must be an array of { name, allow, files } lanes'],
    }
  }

  const errors = []
  const laneNames = new Set()
  const fileOwners = new Map()
  const laneResults = []

  for (let i = 0; i < lanes.length; i++) {
    const entry = lanes[i]
    const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
    if (!name) {
      errors.push(`lane[${i}] is missing a non-empty name`)
      continue
    }
    if (laneNames.has(name)) {
      errors.push(`duplicate lane name: ${name}`)
    }
    laneNames.add(name)

    const allow = entry?.allow
    const files = entry?.files
    const result = checkFilesAgainstScope(files, allow)
    laneResults.push({ name, ...result })

    for (const normFile of result.checked) {
      const owners = fileOwners.get(normFile) ?? []
      if (!owners.includes(name)) owners.push(name)
      fileOwners.set(normFile, owners)
    }
  }

  const overlaps = []
  for (const [file, owners] of fileOwners.entries()) {
    if (owners.length > 1) {
      overlaps.push({ file, lanes: owners })
    }
  }

  const ok = errors.length === 0 && laneResults.every((r) => r.ok) && overlaps.length === 0
  return {
    ok,
    lanes: laneResults,
    overlaps,
    errors,
  }
}

function parseCliArgs(argv) {
  const allow = []
  const files = []
  let gitDiffRev = null
  let manifestArg = null
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--allow') {
      const next = argv[++i]
      if (next === undefined) throw new Error('Missing value for --allow')
      allow.push(next)
    } else if (arg.startsWith('--allow=')) {
      allow.push(arg.slice('--allow='.length))
    } else if (arg === '--files') {
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        files.push(argv[++i])
      }
    } else if (arg === '--git-diff') {
      const next = argv[++i]
      if (next === undefined) throw new Error('Missing value for --git-diff')
      gitDiffRev = next
    } else if (arg.startsWith('--git-diff=')) {
      gitDiffRev = arg.slice('--git-diff='.length)
    } else if (arg === '--manifest') {
      const next = argv[++i]
      if (next === undefined) throw new Error('Missing value for --manifest')
      manifestArg = next
    } else if (arg.startsWith('--manifest=')) {
      manifestArg = arg.slice('--manifest='.length)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return { allow, files, gitDiffRev, manifestArg, help }
}

function loadManifest(manifestArg) {
  const trimmed = manifestArg.trim()
  const rawJson = trimmed.startsWith('[') || trimmed.startsWith('{') ? trimmed : readFileSync(trimmed, 'utf8')
  const parsed = JSON.parse(rawJson)
  return Array.isArray(parsed) ? parsed : parsed?.lanes
}

function runCli(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`Usage error: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  if (opts.help) {
    console.log(
      [
        'Usage:',
        '  node scripts/check-lane-scope.mjs --allow <glob> [--allow <glob> ...] (--files <f1> <f2>... | --git-diff <rev>)',
        '  node scripts/check-lane-scope.mjs --manifest <json-path-or-inline-json>',
      ].join('\n'),
    )
    return 0
  }

  if (opts.manifestArg !== null) {
    if (opts.allow.length > 0 || opts.files.length > 0 || opts.gitDiffRev !== null) {
      console.error('Usage error: --manifest cannot be combined with --allow, --files, or --git-diff')
      return 1
    }
    let lanes
    try {
      lanes = loadManifest(opts.manifestArg)
    } catch (err) {
      console.error(`Failed to load manifest: ${err instanceof Error ? err.message : String(err)}`)
      return 1
    }
    const report = checkDisjointLaneManifest(lanes)
    if (!report.ok) {
      for (const err of report.errors) console.error(`FAIL [manifest]: ${err}`)
      for (const lane of report.lanes) {
        for (const v of lane.violations) {
          console.error(`FAIL [lane=${lane.name}]: ${v.file} (${v.reason})`)
        }
      }
      for (const ov of report.overlaps) {
        console.error(`FAIL [overlap]: ${ov.file} touched by lanes: ${ov.lanes.join(', ')}`)
      }
      return 1
    }
    const totalFiles = report.lanes.reduce((sum, lane) => sum + lane.checked.length, 0)
    console.log(`PASS: ${report.lanes.length} lanes verified (${totalFiles} files, 0 scope violations, 0 overlaps)`)
    return 0
  }

  if (opts.allow.length === 0) {
    console.error('Usage error: provide at least one --allow <glob> or use --manifest <json>')
    return 1
  }
  const usedFilesFlag = argv.includes('--files')
  if (usedFilesFlag && opts.gitDiffRev !== null) {
    console.error('Usage error: --files and --git-diff are mutually exclusive')
    return 1
  }

  let targetFiles = opts.files
  if (opts.gitDiffRev !== null) {
    try {
      const stdout = execFileSync('git', ['diff', '--name-only', opts.gitDiffRev], {
        cwd: process.cwd(),
        encoding: 'utf8',
      })
      targetFiles = stdout.split(/\r?\n/).filter(Boolean)
    } catch (err) {
      console.error(`Failed to run git diff --name-only ${opts.gitDiffRev}: ${err instanceof Error ? err.message : String(err)}`)
      return 1
    }
  } else if (!usedFilesFlag) {
    console.error('Usage error: specify --files <f1> ... or --git-diff <rev>')
    return 1
  }

  const res = checkFilesAgainstScope(targetFiles, opts.allow)
  if (!res.ok) {
    for (const v of res.violations) {
      console.error(`FAIL [scope]: ${v.file} (${v.reason})`)
    }
    return 1
  }
  console.log(`PASS: ${res.checked.length} file(s) within scope (${opts.allow.length} allow pattern(s))`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = runCli(process.argv.slice(2))
}

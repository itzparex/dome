#!/usr/bin/env node
// Adaptive Style Playbooks & Quarantined Lesson CLI (ADR 0010 Layer 2/3).
// Pure Node built-ins only; atomic writes via temp file + retry rename.
// Exit codes: 0 = success, 1 = check/validation/IO error, 2 = usage error,
//             3 = gate refusal (PIN_LOCKED_NEEDS_UPGRADE_CONFIRM / UNTRUSTED_PROJECT_QUARANTINE /
//                               APPROVAL_REQUIRED / ANTI_REGRESSION_REQUIRED / REX_APPROVAL_REQUIRED)
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHECK_SCENES_PATH = join(HERE, 'check-scenes.mjs')

export const PLAYBOOK_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
export const SHA256_RE = /^[0-9a-f]{64}$/
export const ALLOWED_LANES = ['fast', 'standard', 'deep-rnd']
export const ALLOWED_PLAYBOOK_DEPENDENCIES = [
  'tier1-json',
  'tier2-canvas',
  'three-vendor',
  'sculta-cli',
  'whisper-cache',
  'ffmpeg-slice',
  'website-capture',
]
export const SUPPORTED_CLI_AGENTS = ['claude', 'codex', 'opencode', 'agy', 'grok', 'cursor-agent']

const PLAYBOOK_FILENAME_RE = /^([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.md$/
const REQUIRED_FM_KEYS = ['id', 'version', 'content_sha256', 'lane', 'dependencies']
const ALLOWED_FM_KEYS = new Set([...REQUIRED_FM_KEYS, 'description', 'created_at', 'previous_version'])
const ALLOWED_PLAN_KEYS = new Set(['version', 'playbooks', 'trust', 'lane', 'rexApproved', 'pinnedAt'])
const ALLOWED_PIN_KEYS = new Set(['id', 'version', 'sha256'])
const ALLOWED_LANES_SET = new Set(ALLOWED_LANES)
const ALLOWED_DEPS_SET = new Set(ALLOWED_PLAYBOOK_DEPENDENCIES)
const SUPPORTED_AGENTS_SET = new Set(SUPPORTED_CLI_AGENTS)
const RESERVED_APP_JSON_FILES = new Set(['project.json', 'notes.json', 'assets.json'])

const SECRET_OR_INJECTION_PATTERNS = [
  { label: 'secret sk- token', re: /(?:^|[^a-zA-Z0-9])sk-[a-zA-Z0-9_-]*/ },
  { label: 'Google API key (AIza)', re: /AIza/ },
  { label: 'GitHub token (ghp_)', re: /ghp_/ },
  { label: 'AWS access key (AKIA)', re: /AKIA/ },
  { label: 'private key block', re: /PRIVATE KEY/i },
  { label: 'Bearer auth token', re: /(?:^|[^a-zA-Z0-9])Bearer\s/i },
  { label: 'curl command', re: /(?:^|\s)curl\s+/i },
  { label: 'wget command', re: /(?:^|\s)wget\s+/i },
  { label: 'http:// URL', re: /http:\/\//i },
  { label: 'https:// URL', re: /https:\/\//i },
  { label: 'window.parent access', re: /window\.parent/i },
  { label: 'window.dome access', re: /window\.dome/i },
  { label: 'child_process reference', re: /child_process/ },
  { label: 'eval() invocation', re: /\beval\s*\(/i },
]

const USAGE = [
  'Usage:',
  '  node manage-style.mjs --status [--project <dir>] [--dome-home <dir>] [--json]',
  '  node manage-style.mjs --init-playbook --id <slug> [--version 1.0.0] [--vibe <text>] [--pacing <text>] [--captions <text>] [--avoid <text>] [--lane fast|standard] [--dependencies \'[]\'] [--pin-project <dir>] [--dome-home <dir>] [--json]',
  '  node manage-style.mjs --pin --project <dir> (--playbook <id>@<ver> | --latest) [--trust local|external] [--upgrade] [--dome-home <dir>] [--json]',
  '  node manage-style.mjs --record-lesson --project <dir> --pattern <slug> --failing-case <text> --repro <cmd-or-still> --delta <cost-speed-delta> --scope Small|Major --target <target> --rule-proposal <text> [--agent <cli>] [--external] [--dome-home <dir>] [--json]',
  '  node manage-style.mjs --dismiss --pattern <slug> --mode skip|never [--dome-home <dir>] [--json]',
  '  node manage-style.mjs --evaluate --pattern <slug> --check-project <dir> --agents <cli1,cli2> [--dome-home <dir>] [--json]',
  '  node manage-style.mjs --promote --pattern <slug> --playbook <id> [--next-version <semver>] --check-project <dir> --agents <cli1,cli2> --anti-regression <text> --approved [--dome-home <dir>] [--json]',
].join('\n')

class CliError extends Error {
  constructor(message, exitCode = 1, code = 'ERROR') {
    super(message)
    this.exitCode = exitCode
    this.code = code
  }
}

let writeSeq = 0
function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}-${++writeSeq}.tmp`
  try {
    writeFileSync(tmp, content)
    for (let i = 0; ; i++) {
      try {
        renameSync(tmp, filePath)
        return
      } catch (e) {
        if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code ?? '')) throw e
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
      }
    }
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const sha256Hex = (data) => createHash('sha256').update(data).digest('hex')

export function resolveDomeHome(flagValue) {
  if (typeof flagValue === 'string') {
    const trimmed = flagValue.trim()
    if (!trimmed) throw new CliError('--dome-home cannot be empty', 2, 'USAGE_ERROR')
    return resolve(trimmed)
  }
  const envHome = process.env.DOME_HOME?.trim()
  if (envHome) return resolve(envHome)
  return join(homedir(), '.dome')
}

export function compareSemver(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  }
  return 0
}

function parseScalarValue(raw) {
  const s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s)
      if (typeof parsed === 'string') return parsed
    } catch {
      return null
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1)
  }
  return s
}

export function parsePlaybookBuffer(rawBuffer, expectedId = null, expectedVersion = null) {
  if (!Buffer.isBuffer(rawBuffer)) {
    return { ok: false, error: 'Playbook content must be a Buffer' }
  }
  const fileSha256 = sha256Hex(rawBuffer)
  let rawUtf8
  try {
    rawUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer)
  } catch {
    return { ok: false, error: 'Playbook file is not valid UTF-8' }
  }
  if (!rawUtf8.startsWith('---\n') && !rawUtf8.startsWith('---\r\n')) {
    return { ok: false, error: 'Playbook must begin at byte 0 with "---\\n"' }
  }
  const normalized = rawUtf8.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { ok: false, error: 'Playbook must begin at byte 0 with "---\\n"' }
  }
  const closeIdx = normalized.indexOf('\n---\n', 3)
  if (closeIdx === -1) {
    return { ok: false, error: 'Playbook frontmatter must close with "\\n---\\n"' }
  }
  const fmText = normalized.slice(4, closeIdx)
  const normalizedBody = normalized.slice(closeIdx + 5)

  const fm = {}
  for (const line of fmText.split('\n')) {
    if (!line.trim()) continue
    const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line)
    if (!match) {
      return { ok: false, error: `Invalid frontmatter line: ${line}` }
    }
    const [, key, rawVal] = match
    if (!ALLOWED_FM_KEYS.has(key)) {
      return { ok: false, error: `Unknown frontmatter key "${key}"` }
    }
    if (key in fm) {
      return { ok: false, error: `Duplicate frontmatter key "${key}"` }
    }
    if (key === 'dependencies') {
      let deps
      try {
        deps = JSON.parse(rawVal.trim())
      } catch {
        return { ok: false, error: 'Frontmatter "dependencies" must be a JSON array string' }
      }
      if (!Array.isArray(deps) || !deps.every((d) => typeof d === 'string' && ALLOWED_DEPS_SET.has(d))) {
        return { ok: false, error: 'Frontmatter "dependencies" contains invalid dependency entries' }
      }
      fm.dependencies = deps
    } else {
      const val = parseScalarValue(rawVal)
      if (val === null) return { ok: false, error: `Malformed frontmatter scalar for "${key}"` }
      fm[key] = val
    }
  }

  for (const req of REQUIRED_FM_KEYS) {
    if (!(req in fm)) {
      return { ok: false, error: `Missing required frontmatter key "${req}"` }
    }
  }
  if (typeof fm.id !== 'string' || !PLAYBOOK_ID_RE.test(fm.id)) {
    return { ok: false, error: `Invalid playbook id "${fm.id}"` }
  }
  if (expectedId !== null && fm.id !== expectedId) {
    return { ok: false, error: `Playbook id "${fm.id}" does not match filename id "${expectedId}"` }
  }
  if (typeof fm.version !== 'string' || !SEMVER_RE.test(fm.version)) {
    return { ok: false, error: `Invalid playbook version "${fm.version}"` }
  }
  if (expectedVersion !== null && fm.version !== expectedVersion) {
    return { ok: false, error: `Playbook version "${fm.version}" does not match filename version "${expectedVersion}"` }
  }
  if (typeof fm.lane !== 'string' || !ALLOWED_LANES_SET.has(fm.lane)) {
    return { ok: false, error: `Invalid playbook lane "${fm.lane}"` }
  }
  if (typeof fm.content_sha256 !== 'string' || !SHA256_RE.test(fm.content_sha256)) {
    return { ok: false, error: 'Invalid frontmatter content_sha256' }
  }
  const actualContentSha = sha256Hex(Buffer.from(normalizedBody, 'utf8'))
  if (fm.content_sha256 !== actualContentSha) {
    return {
      ok: false,
      error: `content_sha256 mismatch (declared ${fm.content_sha256}, computed ${actualContentSha})`,
    }
  }
  if ('previous_version' in fm && (typeof fm.previous_version !== 'string' || !SEMVER_RE.test(fm.previous_version))) {
    return { ok: false, error: `Invalid frontmatter previous_version "${fm.previous_version}"` }
  }
  if ('description' in fm && (typeof fm.description !== 'string' || !fm.description.trim())) {
    return { ok: false, error: 'Frontmatter description must be non-empty when present' }
  }
  if ('created_at' in fm && (typeof fm.created_at !== 'string' || !fm.created_at.trim())) {
    return { ok: false, error: 'Frontmatter created_at must be non-empty when present' }
  }

  return {
    ok: true,
    playbook: {
      id: fm.id,
      version: fm.version,
      content_sha256: fm.content_sha256,
      lane: fm.lane,
      dependencies: fm.dependencies,
      description: fm.description ?? null,
      created_at: fm.created_at ?? null,
      previous_version: fm.previous_version ?? null,
      fileSha256,
      normalizedBody,
    },
  }
}

function lstatSafe(target) {
  try {
    return lstatSync(target)
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
}

function checkDirectoryNotSymlink(dirPath, label) {
  const lst = lstatSafe(dirPath)
  if (!lst) return { ok: true, exists: false }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { ok: false, exists: true, error: `${label} must be a regular directory (not a symlink)` }
  }
  return { ok: true, exists: true }
}

function assertSafeDirectory(dirPath, label, code = 'INVALID_DOME_HOME') {
  const check = checkDirectoryNotSymlink(dirPath, label)
  if (!check.ok) throw new CliError(check.error, 1, code)
  return check
}

export function listPlaybooks(domeHome) {
  const homeCheck = checkDirectoryNotSymlink(domeHome, 'DOME_HOME')
  if (!homeCheck.ok) {
    return { ok: false, error: homeCheck.error, playbooks: [], latestById: {}, invalidFiles: [] }
  }
  const playbooksDir = join(domeHome, 'playbooks')
  const pbDirCheck = checkDirectoryNotSymlink(playbooksDir, 'Playbooks directory')
  if (!pbDirCheck.exists) return { ok: true, playbooks: [], latestById: {}, invalidFiles: [] }
  if (!pbDirCheck.ok) {
    return {
      ok: false,
      error: pbDirCheck.error,
      playbooks: [],
      latestById: {},
      invalidFiles: [],
    }
  }

  const valid = []
  const invalidFiles = []
  for (const name of readdirSync(playbooksDir).sort()) {
    if (!name.endsWith('.md')) continue
    const full = join(playbooksDir, name)
    const lst = lstatSafe(full)
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      invalidFiles.push({ file: name, error: 'Playbook must be a non-symlink regular file' })
      continue
    }
    const match = PLAYBOOK_FILENAME_RE.exec(name)
    if (!match) {
      invalidFiles.push({ file: name, error: 'Playbook filename must match <id>@<semver>.md' })
      continue
    }
    const [, id, version] = match
    const parsed = parsePlaybookBuffer(readFileSync(full), id, version)
    if (!parsed.ok) {
      invalidFiles.push({ file: name, error: parsed.error })
      continue
    }
    valid.push({ ...parsed.playbook, file: name, path: full })
  }

  valid.sort((a, b) => (a.id !== b.id ? (a.id < b.id ? -1 : 1) : compareSemver(a.version, b.version)))
  const latestById = {}
  for (const pb of valid) {
    const prev = latestById[pb.id]
    if (!prev || compareSemver(pb.version, prev.version) > 0) {
      latestById[pb.id] = pb
    }
  }
  return { ok: true, playbooks: valid, latestById, invalidFiles }
}

export function inspectPlanFile(projectDir) {
  const dotDome = join(projectDir, '.dome')
  const dotLst = lstatSafe(dotDome)
  if (!dotLst) return { ok: true, plan: null, status: 'unpinned', errors: [] }
  if (dotLst.isSymbolicLink() || !dotLst.isDirectory()) {
    return {
      ok: false,
      plan: null,
      status: 'plan-invalid',
      errors: [{ code: 'plan_invalid', message: '.dome must be a regular directory (not a symlink)' }],
    }
  }

  const planPath = join(dotDome, 'plan.json')
  const planLst = lstatSafe(planPath)
  if (!planLst) return { ok: true, plan: null, status: 'unpinned', errors: [] }
  if (planLst.isSymbolicLink() || !planLst.isFile()) {
    return {
      ok: false,
      plan: null,
      status: 'plan-invalid',
      errors: [{ code: 'plan_invalid', message: '.dome/plan.json must be a regular file (not a symlink)' }],
    }
  }

  let plan
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8'))
  } catch (err) {
    return {
      ok: false,
      plan: null,
      status: 'plan-invalid',
      errors: [{ code: 'plan_invalid', message: `.dome/plan.json is invalid JSON: ${err.message}` }],
    }
  }

  const schemaErrors = []
  const pushInvalid = (message) => schemaErrors.push({ code: 'plan_invalid', message })
  if (!isPlainObject(plan)) {
    pushInvalid('.dome/plan.json must be a JSON object')
    return { ok: false, plan: null, status: 'plan-invalid', errors: schemaErrors }
  }

  for (const k of Object.keys(plan)) {
    if (!ALLOWED_PLAN_KEYS.has(k)) pushInvalid(`.dome/plan.json: unknown key "${k}"`)
  }
  if (plan.version !== 1) pushInvalid(`.dome/plan.json: version must be 1, got ${JSON.stringify(plan.version)}`)
  if (!Array.isArray(plan.playbooks)) pushInvalid('.dome/plan.json: playbooks must be an array')
  if ('trust' in plan && plan.trust !== undefined && plan.trust !== 'local' && plan.trust !== 'external') {
    pushInvalid(`.dome/plan.json: trust must be "local" or "external", got ${JSON.stringify(plan.trust)}`)
  }
  if ('lane' in plan && plan.lane !== undefined && (typeof plan.lane !== 'string' || !ALLOWED_LANES_SET.has(plan.lane))) {
    pushInvalid(`.dome/plan.json: lane must be one of ${ALLOWED_LANES.join(', ')}`)
  }
  if ('rexApproved' in plan && plan.rexApproved !== undefined && typeof plan.rexApproved !== 'boolean') {
    pushInvalid('.dome/plan.json: rexApproved must be a boolean')
  }
  if ('pinnedAt' in plan && plan.pinnedAt !== undefined && (typeof plan.pinnedAt !== 'string' || !plan.pinnedAt.trim())) {
    pushInvalid('.dome/plan.json: pinnedAt must be a non-empty string')
  }
  if (plan.lane === 'deep-rnd' && plan.rexApproved !== true) {
    pushInvalid('.dome/plan.json: lane "deep-rnd" requires rexApproved: true')
  }

  const seenIds = new Set()
  if (Array.isArray(plan.playbooks)) {
    plan.playbooks.forEach((pin, idx) => {
      if (!isPlainObject(pin)) {
        pushInvalid(`.dome/plan.json: playbooks[${idx}] must be an object`)
        return
      }
      for (const k of Object.keys(pin)) {
        if (!ALLOWED_PIN_KEYS.has(k)) pushInvalid(`.dome/plan.json: playbooks[${idx}] has unknown key "${k}"`)
      }
      for (const req of ALLOWED_PIN_KEYS) {
        if (!(req in pin) || pin[req] === undefined) {
          pushInvalid(`.dome/plan.json: playbooks[${idx}] missing "${req}"`)
        }
      }
      if (typeof pin.id !== 'string' || !PLAYBOOK_ID_RE.test(pin.id)) {
        pushInvalid(`.dome/plan.json: playbooks[${idx}].id is invalid (${JSON.stringify(pin.id)})`)
      } else if (seenIds.has(pin.id)) {
        pushInvalid(`.dome/plan.json: duplicate pinned playbook id "${pin.id}"`)
      } else {
        seenIds.add(pin.id)
      }
      if (typeof pin.version !== 'string' || !SEMVER_RE.test(pin.version)) {
        pushInvalid(`.dome/plan.json: playbooks[${idx}].version is invalid (${JSON.stringify(pin.version)})`)
      }
      if (typeof pin.sha256 !== 'string' || !SHA256_RE.test(pin.sha256)) {
        pushInvalid(`.dome/plan.json: playbooks[${idx}].sha256 is invalid`)
      }
    })
  }

  if (schemaErrors.length > 0) {
    return { ok: false, plan: null, status: 'plan-invalid', errors: schemaErrors }
  }

  return { ok: true, plan, status: plan.playbooks.length === 0 ? 'unpinned' : 'current', errors: [] }
}

export function verifyProjectPlan(projectDir, domeHome) {
  const inspected = inspectPlanFile(projectDir)
  if (!inspected.ok || !inspected.plan) {
    return inspected
  }
  const plan = inspected.plan

  const pinErrors = []
  const pushMismatch = (message) => pinErrors.push({ code: 'playbook_pin_mismatch', message })
  const homeCheck = checkDirectoryNotSymlink(domeHome, 'DOME_HOME')
  if (!homeCheck.ok) {
    pushMismatch(homeCheck.error)
  } else if (plan.playbooks.length > 0) {
    const playbooksDir = join(domeHome, 'playbooks')
    const pbDirCheck = checkDirectoryNotSymlink(playbooksDir, 'Playbooks directory')
    if (!pbDirCheck.ok || !pbDirCheck.exists) {
      pushMismatch(pbDirCheck.ok ? `Playbooks directory "${playbooksDir}" is missing` : pbDirCheck.error)
    } else {
      for (const pin of plan.playbooks) {
        const pbPath = join(playbooksDir, `${pin.id}@${pin.version}.md`)
        const pbLst = lstatSafe(pbPath)
        if (!pbLst || pbLst.isSymbolicLink() || !pbLst.isFile()) {
          pushMismatch(`Pinned playbook "${pin.id}@${pin.version}.md" is missing or a symlink`)
          continue
        }
        const rawBuf = readFileSync(pbPath)
        const actualSha = sha256Hex(rawBuf)
        if (actualSha !== pin.sha256) {
          pushMismatch(`Pinned playbook "${pin.id}@${pin.version}.md" sha256 mismatch (expected ${pin.sha256}, got ${actualSha})`)
          continue
        }
        const parsed = parsePlaybookBuffer(rawBuf, pin.id, pin.version)
        if (!parsed.ok) {
          pushMismatch(`Pinned playbook "${pin.id}@${pin.version}.md" failed verification: ${parsed.error}`)
          continue
        }
        if (parsed.playbook.lane === 'deep-rnd' && plan.rexApproved !== true) {
          pushMismatch(`Pinned playbook "${pin.id}@${pin.version}" uses lane "deep-rnd" without rexApproved: true in .dome/plan.json`)
        }
      }
    }
  }

  if (pinErrors.length > 0) {
    return { ok: false, plan, status: 'pin-mismatch', errors: pinErrors }
  }

  return {
    ok: true,
    plan,
    status: plan.playbooks.length === 0 ? 'unpinned' : 'current',
    errors: [],
  }
}

function assertProjectDir(projectArg) {
  if (!projectArg || typeof projectArg !== 'string' || !projectArg.trim()) {
    throw new CliError('--project <dir> is required', 2, 'USAGE_ERROR')
  }
  const resolved = resolve(projectArg)
  const st = lstatSafe(resolved)
  if (!st) throw new CliError(`Project directory does not exist: ${resolved}`, 2, 'USAGE_ERROR')
  const real = realpathSync(resolved)
  if (!statSync(real).isDirectory()) throw new CliError(`Project path is not a directory: ${resolved}`, 2, 'USAGE_ERROR')
  return real
}

function detectUntrustedSiteBrief(projectDir) {
  const briefPath = join(projectDir, 'site-brief.json')
  const lst = lstatSafe(briefPath)
  if (!lst) return false
  if (lst.isSymbolicLink() || !lst.isFile()) return true
  try {
    const data = JSON.parse(readFileSync(briefPath, 'utf8'))
    return Boolean(isPlainObject(data) && data.untrustedExternalCopy === true)
  } catch {
    return true
  }
}

function readDismissedState(domeHome) {
  const lessonsDir = join(domeHome, 'lessons')
  const dirLst = lstatSafe(lessonsDir)
  if (dirLst && (dirLst.isSymbolicLink() || !dirLst.isDirectory())) {
    throw new CliError('Lessons directory must not be a symlink', 1, 'INVALID_LESSONS_DIR')
  }
  const file = join(lessonsDir, 'dismissed.json')
  const lst = lstatSafe(file)
  if (!lst) return { version: 1, patterns: {} }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new CliError('dismissed.json must be a regular file (not a symlink)', 1, 'INVALID_DISMISSED')
  }
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.patterns)) {
    throw new CliError('dismissed.json must have { version: 1, patterns: {...} }', 1, 'INVALID_DISMISSED')
  }
  return parsed
}

function readPendingLessons(domeHome) {
  const pendingDir = join(domeHome, 'lessons', 'pending')
  const lst = lstatSafe(pendingDir)
  if (!lst) return []
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new CliError('lessons/pending must be a regular directory (not a symlink)', 1, 'INVALID_LESSONS_DIR')
  }
  const out = []
  for (const name of readdirSync(pendingDir).sort()) {
    if (!name.endsWith('.json')) continue
    const full = join(pendingDir, name)
    const fileLst = lstatSafe(full)
    if (!fileLst || fileLst.isSymbolicLink() || !fileLst.isFile()) continue
    try {
      const data = JSON.parse(readFileSync(full, 'utf8'))
      if (!isPlainObject(data)) continue
      const pattern = typeof data.pattern_key === 'string' ? data.pattern_key : typeof data.pattern === 'string' ? data.pattern : null
      if (!pattern) continue
      out.push({ file: name, path: full, pattern, data })
    } catch {}
  }
  return out
}

function bumpPatchSemver(semver) {
  const [maj, min, pat] = semver.split('.').map(Number)
  return `${maj}.${min}.${pat + 1}`
}

function computeLessonSummary(domeHome, latestById) {
  const dismissed = readDismissedState(domeHome)
  const pending = readPendingLessons(domeHome)
  const byPattern = new Map()
  for (const item of pending) {
    if (!byPattern.has(item.pattern)) byPattern.set(item.pattern, [])
    byPattern.get(item.pattern).push(item)
  }

  const activePatterns = []
  let activePendingCount = 0
  for (const [pattern, items] of byPattern.entries()) {
    const rule = dismissed.patterns[pattern]
    const count = items.length
    if (rule?.mode === 'never') continue
    if (rule?.mode === 'skip' && typeof rule.pendingCountAtSkip === 'number' && count <= rule.pendingCountAtSkip) continue
    activePendingCount += count
    const latest = items[items.length - 1].data
    activePatterns.push({
      pattern,
      count,
      latestRuleProposal: latest.rule_proposal ?? null,
      latestTarget: latest.classification?.target ?? null,
      latestScope: latest.classification?.scope ?? null,
      latestTimestamp: latest.provenance?.timestamp ?? null,
    })
  }

  activePatterns.sort((a, b) => (b.count !== a.count ? b.count - a.count : a.pattern < b.pattern ? -1 : 1))
  const repeatedPatterns = activePatterns.filter((p) => p.count >= 2)
  const readyToAsk = repeatedPatterns.length > 0 || activePendingCount >= 5

  let oneLineAsk = null
  if (readyToAsk) {
    const top = repeatedPatterns[0] ?? activePatterns[0]
    const basePlaybook = latestById['default-style'] ?? Object.values(latestById)[0] ?? null
    const nextVersion = basePlaybook ? bumpPatchSemver(basePlaybook.version) : '1.0.0'
    oneLineAsk = `I noticed you asked for "${top.pattern}" across ${top.count} edits. Save this to your default style (v${nextVersion})? (Yes / Skip / Never)`
  }

  return {
    totalPendingCount: pending.length,
    activePendingCount,
    activePatterns,
    repeatedPatterns,
    readyToAsk,
    oneLineAsk,
    dismissed: dismissed.patterns,
  }
}

function formatPlaybookMarkdown({
  id,
  version,
  lane,
  dependencies,
  description,
  createdAt,
  previousVersion,
  normalizedBody,
}) {
  const contentSha = sha256Hex(Buffer.from(normalizedBody, 'utf8'))
  const lines = [
    '---',
    `id: ${id}`,
    `version: ${version}`,
    `content_sha256: ${contentSha}`,
    `lane: ${lane}`,
    `dependencies: ${JSON.stringify(dependencies)}`,
  ]
  if (description) lines.push(`description: ${JSON.stringify(description)}`)
  if (createdAt) lines.push(`created_at: ${createdAt}`)
  if (previousVersion) lines.push(`previous_version: ${previousVersion}`)
  lines.push('---', '')
  const fullContent = `${lines.join('\n')}${normalizedBody}`
  return {
    fullContent,
    contentSha256: contentSha,
    fileSha256: sha256Hex(Buffer.from(fullContent, 'utf8')),
  }
}

function buildInitialPlaybookBody({ id, vibe, pacing, captions, avoid }) {
  return [
    `# DOME Style Playbook: ${id}`,
    '',
    '## Vibe & Look',
    vibe || 'Clean editorial visual hierarchy with >= 25% negative breathing space and >= 3.0 WCAG contrast.',
    '',
    '## Pacing & Rhythm',
    pacing || 'Varied 2-6 s Scene durations cutting on natural phrase boundaries (>= 2 s solo screen time across crossfades).',
    '',
    '## Captions & Type',
    captions || 'Single consistent Tier 1 caption preset per Project inside the 9:16 safe zone (x 90..890, y 260..1420).',
    '',
    '## Things to Avoid',
    avoid || 'Adjacent clone-stamp layouts, double-text collisions, frozen silent captions, and wasted Tier 2 escape hatches.',
    '',
    '## Budgets & Guardrails',
    '- Default to Tier 1 `.json` Scenes (~85%+); keep Tier 2 code Scenes `<= 2` per video.',
    '- Respect ADR 0010 mechanical lane caps (`Fast <= $0.50`, `Standard <= $1.50`, `Deep R&D <= $4.00` with pre-approval) and free/Gemini Pro first.',
    '',
    '## Promoted Lessons',
    '_None promoted yet._',
    '',
  ].join('\n')
}

function parsePlaybookRef(raw) {
  const m = /^([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(raw ?? '')
  if (!m) throw new CliError(`--playbook must be formatted as <id>@<semver>, got ${JSON.stringify(raw)}`, 2, 'USAGE_ERROR')
  return { id: m[1], version: m[2] }
}

function pinPlaybooksToProject({ projectDir, domeHome, targetPlaybooks, trustOverride, upgrade }) {
  const verification = verifyProjectPlan(projectDir, domeHome)
  const existingPlan = verification.plan
  if (!verification.ok && verification.status === 'plan-invalid') {
    throw new CliError(
      verification.errors.map((e) => `[${e.code}] ${e.message}`).join('; '),
      1,
      'PLAN_INVALID',
    )
  }

  const nextTrust = trustOverride ?? existingPlan?.trust ?? 'local'
  const existingPins = existingPlan?.playbooks ?? []
  const rexApproved = existingPlan?.rexApproved

  for (const pb of targetPlaybooks) {
    if (pb.lane === 'deep-rnd' && rexApproved !== true) {
      throw new CliError(
        `Playbook "${pb.id}@${pb.version}" uses lane "deep-rnd" which requires rexApproved: true in .dome/plan.json`,
        3,
        'REX_APPROVAL_REQUIRED',
      )
    }
  }

  const nextPins = targetPlaybooks.map((pb) => ({ id: pb.id, version: pb.version, sha256: pb.fileSha256 }))
  const samePins =
    existingPins.length === nextPins.length &&
    nextPins.every((np) => existingPins.some((ep) => ep.id === np.id && ep.version === np.version && ep.sha256 === np.sha256))

  if (existingPins.length > 0 && !samePins && !upgrade) {
    throw new CliError(
      'PIN_LOCKED_NEEDS_UPGRADE_CONFIRM: .dome/plan.json already pins playbook(s); ask the user before passing --upgrade',
      3,
      'PIN_LOCKED_NEEDS_UPGRADE_CONFIRM',
    )
  }

  const planObj = {
    version: 1,
    trust: nextTrust,
    ...(existingPlan?.lane !== undefined ? { lane: existingPlan.lane } : {}),
    ...(existingPlan?.rexApproved !== undefined ? { rexApproved: existingPlan.rexApproved } : {}),
    playbooks: nextPins,
    pinnedAt: new Date().toISOString(),
  }

  const planPath = join(projectDir, '.dome', 'plan.json')
  writeAtomic(planPath, `${JSON.stringify(planObj, null, 2)}\n`)
  return {
    ok: true,
    pinned: planObj.playbooks,
    planPath,
    trust: planObj.trust,
    upgraded: existingPins.length > 0 && !samePins,
  }
}

function handleStatus(opts, domeHome) {
  const catalog = listPlaybooks(domeHome)
  if (!catalog.ok) throw new CliError(catalog.error, 1, 'INVALID_PLAYBOOKS_DIR')
  const summary = computeLessonSummary(domeHome, catalog.latestById)

  let project = null
  let pinStatus = null
  let trust = null
  let plan = null
  let planErrors = []
  let hasUntrustedSiteBrief = false

  if (opts.project !== null) {
    project = assertProjectDir(opts.project)
    hasUntrustedSiteBrief = detectUntrustedSiteBrief(project)
    const verify = verifyProjectPlan(project, domeHome)
    plan = verify.plan
    planErrors = verify.errors
    trust = verify.plan?.trust === 'external' ? 'external' : 'local'
    if (verify.status === 'plan-invalid') {
      pinStatus = 'plan-invalid'
    } else if (verify.status === 'pin-mismatch') {
      pinStatus = 'pin-mismatch'
    } else if (!verify.plan || verify.plan.playbooks.length === 0) {
      pinStatus = 'unpinned'
    } else {
      const hasUpgrade = verify.plan.playbooks.some((pin) => {
        const latest = catalog.latestById[pin.id]
        return latest && compareSemver(latest.version, pin.version) > 0
      })
      pinStatus = hasUpgrade ? 'upgrade-available' : 'current'
    }
  }

  return {
    ok: true,
    domeHome,
    project,
    pinStatus,
    trust,
    hasUntrustedSiteBrief,
    plan,
    planErrors,
    playbooks: catalog.playbooks.map((p) => ({
      id: p.id,
      version: p.version,
      lane: p.lane,
      dependencies: p.dependencies,
      fileSha256: p.fileSha256,
      contentSha256: p.content_sha256,
    })),
    latestById: Object.fromEntries(
      Object.entries(catalog.latestById).map(([id, p]) => [
        id,
        { id: p.id, version: p.version, lane: p.lane, fileSha256: p.fileSha256 },
      ]),
    ),
    invalidPlaybooks: catalog.invalidFiles,
    ...summary,
  }
}

function handleInitPlaybook(opts, domeHome) {
  if (!opts.id || !PLAYBOOK_ID_RE.test(opts.id)) {
    throw new CliError(`--id must match ${PLAYBOOK_ID_RE}, got ${JSON.stringify(opts.id)}`, 2, 'USAGE_ERROR')
  }
  const version = opts.version ?? '1.0.0'
  if (!SEMVER_RE.test(version)) {
    throw new CliError(`--version must match semver, got ${JSON.stringify(version)}`, 2, 'USAGE_ERROR')
  }
  const lane = opts.lane ?? 'standard'
  if (lane !== 'fast' && lane !== 'standard') {
    throw new CliError(`--init-playbook --lane must be "fast" or "standard", got ${JSON.stringify(lane)}`, 2, 'USAGE_ERROR')
  }
  let dependencies = []
  if (opts.dependencies !== null) {
    try {
      dependencies = JSON.parse(opts.dependencies)
    } catch {
      throw new CliError('--dependencies must be valid JSON array', 2, 'USAGE_ERROR')
    }
    if (!Array.isArray(dependencies) || !dependencies.every((d) => typeof d === 'string' && ALLOWED_DEPS_SET.has(d))) {
      throw new CliError(
        `--dependencies entries must be in [${ALLOWED_PLAYBOOK_DEPENDENCIES.join(', ')}]`,
        2,
        'USAGE_ERROR',
      )
    }
    dependencies = [...new Set(dependencies)]
  }

  const pinDir = opts.pinProject !== null ? assertProjectDir(opts.pinProject) : null

  assertSafeDirectory(domeHome, 'DOME_HOME')
  const playbooksDir = join(domeHome, 'playbooks')
  assertSafeDirectory(playbooksDir, 'Playbooks directory', 'INVALID_PLAYBOOKS_DIR')

  const targetPath = join(playbooksDir, `${opts.id}@${version}.md`)
  if (lstatSafe(targetPath)) {
    throw new CliError(`Playbook "${opts.id}@${version}.md" already exists and cannot be overwritten`, 1, 'PLAYBOOK_EXISTS')
  }

  const normalizedBody = buildInitialPlaybookBody({
    id: opts.id,
    vibe: opts.vibe,
    pacing: opts.pacing,
    captions: opts.captions,
    avoid: opts.avoid,
  })
  const createdAt = new Date().toISOString()
  const description = opts.vibe?.trim() || `DOME style playbook ${opts.id}`
  const rendered = formatPlaybookMarkdown({
    id: opts.id,
    version,
    lane,
    dependencies,
    description,
    createdAt,
    previousVersion: null,
    normalizedBody,
  })

  writeAtomic(targetPath, rendered.fullContent)

  let pinned = null
  if (pinDir !== null) {
    pinned = pinPlaybooksToProject({
      projectDir: pinDir,
      domeHome,
      targetPlaybooks: [
        {
          id: opts.id,
          version,
          lane,
          fileSha256: rendered.fileSha256,
        },
      ],
      trustOverride: null,
      upgrade: false,
    })
  }

  return {
    ok: true,
    id: opts.id,
    version,
    lane,
    dependencies,
    path: targetPath,
    contentSha256: rendered.contentSha256,
    fileSha256: rendered.fileSha256,
    pinned,
  }
}

function handlePin(opts, domeHome) {
  const projectDir = assertProjectDir(opts.project)
  if ((opts.playbook !== null && opts.latest) || (opts.playbook === null && !opts.latest)) {
    throw new CliError('Pass exactly one of --playbook <id>@<ver> or --latest', 2, 'USAGE_ERROR')
  }
  if (opts.trust !== null && opts.trust !== 'local' && opts.trust !== 'external') {
    throw new CliError('--trust must be "local" or "external"', 2, 'USAGE_ERROR')
  }

  const catalog = listPlaybooks(domeHome)
  if (!catalog.ok) throw new CliError(catalog.error, 1, 'INVALID_PLAYBOOKS_DIR')

  let targetPlaybooks = []
  if (opts.latest) {
    const latestList = Object.values(catalog.latestById).sort((a, b) => (a.id < b.id ? -1 : 1))
    if (latestList.length === 0) {
      return { ok: true, pinned: null }
    }
    targetPlaybooks = latestList
  } else {
    const { id, version } = parsePlaybookRef(opts.playbook)
    const found = catalog.playbooks.find((p) => p.id === id && p.version === version)
    if (!found) {
      throw new CliError(`Valid playbook "${id}@${version}.md" not found in ${join(domeHome, 'playbooks')}`, 1, 'PLAYBOOK_NOT_FOUND')
    }
    const existingVerify = verifyProjectPlan(projectDir, domeHome)
    const otherPins = (existingVerify.plan?.playbooks ?? []).filter((p) => p.id !== id)
    if (opts.upgrade && otherPins.length > 0) {
      const merged = [found]
      for (const op of otherPins) {
        const opPb = catalog.playbooks.find((p) => p.id === op.id && p.version === op.version)
        if (!opPb) {
          throw new CliError(`Existing pinned playbook "${op.id}@${op.version}.md" is missing`, 1, 'PLAYBOOK_NOT_FOUND')
        }
        merged.push(opPb)
      }
      merged.sort((a, b) => (a.id < b.id ? -1 : 1))
      targetPlaybooks = merged
    } else {
      targetPlaybooks = [found]
    }
  }

  return pinPlaybooksToProject({
    projectDir,
    domeHome,
    targetPlaybooks,
    trustOverride: opts.trust,
    upgrade: opts.upgrade,
  })
}

function scanDisallowedText(text) {
  for (const { label, re } of SECRET_OR_INJECTION_PATTERNS) {
    if (re.test(text)) return label
  }
  return null
}

function handleRecordLesson(opts, domeHome) {
  const projectDir = assertProjectDir(opts.project)
  if (!opts.pattern || !PLAYBOOK_ID_RE.test(opts.pattern)) {
    throw new CliError(`--pattern must match ${PLAYBOOK_ID_RE}, got ${JSON.stringify(opts.pattern)}`, 2, 'USAGE_ERROR')
  }
  const requiredTexts = [
    ['--failing-case', opts.failingCase],
    ['--repro', opts.repro],
    ['--delta', opts.delta],
    ['--target', opts.target],
    ['--rule-proposal', opts.ruleProposal],
  ]
  for (const [flag, val] of requiredTexts) {
    if (typeof val !== 'string' || !val.trim()) {
      throw new CliError(`${flag} must be a non-empty string`, 2, 'USAGE_ERROR')
    }
  }
  if (opts.scope !== 'Small' && opts.scope !== 'Major') {
    throw new CliError(`--scope must be "Small" or "Major", got ${JSON.stringify(opts.scope)}`, 2, 'USAGE_ERROR')
  }
  if (opts.agent !== null && !SUPPORTED_AGENTS_SET.has(opts.agent)) {
    throw new CliError(`--agent must be one of ${SUPPORTED_CLI_AGENTS.join(', ')}`, 2, 'USAGE_ERROR')
  }

  // Quarantine gate (ADR 0010 Proof #3)
  if (opts.external) {
    throw new CliError(
      'UNTRUSTED_PROJECT_QUARANTINE: --external projects cannot record global lessons',
      3,
      'UNTRUSTED_PROJECT_QUARANTINE',
    )
  }

  const inspectedPlan = inspectPlanFile(projectDir)
  if (!inspectedPlan.ok) {
    throw new CliError(
      `UNTRUSTED_PROJECT_QUARANTINE: ${inspectedPlan.errors.map((e) => e.message).join('; ')}`,
      3,
      'UNTRUSTED_PROJECT_QUARANTINE',
    )
  }
  if (inspectedPlan.plan?.trust === 'external') {
    throw new CliError(
      'UNTRUSTED_PROJECT_QUARANTINE: external trust Projects cannot write to ~/.dome/lessons/pending/',
      3,
      'UNTRUSTED_PROJECT_QUARANTINE',
    )
  }

  for (const [flag, val] of requiredTexts) {
    const hit = scanDisallowedText(val)
    if (hit) {
      throw new CliError(
        `UNTRUSTED_PROJECT_QUARANTINE: ${flag} contains blocked ${hit} pattern`,
        3,
        'UNTRUSTED_PROJECT_QUARANTINE',
      )
    }
  }

  assertSafeDirectory(domeHome, 'DOME_HOME')
  assertSafeDirectory(join(domeHome, 'lessons'), 'Lessons directory', 'INVALID_LESSONS_DIR')
  assertSafeDirectory(join(domeHome, 'lessons', 'pending'), 'lessons/pending', 'INVALID_LESSONS_DIR')

  const catalog = listPlaybooks(domeHome)
  if (!catalog.ok) throw new CliError(catalog.error, 1, 'INVALID_PLAYBOOKS_DIR')

  const stamp = new Date().toISOString()
  const safeTs = stamp.replace(/[:.]/g, '-')
  const lessonId = `${safeTs}-${opts.pattern}-${randomUUID().slice(0, 8)}`
  const lesson = {
    version: 1,
    id: lessonId,
    pattern_key: opts.pattern,
    failing_case: opts.failingCase.trim(),
    reproducible_command_or_still: opts.repro.trim(),
    cost_speed_delta: opts.delta.trim(),
    classification: {
      scope: opts.scope,
      target: opts.target.trim(),
    },
    rule_proposal: opts.ruleProposal.trim(),
    provenance: {
      timestamp: stamp,
      agent: opts.agent ?? null,
      projectTrust: 'local',
      projectDir,
    },
  }

  const pendingPath = join(domeHome, 'lessons', 'pending', `${lessonId}.json`)
  writeAtomic(pendingPath, `${JSON.stringify(lesson, null, 2)}\n`)

  const summary = computeLessonSummary(domeHome, catalog.latestById)
  return {
    ok: true,
    recorded: {
      id: lessonId,
      pattern: opts.pattern,
      scope: opts.scope,
      target: opts.target.trim(),
      path: pendingPath,
    },
    readyToAsk: summary.readyToAsk,
    oneLineAsk: summary.oneLineAsk,
    activePendingCount: summary.activePendingCount,
  }
}

function handleDismiss(opts, domeHome) {
  if (!opts.pattern || !PLAYBOOK_ID_RE.test(opts.pattern)) {
    throw new CliError(`--pattern must match ${PLAYBOOK_ID_RE}, got ${JSON.stringify(opts.pattern)}`, 2, 'USAGE_ERROR')
  }
  if (opts.mode !== 'skip' && opts.mode !== 'never') {
    throw new CliError(`--mode must be "skip" or "never", got ${JSON.stringify(opts.mode)}`, 2, 'USAGE_ERROR')
  }

  const dismissed = readDismissedState(domeHome)
  const pending = readPendingLessons(domeHome)
  const count = pending.filter((p) => p.pattern === opts.pattern).length
  const now = new Date().toISOString()

  dismissed.patterns[opts.pattern] =
    opts.mode === 'skip'
      ? { mode: 'skip', updatedAt: now, pendingCountAtSkip: count }
      : { mode: 'never', updatedAt: now }

  const outPath = join(domeHome, 'lessons', 'dismissed.json')
  writeAtomic(outPath, `${JSON.stringify(dismissed, null, 2)}\n`)
  return {
    ok: true,
    pattern: opts.pattern,
    mode: opts.mode,
    ...(opts.mode === 'skip' ? { pendingCountAtSkip: count } : {}),
    path: outPath,
  }
}

function countTier2Scenes(projectDir) {
  const projectPath = join(projectDir, 'project.json')
  if (!existsSync(projectPath)) {
    throw new CliError(`Check project missing project.json: ${projectPath}`, 1, 'CHECK_PROJECT_INVALID')
  }
  const project = JSON.parse(readFileSync(projectPath, 'utf8'))
  const scenes = Array.isArray(project?.scenes) ? project.scenes : []
  const isTier1 = (f) => typeof f === 'string' && f.toLowerCase().endsWith('.json')
  const isTier2Mod = (f) => typeof f === 'string' && /\.(?:mjs|js)$/i.test(f)
  const hasTier1 = scenes.some((s) => isTier1(s) && !RESERVED_APP_JSON_FILES.has(s.toLowerCase()))
  if (hasTier1) {
    return scenes.filter((s) => !isTier1(s)).length
  }
  let count = 0
  for (const s of scenes) {
    if (isTier2Mod(s)) {
      count++
    } else if (typeof s === 'string' && /\.html?$/i.test(s)) {
      try {
        const html = readFileSync(join(projectDir, s), 'utf8')
        if (/\b(?:window\.|self\.|globalThis\.)?renderFrame\s*=|\bfunction\s+renderFrame\b/.test(html)) count++
      } catch {}
    }
  }
  return count
}

function validatePendingLessonRubric(item) {
  const d = item.data
  const strings = [
    ['failing_case', d.failing_case],
    ['reproducible_command_or_still', d.reproducible_command_or_still],
    ['cost_speed_delta', d.cost_speed_delta],
    ['rule_proposal', d.rule_proposal],
  ]
  for (const [field, val] of strings) {
    if (typeof val !== 'string' || !val.trim()) {
      return `${item.file}: missing or empty "${field}"`
    }
    const blocked = scanDisallowedText(val)
    if (blocked) {
      return `${item.file}: "${field}" contains blocked ${blocked} pattern`
    }
  }
  const c = d.classification
  const classValid =
    (typeof c === 'string' && c.trim().length > 0) ||
    (isPlainObject(c) && (c.scope === 'Small' || c.scope === 'Major') && typeof c.target === 'string' && c.target.trim().length > 0)
  if (!classValid) {
    return `${item.file}: invalid "classification"`
  }
  const classText = typeof c === 'string' ? c : c.target
  const blockedClass = scanDisallowedText(classText)
  if (blockedClass) {
    return `${item.file}: "${typeof c === 'string' ? 'classification' : 'classification.target'}" contains blocked ${blockedClass} pattern`
  }
  return null
}

function runEvaluation({ pattern, checkProject, agentsRaw, domeHome }) {
  if (!pattern || !PLAYBOOK_ID_RE.test(pattern)) {
    throw new CliError(`--pattern must match ${PLAYBOOK_ID_RE}, got ${JSON.stringify(pattern)}`, 2, 'USAGE_ERROR')
  }
  const projectDir = assertProjectDir(checkProject)
  if (typeof agentsRaw !== 'string' || !agentsRaw.trim()) {
    throw new CliError('--agents <cli1,cli2> is required', 2, 'USAGE_ERROR')
  }
  const rawAgents = agentsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const a of rawAgents) {
    if (!SUPPORTED_AGENTS_SET.has(a)) {
      throw new CliError(`Unsupported CLI agent "${a}". Supported: ${SUPPORTED_CLI_AGENTS.join(', ')}`, 2, 'USAGE_ERROR')
    }
  }
  const agentsChecked = [...new Set(rawAgents)]
  if (agentsChecked.length < 2) {
    throw new CliError(
      `--agents requires at least 2 distinct supported CLIs (got ${agentsChecked.length}: ${agentsChecked.join(', ')})`,
      1,
      'EVALUATION_FAILED',
    )
  }

  const allPending = readPendingLessons(domeHome)
  const matching = allPending.filter((item) => item.pattern === pattern)
  if (matching.length === 0) {
    throw new CliError(`No pending lessons found for pattern "${pattern}"`, 1, 'NO_PENDING_LESSONS')
  }

  for (const item of matching) {
    const err = validatePendingLessonRubric(item)
    if (err) throw new CliError(`Pending lesson rubric check failed: ${err}`, 1, 'RUBRIC_FAILED')
  }

  const planCheck = verifyProjectPlan(projectDir, domeHome)
  if (!planCheck.ok) {
    throw new CliError(
      `Check project failed plan verification: ${planCheck.errors.map((e) => `[${e.code}] ${e.message}`).join('; ')}`,
      1,
      'PLAN_VERIFICATION_FAILED',
    )
  }

  const tier2SceneCount = countTier2Scenes(projectDir)
  if (tier2SceneCount > 2) {
    throw new CliError(`Check project exceeds <= 2 Tier 2 Scenes limit (found ${tier2SceneCount})`, 1, 'TIER2_CAP_EXCEEDED')
  }

  const checkRes = spawnSync(process.execPath, [CHECK_SCENES_PATH, projectDir, '--strict-craft'], {
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, DOME_HOME: domeHome },
  })
  if (checkRes.error || checkRes.status !== 0) {
    const detail = `${checkRes.stdout ?? ''}${checkRes.stderr ?? ''}`.trim() || checkRes.error?.message || `exit ${checkRes.status}`
    throw new CliError(`check-scenes.mjs --strict-craft failed:\n${detail}`, 1, 'CHECK_SCENES_FAILED')
  }

  return {
    ok: true,
    pattern,
    pendingCount: matching.length,
    matching,
    passedChecks: ['pending-rubric', 'plan-pin-verification', 'tier2-cap', 'check-scenes --strict-craft'],
    agentsChecked,
    tier2SceneCount,
    antiRegressionQuestion: 'WHAT WOULD MAKE VIDEOS WORSE INSTEAD OF BETTER?',
  }
}

function handleEvaluate(opts, domeHome) {
  const res = runEvaluation({
    pattern: opts.pattern,
    checkProject: opts.checkProject,
    agentsRaw: opts.agents,
    domeHome,
  })
  return {
    ok: res.ok,
    pattern: res.pattern,
    pendingCount: res.pendingCount,
    passedChecks: res.passedChecks,
    agentsChecked: res.agentsChecked,
    tier2SceneCount: res.tier2SceneCount,
    antiRegressionQuestion: res.antiRegressionQuestion,
  }
}

function handlePromote(opts, domeHome) {
  if (!opts.playbook || !PLAYBOOK_ID_RE.test(opts.playbook)) {
    throw new CliError(`--playbook must match ${PLAYBOOK_ID_RE}, got ${JSON.stringify(opts.playbook)}`, 2, 'USAGE_ERROR')
  }
  if (opts.nextVersion !== null && !SEMVER_RE.test(opts.nextVersion)) {
    throw new CliError(`--next-version must match semver, got ${JSON.stringify(opts.nextVersion)}`, 2, 'USAGE_ERROR')
  }
  if (!opts.approved) {
    throw new CliError(
      'APPROVAL_REQUIRED: playbook promotion is Major and requires explicit --approved confirmation',
      3,
      'APPROVAL_REQUIRED',
    )
  }
  if (typeof opts.antiRegression !== 'string' || opts.antiRegression.trim().length < 20) {
    throw new CliError(
      'ANTI_REGRESSION_REQUIRED: pass --anti-regression (>= 20 chars) answering "WHAT WOULD MAKE VIDEOS WORSE INSTEAD OF BETTER?"',
      3,
      'ANTI_REGRESSION_REQUIRED',
    )
  }
  const badAnti = scanDisallowedText(opts.antiRegression)
  if (badAnti) {
    throw new CliError(
      `UNTRUSTED_PROJECT_QUARANTINE: --anti-regression contains blocked ${badAnti} pattern`,
      3,
      'UNTRUSTED_PROJECT_QUARANTINE',
    )
  }

  const evalRes = runEvaluation({
    pattern: opts.pattern,
    checkProject: opts.checkProject,
    agentsRaw: opts.agents,
    domeHome,
  })

  assertSafeDirectory(domeHome, 'DOME_HOME')
  const playbooksDir = join(domeHome, 'playbooks')
  assertSafeDirectory(playbooksDir, 'Playbooks directory', 'INVALID_PLAYBOOKS_DIR')
  assertSafeDirectory(join(domeHome, 'lessons'), 'Lessons directory', 'INVALID_LESSONS_DIR')
  assertSafeDirectory(join(domeHome, 'lessons', 'pending'), 'lessons/pending', 'INVALID_LESSONS_DIR')
  const promotedDir = join(domeHome, 'lessons', 'promoted')
  assertSafeDirectory(promotedDir, 'lessons/promoted', 'INVALID_LESSONS_DIR')

  const catalog = listPlaybooks(domeHome)
  if (!catalog.ok) throw new CliError(catalog.error, 1, 'INVALID_PLAYBOOKS_DIR')
  const prevPlaybook = catalog.latestById[opts.playbook] ?? null
  const nextVersion = opts.nextVersion ?? (prevPlaybook ? bumpPatchSemver(prevPlaybook.version) : '1.0.0')

  const outPath = join(playbooksDir, `${opts.playbook}@${nextVersion}.md`)
  if (lstatSafe(outPath)) {
    throw new CliError(`Playbook version "${opts.playbook}@${nextVersion}.md" already exists`, 1, 'PLAYBOOK_VERSION_EXISTS')
  }
  if (prevPlaybook && compareSemver(nextVersion, prevPlaybook.version) <= 0) {
    throw new CliError(
      `--next-version "${nextVersion}" must be newer than latest "${prevPlaybook.version}"`,
      1,
      'VERSION_NOT_NEWER',
    )
  }

  const baseBody = prevPlaybook ? prevPlaybook.normalizedBody.replace(/\n_None promoted yet\._\n?/g, '\n') : buildInitialPlaybookBody({ id: opts.playbook })
  const proposals = [...new Set(evalRes.matching.map((m) => m.data.rule_proposal.trim()))]
  const promotedAt = new Date().toISOString()
  const section = [
    '',
    `### Promoted Rule: ${opts.pattern} (v${nextVersion}, ${promotedAt})`,
    ...proposals.map((r) => `- **Rule:** ${r}`),
    `- **Evaluated across CLIs:** ${evalRes.agentsChecked.join(', ')} (${evalRes.matching.length} lesson(s))`,
    `- **WHAT WOULD MAKE VIDEOS WORSE INSTEAD OF BETTER?** ${opts.antiRegression.trim()}`,
    '',
  ].join('\n')
  const normalizedBody = `${baseBody.trimEnd()}\n${section}`

  const rendered = formatPlaybookMarkdown({
    id: opts.playbook,
    version: nextVersion,
    lane: prevPlaybook?.lane ?? 'standard',
    dependencies: prevPlaybook?.dependencies ?? [],
    description: prevPlaybook?.description ?? `DOME style playbook ${opts.playbook}`,
    createdAt: promotedAt,
    previousVersion: prevPlaybook?.version ?? null,
    normalizedBody,
  })

  writeAtomic(outPath, rendered.fullContent)

  mkdirSync(promotedDir, { recursive: true })
  const archived = []
  for (const item of evalRes.matching) {
    const dest = join(promotedDir, item.file)
    const archivedPayload = {
      ...item.data,
      promotedAt,
      promotedTo: `${opts.playbook}@${nextVersion}`,
      agentsChecked: evalRes.agentsChecked,
      antiRegression: opts.antiRegression.trim(),
    }
    writeAtomic(dest, `${JSON.stringify(archivedPayload, null, 2)}\n`)
    rmSync(item.path, { force: true })
    archived.push(item.file)
  }

  const dismissed = readDismissedState(domeHome)
  if (dismissed.patterns[opts.pattern]?.mode === 'skip') {
    delete dismissed.patterns[opts.pattern]
    writeAtomic(join(domeHome, 'lessons', 'dismissed.json'), `${JSON.stringify(dismissed, null, 2)}\n`)
  }

  return {
    ok: true,
    playbook: opts.playbook,
    version: nextVersion,
    previousVersion: prevPlaybook?.version ?? null,
    path: outPath,
    contentSha256: rendered.contentSha256,
    fileSha256: rendered.fileSha256,
    promotedCount: archived.length,
    promotedLessons: archived,
    antiRegression: opts.antiRegression.trim(),
  }
}

function parseCliArgs(argv) {
  const opts = {
    modeCmd: null,
    project: null,
    pinProject: null,
    checkProject: null,
    domeHome: null,
    id: null,
    version: null,
    vibe: null,
    pacing: null,
    captions: null,
    avoid: null,
    lane: null,
    dependencies: null,
    playbook: null,
    latest: false,
    trust: null,
    upgrade: false,
    pattern: null,
    failingCase: null,
    repro: null,
    delta: null,
    scope: null,
    target: null,
    ruleProposal: null,
    agent: null,
    external: false,
    mode: null,
    agents: null,
    nextVersion: null,
    antiRegression: null,
    approved: false,
    json: false,
    help: false,
  }

  const modeFlags = new Set(['--status', '--init-playbook', '--pin', '--record-lesson', '--dismiss', '--evaluate', '--promote'])
  const boolFlags = new Set(['--latest', '--upgrade', '--external', '--approved', '--json', '--help', '-h'])
  const valueKeyMap = {
    '--project': 'project',
    '--pin-project': 'pinProject',
    '--check-project': 'checkProject',
    '--dome-home': 'domeHome',
    '--id': 'id',
    '--version': 'version',
    '--vibe': 'vibe',
    '--pacing': 'pacing',
    '--captions': 'captions',
    '--avoid': 'avoid',
    '--lane': 'lane',
    '--dependencies': 'dependencies',
    '--playbook': 'playbook',
    '--trust': 'trust',
    '--pattern': 'pattern',
    '--failing-case': 'failingCase',
    '--repro': 'repro',
    '--delta': 'delta',
    '--scope': 'scope',
    '--target': 'target',
    '--rule-proposal': 'ruleProposal',
    '--agent': 'agent',
    '--mode': 'mode',
    '--agents': 'agents',
    '--next-version': 'nextVersion',
    '--anti-regression': 'antiRegression',
  }

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    if (raw === '--help' || raw === '-h') {
      opts.help = true
      continue
    }
    if (modeFlags.has(raw)) {
      if (opts.modeCmd && opts.modeCmd !== raw) {
        throw new CliError(`Conflicting mode flags: ${opts.modeCmd} and ${raw}`, 2, 'USAGE_ERROR')
      }
      opts.modeCmd = raw
      continue
    }
    if (boolFlags.has(raw)) {
      if (raw === '--latest') opts.latest = true
      else if (raw === '--upgrade') opts.upgrade = true
      else if (raw === '--external') opts.external = true
      else if (raw === '--approved') opts.approved = true
      else if (raw === '--json') opts.json = true
      continue
    }
    const eqIdx = raw.indexOf('=')
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw
    const prop = valueKeyMap[flag]
    if (!prop) {
      throw new CliError(`Unknown argument: ${raw}`, 2, 'USAGE_ERROR')
    }
    if (eqIdx > 0) {
      opts[prop] = raw.slice(eqIdx + 1)
    } else {
      if (i + 1 >= argv.length) throw new CliError(`Missing value for ${flag}`, 2, 'USAGE_ERROR')
      opts[prop] = argv[++i]
    }
  }

  if (!opts.help && !opts.modeCmd) {
    throw new CliError(USAGE, 2, 'USAGE_ERROR')
  }
  return opts
}

function main() {
  const jsonFlag = process.argv.includes('--json')
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write(`${USAGE}\n`)
      return 0
    }
    const domeHome = resolveDomeHome(opts.domeHome)
    assertSafeDirectory(domeHome, 'DOME_HOME')
    let result
    if (opts.modeCmd === '--status') result = handleStatus(opts, domeHome)
    else if (opts.modeCmd === '--init-playbook') result = handleInitPlaybook(opts, domeHome)
    else if (opts.modeCmd === '--pin') result = handlePin(opts, domeHome)
    else if (opts.modeCmd === '--record-lesson') result = handleRecordLesson(opts, domeHome)
    else if (opts.modeCmd === '--dismiss') result = handleDismiss(opts, domeHome)
    else if (opts.modeCmd === '--evaluate') result = handleEvaluate(opts, domeHome)
    else if (opts.modeCmd === '--promote') result = handlePromote(opts, domeHome)

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    }
    return 0
  } catch (err) {
    const exitCode = err instanceof CliError ? err.exitCode : 1
    const code = err instanceof CliError ? err.code : 'ERROR'
    const message = err instanceof Error ? err.message : String(err)
    if (jsonFlag) {
      process.stderr.write(`${JSON.stringify({ ok: false, code, error: message })}\n`)
    } else {
      process.stderr.write(`${code}: ${message}\n`)
    }
    return exitCode
  }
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
  process.exitCode = main()
}

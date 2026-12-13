import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { staysUnder } from '../file-under'

export const PLAYBOOK_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
export const SHA256_RE = /^[0-9a-f]{64}$/
export const ALLOWED_LANES = ['fast', 'standard', 'deep-rnd'] as const
export const ALLOWED_PLAYBOOK_DEPENDENCIES = [
  'tier1-json',
  'tier2-canvas',
  'three-vendor',
  'sculta-cli',
  'whisper-cache',
  'ffmpeg-slice',
  'website-capture',
] as const

export type Lane = (typeof ALLOWED_LANES)[number]
export type PlaybookDependency = (typeof ALLOWED_PLAYBOOK_DEPENDENCIES)[number]
export type PlanTrust = 'local' | 'external'

export type LaneBudgetCap = {
  maxResearchQueries: number | null
  maxResearchSeconds: number | null
  maxWorkers: number
  maxFixMinutes: number
  maxBuildMinutes: number
  maxSpendUsd: number
  requiresPreApproval: boolean
}

export const LANE_BUDGET_CAPS: Readonly<Record<Lane, LaneBudgetCap>> = {
  fast: {
    maxResearchQueries: 2,
    maxResearchSeconds: 60,
    maxWorkers: 1,
    maxFixMinutes: 3,
    maxBuildMinutes: 8,
    maxSpendUsd: 0.5,
    requiresPreApproval: false,
  },
  standard: {
    maxResearchQueries: 3,
    maxResearchSeconds: 90,
    maxWorkers: 3,
    maxFixMinutes: 15,
    maxBuildMinutes: 15,
    maxSpendUsd: 1.5,
    requiresPreApproval: false,
  },
  'deep-rnd': {
    maxResearchQueries: null,
    maxResearchSeconds: null,
    maxWorkers: 5,
    maxFixMinutes: 25,
    maxBuildMinutes: 25,
    maxSpendUsd: 4.0,
    requiresPreApproval: true,
  },
}

export type LaneExecutionBudgetInput = {
  lane: Lane
  researchQueries?: number
  researchSeconds?: number
  workers?: number
  fixMinutes?: number
  buildMinutes?: number
  spendUsd?: number
  rexApproved?: boolean
  separatelyBilledApiUsed?: boolean
}

export type LaneBudgetValidationResult = {
  ok: boolean
  violations: string[]
}

export type ChangeScopeInput = {
  changesMessage?: boolean
  changesBrand?: boolean
  changesVisualStyle?: boolean
  changesSecurity?: boolean
  changesNetworkAccess?: boolean
  changesStoredData?: boolean
  changesProjectStructure?: boolean
  changesConceptOrPaletteOrFont?: boolean
  changesResolutionOrFpsOrAspect?: boolean
  sceneCountChanged?: boolean
  durationDeltaSec?: number
  copyLengthChangeRatio?: number
  newDependenciesCount?: number
  externalGenerativeApiUsed?: boolean
  tier2AddedCount?: number
  totalTier2Scenes?: number
  exceedsLaneCap?: boolean
  entersDeepRnd?: boolean
  writesLayer1Or2Or3?: boolean
  untrustedProjectWritesPendingLesson?: boolean
}

export type ChangeScopeResult = {
  scope: 'Small' | 'Major'
  reasons: string[]
}

export type PlaybookMetadata = {
  id: string
  version: string
  content_sha256: string
  lane: Lane
  dependencies: PlaybookDependency[]
  description?: string
  created_at?: string
  previous_version?: string
  body: string
}

export type PlaybookParseResult =
  | { ok: true; playbook: PlaybookMetadata; fileSha256: string }
  | { ok: false; error: string }

export type PinnedPlaybook = {
  id: string
  version: string
  sha256: string
}

export type ProjectPlan = {
  version: 1
  playbooks: PinnedPlaybook[]
  trust?: PlanTrust
  lane?: Lane
  rexApproved?: boolean
  pinnedAt?: string
}

export type PlanVerificationCode = 'plan_invalid' | 'playbook_pin_mismatch'

export type PlanVerificationIssue = {
  code: PlanVerificationCode
  target: string
  path?: string
  message: string
}

export type PlanVerificationResult = {
  ok: boolean
  plan: ProjectPlan | null
  issues: PlanVerificationIssue[]
}

const ALLOWED_LANE_SET = new Set<string>(ALLOWED_LANES)
const ALLOWED_DEP_SET = new Set<string>(ALLOWED_PLAYBOOK_DEPENDENCIES)
const REQUIRED_PLAYBOOK_KEYS = ['id', 'version', 'content_sha256', 'lane', 'dependencies'] as const
const ALLOWED_PLAYBOOK_KEYS = new Set<string>([
  ...REQUIRED_PLAYBOOK_KEYS,
  'description',
  'created_at',
  'previous_version',
])
const ALLOWED_PLAN_TOP_KEYS = new Set(['version', 'playbooks', 'trust', 'lane', 'rexApproved', 'pinnedAt'])
const ALLOWED_PLAN_PIN_KEYS = new Set(['id', 'version', 'sha256'])

const MAJOR_BOOLEAN_TRIGGERS: ReadonlyArray<[keyof ChangeScopeInput, string]> = [
  ['changesMessage', 'changesMessage'],
  ['changesBrand', 'changesBrand'],
  ['changesVisualStyle', 'changesVisualStyle'],
  ['changesSecurity', 'changesSecurity'],
  ['changesNetworkAccess', 'changesNetworkAccess'],
  ['changesStoredData', 'changesStoredData'],
  ['changesProjectStructure', 'changesProjectStructure'],
  ['changesConceptOrPaletteOrFont', 'changesConceptOrPaletteOrFont'],
  ['changesResolutionOrFpsOrAspect', 'changesResolutionOrFpsOrAspect'],
  ['sceneCountChanged', 'sceneCountChanged'],
  ['externalGenerativeApiUsed', 'externalGenerativeApiUsed'],
  ['exceedsLaneCap', 'exceedsLaneCap'],
  ['entersDeepRnd', 'entersDeepRnd'],
  ['writesLayer1Or2Or3', 'writesLayer1Or2Or3'],
  ['untrustedProjectWritesPendingLesson', 'untrustedProjectWritesPendingLesson'],
]

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isMissingFsError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT'
}

/** Resolves DOME_HOME consistently with Lane 2 scripts (`opts?.domeHome` -> `process.env.DOME_HOME` -> `~/.dome`). */
export function resolveDomeHome(opts?: { domeHome?: string }): string {
  return opts?.domeHome ?? (process.env.DOME_HOME?.trim() || join(homedir(), '.dome'))
}

/** Validates execution metrics and Rex approval rules against ADR 0010 Section 2 mechanical lane caps. */
export function validateLaneExecutionBudget(input: LaneExecutionBudgetInput): LaneBudgetValidationResult {
  const violations: string[] = []
  if (!Object.prototype.hasOwnProperty.call(LANE_BUDGET_CAPS, input.lane)) {
    return { ok: false, violations: [`unknown lane "${String(input.lane)}"`] }
  }
  const cap = LANE_BUDGET_CAPS[input.lane]

  const checkCeiling = (field: string, value: number | undefined, max: number | null) => {
    if (value === undefined) return
    if (!Number.isFinite(value) || value < 0) {
      violations.push(`${field} must be a non-negative finite number (got ${String(value)})`)
      return
    }
    if (max !== null && value > max) {
      violations.push(`${field} (${value}) exceeds ${input.lane} lane ceiling (${max})`)
    }
  }

  checkCeiling('researchQueries', input.researchQueries, cap.maxResearchQueries)
  checkCeiling('researchSeconds', input.researchSeconds, cap.maxResearchSeconds)
  checkCeiling('workers', input.workers, cap.maxWorkers)
  checkCeiling('fixMinutes', input.fixMinutes, cap.maxFixMinutes)
  checkCeiling('buildMinutes', input.buildMinutes, cap.maxBuildMinutes)
  checkCeiling('spendUsd', input.spendUsd, cap.maxSpendUsd)

  if (cap.requiresPreApproval && input.rexApproved !== true) {
    violations.push(`${input.lane} lane requires explicit Rex pre-approval (rexApproved: true)`)
  }
  if (input.separatelyBilledApiUsed === true && input.rexApproved !== true) {
    violations.push('separately billed API use requires explicit Rex approval (rexApproved: true)')
  }

  return { ok: violations.length === 0, violations }
}

/** Classifies a proposed change as Small or Major per ADR 0010 Section 3 zero-tolerance boundaries. */
export function classifyChangeScope(change: ChangeScopeInput): ChangeScopeResult {
  const reasons: string[] = []
  for (const [key, label] of MAJOR_BOOLEAN_TRIGGERS) {
    if (change[key]) reasons.push(label)
  }

  if (change.durationDeltaSec !== undefined) {
    if (!Number.isFinite(change.durationDeltaSec) || Math.abs(change.durationDeltaSec) > 0.5) {
      reasons.push(`durationDeltaSec (${String(change.durationDeltaSec)}) exceeds +/- 0.5s`)
    }
  }
  if (change.copyLengthChangeRatio !== undefined) {
    if (!Number.isFinite(change.copyLengthChangeRatio) || change.copyLengthChangeRatio > 0.05) {
      reasons.push(`copyLengthChangeRatio (${String(change.copyLengthChangeRatio)}) exceeds 0.05`)
    }
  }
  if (change.newDependenciesCount !== undefined) {
    if (!Number.isFinite(change.newDependenciesCount) || change.newDependenciesCount > 0) {
      reasons.push(`newDependenciesCount (${String(change.newDependenciesCount)}) must be 0`)
    }
  }
  if (change.tier2AddedCount !== undefined) {
    if (!Number.isFinite(change.tier2AddedCount) || change.tier2AddedCount > 0) {
      reasons.push(`tier2AddedCount (${String(change.tier2AddedCount)}) must be 0`)
    }
  }
  if (change.totalTier2Scenes !== undefined) {
    if (!Number.isFinite(change.totalTier2Scenes) || change.totalTier2Scenes > 2) {
      reasons.push(`totalTier2Scenes (${String(change.totalTier2Scenes)}) exceeds 2`)
    }
  }

  return reasons.length > 0 ? { scope: 'Major', reasons } : { scope: 'Small', reasons: [] }
}

/** Parses and validates a Layer 2 playbook Markdown file against closed frontmatter keys and SHA-256 hashes. */
export function parseAndValidatePlaybook(
  rawBytes: Buffer | Uint8Array | string,
  expectedId: string,
  expectedVersion: string,
): PlaybookParseResult {
  if (!PLAYBOOK_ID_RE.test(expectedId)) {
    return { ok: false, error: `Invalid expected playbook id "${expectedId}"` }
  }
  if (!SEMVER_RE.test(expectedVersion)) {
    return { ok: false, error: `Invalid expected playbook version "${expectedVersion}"` }
  }

  const rawBuffer =
    typeof rawBytes === 'string'
      ? Buffer.from(rawBytes, 'utf8')
      : Buffer.isBuffer(rawBytes)
        ? rawBytes
        : Buffer.from(rawBytes)
  const fileSha256 = createHash('sha256').update(rawBuffer).digest('hex')

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer)
  } catch {
    return { ok: false, error: 'Playbook file is not valid UTF-8' }
  }

  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { ok: false, error: 'Playbook must begin with "---\\n" at byte 0' }
  }
  const closeIdx = normalized.indexOf('\n---\n', 3)
  if (closeIdx === -1) {
    return { ok: false, error: 'Playbook frontmatter must close with "\\n---\\n"' }
  }

  const frontmatterRaw = closeIdx >= 4 ? normalized.slice(4, closeIdx) : ''
  const normalizedBody = normalized.slice(closeIdx + 5)

  const fields = new Map<string, string>()
  for (const line of frontmatterRaw.split('\n')) {
    if (line.trim() === '') continue
    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) {
      return { ok: false, error: `Invalid frontmatter line: ${JSON.stringify(line)}` }
    }
    const key = line.slice(0, colonIdx)
    if (!/^[a-z0-9_]+$/.test(key) || !ALLOWED_PLAYBOOK_KEYS.has(key)) {
      return { ok: false, error: `Unknown or invalid frontmatter key "${key}"` }
    }
    if (fields.has(key)) {
      return { ok: false, error: `Duplicate frontmatter key "${key}"` }
    }
    fields.set(key, line.slice(colonIdx + 1).trim())
  }

  for (const reqKey of REQUIRED_PLAYBOOK_KEYS) {
    if (!fields.has(reqKey)) {
      return { ok: false, error: `Missing required frontmatter key "${reqKey}"` }
    }
  }

  const id = fields.get('id')!
  const version = fields.get('version')!
  const contentSha256 = fields.get('content_sha256')!
  const lane = fields.get('lane')!
  const rawDeps = fields.get('dependencies')!

  if (!PLAYBOOK_ID_RE.test(id) || id !== expectedId) {
    return { ok: false, error: `Playbook id "${id}" does not match expected "${expectedId}"` }
  }
  if (!SEMVER_RE.test(version) || version !== expectedVersion) {
    return { ok: false, error: `Playbook version "${version}" does not match expected "${expectedVersion}"` }
  }
  if (!ALLOWED_LANE_SET.has(lane)) {
    return { ok: false, error: `Invalid playbook lane "${lane}"` }
  }

  let parsedDeps: unknown
  try {
    parsedDeps = JSON.parse(rawDeps)
  } catch (err) {
    return { ok: false, error: `Playbook dependencies is not valid JSON: ${(err as Error).message}` }
  }
  if (
    !Array.isArray(parsedDeps) ||
    !parsedDeps.every((d): d is PlaybookDependency => typeof d === 'string' && ALLOWED_DEP_SET.has(d))
  ) {
    return { ok: false, error: 'Playbook dependencies must be a JSON array of allowed dependency names' }
  }

  if (!SHA256_RE.test(contentSha256)) {
    return { ok: false, error: 'Playbook content_sha256 must be a 64-char lowercase hex SHA-256' }
  }
  const actualContentSha256 = createHash('sha256').update(normalizedBody, 'utf8').digest('hex')
  if (contentSha256 !== actualContentSha256) {
    return {
      ok: false,
      error: `Playbook content_sha256 mismatch: expected ${contentSha256}, got ${actualContentSha256}`,
    }
  }

  const description = fields.get('description')
  const createdAt = fields.get('created_at')
  const previousVersion = fields.get('previous_version')

  return {
    ok: true,
    fileSha256,
    playbook: {
      id,
      version,
      content_sha256: contentSha256,
      lane: lane as Lane,
      dependencies: parsedDeps,
      ...(description !== undefined ? { description } : {}),
      ...(createdAt !== undefined ? { created_at: createdAt } : {}),
      ...(previousVersion !== undefined ? { previous_version: previousVersion } : {}),
      body: normalizedBody,
    },
  }
}

type PlanFileInspection =
  | { present: false }
  | { present: true; valid: false; issues: PlanVerificationIssue[] }
  | { present: true; valid: true; plan: ProjectPlan }

function planInvalidIssue(message: string, path?: string): PlanVerificationIssue {
  return {
    code: 'plan_invalid',
    target: '.dome/plan.json',
    ...(path !== undefined ? { path } : {}),
    message,
  }
}

function inspectPlanFile(projectDir: string): PlanFileInspection {
  const domeDir = join(projectDir, '.dome')
  const planPath = join(domeDir, 'plan.json')

  try {
    const domeStat = lstatSync(domeDir)
    if (domeStat.isSymbolicLink()) {
      return { present: true, valid: false, issues: [planInvalidIssue('.dome must not be a symlink')] }
    }
    if (!domeStat.isDirectory()) {
      return { present: true, valid: false, issues: [planInvalidIssue('.dome must be a directory')] }
    }
  } catch (err) {
    if (isMissingFsError(err)) return { present: false }
    return {
      present: true,
      valid: false,
      issues: [planInvalidIssue(`Cannot inspect .dome directory: ${(err as Error).message}`)],
    }
  }

  if (!staysUnder(projectDir, domeDir)) {
    return { present: true, valid: false, issues: [planInvalidIssue('.dome escapes project root')] }
  }

  try {
    const planStat = lstatSync(planPath)
    if (planStat.isSymbolicLink()) {
      return { present: true, valid: false, issues: [planInvalidIssue('.dome/plan.json must not be a symlink')] }
    }
    if (!planStat.isFile()) {
      return { present: true, valid: false, issues: [planInvalidIssue('.dome/plan.json must be a regular file')] }
    }
  } catch (err) {
    if (isMissingFsError(err)) return { present: false }
    return {
      present: true,
      valid: false,
      issues: [planInvalidIssue(`Cannot inspect .dome/plan.json: ${(err as Error).message}`)],
    }
  }

  if (!staysUnder(projectDir, planPath)) {
    return { present: true, valid: false, issues: [planInvalidIssue('.dome/plan.json escapes project root')] }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'))
  } catch (err) {
    return {
      present: true,
      valid: false,
      issues: [planInvalidIssue(`Cannot read or parse .dome/plan.json: ${(err as Error).message}`)],
    }
  }

  if (!isPlainObject(parsed)) {
    return { present: true, valid: false, issues: [planInvalidIssue('.dome/plan.json must be a JSON object')] }
  }

  const issues: PlanVerificationIssue[] = []
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_PLAN_TOP_KEYS.has(key)) {
      issues.push(planInvalidIssue(`Unknown key "${key}" in .dome/plan.json`, key))
    }
  }

  if (parsed.version !== 1) {
    issues.push(planInvalidIssue('.dome/plan.json "version" must be 1', 'version'))
  }

  let trust: PlanTrust | undefined
  if ('trust' in parsed) {
    if (parsed.trust !== 'local' && parsed.trust !== 'external') {
      issues.push(planInvalidIssue('.dome/plan.json "trust" must be "local" or "external"', 'trust'))
    } else {
      trust = parsed.trust
    }
  }

  let lane: Lane | undefined
  if ('lane' in parsed) {
    if (typeof parsed.lane !== 'string' || !ALLOWED_LANE_SET.has(parsed.lane)) {
      issues.push(planInvalidIssue('.dome/plan.json "lane" must be one of fast, standard, deep-rnd', 'lane'))
    } else {
      lane = parsed.lane as Lane
    }
  }

  let rexApproved: boolean | undefined
  if ('rexApproved' in parsed) {
    if (typeof parsed.rexApproved !== 'boolean') {
      issues.push(planInvalidIssue('.dome/plan.json "rexApproved" must be a boolean', 'rexApproved'))
    } else {
      rexApproved = parsed.rexApproved
    }
  }

  let pinnedAt: string | undefined
  if ('pinnedAt' in parsed) {
    if (typeof parsed.pinnedAt !== 'string' || parsed.pinnedAt.trim().length === 0) {
      issues.push(planInvalidIssue('.dome/plan.json "pinnedAt" must be a non-empty string', 'pinnedAt'))
    } else {
      pinnedAt = parsed.pinnedAt
    }
  }

  if (lane === 'deep-rnd' && rexApproved !== true) {
    issues.push(planInvalidIssue('.dome/plan.json lane "deep-rnd" requires rexApproved: true', 'rexApproved'))
  }

  const playbooks: PinnedPlaybook[] = []
  if (!Array.isArray(parsed.playbooks)) {
    issues.push(planInvalidIssue('.dome/plan.json "playbooks" must be an array', 'playbooks'))
  } else {
    const seenIds = new Set<string>()
    parsed.playbooks.forEach((item, idx) => {
      const pinPath = `playbooks[${idx}]`
      if (!isPlainObject(item)) {
        issues.push(planInvalidIssue(`${pinPath} must be an object`, pinPath))
        return
      }
      for (const key of Object.keys(item)) {
        if (!ALLOWED_PLAN_PIN_KEYS.has(key)) {
          issues.push(planInvalidIssue(`Unknown key "${key}" in ${pinPath}`, `${pinPath}.${key}`))
        }
      }
      const validId = typeof item.id === 'string' && PLAYBOOK_ID_RE.test(item.id)
      const validVersion = typeof item.version === 'string' && SEMVER_RE.test(item.version)
      const validSha = typeof item.sha256 === 'string' && SHA256_RE.test(item.sha256)
      if (!validId) issues.push(planInvalidIssue(`${pinPath}.id is invalid`, `${pinPath}.id`))
      if (!validVersion) issues.push(planInvalidIssue(`${pinPath}.version must be semver`, `${pinPath}.version`))
      if (!validSha) issues.push(planInvalidIssue(`${pinPath}.sha256 must be 64-char lowercase hex`, `${pinPath}.sha256`))

      if (validId) {
        if (seenIds.has(item.id as string)) {
          issues.push(planInvalidIssue(`Duplicate playbook id "${item.id}" in .dome/plan.json`, `${pinPath}.id`))
        } else {
          seenIds.add(item.id as string)
        }
      }

      if (validId && validVersion && validSha) {
        playbooks.push({
          id: item.id as string,
          version: item.version as string,
          sha256: item.sha256 as string,
        })
      }
    })
  }

  if (issues.length > 0) {
    return { present: true, valid: false, issues }
  }

  return {
    present: true,
    valid: true,
    plan: {
      version: 1,
      playbooks,
      ...(trust !== undefined ? { trust } : {}),
      ...(lane !== undefined ? { lane } : {}),
      ...(rexApproved !== undefined ? { rexApproved } : {}),
      ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    },
  }
}

function checkDirectoryNotSymlink(dirPath: string, label: string): string | null {
  try {
    const st = lstatSync(dirPath)
    if (st.isSymbolicLink()) return `${label} must not be a symlink`
    if (!st.isDirectory()) return `${label} must be a directory`
    return null
  } catch (err) {
    return `${label} is missing or unreadable: ${(err as Error).message}`
  }
}

/**
 * Verifies `.dome/plan.json` (when present) and every pinned `<domeHome>/playbooks/<id>@<version>.md` file.
 * Fails closed on symlinks, schema errors, missing playbooks, digest mismatches, or unapproved deep-rnd usage.
 */
export async function verifyPinnedProjectPlan(
  projectDir: string,
  opts?: { domeHome?: string },
): Promise<PlanVerificationResult> {
  const inspected = inspectPlanFile(projectDir)
  if (!inspected.present) return { ok: true, plan: null, issues: [] }
  if (!inspected.valid) return { ok: false, plan: null, issues: inspected.issues }

  const { plan } = inspected
  if (plan.playbooks.length === 0) {
    return { ok: true, plan, issues: [] }
  }

  const domeHome = resolveDomeHome(opts)
  const playbooksDir = join(domeHome, 'playbooks')
  const dirProblem =
    checkDirectoryNotSymlink(domeHome, 'DOME_HOME') ?? checkDirectoryNotSymlink(playbooksDir, 'playbooks directory')
  if (dirProblem) {
    return {
      ok: false,
      plan: null,
      issues: [{ code: 'playbook_pin_mismatch', target: '.dome/plan.json', path: 'playbooks', message: dirProblem }],
    }
  }

  const issues: PlanVerificationIssue[] = []
  const mismatch = (idx: number, message: string) =>
    issues.push({ code: 'playbook_pin_mismatch', target: '.dome/plan.json', path: `playbooks[${idx}]`, message })

  plan.playbooks.forEach((pin, idx) => {
    const fileName = `${pin.id}@${pin.version}.md`
    const filePath = join(playbooksDir, fileName)
    if (!staysUnder(playbooksDir, filePath)) {
      mismatch(idx, `Pinned playbook "${fileName}" escapes playbooks directory`)
      return
    }

    try {
      const st = lstatSync(filePath)
      if (st.isSymbolicLink()) {
        mismatch(idx, `Pinned playbook "${fileName}" must not be a symlink`)
        return
      }
      if (!st.isFile()) {
        mismatch(idx, `Pinned playbook "${fileName}" is not a regular file`)
        return
      }
    } catch (err) {
      mismatch(idx, `Pinned playbook "${fileName}" could not be accessed: ${(err as Error).message}`)
      return
    }

    let rawBuffer: Buffer
    try {
      rawBuffer = readFileSync(filePath)
    } catch (err) {
      mismatch(idx, `Pinned playbook "${fileName}" could not be read: ${(err as Error).message}`)
      return
    }

    const actualSha256 = createHash('sha256').update(rawBuffer).digest('hex')
    if (actualSha256 !== pin.sha256) {
      mismatch(idx, `Pinned playbook "${fileName}" sha256 mismatch: expected ${pin.sha256}, got ${actualSha256}`)
      return
    }

    const parsed = parseAndValidatePlaybook(rawBuffer, pin.id, pin.version)
    if (!parsed.ok) {
      mismatch(idx, `Pinned playbook "${fileName}" is invalid: ${parsed.error}`)
      return
    }

    if (parsed.playbook.lane === 'deep-rnd' && plan.rexApproved !== true) {
      mismatch(idx, `Pinned playbook "${fileName}" requires rexApproved: true in .dome/plan.json for deep-rnd lane`)
    }
  })

  return issues.length > 0 ? { ok: false, plan: null, issues } : { ok: true, plan, issues: [] }
}

/**
 * Returns true when a Project is untrusted/external or has a malformed/symlinked/unreadable `.dome/plan.json`,
 * enforcing read-only quarantine against global Layer 2/3 lesson writes.
 */
export function isProjectQuarantinedForGlobalLessons(
  projectDir: string,
  opts?: { trustOverride?: PlanTrust },
): boolean {
  if (opts?.trustOverride !== undefined && opts.trustOverride !== 'local') return true
  const inspected = inspectPlanFile(projectDir)
  if (!inspected.present) return false
  if (!inspected.valid) return true
  return inspected.plan.trust === 'external'
}

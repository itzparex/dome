import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ALLOWED_LANES,
  ALLOWED_PLAYBOOK_DEPENDENCIES,
  LANE_BUDGET_CAPS,
  PLAYBOOK_ID_RE,
  SEMVER_RE,
  SHA256_RE,
  classifyChangeScope,
  isProjectQuarantinedForGlobalLessons,
  parseAndValidatePlaybook,
  validateLaneExecutionBudget,
  verifyPinnedProjectPlan,
} from './adaptive-plan'

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

function buildPlaybookMarkdown(opts: {
  id?: string
  version?: string
  lane?: string
  dependencies?: string
  contentSha256?: string
  body?: string
  eol?: '\n' | '\r\n'
  extraFrontmatterLines?: string[]
  description?: string
  createdAt?: string
  previousVersion?: string
} = {}): { raw: string; body: string; contentSha256: string; fileSha256: string } {
  const eol = opts.eol ?? '\n'
  const id = opts.id ?? 'kinetic-typography'
  const version = opts.version ?? '1.0.0'
  const lane = opts.lane ?? 'standard'
  const dependencies = opts.dependencies ?? '["tier1-json"]'
  const body = opts.body ?? '# Kinetic Typography\n\nUse bold timed text.\n'
  const normalizedBody = body.replace(/\r\n/g, '\n')
  const contentSha256 = opts.contentSha256 ?? sha256(Buffer.from(normalizedBody, 'utf8'))

  const lines = [
    '---',
    `id: ${id}`,
    `version: ${version}`,
    `content_sha256: ${contentSha256}`,
    `lane: ${lane}`,
    `dependencies: ${dependencies}`,
  ]
  if (opts.description !== undefined) lines.push(`description: ${opts.description}`)
  if (opts.createdAt !== undefined) lines.push(`created_at: ${opts.createdAt}`)
  if (opts.previousVersion !== undefined) lines.push(`previous_version: ${opts.previousVersion}`)
  if (opts.extraFrontmatterLines) lines.push(...opts.extraFrontmatterLines)
  lines.push('---')

  const raw = `${lines.join(eol)}${eol}${body.replace(/\r?\n/g, eol)}`
  return {
    raw,
    body: normalizedBody,
    contentSha256,
    fileSha256: sha256(Buffer.from(raw, 'utf8')),
  }
}

describe('adaptive-plan — shared constants and regexes', () => {
  it('matches the exact ADR 0010 / Lane 2 regexes and allowed sets', () => {
    expect(PLAYBOOK_ID_RE.test('a')).toBe(true)
    expect(PLAYBOOK_ID_RE.test('screen-share-promo')).toBe(true)
    expect(PLAYBOOK_ID_RE.test('a'.repeat(64))).toBe(true)
    expect(PLAYBOOK_ID_RE.test('a'.repeat(65))).toBe(false)
    expect(PLAYBOOK_ID_RE.test('-bad')).toBe(false)
    expect(PLAYBOOK_ID_RE.test('bad-')).toBe(false)
    expect(PLAYBOOK_ID_RE.test('Bad_Id')).toBe(false)

    expect(SEMVER_RE.test('0.0.1')).toBe(true)
    expect(SEMVER_RE.test('1.2.3')).toBe(true)
    expect(SEMVER_RE.test('01.0.0')).toBe(false)
    expect(SEMVER_RE.test('1.0')).toBe(false)
    expect(SEMVER_RE.test('1.0.0-alpha')).toBe(false)

    expect(SHA256_RE.test('a'.repeat(64))).toBe(true)
    expect(SHA256_RE.test('A'.repeat(64))).toBe(false)
    expect(SHA256_RE.test('a'.repeat(63))).toBe(false)

    expect(ALLOWED_LANES).toEqual(['fast', 'standard', 'deep-rnd'])
    expect(ALLOWED_PLAYBOOK_DEPENDENCIES).toEqual([
      'tier1-json',
      'tier2-canvas',
      'three-vendor',
      'sculta-cli',
      'whisper-cache',
      'ffmpeg-slice',
      'website-capture',
    ])
  })
})

describe('parseAndValidatePlaybook', () => {
  it('validates LF and CRLF playbooks identically on content_sha256 while preserving raw fileSha256', () => {
    const lf = buildPlaybookMarkdown({
      eol: '\n',
      description: 'Clean kinetic text',
      createdAt: '2026-12-13T00:00:00Z',
      previousVersion: '0.9.0',
    })
    const crlf = buildPlaybookMarkdown({
      eol: '\r\n',
      description: 'Clean kinetic text',
      createdAt: '2026-12-13T00:00:00Z',
      previousVersion: '0.9.0',
    })

    const resLf = parseAndValidatePlaybook(Buffer.from(lf.raw, 'utf8'), 'kinetic-typography', '1.0.0')
    const resCrlf = parseAndValidatePlaybook(Buffer.from(crlf.raw, 'utf8'), 'kinetic-typography', '1.0.0')

    expect(resLf.ok).toBe(true)
    expect(resCrlf.ok).toBe(true)
    if (resLf.ok && resCrlf.ok) {
      expect(resLf.playbook.content_sha256).toBe(resCrlf.playbook.content_sha256)
      expect(resLf.fileSha256).toBe(lf.fileSha256)
      expect(resCrlf.fileSha256).toBe(crlf.fileSha256)
      expect(resLf.fileSha256).not.toBe(resCrlf.fileSha256)
      expect(resLf.playbook.dependencies).toEqual(['tier1-json'])
      expect(resLf.playbook.description).toBe('Clean kinetic text')
      expect(resLf.playbook.created_at).toBe('2026-12-13T00:00:00Z')
      expect(resLf.playbook.previous_version).toBe('0.9.0')
    }
  })

  it('rejects unknown frontmatter keys, tampered dependencies/lane, missing delimiters, and body tampering', () => {
    const unknownKey = buildPlaybookMarkdown({ extraFrontmatterLines: ['author: attacker'] })
    expect(parseAndValidatePlaybook(unknownKey.raw, 'kinetic-typography', '1.0.0').ok).toBe(false)

    const badDep = buildPlaybookMarkdown({ dependencies: '["npm:evil-package"]' })
    expect(parseAndValidatePlaybook(badDep.raw, 'kinetic-typography', '1.0.0').ok).toBe(false)

    const nonArrayDep = buildPlaybookMarkdown({ dependencies: '{"tier1-json": true}' })
    expect(parseAndValidatePlaybook(nonArrayDep.raw, 'kinetic-typography', '1.0.0').ok).toBe(false)

    const badLane = buildPlaybookMarkdown({ lane: 'unlimited' })
    expect(parseAndValidatePlaybook(badLane.raw, 'kinetic-typography', '1.0.0').ok).toBe(false)

    const valid = buildPlaybookMarkdown()
    expect(parseAndValidatePlaybook(` ${valid.raw}`, 'kinetic-typography', '1.0.0').ok).toBe(false)
    expect(parseAndValidatePlaybook(valid.raw.replace(/\n---\n/, '\n'), 'kinetic-typography', '1.0.0').ok).toBe(false)
    expect(parseAndValidatePlaybook(valid.raw.replace('bold', 'bald'), 'kinetic-typography', '1.0.0').ok).toBe(false)
    expect(parseAndValidatePlaybook(valid.raw, 'other-id', '1.0.0').ok).toBe(false)
    expect(parseAndValidatePlaybook(valid.raw, 'kinetic-typography', '2.0.0').ok).toBe(false)
  })
})

describe('verifyPinnedProjectPlan', () => {
  const dirs: string[] = []
  let prevDomeHome: string | undefined

  const makeDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(d)
    return d
  }

  beforeEach(() => {
    prevDomeHome = process.env.DOME_HOME
    delete process.env.DOME_HOME
  })

  afterEach(() => {
    if (prevDomeHome === undefined) delete process.env.DOME_HOME
    else process.env.DOME_HOME = prevDomeHome
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  const writePlaybookFile = (domeHome: string, id: string, version: string, raw: string) => {
    const pbDir = join(domeHome, 'playbooks')
    mkdirSync(pbDir, { recursive: true })
    writeFileSync(join(pbDir, `${id}@${version}.md`), raw, 'utf8')
  }

  const writePlan = (projectDir: string, content: unknown) => {
    mkdirSync(join(projectDir, '.dome'), { recursive: true })
    writeFileSync(
      join(projectDir, '.dome', 'plan.json'),
      typeof content === 'string' ? content : JSON.stringify(content, null, 2),
      'utf8',
    )
  }

  it('returns { ok: true, plan: null, issues: [] } when .dome/ or .dome/plan.json is absent', async () => {
    const projectDir = makeDir('dome-plan-absent-')
    await expect(verifyPinnedProjectPlan(projectDir)).resolves.toEqual({ ok: true, plan: null, issues: [] })

    mkdirSync(join(projectDir, '.dome'))
    await expect(verifyPinnedProjectPlan(projectDir)).resolves.toEqual({ ok: true, plan: null, issues: [] })
  })

  it('passes valid pins using opts.domeHome or DOME_HOME env', async () => {
    const projectDir = makeDir('dome-plan-valid-proj-')
    const domeHome = makeDir('dome-plan-valid-home-')
    const pb = buildPlaybookMarkdown({ id: 'screen-share-promo', version: '1.2.0', lane: 'standard' })
    writePlaybookFile(domeHome, 'screen-share-promo', '1.2.0', pb.raw)

    writePlan(projectDir, {
      version: 1,
      trust: 'local',
      lane: 'standard',
      pinnedAt: '2026-12-13T03:00:00Z',
      playbooks: [{ id: 'screen-share-promo', version: '1.2.0', sha256: pb.fileSha256 }],
    })

    const resOpt = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(resOpt.ok).toBe(true)
    expect(resOpt.issues).toEqual([])
    expect(resOpt.plan).toMatchObject({ version: 1, trust: 'local', lane: 'standard' })

    process.env.DOME_HOME = `  ${domeHome}  `
    const resEnv = await verifyPinnedProjectPlan(projectDir)
    expect(resEnv.ok).toBe(true)
    expect(resEnv.issues).toEqual([])
  })

  it('fails closed with playbook_pin_mismatch on missing playbook, 1-byte tamper, or tampered frontmatter', async () => {
    const projectDir = makeDir('dome-plan-tamper-proj-')
    const domeHome = makeDir('dome-plan-tamper-home-')
    const pb = buildPlaybookMarkdown({ id: 'kinetic-typography', version: '1.0.0', lane: 'standard' })

    writePlan(projectDir, {
      version: 1,
      playbooks: [{ id: 'kinetic-typography', version: '1.0.0', sha256: pb.fileSha256 }],
    })

    // Missing playbook
    const missingRes = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(missingRes.ok).toBe(false)
    expect(missingRes.issues).toContainEqual(expect.objectContaining({ code: 'playbook_pin_mismatch' }))

    // 1-byte tampered playbook
    writePlaybookFile(domeHome, 'kinetic-typography', '1.0.0', `${pb.raw} `)
    const oneByteRes = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(oneByteRes.ok).toBe(false)
    expect(oneByteRes.issues).toContainEqual(expect.objectContaining({ code: 'playbook_pin_mismatch' }))

    // Tampered frontmatter dependencies even when pin.sha256 is recomputed to match file
    const badDeps = buildPlaybookMarkdown({
      id: 'kinetic-typography',
      version: '1.0.0',
      dependencies: '["evil-dep"]',
    })
    writePlaybookFile(domeHome, 'kinetic-typography', '1.0.0', badDeps.raw)
    writePlan(projectDir, {
      version: 1,
      playbooks: [{ id: 'kinetic-typography', version: '1.0.0', sha256: badDeps.fileSha256 }],
    })
    const badDepsRes = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(badDepsRes.ok).toBe(false)
    expect(badDepsRes.issues).toContainEqual(expect.objectContaining({ code: 'playbook_pin_mismatch' }))

    // Tampered frontmatter lane
    const badLane = buildPlaybookMarkdown({
      id: 'kinetic-typography',
      version: '1.0.0',
      lane: 'turbo',
    })
    writePlaybookFile(domeHome, 'kinetic-typography', '1.0.0', badLane.raw)
    writePlan(projectDir, {
      version: 1,
      playbooks: [{ id: 'kinetic-typography', version: '1.0.0', sha256: badLane.fileSha256 }],
    })
    const badLaneRes = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(badLaneRes.ok).toBe(false)
    expect(badLaneRes.issues).toContainEqual(expect.objectContaining({ code: 'playbook_pin_mismatch' }))
  })

  it('fails closed with plan_invalid or playbook_pin_mismatch on symlinked .dome/plan.json or symlinked playbook', async () => {
    const outsideDir = makeDir('dome-plan-outside-')
    const pb = buildPlaybookMarkdown({ id: 'hero-3d', version: '1.0.0' })
    writeFileSync(join(outsideDir, 'outside-plan.json'), JSON.stringify({ version: 1, playbooks: [] }), 'utf8')
    writeFileSync(join(outsideDir, 'outside-pb.md'), pb.raw, 'utf8')

    // Symlinked .dome/plan.json
    const projSymPlan = makeDir('dome-plan-sym-plan-')
    mkdirSync(join(projSymPlan, '.dome'))
    symlinkSync(join(outsideDir, 'outside-plan.json'), join(projSymPlan, '.dome', 'plan.json'))
    const symPlanRes = await verifyPinnedProjectPlan(projSymPlan)
    expect(symPlanRes.ok).toBe(false)
    expect(symPlanRes.issues).toContainEqual(expect.objectContaining({ code: 'plan_invalid' }))

    // Symlinked .dome dir
    const projSymDome = makeDir('dome-plan-sym-dome-')
    symlinkSync(outsideDir, join(projSymDome, '.dome'))
    const symDomeRes = await verifyPinnedProjectPlan(projSymDome)
    expect(symDomeRes.ok).toBe(false)
    expect(symDomeRes.issues).toContainEqual(expect.objectContaining({ code: 'plan_invalid' }))

    // Symlinked playbook file
    const projSymPb = makeDir('dome-plan-sym-pb-')
    const homeSymPb = makeDir('dome-home-sym-pb-')
    mkdirSync(join(homeSymPb, 'playbooks'), { recursive: true })
    symlinkSync(join(outsideDir, 'outside-pb.md'), join(homeSymPb, 'playbooks', 'hero-3d@1.0.0.md'))
    writePlan(projSymPb, {
      version: 1,
      playbooks: [{ id: 'hero-3d', version: '1.0.0', sha256: pb.fileSha256 }],
    })
    const symPbRes = await verifyPinnedProjectPlan(projSymPb, { domeHome: homeSymPb })
    expect(symPbRes.ok).toBe(false)
    expect(symPbRes.issues).toContainEqual(expect.objectContaining({ code: 'playbook_pin_mismatch' }))
  })

  it('rejects unknown keys, duplicate playbook IDs, and unapproved deep-rnd plans/playbooks', async () => {
    const projectDir = makeDir('dome-plan-rules-proj-')
    const domeHome = makeDir('dome-plan-rules-home-')
    const deepPb = buildPlaybookMarkdown({ id: 'experimental-3d', version: '0.1.0', lane: 'deep-rnd' })
    writePlaybookFile(domeHome, 'experimental-3d', '0.1.0', deepPb.raw)

    // Unapproved deep-rnd on plan.lane -> plan_invalid
    writePlan(projectDir, { version: 1, lane: 'deep-rnd', playbooks: [] })
    const unapprovedPlan = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(unapprovedPlan.ok).toBe(false)
    expect(unapprovedPlan.issues).toContainEqual(expect.objectContaining({ code: 'plan_invalid' }))

    // Unapproved deep-rnd playbook even when plan.lane is standard -> playbook_pin_mismatch
    writePlan(projectDir, {
      version: 1,
      lane: 'standard',
      rexApproved: false,
      playbooks: [{ id: 'experimental-3d', version: '0.1.0', sha256: deepPb.fileSha256 }],
    })
    const unapprovedPb = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(unapprovedPb.ok).toBe(false)
    expect(unapprovedPb.issues).toContainEqual(expect.objectContaining({ code: 'playbook_pin_mismatch' }))

    // Approved deep-rnd passes
    writePlan(projectDir, {
      version: 1,
      lane: 'deep-rnd',
      rexApproved: true,
      playbooks: [{ id: 'experimental-3d', version: '0.1.0', sha256: deepPb.fileSha256 }],
    })
    const approvedRes = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(approvedRes.ok).toBe(true)

    // Unknown top-level key and duplicate pin id -> plan_invalid
    writePlan(projectDir, {
      version: 1,
      extra: true,
      playbooks: [
        { id: 'experimental-3d', version: '0.1.0', sha256: deepPb.fileSha256 },
        { id: 'experimental-3d', version: '0.1.0', sha256: deepPb.fileSha256 },
      ],
    })
    const invalidRes = await verifyPinnedProjectPlan(projectDir, { domeHome })
    expect(invalidRes.ok).toBe(false)
    expect(invalidRes.issues).toContainEqual(expect.objectContaining({ code: 'plan_invalid' }))
  })
})

describe('validateLaneExecutionBudget', () => {
  it('enforces exact mechanical ceilings across fast, standard, and deep-rnd lanes', () => {
    expect(LANE_BUDGET_CAPS.fast).toEqual({
      maxResearchQueries: 2,
      maxResearchSeconds: 60,
      maxWorkers: 1,
      maxFixMinutes: 3,
      maxBuildMinutes: 8,
      maxSpendUsd: 0.5,
      requiresPreApproval: false,
    })
    expect(LANE_BUDGET_CAPS.standard).toEqual({
      maxResearchQueries: 3,
      maxResearchSeconds: 90,
      maxWorkers: 3,
      maxFixMinutes: 15,
      maxBuildMinutes: 15,
      maxSpendUsd: 1.5,
      requiresPreApproval: false,
    })
    expect(LANE_BUDGET_CAPS['deep-rnd']).toEqual({
      maxResearchQueries: null,
      maxResearchSeconds: null,
      maxWorkers: 5,
      maxFixMinutes: 25,
      maxBuildMinutes: 25,
      maxSpendUsd: 4.0,
      requiresPreApproval: true,
    })

    // Exact ceilings pass
    expect(
      validateLaneExecutionBudget({
        lane: 'fast',
        researchQueries: 2,
        researchSeconds: 60,
        workers: 1,
        fixMinutes: 3,
        buildMinutes: 8,
        spendUsd: 0.5,
      }),
    ).toEqual({ ok: true, violations: [] })

    expect(
      validateLaneExecutionBudget({
        lane: 'standard',
        researchQueries: 3,
        researchSeconds: 90,
        workers: 3,
        fixMinutes: 15,
        buildMinutes: 15,
        spendUsd: 1.5,
      }),
    ).toEqual({ ok: true, violations: [] })

    expect(
      validateLaneExecutionBudget({
        lane: 'deep-rnd',
        researchQueries: 10,
        researchSeconds: 300,
        workers: 5,
        fixMinutes: 25,
        buildMinutes: 25,
        spendUsd: 4.0,
        rexApproved: true,
      }),
    ).toEqual({ ok: true, violations: [] })

    // Exceeding each ceiling fails
    const fastOver = validateLaneExecutionBudget({
      lane: 'fast',
      researchQueries: 3,
      researchSeconds: 61,
      workers: 2,
      fixMinutes: 3.1,
      buildMinutes: 8.1,
      spendUsd: 0.51,
    })
    expect(fastOver.ok).toBe(false)
    expect(fastOver.violations.length).toBeGreaterThanOrEqual(6)

    // deep-rnd without rexApproved fails
    expect(validateLaneExecutionBudget({ lane: 'deep-rnd', workers: 1 }).ok).toBe(false)
  })

  it('enforces the separately-billed API stop rule even within dollar ceilings', () => {
    const unapprovedApi = validateLaneExecutionBudget({
      lane: 'fast',
      spendUsd: 0.01,
      separatelyBilledApiUsed: true,
    })
    expect(unapprovedApi.ok).toBe(false)
    expect(unapprovedApi.violations.some((v) => /separately billed/i.test(v))).toBe(true)

    const approvedApi = validateLaneExecutionBudget({
      lane: 'fast',
      spendUsd: 0.25,
      separatelyBilledApiUsed: true,
      rexApproved: true,
    })
    expect(approvedApi).toEqual({ ok: true, violations: [] })
  })
})

describe('classifyChangeScope', () => {
  it('returns Small at exact zero-tolerance and numeric boundaries', () => {
    expect(classifyChangeScope({})).toEqual({ scope: 'Small', reasons: [] })
    expect(
      classifyChangeScope({
        durationDeltaSec: 0.5,
        copyLengthChangeRatio: 0.05,
        newDependenciesCount: 0,
        tier2AddedCount: 0,
        totalTier2Scenes: 2,
      }),
    ).toEqual({ scope: 'Small', reasons: [] })
    expect(classifyChangeScope({ durationDeltaSec: -0.5 })).toEqual({ scope: 'Small', reasons: [] })
  })

  it('returns Major for every ADR 0010 Section 3 trigger and boundary breach', () => {
    const booleanTriggers = [
      'changesMessage',
      'changesBrand',
      'changesVisualStyle',
      'changesSecurity',
      'changesNetworkAccess',
      'changesStoredData',
      'changesProjectStructure',
      'changesConceptOrPaletteOrFont',
      'changesResolutionOrFpsOrAspect',
      'sceneCountChanged',
      'externalGenerativeApiUsed',
      'exceedsLaneCap',
      'entersDeepRnd',
      'writesLayer1Or2Or3',
      'untrustedProjectWritesPendingLesson',
    ] as const

    for (const key of booleanTriggers) {
      const res = classifyChangeScope({ [key]: true })
      expect(res.scope, key).toBe('Major')
      expect(res.reasons.length, key).toBeGreaterThan(0)
    }

    expect(classifyChangeScope({ durationDeltaSec: 0.51 }).scope).toBe('Major')
    expect(classifyChangeScope({ durationDeltaSec: -0.51 }).scope).toBe('Major')
    expect(classifyChangeScope({ copyLengthChangeRatio: 0.051 }).scope).toBe('Major')
    expect(classifyChangeScope({ newDependenciesCount: 1 }).scope).toBe('Major')
    expect(classifyChangeScope({ tier2AddedCount: 1 }).scope).toBe('Major')
    expect(classifyChangeScope({ totalTier2Scenes: 3 }).scope).toBe('Major')
  })
})

describe('isProjectQuarantinedForGlobalLessons', () => {
  const dirs: string[] = []
  const makeDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(d)
    return d
  }

  afterEach(() => {
    while (dirs.length) {
      const d = dirs.pop()!
      try {
        chmodSync(join(d, '.dome', 'plan.json'), 0o644)
      } catch {}
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('quarantines external trustOverride, external trust in plan.json, and fails closed on symlinked/malformed/unreadable plan.json', () => {
    const localAbsent = makeDir('dome-q-absent-')
    expect(isProjectQuarantinedForGlobalLessons(localAbsent)).toBe(false)
    expect(isProjectQuarantinedForGlobalLessons(localAbsent, { trustOverride: 'external' })).toBe(true)

    const localPlan = makeDir('dome-q-local-')
    mkdirSync(join(localPlan, '.dome'))
    writeFileSync(join(localPlan, '.dome', 'plan.json'), JSON.stringify({ version: 1, trust: 'local', playbooks: [] }))
    expect(isProjectQuarantinedForGlobalLessons(localPlan)).toBe(false)
    expect(isProjectQuarantinedForGlobalLessons(localPlan, { trustOverride: 'external' })).toBe(true)

    const externalPlan = makeDir('dome-q-ext-')
    mkdirSync(join(externalPlan, '.dome'))
    writeFileSync(join(externalPlan, '.dome', 'plan.json'), JSON.stringify({ version: 1, trust: 'external', playbooks: [] }))
    expect(isProjectQuarantinedForGlobalLessons(externalPlan)).toBe(true)

    const malformed = makeDir('dome-q-bad-')
    mkdirSync(join(malformed, '.dome'))
    writeFileSync(join(malformed, '.dome', 'plan.json'), '{bad json')
    expect(isProjectQuarantinedForGlobalLessons(malformed)).toBe(true)

    const outside = makeDir('dome-q-outside-')
    writeFileSync(join(outside, 'plan.json'), JSON.stringify({ version: 1, trust: 'local', playbooks: [] }))
    const symPlan = makeDir('dome-q-sym-')
    mkdirSync(join(symPlan, '.dome'))
    symlinkSync(join(outside, 'plan.json'), join(symPlan, '.dome', 'plan.json'))
    expect(isProjectQuarantinedForGlobalLessons(symPlan)).toBe(true)

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadable = makeDir('dome-q-unreadable-')
      mkdirSync(join(unreadable, '.dome'))
      const p = join(unreadable, '.dome', 'plan.json')
      writeFileSync(p, JSON.stringify({ version: 1, trust: 'local', playbooks: [] }))
      chmodSync(p, 0o000)
      expect(isProjectQuarantinedForGlobalLessons(unreadable)).toBe(true)
    }
  })
})

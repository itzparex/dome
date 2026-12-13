import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AGENTS, allPass, ffmpegNewEnough, ffmpegVersion, findAgent, findAgents, findOnPath, hashFolder, installSkill, mergePath, runChecks, skillState, withInstallDirs, type Checks } from './setup-checks'
import { DEFAULT_WHISPER_MODEL, getWhisperPaths } from './whisper/whisper-setup'

const made: string[] = []
afterEach(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
const folder = () => (made.push(mkdtempSync(join(tmpdir(), 'dome-checks-'))), made.at(-1)!)
const skill = (dir: string) => {
  mkdirSync(join(dir, 'sub'), { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), 'the skill')
  writeFileSync(join(dir, 'sub', 'starter.html'), 'a starter')
  return dir
}

it('reads the version from the first line of ffmpeg -version', () => {
  expect(ffmpegVersion('ffmpeg version 7.1-essentials_build-www.gyan.dev Copyright (c) 2000-2024\nbuilt with gcc')).toBe('7.1-essentials_build-www.gyan.dev')
  expect(ffmpegVersion('not ffmpeg at all')).toBeNull()
})

it('takes ffmpeg 4.4 or newer, and git builds (a commit or a date) as new', () => {
  for (const v of ['4.4', '4.4.2-0ubuntu0.22.04.1', 'n4.4.1', '5', '6.1.1', '7.1-essentials_build-www.gyan.dev', '10.0', 'N-112345-g1a2b3c4d5e', '2024-03-01-git-1a2b3c-full_build-www.gyan.dev'])
    expect(ffmpegNewEnough(v), v).toBe(true)
  for (const v of ['4.3.1', '4.2.7-0ubuntu0.1', 'n3.4', '2.8.17', 'git-unknown', ''])
    expect(ffmpegNewEnough(v), v).toBe(false)
})

it('finds a program on PATH without running it, a .cmd shim included on Windows', () => {
  const empty = folder()
  const bin = folder()
  const name = process.platform === 'win32' ? 'claude.cmd' : 'claude'
  writeFileSync(join(bin, name), '', { mode: 0o755 })
  if (process.platform !== 'win32') writeFileSync(join(empty, 'claude'), '', { mode: 0o644 }) // not runnable: skipped
  mkdirSync(join(bin, 'ffmpeg')) // a folder by that name is not the program
  const env = { PATH: [empty, `"${bin}"`].join(delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  expect(findOnPath('claude', env)).toBe(join(bin, name))
  expect(findOnPath('ffmpeg', env)).toBeNull()
  expect(findOnPath('claude', { PATH: empty })).toBeNull()
  expect(findOnPath('claude', {})).toBeNull()
})

it('finds the first known Agent on PATH, any of them, Claude Code first', () => {
  const bin = folder()
  const shim = (name: string) => writeFileSync(join(bin, process.platform === 'win32' ? `${name}.cmd` : name), '', { mode: 0o755 })
  const env = { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  expect(AGENTS).toEqual(['claude', 'codex', 'opencode', 'agy', 'grok', 'cursor-agent'])
  expect(findAgent(env)).toBeNull()
  shim('cursor-agent')
  expect(findAgent(env)).toBe('cursor-agent')
  shim('codex')
  expect(findAgent(env)).toBe('codex')
  shim('claude')
  expect(findAgent(env)).toBe('claude')
  shim('agy')
  expect(findAgents(env)).toEqual(['claude', 'codex', 'agy', 'cursor-agent'])
})

it('hashes every file in a folder: any change, added or removed file changes it', () => {
  const a = skill(folder())
  const b = skill(folder())
  expect(hashFolder(a)).toBe(hashFolder(b))
  writeFileSync(join(b, 'sub', 'starter.html'), 'a starter!')
  expect(hashFolder(b)).not.toBe(hashFolder(a))
  writeFileSync(join(b, 'sub', 'starter.html'), 'a starter')
  writeFileSync(join(b, 'notes.md'), '')
  expect(hashFolder(b)).not.toBe(hashFolder(a))
  expect(hashFolder(join(a, 'nothing-here'))).toBeNull()
})

it('says the installed skill is missing, outdated or current, and installs it whole', () => {
  const from = skill(folder())
  const to = join(folder(), '.claude', 'skills', 'dome')
  expect(skillState(from, to)).toBe('missing')
  installSkill(from, to)
  expect(skillState(from, to)).toBe('current')
  expect(readFileSync(join(to, 'sub', 'starter.html'), 'utf8')).toBe('a starter')
  writeFileSync(join(to, 'SKILL.md'), 'my own edit')
  writeFileSync(join(to, 'extra.md'), 'left over')
  expect(skillState(from, to)).toBe('outdated')
  installSkill(from, to) // an update replaces the folder: nothing of the old copy stays
  expect(skillState(from, to)).toBe('current')
  for (const junk of ['.DS_Store', 'Thumbs.db', 'desktop.ini']) writeFileSync(join(to, 'sub', junk), 'the OS wrote this')
  expect(skillState(from, to)).toBe('current') // a file browser's own files are not an edit
})

it('a plain file where the skill goes is the user\'s, so it asks (outdated), never missing', () => {
  const to = join(folder(), 'dome')
  writeFileSync(to, 'not a folder')
  expect(skillState(skill(folder()), to)).toBe('outdated')
})

it('a failed install leaves the installed copy as it was', () => {
  const from = skill(folder())
  const to = join(folder(), '.claude', 'skills', 'dome')
  installSkill(from, to)
  writeFileSync(join(to, 'SKILL.md'), 'my own edit')
  expect(() => installSkill(join(from, 'gone'), to)).toThrow(/missing/)
  expect(readFileSync(join(to, 'SKILL.md'), 'utf8')).toBe('my own edit')
  expect(readdirSync(dirname(to))).toEqual(['dome']) // nothing left beside it for Claude Code to load as a skill
})

it('off Windows, adds the folders Homebrew, Claude Code, and user-scoped npm installers use, once each', () => {
  expect(withInstallDirs('/usr/bin:/bin', '/Users/k')).toBe('/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/Users/k/.local/bin:/Users/k/.npm-global/bin')
  expect(withInstallDirs('/usr/local/bin:/usr/bin', '/home/k')).toBe('/usr/local/bin:/usr/bin:/opt/homebrew/bin:/home/k/.local/bin:/home/k/.npm-global/bin')
  expect(withInstallDirs('', '/home/k')).toBe('/opt/homebrew/bin:/usr/local/bin:/home/k/.local/bin:/home/k/.npm-global/bin')
})

it('adds the PATH entries the registry has and the app does not, with %VARS% expanded', () => {
  const user = 'HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\.local\\bin;C:\\Tools\r\n\r\n'
  const machine = 'HKEY_LOCAL_MACHINE\\...\\Environment\r\n    Path    REG_SZ    C:\\WINDOWS\\system32;c:\\tools\r\n'
  expect(mergePath('C:\\Windows\\System32', [machine, user, ''], { USERPROFILE: 'C:\\Users\\k' })).toBe(
    'C:\\Windows\\System32;c:\\tools;C:\\Users\\k\\.local\\bin', // machine first, as Windows builds PATH
  )
  expect(mergePath('', ['ERROR: The system was unable to find the specified registry key or value.'], {})).toBe('')
})

it('reports optional whisper readiness from managed dataDir with zero DOME_WHISPER_* env vars without changing allPass', async () => {
  const prevBin = process.env.DOME_WHISPER_BIN
  const prevModel = process.env.DOME_WHISPER_MODEL
  const prevData = process.env.DOME_DATA_DIR
  delete process.env.DOME_WHISPER_BIN
  delete process.env.DOME_WHISPER_MODEL
  delete process.env.DOME_DATA_DIR

  try {
    const emptyDataDir = folder()
    const fromDir = skill(folder())
    const toDir = join(folder(), '.claude', 'skills', 'dome')

    const missing = await runChecks(fromDir, toDir, { dataDir: emptyDataDir })
    expect(missing.whisper).toMatchObject({
      ready: false,
      model: false,
      modelBytes: DEFAULT_WHISPER_MODEL.bytes,
    })
    expect(typeof missing.whisper?.binary).toBe('boolean')

    // Whisper never gates mandatory Setup readiness
    const mandatoryPass: Checks = {
      ffmpeg: true,
      ffmpegVersion: '7.1',
      ffprobe: true,
      agent: 'claude',
      skill: 'current',
      browser: true,
      brew: true,
      whisper: { ready: false, binary: false, model: false, modelBytes: DEFAULT_WHISPER_MODEL.bytes },
    }
    expect(allPass(mandatoryPass)).toBe(true)

    // Populating managed binary and model inside dataDir reports whisper ready with zero env vars
    const dataDir = folder()
    const paths = getWhisperPaths({ dataDir })
    mkdirSync(paths.binDir, { recursive: true })
    mkdirSync(paths.modelsDir, { recursive: true })
    writeFileSync(paths.managedBinaryPath, process.platform === 'win32' ? 'mz' : '#!/bin/sh\n', { mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(paths.managedBinaryPath, 0o755)
    writeFileSync(paths.managedModelPath, 'ggml-model-bytes')

    const ready = await runChecks(fromDir, toDir, { dataDir })
    expect(ready.whisper).toEqual({
      ready: true,
      binary: true,
      model: true,
      modelBytes: DEFAULT_WHISPER_MODEL.bytes,
    })
  } finally {
    if (prevBin === undefined) delete process.env.DOME_WHISPER_BIN
    else process.env.DOME_WHISPER_BIN = prevBin
    if (prevModel === undefined) delete process.env.DOME_WHISPER_MODEL
    else process.env.DOME_WHISPER_MODEL = prevModel
    if (prevData === undefined) delete process.env.DOME_DATA_DIR
    else process.env.DOME_DATA_DIR = prevData
  }
}, 20_000)

it('detects optional sculta CLI on PATH without changing allPass', async () => {
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const prevPath = process.env[pathKey]
  const empty = folder()
  const bin = folder()
  const fromDir = skill(folder())
  const toDir = join(folder(), '.claude', 'skills', 'dome')

  try {
    process.env[pathKey] = empty
    const withoutSculta = await runChecks(fromDir, toDir, { dataDir: folder() })
    expect(withoutSculta.sculta).toBe(false)

    const binName = process.platform === 'win32' ? 'sculta.cmd' : 'sculta'
    writeFileSync(join(bin, binName), process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(join(bin, binName), 0o755)
    process.env[pathKey] = bin

    const withSculta = await runChecks(fromDir, toDir, { dataDir: folder() })
    expect(withSculta.sculta).toBe(true)

    const mandatoryPass: Checks = {
      ffmpeg: true,
      ffmpegVersion: '7.1',
      ffprobe: true,
      agent: 'claude',
      skill: 'current',
      browser: true,
      brew: true,
      sculta: false,
    }
    expect(allPass(mandatoryPass)).toBe(true)
    expect(allPass({ ...mandatoryPass, sculta: true })).toBe(true)
  } finally {
    if (prevPath === undefined) delete process.env[pathKey]
    else process.env[pathKey] = prevPath
  }
}, 20_000)

it('ADR 0010 Proof #1: keeps hashFolder("skills/dome") and skillState current and bit-identical when playbooks and pending lessons mutate', () => {
  const realSkillDir = resolve('skills/dome')
  const fakeHome = folder()
  const installedSkillDir = join(fakeHome, '.claude', 'skills', 'dome')
  const tempDomeHome = join(fakeHome, '.dome')

  const baselineHash = hashFolder(realSkillDir)
  expect(baselineHash).toMatch(/^[0-9a-f]{64}$/)

  installSkill(realSkillDir, installedSkillDir)
  expect(skillState(realSkillDir, installedSkillDir)).toBe('current')
  expect(hashFolder(installedSkillDir)).toBe(baselineHash)

  // Create Layer 2 playbook and Layer 3 pending lesson inside tempDomeHome
  const playbooksDir = join(tempDomeHome, 'playbooks')
  const pendingDir = join(tempDomeHome, 'lessons', 'pending')
  const promotedDir = join(tempDomeHome, 'lessons', 'promoted')
  mkdirSync(playbooksDir, { recursive: true })
  mkdirSync(pendingDir, { recursive: true })
  mkdirSync(promotedDir, { recursive: true })

  const playbookPath = join(playbooksDir, 'kinetic-typography@1.0.0.md')
  const pendingLessonPath = join(pendingDir, 'lesson-001.json')
  writeFileSync(playbookPath, '---\nid: kinetic-typography\nversion: 1.0.0\n---\n# Initial\n')
  writeFileSync(pendingLessonPath, JSON.stringify({ id: 'lesson-001', failing_case: 'overlap' }))

  expect(hashFolder(realSkillDir)).toBe(baselineHash)
  expect(hashFolder(installedSkillDir)).toBe(baselineHash)
  expect(skillState(realSkillDir, installedSkillDir)).toBe('current')

  // Edit playbook and lesson, add new playbook version, and promote pending lesson
  writeFileSync(playbookPath, '---\nid: kinetic-typography\nversion: 1.0.0\n---\n# Edited\n')
  writeFileSync(join(playbooksDir, 'kinetic-typography@1.1.0.md'), '---\nid: kinetic-typography\nversion: 1.1.0\n---\n# V2\n')
  writeFileSync(pendingLessonPath, JSON.stringify({ id: 'lesson-001', failing_case: 'overlap-v2' }))
  renameSync(pendingLessonPath, join(promotedDir, 'lesson-001.json'))

  expect(hashFolder(realSkillDir)).toBe(baselineHash)
  expect(hashFolder(installedSkillDir)).toBe(baselineHash)
  expect(skillState(realSkillDir, installedSkillDir)).toBe('current')
})

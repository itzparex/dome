import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
// @ts-expect-error the script is plain .mjs with no types
import { checkDisjointLaneManifest, checkFilesAgainstScope, matchScopeGlob, normalizeRepoPath } from '../scripts/check-lane-scope.mjs'

const SCRIPT_PATH = resolve('scripts/check-lane-scope.mjs')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('normalizeRepoPath', () => {
  test('normalizes Windows backslashes and redundant dot/slash segments', () => {
    expect(normalizeRepoPath('src\\main\\foo.ts')).toBe('src/main/foo.ts')
    expect(normalizeRepoPath('./src//renderer/./main.ts')).toBe('src/renderer/main.ts')
    expect(normalizeRepoPath('  scripts\\check-lane-scope.mjs  ')).toBe('scripts/check-lane-scope.mjs')
  })

  test('rejects path traversal, absolute paths, drive letters, and empty/NUL inputs', () => {
    expect(normalizeRepoPath('../secret')).toBeNull()
    expect(normalizeRepoPath('..\\secret')).toBeNull()
    expect(normalizeRepoPath('src/../secret')).toBeNull()
    expect(normalizeRepoPath('src/a/../../secret')).toBeNull()
    expect(normalizeRepoPath('/etc/passwd')).toBeNull()
    expect(normalizeRepoPath('C:\\DOME\\secret.ts')).toBeNull()
    expect(normalizeRepoPath('')).toBeNull()
    expect(normalizeRepoPath('.')).toBeNull()
    expect(normalizeRepoPath('src/bad\0.ts')).toBeNull()
  })
})

describe('matchScopeGlob', () => {
  test('matches exact files, directory prefixes, single-segment *, and nested ** globs', () => {
    expect(matchScopeGlob('src/poteto-guardrails.test.ts', 'src/poteto-guardrails.test.ts')).toBe(true)
    expect(matchScopeGlob('src/poteto-guardrails.test.ts', 'src/other.test.ts')).toBe(false)

    // Directory-prefix globs
    expect(matchScopeGlob('src/shared/pixel-format.ts', 'src/shared/')).toBe(true)
    expect(matchScopeGlob('src/shared/nested/a.ts', 'src/shared/')).toBe(true)
    expect(matchScopeGlob('src/shared-other/a.ts', 'src/shared/')).toBe(false)
    expect(matchScopeGlob('src/shared', 'src/shared/')).toBe(false)

    // Single-segment * does not cross directory boundaries
    expect(matchScopeGlob('src/renderer/main.ts', 'src/renderer/*.ts')).toBe(true)
    expect(matchScopeGlob('src/renderer/agent/connect-prompt.ts', 'src/renderer/*.ts')).toBe(false)

    // Nested ** globs (0 or more directory levels)
    expect(matchScopeGlob('src/foo.ts', 'src/**/foo.ts')).toBe(true)
    expect(matchScopeGlob('src/a/foo.ts', 'src/**/foo.ts')).toBe(true)
    expect(matchScopeGlob('src/a/b/foo.ts', 'src/**/foo.ts')).toBe(true)
    expect(matchScopeGlob('src/main/presets/preset-selector.test.ts', 'src/**/*.test.ts')).toBe(true)
    expect(matchScopeGlob('src\\main\\presets\\preset-selector.ts', 'src/main/**')).toBe(true)
  })

  test('rejects traversal paths and unsafe patterns even against **', () => {
    expect(matchScopeGlob('../secret', '**')).toBe(false)
    expect(matchScopeGlob('src/../secret', 'src/**')).toBe(false)
    expect(matchScopeGlob('/abs/file.ts', '**')).toBe(false)
    expect(matchScopeGlob('src/a.ts', '../**')).toBe(false)
    expect(matchScopeGlob('src/a.ts', '/src/**')).toBe(false)
  })
})

describe('checkFilesAgainstScope', () => {
  test('passes when all normalized files match allowed patterns and fails on out-of-scope or traversal', () => {
    const pass = checkFilesAgainstScope(
      ['src\\poteto-guardrails.test.ts', './scripts/check-lane-scope.mjs'],
      ['src/poteto-guardrails.test.ts', 'scripts/*.mjs'],
    )
    expect(pass.ok).toBe(true)
    expect(pass.violations).toEqual([])
    expect(pass.checked).toEqual(['src/poteto-guardrails.test.ts', 'scripts/check-lane-scope.mjs'])

    const fail = checkFilesAgainstScope(
      ['src/poteto-guardrails.test.ts', 'package.json', '../secret'],
      ['src/*.test.ts'],
    )
    expect(fail.ok).toBe(false)
    expect(fail.violations).toEqual([
      { file: 'package.json', normalized: 'package.json', reason: 'outside allowed scope' },
      { file: '../secret', normalized: null, reason: 'invalid or path-traversal path' },
    ])
  })
})

describe('checkDisjointLaneManifest', () => {
  test('passes when all lanes stay inside allow scopes with zero cross-lane overlap', () => {
    const res = checkDisjointLaneManifest([
      {
        name: 'boundaries',
        allow: ['src/shared/**', 'src/renderer/main.ts'],
        files: ['src\\shared\\pixel-format.ts', 'src/renderer/main.ts'],
      },
      {
        name: 'guardrails',
        allow: ['src/poteto-guardrails.test.ts', 'scripts/check-lane-scope.mjs', 'src/lane-scope.test.ts'],
        files: ['src/poteto-guardrails.test.ts', 'scripts/check-lane-scope.mjs', 'src/lane-scope.test.ts'],
      },
    ])
    expect(res.ok).toBe(true)
    expect(res.overlaps).toEqual([])
    expect(res.errors).toEqual([])
  })

  test('rejects overlapping files across lanes even with Windows vs POSIX path forms', () => {
    const res = checkDisjointLaneManifest([
      {
        name: 'lane-a',
        allow: ['src/shared/**'],
        files: ['src/shared/review-contracts.ts'],
      },
      {
        name: 'lane-b',
        allow: ['src/shared/**'],
        files: ['src\\shared\\review-contracts.ts'],
      },
    ])
    expect(res.ok).toBe(false)
    expect(res.overlaps).toEqual([
      { file: 'src/shared/review-contracts.ts', lanes: ['lane-a', 'lane-b'] },
    ])
  })

  test('rejects out-of-scope edits in any lane', () => {
    const res = checkDisjointLaneManifest([
      {
        name: 'guardrails',
        allow: ['src/lane-scope.test.ts'],
        files: ['package.json'],
      },
    ])
    expect(res.ok).toBe(false)
    expect(res.lanes[0].violations).toHaveLength(1)
    expect(res.lanes[0].violations[0].file).toBe('package.json')
  })
})

describe('check-lane-scope CLI', () => {
  test('supports --allow + --files and --manifest inline/file modes cleanly', () => {
    const passFiles = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--allow', 'src/*.test.ts', '--allow', 'scripts/*.mjs', '--files', 'src\\lane-scope.test.ts', 'scripts/check-lane-scope.mjs'],
      { encoding: 'utf8' },
    )
    expect(passFiles.status).toBe(0)
    expect(passFiles.stdout).toContain('PASS:')

    const failTraversal = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--allow', '**', '--files', '../secret'],
      { encoding: 'utf8' },
    )
    expect(failTraversal.status).toBe(1)
    expect(failTraversal.stderr).toContain('../secret')

    const manifest = JSON.stringify([
      { name: 'a', allow: ['src/shared/**'], files: ['src/shared/pixel-format.ts'] },
      { name: 'b', allow: ['docs/**'], files: ['docs/STATECHART.md'] },
    ])
    const passInline = spawnSync(process.execPath, [SCRIPT_PATH, '--manifest', manifest], { encoding: 'utf8' })
    expect(passInline.status).toBe(0)
    expect(passInline.stdout).toContain('PASS: 2 lanes verified')

    const tmp = mkdtempSync(join(tmpdir(), 'dome-lane-manifest-'))
    tempDirs.push(tmp)
    const manifestPath = join(tmp, 'manifest.json')
    writeFileSync(
      manifestPath,
      JSON.stringify({
        lanes: [
          { name: 'a', allow: ['src/**'], files: ['src/a.ts'] },
          { name: 'b', allow: ['src/**'], files: ['src/a.ts'] },
        ],
      }),
    )
    const failOverlapFile = spawnSync(process.execPath, [SCRIPT_PATH, '--manifest', manifestPath], { encoding: 'utf8' })
    expect(failOverlapFile.status).toBe(1)
    expect(failOverlapFile.stderr).toContain('FAIL [overlap]: src/a.ts')

    // Verify --git-diff <rev> inside an isolated temp git repo
    const gitRepo = mkdtempSync(join(tmpdir(), 'dome-lane-git-'))
    tempDirs.push(gitRepo)
    const git = (args: string[]) =>
      spawnSync('git', ['-c', 'user.name=DOME', '-c', 'user.email=dome@example.com', ...args], {
        cwd: gitRepo,
        encoding: 'utf8',
      })
    expect(git(['init']).status).toBe(0)
    writeFileSync(join(gitRepo, 'allowed.ts'), 'export const x = 1\n')
    expect(git(['add', 'allowed.ts']).status).toBe(0)
    expect(git(['commit', '-m', 'init']).status).toBe(0)
    writeFileSync(join(gitRepo, 'allowed.ts'), 'export const x = 2\n')

    const passGitDiff = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--allow', 'allowed.ts', '--git-diff', 'HEAD'],
      { cwd: gitRepo, encoding: 'utf8' },
    )
    expect(passGitDiff.status).toBe(0)
    expect(passGitDiff.stdout).toContain('PASS: 1 file(s) within scope')

    const failGitDiff = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--allow', 'other.ts', '--git-diff', 'HEAD'],
      { cwd: gitRepo, encoding: 'utf8' },
    )
    expect(failGitDiff.status).toBe(1)
    expect(failGitDiff.stderr).toContain('FAIL [scope]: allowed.ts (outside allowed scope)')
  })
})

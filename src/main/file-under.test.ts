import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { canonicalPath, fileUnder, pathCompareKey, staysUnder } from './file-under'

const root = resolve('/projects/hello')
const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-file-under-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

it('maps a URL path to a file inside the root', () => {
  expect(fileUnder(root, '/scene%201.html')).toBe(join(root, 'scene 1.html'))
  expect(fileUnder(root, '/assets/a.png')).toBe(join(root, 'assets', 'a.png'))
})

it('refuses paths that leave the root, the root itself, and malformed escapes', () => {
  expect(fileUnder(root, '/../secret.txt')).toBeNull()
  expect(fileUnder(root, '/%2e%2e%5csecret.txt')).toBeNull()
  expect(fileUnder(root, '/')).toBeNull()
  expect(fileUnder(root, '/%E0')).toBeNull()
  expect(fileUnder('/', '/')).toBeNull()
  expect(staysUnder('/', '/')).toBe(false)
})

it('refuses backslashes on every platform', () => {
  expect(fileUnder(root, '/a%5cb.html')).toBeNull()
})

it('refuses a link inside the root that points outside it, keeps one that stays inside', () => {
  const real = mkdtempSync(join(tmpdir(), 'dome-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'dome-outside-'))
  tempDirs.push(real, outside)
  writeFileSync(join(outside, 'secret.txt'), 'x')
  mkdirSync(join(real, 'assets'))
  writeFileSync(join(real, 'assets', 'a.png'), 'x')
  symlinkSync(outside, join(real, 'out'), 'junction') // a junction needs no admin rights on Windows
  symlinkSync(join(real, 'assets'), join(real, 'in'), 'junction')
  expect(fileUnder(real, '/out/secret.txt')).toBeNull()
  expect(fileUnder(real, '/in/a.png')).toBe(join(real, 'in', 'a.png'))
  expect(fileUnder(real, '/missing.wav')).toBe(join(real, 'missing.wav'))
})

it('staysUnder canonicalizes aliased/short root paths, rejects root itself and escaping junctions', () => {
  const base = makeTempDir('dome-canon-')
  const realRoot = join(base, 'real-proj')
  const aliasRoot = join(base, 'alias-proj')
  const outside = makeTempDir('dome-canon-out-')
  mkdirSync(join(realRoot, 'sub'), { recursive: true })
  writeFileSync(join(realRoot, 'sub', 'clip.mp4'), 'ok')
  writeFileSync(join(outside, 'secret.mp4'), 'no')
  symlinkSync(realRoot, aliasRoot, 'junction')
  symlinkSync(outside, join(realRoot, 'escape'), 'junction')

  const canonRoot = canonicalPath(aliasRoot)
  expect(canonRoot).toBe(realpathSync.native(realRoot))
  expect(staysUnder(aliasRoot, join(canonRoot, 'sub', 'clip.mp4'))).toBe(true)
  expect(staysUnder(canonRoot, join(aliasRoot, 'sub', 'clip.mp4'))).toBe(true)
  expect(staysUnder(aliasRoot, aliasRoot)).toBe(false)
  expect(staysUnder(canonRoot, canonRoot)).toBe(false)
  expect(staysUnder(aliasRoot, join(aliasRoot, 'escape', 'secret.mp4'))).toBe(false)
  expect(staysUnder(aliasRoot, join(aliasRoot, 'escape', 'missing.mp4'))).toBe(false)
  expect(staysUnder(aliasRoot, join(outside, 'missing.mp4'))).toBe(false)
  expect(staysUnder('/nonexistent-root-12345', '/etc/passwd')).toBe(false)
  expect(staysUnder(canonRoot, join(aliasRoot, 'missing.mp4'))).toBe(true)

  // Dangling symlink inside realRoot pointing outside must fail closed on both staysUnder and fileUnder
  symlinkSync(join(outside, 'never-created.mp4'), join(realRoot, 'dangling-out.mp4'))
  expect(staysUnder(aliasRoot, join(aliasRoot, 'dangling-out.mp4'))).toBe(false)
  expect(staysUnder(realRoot, join(realRoot, 'dangling-out.mp4'))).toBe(false)
  expect(fileUnder(aliasRoot, '/dangling-out.mp4')).toBeNull()
  expect(fileUnder(realRoot, '/dangling-out.mp4')).toBeNull()
})

it('pathCompareKey and containment helpers handle case-insensitive prefixes on win32 and exact case on POSIX', () => {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    expect(pathCompareKey('C:\\Users\\RunnerAdmin\\Proj')).toBe('c:\\users\\runneradmin\\proj')
    expect(pathCompareKey('C:/Users/Proj')).toBe(pathCompareKey('C:\\Users\\Proj'))
    expect(fileUnder(resolve('/Projects/Hello'), '/assets/a.png')).toBe(join(resolve('/Projects/Hello'), 'assets', 'a.png'))
    expect(fileUnder(resolve('/Projects/Hello'), '/')).toBeNull()

    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    expect(pathCompareKey('/Users/Alice/Proj')).toBe('/Users/Alice/Proj')
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc)
  }

  // Also test case-mismatched paths against real root on win32
  const real = makeTempDir('dome-case-')
  mkdirSync(join(real, 'assets'))
  const file = join(real, 'assets', 'a.png')
  writeFileSync(file, 'x')
  if (process.platform === 'win32') {
    const toggledRoot = real.replace(/^[A-Za-z]:/, (m) => (m === m.toUpperCase() ? m.toLowerCase() : m.toUpperCase()))
    expect(staysUnder(toggledRoot, file)).toBe(true)
    expect(fileUnder(toggledRoot, '/assets/a.png')).toBe(join(resolve(toggledRoot), 'assets', 'a.png'))
  }
})

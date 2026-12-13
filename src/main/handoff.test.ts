import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { handoffArgv, handoffTask, isHandoffTarget } from './handoff'
import { AGENTS } from './setup-checks'

const made: string[] = []
afterEach(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
const dir = () => (made.push(mkdtempSync(join(tmpdir(), 'dome-handoff-test-'))), made.at(-1)!)

const fakeSpawn = (outcome: { exit: number; stderr?: string } | 'error') => {
  const calls: unknown[][] = []
  const spawn = (...args: unknown[]) => {
    calls.push(args)
    const child = Object.assign(new EventEmitter(), { unref: () => {}, stderr: new EventEmitter() })
    setTimeout(() => {
      if (outcome === 'error') return child.emit('error', new Error('spawn failed'))
      child.emit('spawn')
      if (outcome.stderr) child.stderr.emit('data', Buffer.from(outcome.stderr))
      child.emit('close', outcome.exit)
    })
    return child
  }
  return { calls, spawn: spawn as never }
}

it('validates allowed handoff targets strictly', () => {
  for (const ok of ['auto', 'clipboard', ...AGENTS]) expect(isHandoffTarget(ok), ok).toBe(true)
  expect(isHandoffTarget('agy')).toBe(true)
  for (const bad of ['', 'gemini', 'gpt', 'rm -rf /', '__proto__', null, undefined, 42]) expect(isHandoffTarget(bad), String(bad)).toBe(false)
})

it('builds safe OS-specific terminal commands for Claude, Antigravity, Codex, OpenCode, Grok, and Cursor Agent', () => {
  const [macFile, macArgs] = handoffArgv('mac', 'agy', "/tmp/my's project", '/tmp/p.txt')
  expect(macFile).toBe('/usr/bin/osascript')
  expect(macArgs.join(' ')).toContain(`cd '/tmp/my'\\\\''s project' && agy -i \\"$(cat '/tmp/p.txt')\\"`)
  expect(macArgs.join(' ')).toContain('$HOME/.npm-global/bin')

  const [winFile, winArgs] = handoffArgv('win', 'agy', 'D:\\My Video', 'C:\\Temp\\p.txt', { SystemRoot: 'C:\\Windows' })
  expect(winFile).toBe('C:\\Windows\\System32\\cmd.exe')
  const [, b64] = /^\/d \/c start "DOME - Antigravity CLI" "C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NoExit -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(winArgs[0])!
  expect(Buffer.from(b64, 'base64').toString('utf16le')).toContain("Set-Location -LiteralPath 'D:\\My Video'")
  expect(Buffer.from(b64, 'base64').toString('utf16le')).toContain("Get-Content -Raw -Encoding UTF8 -LiteralPath 'C:\\Temp\\p.txt'; Write-Host '> DOME handoff -> Antigravity CLI'; agy -i $p")

  const [winClaudeFile, winClaudeArgs] = handoffArgv('win', 'claude', 'D:\\My Video', 'C:\\Temp\\p.txt', { SystemRoot: 'C:\\Windows' })
  expect(winClaudeFile).toBe('C:\\Windows\\System32\\cmd.exe')
  const [, claudeB64] = /^\/d \/c start "DOME - Claude Code" "C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NoExit -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(winClaudeArgs[0])!
  expect(Buffer.from(claudeB64, 'base64').toString('utf16le')).toContain("Get-Content -Raw -Encoding UTF8 -LiteralPath 'C:\\Temp\\p.txt'; Write-Host '> DOME handoff -> Claude Code'; claude $p")

  const [linFile, linArgs] = handoffArgv('linux', 'agy', '/work/proj', '/tmp/p.txt')
  expect(linFile).toBe('x-terminal-emulator')
  expect(linArgs[3]).toContain("agy -i \"$(cat '/tmp/p.txt')\"")

  const [linOpenFile, linOpenArgs] = handoffArgv('linux', 'opencode', '/work/proj', '/tmp/p.txt')
  expect(linOpenFile).toBe('x-terminal-emulator')
  expect(linOpenArgs[3]).toContain("opencode --prompt \"$(cat '/tmp/p.txt')\"")
})

it('hands off to Antigravity CLI by copying to clipboard, writing a temp prompt file outside the Project, and opening a terminal', async () => {
  const project = dir()
  const temp = dir()
  let copied = ''
  const { calls, spawn } = fakeSpawn({ exit: 0 })
  const res = await handoffTask({
    target: 'agy',
    prompt: 'Fix Note 1\nMake title bolder',
    projectDir: project,
    copy: (t) => (copied = t),
    os: 'mac',
    find: (a) => (a === 'agy' ? '/usr/local/bin/agy' : null),
    spawn,
    tempDir: temp,
  })
  expect(res).toEqual({ launched: true, copied: true, agent: 'agy' })
  expect(copied).toBe('Fix Note 1\nMake title bolder')
  expect(calls).toHaveLength(1)
  const cmdStr = String((calls[0][1] as string[]).join(' '))
  const fileMatch = /cat '([^']+dome-handoff-[^']+\.txt)'/.exec(cmdStr)
  expect(fileMatch).not.toBeNull()
  expect(resolve(dirname(fileMatch![1]))).toBe(resolve(temp))
  expect(readFileSync(fileMatch![1], 'utf8')).toBe('Fix Note 1\nMake title bolder')
})

it('resolves auto to the first installed agent, falls back to clipboard when missing, and rejects bad targets', async () => {
  const project = dir()
  const { calls, spawn } = fakeSpawn({ exit: 0 })
  let copied = ''

  const autoRes = await handoffTask({
    target: 'auto',
    prompt: 'Build video',
    projectDir: project,
    copy: (t) => (copied = t),
    os: 'linux',
    listInstalled: () => ['agy'],
    find: (a) => (a === 'agy' ? '/usr/local/bin/agy' : null),
    spawn,
    tempDir: dir(),
  })
  expect(autoRes).toEqual({ launched: true, copied: true, agent: 'agy' })
  expect(calls).toHaveLength(1)

  const missingRes = await handoffTask({
    target: 'claude',
    prompt: 'Build video',
    projectDir: project,
    copy: (t) => (copied = t),
    find: () => null,
    spawn,
  })
  expect(missingRes).toEqual({ launched: false, copied: true, agent: 'claude', reason: 'not-installed' })
  expect(copied).toBe('Build video')

  const clipRes = await handoffTask({
    target: 'clipboard',
    prompt: 'Paste anywhere',
    projectDir: null,
    copy: (t) => (copied = t),
    spawn,
  })
  expect(clipRes).toEqual({ launched: false, copied: true, agent: 'clipboard' })
  expect(copied).toBe('Paste anywhere')

  await expect(handoffTask({ target: 'evil', prompt: 'x', projectDir: project, copy: () => {} })).rejects.toThrow('Unknown AI agent target')
  await expect(handoffTask({ target: 'gemini', prompt: 'x', projectDir: project, copy: () => {} })).rejects.toThrow('Unknown AI agent target')
  await expect(handoffTask({ target: 'agy', prompt: '', projectDir: project, copy: () => {} })).rejects.toThrow('Nothing to hand off')
})

it('rejects handoff without an open Project unless allowNoProject is true, falling back to fallbackDir or homedir()', async () => {
  const temp = dir()
  const fallback = dir()
  const { calls, spawn } = fakeSpawn({ exit: 0 })

  await expect(
    handoffTask({
      target: 'agy',
      prompt: 'Install optional tools',
      projectDir: null,
      copy: () => {},
      os: 'mac',
      find: (a) => (a === 'agy' ? '/usr/local/bin/agy' : null),
      spawn,
      tempDir: temp,
    }),
  ).rejects.toThrow('Open a Project folder before handing off to an AI agent')

  await expect(
    handoffTask({
      target: 'agy',
      prompt: 'Install optional tools',
      projectDir: null,
      allowNoProject: false,
      copy: () => {},
      os: 'mac',
      find: (a) => (a === 'agy' ? '/usr/local/bin/agy' : null),
      spawn,
      tempDir: temp,
    }),
  ).rejects.toThrow('Open a Project folder before handing off to an AI agent')
  expect(calls).toHaveLength(0)

  const withFallback = await handoffTask({
    target: 'agy',
    prompt: 'Install sculta-3d',
    projectDir: null,
    allowNoProject: true,
    fallbackDir: fallback,
    copy: () => {},
    os: 'linux',
    find: (a) => (a === 'agy' ? '/usr/local/bin/agy' : null),
    spawn,
    tempDir: temp,
  })
  expect(withFallback).toEqual({ launched: true, copied: true, agent: 'agy' })
  expect(String((calls[0][1] as string[])[3])).toContain(`cd '${fallback.replaceAll("'", "'\\''")}'`)

  const withHomedir = await handoffTask({
    target: 'agy',
    prompt: 'Install sculta-3d',
    projectDir: join(temp, 'nonexistent-project'),
    allowNoProject: true,
    copy: () => {},
    os: 'linux',
    find: (a) => (a === 'agy' ? '/usr/local/bin/agy' : null),
    spawn,
    tempDir: temp,
  })
  expect(withHomedir).toEqual({ launched: true, copied: true, agent: 'agy' })
  expect(String((calls[1][1] as string[])[3])).toContain(`cd '${homedir().replaceAll("'", "'\\''")}'`)
})

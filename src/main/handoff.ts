import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { AGENT_NAMES, type Os } from '../renderer/setup/setup'
import { AGENTS, findAgents, findOnPath, type Agent } from './setup-checks'
import { HOST } from './terminal'

export type HandoffTarget = 'auto' | 'clipboard' | Agent

export type HandoffResult = {
  launched: boolean
  copied: boolean
  agent: Agent | 'clipboard'
  reason?: 'not-installed'
}

const VALID_AGENTS = new Set<string>(AGENTS)
export const isAgent = (v: unknown): v is Agent => typeof v === 'string' && VALID_AGENTS.has(v)
export const isHandoffTarget = (v: unknown): v is HandoffTarget => v === 'auto' || v === 'clipboard' || isAgent(v)

const sq = (s: string) => `'${s.replaceAll("'", "'\\''")}'` // bash single-quoted literal
const psq = (s: string) => `'${s.replaceAll("'", "''")}'` // PowerShell single-quoted literal

// How each AI CLI opens an interactive session with an initial prompt read safely from a UTF-8 file.
const posixCmd = (agent: Agent, promptFile: string) => {
  const read = `"$(cat ${sq(promptFile)})"`
  switch (agent) {
    case 'claude': return `claude ${read}`
    case 'agy': return `agy -i ${read}`
    case 'codex': return `codex ${read}`
    case 'opencode': return `opencode --prompt ${read}`
    case 'grok': return `grok ${read}`
    case 'cursor-agent': return `cursor-agent ${read}`
  }
}

const psCmd = (agent: Agent) => {
  switch (agent) {
    case 'claude': return 'claude $p'
    case 'agy': return 'agy -i $p'
    case 'codex': return 'codex $p'
    case 'opencode': return 'opencode --prompt $p'
    case 'grok': return 'grok $p'
    case 'cursor-agent': return 'cursor-agent $p'
  }
}

/**
 * The program, args and options that open a visible terminal in `projectDir` running the chosen AI agent with the
 * prompt stored in `promptFile`. Prompt text never touches shell quoting directly: it is always read from `promptFile`.
 */
export function handoffArgv(
  os: Os,
  agent: Agent,
  projectDir: string,
  promptFile: string,
  env: Record<string, string | undefined> = process.env,
): [string, string[], SpawnOptions] {
  const label = AGENT_NAMES[agent]
  if (os === 'win') {
    const script = `Set-Location -LiteralPath ${psq(projectDir)}; $p = Get-Content -Raw -Encoding UTF8 -LiteralPath ${psq(promptFile)}; Write-Host '> DOME handoff -> ${label}'; ${psCmd(agent)}`
    const root = env.SystemRoot ?? 'C:\\Windows'
    const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const line = `/d /c start "DOME - ${label}" "${powershell}" -NoProfile -NoExit -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`
    return [win32.join(root, 'System32', 'cmd.exe'), [line], { stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true }]
  }
  const cmd = `cd ${sq(projectDir)} && ${posixCmd(agent, promptFile)}`
  if (os === 'mac') {
    const typed = `export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"; ${cmd}`.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    const script = [
      'if application "Terminal" is running then',
      `tell application "Terminal" to do script "${typed}"`,
      'else',
      `tell application "Terminal" to do script "${typed}" in window 1`,
      'end if',
      'tell application "Terminal" to activate',
    ]
    return ['/usr/bin/osascript', script.flatMap((l) => ['-e', l]), { stdio: ['ignore', 'ignore', 'pipe'] }]
  }
  return ['x-terminal-emulator', ['-e', 'bash', '-c', `${cmd}; exec bash`], { detached: true, stdio: 'ignore' }]
}

const MAX_PROMPT = 64 * 1024

/**
 * Hands off a task prompt to the selected AI agent (or copies to clipboard for any AI).
 * Always copies to clipboard first as a reliable fallback; writes the prompt to a temp file outside the Project folder
 * (so DOME's Project watcher never counts it as agent activity) and opens a terminal in `projectDir` (or `fallbackDir`/`homedir()` when `allowNoProject` is true).
 */
export function handoffTask(opts: {
  target: unknown
  prompt: unknown
  projectDir: string | null
  allowNoProject?: boolean
  fallbackDir?: string
  copy: (text: string) => void
  os?: Os
  find?: (agent: Agent) => string | null
  listInstalled?: () => Agent[]
  spawn?: typeof nodeSpawn
  tempDir?: string
}): Promise<HandoffResult> {
  const {
    target,
    prompt,
    projectDir,
    allowNoProject = false,
    fallbackDir = homedir(),
    copy,
    os = HOST,
    find = (a) => findOnPath(a),
    listInstalled = () => findAgents(),
    spawn = nodeSpawn,
    tempDir = tmpdir(),
  } = opts
  if (!isHandoffTarget(target)) return Promise.reject(new Error('Unknown AI agent target'))
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT) return Promise.reject(new Error('Nothing to hand off, or prompt is too long'))
  copy(prompt)
  const resolved: Agent | 'clipboard' = target === 'auto' ? (listInstalled()[0] ?? 'clipboard') : target
  if (resolved === 'clipboard') return Promise.resolve({ launched: false, copied: true, agent: 'clipboard' })
  if (!find(resolved)) return Promise.resolve({ launched: false, copied: true, agent: resolved, reason: 'not-installed' })
  const hasProject = !!projectDir && !!statSync(projectDir, { throwIfNoEntry: false })?.isDirectory()
  if (!hasProject && allowNoProject !== true) return Promise.reject(new Error('Open a Project folder before handing off to an AI agent'))
  const workDir = hasProject ? projectDir! : fallbackDir
  if (!workDir) return Promise.reject(new Error('Open a Project folder before handing off to an AI agent'))
  const promptFile = join(tempDir, `dome-handoff-${randomUUID()}.txt`)
  writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 })
  const [file, args, options] = handoffArgv(os, resolved, workDir, promptFile)
  return new Promise<HandoffResult>((done, fail) => {
    const child = spawn(file, args, options)
    let said = ''
    child.stderr?.on('data', (d) => (said += d))
    child.on('error', (e) => fail(new Error(`Could not open a terminal: ${e.message}`)))
    const hint = os === 'mac' ? '. Allow DOME to control Terminal in System Settings > Privacy & Security > Automation' : ''
    if (os === 'linux') child.on('spawn', () => (child.unref(), done({ launched: true, copied: true, agent: resolved })))
    else
      child.on('close', (code) =>
        code === 0
          ? done({ launched: true, copied: true, agent: resolved })
          : fail(new Error(`Could not open a terminal (exit code ${code})${said.trim() ? `: ${said.trim()}` : ''}${hint}`)),
      )
  })
}

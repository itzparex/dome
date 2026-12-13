import { expect, test } from 'vitest'
import { AGENTS, allPass, type Checks } from '../../main/setup-checks'
import { AGENT_INSTALL, AGENT_NAMES, BREW, installCommand, optionalToolsInstallPrompt, osOf, passes, setupPrompt, setupRows } from './setup'

const ALL: Checks = {
  ffmpeg: true,
  ffmpegVersion: '7.1',
  ffprobe: true,
  agent: 'claude',
  skill: 'current',
  browser: true,
  brew: true,
  whisper: { ready: true, binary: true, model: true, modelBytes: 147964211 },
  sculta: true,
}
const row = (c: Partial<Checks>, id: string, os = osOf('Win32')) => setupRows({ ...ALL, ...c }, os).find((r) => r.id === id)!

test('every check passes: every row is ok, none offers a fix', () => {
  const rows = setupRows(ALL, 'win')
  expect(rows.map((r) => r.id)).toEqual(['ffmpeg', 'agent', 'skill', 'browser', 'whisper', 'sculta'])
  for (const r of rows) expect([r.ok, r.command, r.skill, r.whisper, r.sculta], r.id).toEqual([true, undefined, undefined, undefined, undefined])
})

test('a missing tool shows the install command for this OS', () => {
  expect(row({ ffmpeg: false, ffmpegVersion: null }, 'ffmpeg')).toMatchObject({ ok: false, command: 'winget install Gyan.FFmpeg' })
  expect(row({ ffmpeg: false, ffmpegVersion: null }, 'ffmpeg', osOf('MacIntel')).command).toBe('brew install ffmpeg')
  expect(row({ ffmpeg: false, ffmpegVersion: null }, 'ffmpeg', osOf('Linux x86_64')).command).toBe('sudo apt install ffmpeg')
  expect(row({ ffprobe: false }, 'ffmpeg')).toMatchObject({ ok: false, command: 'winget install Gyan.FFmpeg' }) // they ship together
  expect(row({ agent: null }, 'agent')).toMatchObject({ ok: false, command: 'powershell -c "irm https://claude.ai/install.ps1 | iex"' })
  expect(row({ agent: null }, 'agent', osOf('Linux x86_64')).command).toBe('curl -fsSL https://claude.ai/install.sh | bash')
  expect(row({ browser: false }, 'browser', osOf('MacIntel')).command).toBe('brew install --cask google-chrome')
})

test('any listed Agent passes and is named; with none, Claude Code is the suggested install and the rest are named', () => {
  expect(Object.keys(AGENT_NAMES)).toEqual(AGENTS) // one list: main finds them, the row names them
  expect(row({ agent: 'codex' }, 'agent')).toMatchObject({ ok: true, name: 'Agent', detail: 'Codex on PATH' })
  expect(row({ agent: 'cursor-agent' }, 'agent').detail).toBe('Cursor Agent on PATH')
  expect(row({ agent: null }, 'agent')).toMatchObject({
    ok: false,
    name: 'Claude Code',
    detail: 'No Agent on PATH. Also works: Codex, OpenCode, Antigravity CLI, Grok CLI, Cursor Agent',
  })
  for (const agent of AGENTS) expect(allPass({ ...ALL, agent }), agent).toBe(true)
})

test('the ffmpeg row says which: missing, too old (naming its version) or nameless', () => {
  expect(row({ ffmpeg: false, ffmpegVersion: null }, 'ffmpeg').detail).toBe('ffmpeg is not on PATH. Export encodes the MP4 with it')
  expect(row({ ffmpeg: false, ffmpegVersion: '4.2.7' }, 'ffmpeg').detail).toBe('ffmpeg 4.2.7 is too old. Export needs 4.4 or newer')
  expect(row({ ffmpeg: false, ffmpegVersion: 'unknown' }, 'ffmpeg').detail).toBe('ffmpeg runs but names no version. Export needs 4.4 or newer')
  expect(row({ ffprobe: false }, 'ffmpeg').detail).toBe('ffprobe is not on PATH. It comes with ffmpeg')
})

test('the skill row is optional: Install when missing, Update when the copy differs, and it never blocks', () => {
  expect(row({ skill: 'missing' }, 'skill')).toMatchObject({ ok: false, optional: true, skill: 'missing' })
  expect(row({ skill: 'outdated' }, 'skill')).toMatchObject({ ok: false, optional: true, skill: 'outdated' })
  for (const skill of ['missing', 'outdated'] as const) expect(allPass({ ...ALL, skill }), skill).toBe(true)
})

test("main's gate and the rows agree on every single failure", () => {
  const pass = (c: Checks) => passes(setupRows(c, 'win'))
  const fails: Partial<Checks>[] = [{ ffmpeg: false }, { ffprobe: false }, { agent: null }, { browser: false }]
  expect([allPass(ALL), pass(ALL)]).toEqual([true, true])
  for (const f of fails) expect([allPass({ ...ALL, ...f }), pass({ ...ALL, ...f })], JSON.stringify(f)).toEqual([false, false])
  for (const skill of ['missing', 'outdated'] as const) expect([allPass({ ...ALL, skill }), pass({ ...ALL, skill })], skill).toEqual([true, true])
})

test('the setup prompt names each missing tool with its command for this OS, and asks for a Re-check after', () => {
  const missing = { ffmpeg: false, ffmpegVersion: null, browser: false }
  expect(setupPrompt(setupRows({ ...ALL, ...missing }, 'win'), 'win')).toBe(`DOME needs these tools on this Windows computer. Run each install command in a terminal and check it worked:
- ffmpeg 4.4+ (ffmpeg is not on PATH. Export encodes the MP4 with it): winget install Gyan.FFmpeg
- Chrome or Edge (Not found. The Agent checks each Scene with a still from it): winget install Google.Chrome
A tool that is there but too old: upgrade it and make sure the new one comes first on PATH.
A command that stops for my password (sudo) or an agreement (winget): give it to me to run in my own terminal.
When they are all installed, tell me to press Re-check in DOME's Setup window.`)
  const mac = setupPrompt(setupRows({ ...ALL, browser: false }, 'mac'), 'mac')!
  expect(mac).toContain('this macOS computer')
  expect(mac).toContain('- Chrome or Edge (Not found. The Agent checks each Scene with a still from it): brew install --cask google-chrome\n')
  expect(mac).not.toContain('ffmpeg')
  const linux = setupPrompt(setupRows({ ...ALL, ffprobe: false }, 'linux'), 'linux')!
  expect(linux).toContain('this Linux computer')
  expect(linux).toContain('- ffmpeg 4.4+ (ffprobe is not on PATH. It comes with ffmpeg): sudo apt install ffmpeg\n')
  expect(setupPrompt(setupRows({ ...ALL, agent: 'opencode', browser: false }, 'win'), 'win')).toContain('winget install Google.Chrome') // any Agent runs it
})

test('no setup prompt without an Agent to run it, or with no command to run', () => {
  expect(setupPrompt(setupRows({ ...ALL, agent: null, browser: false }, 'win'), 'win')).toBeNull()
  expect(setupPrompt(setupRows({ ...ALL, skill: 'missing' }, 'win'), 'win')).toBeNull() // the skill has its own button
  expect(setupPrompt(setupRows(ALL, 'win'), 'win')).toBeNull()
})

test("Run's command comes from the fixed table by row id, the same one the row shows; anything else is no command", () => {
  for (const os of ['win', 'mac', 'linux'] as const)
    for (const r of setupRows({ ...ALL, ffmpeg: false, ffmpegVersion: null, agent: null, browser: false, brew: false }, os))
      if (r.command) expect(installCommand(r.id, os), `${os} ${r.id}`).toBe(r.command)
  expect(installCommand('brew', 'mac')).toBe(BREW)
  expect(installCommand('agent:agy', 'mac')).toBe(AGENT_INSTALL.agy.mac)
  expect(installCommand('agent:gemini', 'mac')).toBeNull()
  expect(installCommand('agent:codex', 'win')).toBe(AGENT_INSTALL.codex.win)
  expect(BREW).toBe('/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"')
  for (const id of ['brew', 'skill', 'nope', '__proto__', 'toString', 'constructor', '', 'winget install Gyan.FFmpeg', 7, null, undefined, { id: 'ffmpeg' }])
    expect(installCommand(id, 'win'), String(id)).toBeNull()
})

test('a Mac without brew: the Homebrew row comes first, only while a brew row fails; never on Windows or Linux', () => {
  const noFfmpeg = { ffmpeg: false, ffmpegVersion: null, brew: false }
  const mac = setupRows({ ...ALL, ...noFfmpeg }, 'mac')
  expect(mac.map((r) => r.id)).toEqual(['brew', 'ffmpeg', 'agent', 'skill', 'browser', 'whisper', 'sculta'])
  expect(mac[0]).toMatchObject({ name: 'Homebrew', ok: false, command: BREW })
  expect(passes(mac)).toBe(false)
  expect(setupRows({ ...ALL, browser: false, brew: false }, 'mac')[0].id).toBe('brew') // a cask is a brew row too
  expect(setupRows({ ...ALL, agent: null, brew: false }, 'mac').map((r) => r.id)).not.toContain('brew') // curl needs no brew
  expect(setupRows({ ...ALL, brew: false }, 'mac').map((r) => r.id)).not.toContain('brew') // nothing to install
  expect(setupRows({ ...ALL, ...noFfmpeg, brew: true }, 'mac').map((r) => r.id)).not.toContain('brew')
  for (const os of ['win', 'linux'] as const) expect(setupRows({ ...ALL, ...noFfmpeg }, os).map((r) => r.id), os).not.toContain('brew')
  const prompt = setupPrompt(mac, 'mac')!
  expect(prompt).not.toContain(BREW) // its installer waits on RETURN and a password: the user's own terminal
  expect(prompt).toContain("- ffmpeg 4.4+ (ffmpeg is not on PATH. Export encodes the MP4 with it): brew install ffmpeg\nHomebrew is not installed: I install it myself first (Run on its row in DOME's Setup window), then you run the brew commands.\n")
  expect(setupPrompt(setupRows({ ...ALL, ffmpeg: false, ffmpegVersion: null }, 'mac'), 'mac')).not.toContain('Homebrew')
})

test('the optional whisper row reports ready, missing binary, or missing model without ever blocking or forcing Homebrew', () => {
  const missingBoth = { ready: false, binary: false, model: false, modelBytes: 147964211 }
  const missingModel = { ready: false, binary: true, model: false, modelBytes: 147964211 }

  expect(row({}, 'whisper', 'win')).toMatchObject({
    id: 'whisper',
    name: 'Whisper captions',
    ok: true,
    optional: true,
    detail: 'Ready offline for local voiceover captions',
  })
  expect([row({}, 'whisper', 'win').whisper, row({}, 'whisper', 'win').command]).toEqual([undefined, undefined])

  expect(row({ whisper: missingBoth }, 'whisper', 'win')).toMatchObject({
    ok: false,
    optional: true,
    detail: 'Whisper binary and 141 MB English model are not installed yet (one click downloads & verifies SHA-256)',
    whisper: 'install-win',
  })
  expect(row({ whisper: missingBoth }, 'whisper', 'win').command).toBeUndefined()
  expect(row({ whisper: missingBoth, brew: true }, 'whisper', 'mac')).toMatchObject({
    ok: false,
    optional: true,
    detail: 'Install Whisper binary via Homebrew, then download the 141 MB offline model',
    whisper: 'install-mac',
  })
  expect(row({ whisper: missingBoth, brew: true }, 'whisper', 'mac').command).toBeUndefined()
  expect(row({ whisper: missingBoth, brew: false }, 'whisper', 'mac')).toMatchObject({
    ok: false,
    optional: true,
    detail: 'Requires Homebrew first (brew install whisper-cpp), then download the 141 MB offline model',
  })
  expect([row({ whisper: missingBoth, brew: false }, 'whisper', 'mac').whisper, row({ whisper: missingBoth, brew: false }, 'whisper', 'mac').command]).toEqual([undefined, undefined])
  expect(row({ whisper: missingBoth }, 'whisper', 'linux')).toMatchObject({
    ok: false,
    optional: true,
    detail: 'Install whisper-cli on PATH, then download the offline model',
  })
  expect([row({ whisper: missingBoth }, 'whisper', 'linux').whisper, row({ whisper: missingBoth }, 'whisper', 'linux').command]).toEqual([undefined, undefined])
  expect(row({ whisper: missingModel }, 'whisper', 'mac')).toMatchObject({
    ok: false,
    optional: true,
    detail: '141 MB offline model not downloaded yet (SHA-256 verified, works offline afterward)',
    whisper: 'download-model',
  })
  expect(row({ whisper: missingModel }, 'whisper', 'mac').command).toBeUndefined()

  // Optional Whisper never blocks Setup, never adds a Homebrew blocker row, and never triggers setupPrompt
  const macNoBrew = setupRows({ ...ALL, brew: false, whisper: missingBoth }, 'mac')
  expect(macNoBrew.map((r) => r.id)).not.toContain('brew')
  expect(passes(macNoBrew)).toBe(true)
  expect(allPass({ ...ALL, brew: false, whisper: missingBoth })).toBe(true)
  expect(setupPrompt(macNoBrew, 'mac')).toBeNull()

  expect(installCommand('whisper', 'mac')).toBe('brew install whisper-cpp')
  expect(installCommand('whisper', 'win')).toBeNull()
  expect(installCommand('whisper', 'linux')).toBeNull()
})

test('the optional sculta row reports ready or installable without blocking Setup or triggering setupPrompt', () => {
  expect(row({}, 'sculta', 'mac')).toEqual({
    id: 'sculta',
    name: 'Sculta 3D',
    ok: true,
    optional: true,
    detail: 'Ready for optional 3D CAD models, cutouts, and blueprints',
  })

  const missing = row({ sculta: false }, 'sculta', 'mac')
  expect(missing).toEqual({
    id: 'sculta',
    name: 'Sculta 3D',
    ok: false,
    optional: true,
    detail: 'Optional 3D product, hardware, and blueprint engine (npm install -g sculta-3d)',
    sculta: 'install',
  })
  expect(missing.command).toBeUndefined()

  for (const os of ['win', 'mac', 'linux'] as const) {
    expect(installCommand('sculta', os)).toBe('npm install -g sculta-3d')
  }
  expect(passes(setupRows({ ...ALL, sculta: false }, 'mac'))).toBe(true)
  expect(allPass({ ...ALL, sculta: false })).toBe(true)
  expect(setupPrompt(setupRows({ ...ALL, sculta: false }, 'mac'), 'mac')).toBeNull()
})

test('optionalToolsInstallPrompt returns null when ready or null, and builds safe OS-specific prompts for missing optional tools', () => {
  expect(optionalToolsInstallPrompt(null, 'mac')).toBeNull()
  expect(optionalToolsInstallPrompt(ALL, 'mac')).toBeNull()
  expect(optionalToolsInstallPrompt(ALL, 'win')).toBeNull()
  expect(optionalToolsInstallPrompt(ALL, 'linux')).toBeNull()

  const missingBoth = { ready: false, binary: false, model: false, modelBytes: 147964211 }
  const missingModel = { ready: false, binary: true, model: false, modelBytes: 147964211 }

  const macBoth = optionalToolsInstallPrompt({ ...ALL, brew: true, whisper: missingBoth, sculta: false }, 'mac')!
  expect(macBoth).toContain('brew install whisper-cpp')
  expect(macBoth).toContain('Download model (141 MB)')
  expect(macBoth).toContain('Settings > Setup')
  expect(macBoth).toContain('node -v')
  expect(macBoth).toContain('npm -v')
  expect(macBoth).toContain('brew install node')
  expect(macBoth).toContain('npm install -g sculta-3d')
  expect(macBoth).toContain('sculta --version')
  expect(macBoth).toContain(
    'A command that stops for my password (sudo) or an agreement (winget): stop and give it to me to run in my own terminal. Never download unverified binaries. When finished, tell me to reopen Settings > Setup in DOME to re-check.',
  )

  const macNoBrew = optionalToolsInstallPrompt({ ...ALL, brew: false, whisper: missingBoth, sculta: true }, 'mac')!
  expect(macNoBrew).toContain('Homebrew')
  expect(macNoBrew).toContain('Xcode')
  expect(macNoBrew).toContain('brew install whisper-cpp')
  expect(macNoBrew).not.toContain('sculta-3d')

  const winBoth = optionalToolsInstallPrompt({ ...ALL, whisper: missingBoth, sculta: false }, 'win')!
  expect(winBoth).toContain('Install Whisper')
  expect(winBoth).toContain('SHA-256')
  expect(winBoth).toContain('winget install OpenJS.NodeJS.LTS')
  expect(winBoth).toContain('npm install -g sculta-3d')

  const linuxScultaOnly = optionalToolsInstallPrompt({ ...ALL, sculta: false }, 'linux')!
  expect(linuxScultaOnly).toContain('npm install -g sculta-3d')
  expect(linuxScultaOnly).not.toContain('whisper-cli')

  const linuxWhisperBinMissing = optionalToolsInstallPrompt({ ...ALL, whisper: missingBoth, sculta: true }, 'linux')!
  expect(linuxWhisperBinMissing).toContain('whisper-cli')
  expect(linuxWhisperBinMissing).toContain('Download model (141 MB)')
  expect(linuxWhisperBinMissing).not.toContain('sculta-3d')

  const modelOnly = optionalToolsInstallPrompt({ ...ALL, whisper: missingModel, sculta: true }, 'mac')!
  expect(modelOnly).toContain('whisper-cli is already installed')
  expect(modelOnly).toContain('Download model (141 MB)')
  expect(modelOnly).not.toContain('brew install whisper-cpp')
  expect(modelOnly).not.toContain('sculta-3d')
})

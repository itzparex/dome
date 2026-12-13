import type { Agent, Checks, Media } from '../../main/setup-checks'

export type Os = 'win' | 'mac' | 'linux'
/** From navigator.platform: "Win32", "MacIntel", "Linux x86_64". */
export const osOf = (platform: string): Os => (platform.startsWith('Win') ? 'win' : platform.startsWith('Mac') ? 'mac' : 'linux')

/** One line of the Setup window: a failing row carries its fix, a command to copy or the skill's state for its button. An optional row never blocks. */
export type Row = {
  id: string
  name: string
  ok: boolean
  optional?: true
  detail: string
  command?: string
  skill?: 'missing' | 'outdated'
  whisper?: 'install-win' | 'install-mac' | 'download-model'
  sculta?: 'install'
}

const FFMPEG = { win: 'winget install Gyan.FFmpeg', mac: 'brew install ffmpeg', linux: 'sudo apt install ffmpeg' }
const BROWSER = { win: 'winget install Google.Chrome', mac: 'brew install --cask google-chrome', linux: 'sudo snap install chromium' }
// The native installer: needs no Node, updates itself. Wrapped in powershell so cmd runs it too.
const CLAUDE = { win: 'powershell -c "irm https://claude.ai/install.ps1 | iex"', mac: 'curl -fsSL https://claude.ai/install.sh | bash', linux: 'curl -fsSL https://claude.ai/install.sh | bash' }
const AGY = { win: 'powershell -c "irm https://antigravity.google/cli/install.ps1 | iex"', mac: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', linux: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' }
const CODEX = { win: 'npm install -g @openai/codex', mac: 'npm install -g @openai/codex', linux: 'npm install -g @openai/codex' }
const OPENCODE = { win: 'npm install -g opencode-ai', mac: 'npm install -g opencode-ai', linux: 'npm install -g opencode-ai' }
const GROK = { win: 'npm install -g @vibe-kit/grok-cli', mac: 'npm install -g @vibe-kit/grok-cli', linux: 'npm install -g @vibe-kit/grok-cli' }
const CURSOR = { win: 'powershell -c "irm \'https://cursor.com/install?win32=true\' | iex"', mac: 'curl https://cursor.com/install -fsS | bash', linux: 'curl https://cursor.com/install -fsS | bash' }
const SCULTA = { win: 'npm install -g sculta-3d', mac: 'npm install -g sculta-3d', linux: 'npm install -g sculta-3d' }

/** Install command for each supported AI agent CLI, by OS. */
export const AGENT_INSTALL: Record<Agent, Record<Os, string>> = {
  claude: CLAUDE,
  codex: CODEX,
  opencode: OPENCODE,
  agy: AGY,
  grok: GROK,
  'cursor-agent': CURSOR,
}
// Homebrew's own one-line installer (brew.sh): the Mac's brew rows need it first.
export const BREW = '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'

/** Every row's install command by OS: the one table the rows show and main's Run runs. */
const COMMANDS: Record<string, Partial<Record<Os, string>>> = {
  ffmpeg: FFMPEG,
  agent: CLAUDE,
  'agent:claude': CLAUDE,
  'agent:agy': AGY,
  'agent:codex': CODEX,
  'agent:opencode': OPENCODE,
  'agent:grok': GROK,
  'agent:cursor-agent': CURSOR,
  browser: BROWSER,
  brew: { mac: BREW },
  whisper: { mac: 'brew install whisper-cpp' },
  sculta: SCULTA,
}

/** The command for a row id from the page, or null: Run never takes the command itself, only the id. */
export const installCommand = (id: unknown, os: Os) => (typeof id === 'string' && Object.hasOwn(COMMANDS, id) && COMMANDS[id][os]) || null

// A row fixed by running a command: the command shows only while it fails.
const tool = (id: string, name: string, ok: boolean, detail: string, command: string): Row => ({ id, name, ok, detail, command: ok ? undefined : command })

/** The ffmpeg row's text, also what Export says when it cannot start. */
export function ffmpegDetail(c: Media) {
  if (c.ffmpeg) return c.ffprobe ? `ffmpeg ${c.ffmpegVersion} and ffprobe on PATH` : 'ffprobe is not on PATH. It comes with ffmpeg'
  if (c.ffmpegVersion === 'unknown') return 'ffmpeg runs but names no version. Export needs 4.4 or newer'
  return c.ffmpegVersion ? `ffmpeg ${c.ffmpegVersion} is too old. Export needs 4.4 or newer` : 'ffmpeg is not on PATH. Export encodes the MP4 with it'
}

/** How the Setup window names each of main's AGENTS (setup.test.ts holds the two lists equal). */
export const AGENT_NAMES: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', agy: 'Antigravity CLI', grok: 'Grok CLI', 'cursor-agent': 'Cursor Agent' }
const OTHERS = (Object.keys(AGENT_NAMES) as Agent[]).filter((a) => a !== 'claude').map((a) => AGENT_NAMES[a]).join(', ')

/** Every row ok or optional: the Setup window lets the user in (main's allPass, held equal in setup.test.ts). */
export const passes = (rows: Row[]) => rows.every((r) => r.ok || r.optional)

function whisperRow(c: Checks, os: Os): Row {
  const w = c.whisper ?? { ready: false, binary: false, model: false, modelBytes: 147964211 }
  if (w.ready) {
    return {
      id: 'whisper',
      name: 'Whisper captions',
      ok: true,
      optional: true,
      detail: 'Ready offline for local voiceover captions',
    }
  }
  if (!w.binary) {
    if (os === 'win') {
      return {
        id: 'whisper',
        name: 'Whisper captions',
        ok: false,
        optional: true,
        detail: 'Whisper binary and 141 MB English model are not installed yet (one click downloads & verifies SHA-256)',
        whisper: 'install-win',
      }
    }
    if (os === 'mac') {
      return {
        id: 'whisper',
        name: 'Whisper captions',
        ok: false,
        optional: true,
        detail: c.brew
          ? 'Install Whisper binary via Homebrew, then download the 141 MB offline model'
          : 'Requires Homebrew first (brew install whisper-cpp), then download the 141 MB offline model',
        whisper: c.brew ? 'install-mac' : undefined,
      }
    }
    return {
      id: 'whisper',
      name: 'Whisper captions',
      ok: false,
      optional: true,
      detail: 'Install whisper-cli on PATH, then download the offline model',
    }
  }
  return {
    id: 'whisper',
    name: 'Whisper captions',
    ok: false,
    optional: true,
    detail: '141 MB offline model not downloaded yet (SHA-256 verified, works offline afterward)',
    whisper: 'download-model',
  }
}

function scultaRow(c: Checks): Row {
  if (c.sculta) {
    return {
      id: 'sculta',
      name: 'Sculta 3D',
      ok: true,
      optional: true,
      detail: 'Ready for optional 3D CAD models, cutouts, and blueprints',
    }
  }
  return {
    id: 'sculta',
    name: 'Sculta 3D',
    ok: false,
    optional: true,
    detail: 'Optional 3D product, hardware, and blueprint engine (npm install -g sculta-3d)',
    sculta: 'install',
  }
}

export function setupRows(c: Checks, os: Os): Row[] {
  const found = c.agents ?? (c.agent ? [c.agent] : [])
  const agentDetail = found.length
    ? `${found.map((a) => AGENT_NAMES[a]).join(', ')} on PATH`
    : `No Agent on PATH. Also works: ${OTHERS}`
  const rows: Row[] = [
    tool('ffmpeg', 'ffmpeg 4.4+', c.ffmpeg && c.ffprobe, ffmpegDetail(c), FFMPEG[os]),
    // With none found, Claude Code is the default suggested install, and Setup also lets users pick Antigravity CLI, Codex, etc.
    tool('agent', found.length ? 'Agent' : AGENT_NAMES.claude, found.length > 0, agentDetail, CLAUDE[os]),
    {
      id: 'skill',
      name: 'DOME skill',
      ok: c.skill === 'current',
      optional: true,
      detail: { current: 'In ~/.claude/skills, the same as this DOME', missing: 'Lets Claude Code load the DOME instructions as a skill', outdated: 'Your copy in ~/.claude/skills differs from this DOME' }[c.skill],
      skill: c.skill === 'current' ? undefined : c.skill,
    },
    tool('browser', 'Chrome or Edge', c.browser, c.browser ? 'Installed' : 'Not found. The Agent checks each Scene with a still from it', BROWSER[os]),
    whisperRow(c, os),
    scultaRow(c),
  ]
  // A Mac with a non-optional brew command to run but no brew: Homebrew first. Optional Whisper never blocks Setup on Homebrew.
  if (os === 'mac' && !c.brew && rows.some((r) => !r.optional && r.command?.startsWith('brew ')))
    rows.unshift(tool('brew', 'Homebrew', false, 'Not found. The brew commands below need it first', BREW))
  return rows
}

const OS_NAME = { win: 'Windows', mac: 'macOS', linux: 'Linux' }

/**
 * The Setup prompt (GLOSSARY, #113): the failing rows' own commands, for the Agent to run. Null while
 * no Agent is found (nothing to run it) or no failing row has a command (the skill keeps its own button).
 */
export function setupPrompt(rows: Row[], os: Os): string | null {
  const fix = rows.filter((r) => r.command && r.id !== 'brew')
  if (!fix.length || fix.some((r) => r.id === 'agent')) return null
  const brew = rows.some((r) => r.id === 'brew') ? "Homebrew is not installed: I install it myself first (Run on its row in DOME's Setup window), then you run the brew commands.\n" : ''
  return `DOME needs these tools on this ${OS_NAME[os]} computer. Run each install command in a terminal and check it worked:
${fix.map((r) => `- ${r.name} (${r.detail}): ${r.command}`).join('\n')}
${brew}A tool that is there but too old: upgrade it and make sure the new one comes first on PATH.
A command that stops for my password (sudo) or an agreement (winget): give it to me to run in my own terminal.
When they are all installed, tell me to press Re-check in DOME's Setup window.`
}

/**
 * Builds a plain, safe prompt for the user's AI agent to help install only missing optional tools
 * (Whisper captions and/or Sculta 3D), or null when both optional upgrades are already ready.
 */
export function optionalToolsInstallPrompt(c: Checks | null, os: Os): string | null {
  if (!c) return null
  const whisperReady = Boolean(c.whisper?.ready)
  const scultaReady = Boolean(c.sculta)
  if (whisperReady && scultaReady) return null

  const steps: string[] = []
  if (!whisperReady) {
    if (!c.whisper?.binary) {
      if (os === 'mac') {
        const prefix = c.brew
          ? 'Run brew install whisper-cpp and verify whisper-cli --help works.'
          : 'Homebrew is not installed yet: tell me to install Homebrew first from Setup or ask me before modifying Xcode Command Line Tools, then run brew install whisper-cpp.'
        steps.push(
          `- Whisper captions: ${prefix} Then tell me to click Download model (141 MB) in DOME's Settings > Setup for SHA-256 verified offline model setup.`,
        )
      } else if (os === 'win') {
        steps.push(
          '- Whisper captions: Do NOT download unverified binaries manually. Tell me DOME downloads & SHA-256 verifies Whisper directly when I click Install Whisper in Settings > Setup.',
        )
      } else {
        steps.push(
          '- Whisper captions: Install whisper-cli (whisper.cpp) on PATH and verify whisper-cli --help works. Then tell me to click Download model (141 MB) in DOME\'s Settings > Setup for SHA-256 verified offline model setup.',
        )
      }
    } else {
      steps.push(
        '- Whisper captions: whisper-cli is already installed. Tell me to click Download model (141 MB) in DOME\'s Settings > Setup (SHA-256 verified offline download).',
      )
    }
  }

  if (!scultaReady) {
    const nodeHint =
      os === 'mac'
        ? 'brew install node'
        : os === 'win'
          ? 'winget install OpenJS.NodeJS.LTS'
          : 'your distribution package manager or Node.js LTS installer'
    steps.push(
      `- Sculta 3D: First check node -v and npm -v (if missing, help install Node.js LTS, e.g. ${nodeHint}, stopping for confirmation if needed). Then run npm install -g sculta-3d and verify sculta --version.`,
    )
  }

  return `Help me install these optional upgrades for DOME on this ${OS_NAME[os]} computer:
${steps.join('\n')}
A command that stops for my password (sudo) or an agreement (winget): stop and give it to me to run in my own terminal. Never download unverified binaries. When finished, tell me to reopen Settings > Setup in DOME to re-check.`
}

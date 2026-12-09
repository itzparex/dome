import { readFileSync } from 'node:fs'
import { describe, expect, test, vi } from 'vitest'
import type { Checks } from '../../main/setup-checks'
import type { WhisperProgressState } from '../../main/whisper/whisper-ipc'

vi.mock('../bridge', () => ({
  dome: {
    updates: { onStatus: vi.fn(), version: vi.fn(async () => '0.0.5') },
    whisper: { status: vi.fn(), install: vi.fn(), cancel: vi.fn(), onProgress: vi.fn() },
    tools: vi.fn(),
    runInstall: vi.fn(),
  },
}))

import { whisperView } from './settings-ui'

const makeTools = (whisper: Checks['whisper'], brew = true): Checks => ({
  ffmpeg: true,
  ffmpegVersion: '7.1',
  ffprobe: true,
  agent: 'codex',
  agents: ['codex'],
  skill: 'current',
  browser: true,
  brew,
  whisper,
})

test('Settings starts disabled: a click before wireSettings listens would open nothing (#150)', () => {
  const button = readFileSync('src/renderer/index.html', 'utf8').match(/<button id="settings"[^>]*>/)?.[0]
  expect(button).toMatch(/\sdisabled[\s>]/)
})

test('Settings > Setup includes Local captions (Whisper) card below #encoder', () => {
  const html = readFileSync('src/renderer/index.html', 'utf8')
  const setupMatch = /<section data-section="setup" hidden>([\s\S]*?)<\/section>/.exec(html)
  expect(setupMatch).not.toBeNull()
  const setupHtml = setupMatch![1]
  expect(setupHtml).toContain('id="encoder"')
  expect(setupHtml).toContain('Local captions (Whisper)')
  expect(setupHtml).toMatch(/id="whisper-text"[^>]*role="status"/)
  expect(setupHtml).toMatch(/id="whisper-action"[^>]*hidden/)
  expect(setupHtml.indexOf('id="encoder"')).toBeLessThan(setupHtml.indexOf('id="whisper-text"'))
})

describe('whisperView', () => {
  const missingBoth = { ready: false, binary: false, model: false, modelBytes: 147964211 }
  const missingModel = { ready: false, binary: true, model: false, modelBytes: 147964211 }
  const ready = { ready: true, binary: true, model: true, modelBytes: 147964211 }

  test('renders downloading and verifying progress with Cancel button', () => {
    const dl: WhisperProgressState = {
      state: 'downloading',
      target: 'model',
      percent: 42.4,
      downloadedBytes: 62_000_000,
      totalBytes: 147_964_211,
    }
    expect(whisperView(makeTools(missingModel), dl, 'mac')).toEqual({
      text: 'Downloading 141 MB model... 42%',
      button: 'Cancel',
      action: 'cancel',
    })

    expect(
      whisperView(makeTools(missingBoth), { state: 'verifying', target: 'binary' }, 'win'),
    ).toEqual({
      text: 'Verifying SHA-256...',
      button: 'Cancel',
      action: 'cancel',
    })
  })

  test('renders ready offline state and hides action button', () => {
    expect(whisperView(makeTools(ready), { state: 'done' }, 'mac')).toEqual({
      text: 'Ready offline (whisper-cli + SHA-256 verified model)',
      button: null,
      action: null,
    })
  })

  test('renders OS-appropriate setup guidance and buttons when not ready', () => {
    expect(whisperView(makeTools(missingBoth, true), { state: 'idle' }, 'mac')).toEqual({
      text: 'Install Whisper via Homebrew (brew install whisper-cpp), then download the 141 MB model.',
      button: 'Install Whisper',
      action: 'run-mac',
    })
    expect(whisperView(makeTools(missingBoth, false), { state: 'idle' }, 'mac')).toEqual({
      text: 'Install Homebrew first (brew install whisper-cpp), then download the 141 MB model.',
      button: null,
      action: null,
    })
    expect(whisperView(makeTools(missingBoth), { state: 'idle' }, 'win')).toEqual({
      text: 'Whisper binary and 141 MB English model download once (SHA-256 verified) and work offline afterward.',
      button: 'Install Whisper',
      action: 'install',
    })
    expect(whisperView(makeTools(missingModel), { state: 'idle' }, 'mac')).toEqual({
      text: '141 MB English model downloads once (SHA-256 verified) and works offline afterward.',
      button: 'Download model (141 MB)',
      action: 'install',
    })
  })

  test('renders error and cancelled messages while restoring the retry action button', () => {
    expect(whisperView(makeTools(missingModel), { state: 'cancelled' }, 'mac')).toEqual({
      text: 'Download cancelled',
      button: 'Download model (141 MB)',
      action: 'install',
    })
    expect(
      whisperView(
        makeTools(missingBoth),
        { state: 'error', message: 'SHA-256 mismatch for ggml-base.en.bin' },
        'win',
      ),
    ).toEqual({
      text: 'SHA-256 mismatch for ggml-base.en.bin',
      button: 'Install Whisper',
      action: 'install',
    })
  })
})

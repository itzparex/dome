import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ingestProject } from './ingest'
import { whisperCacheKey } from './whisper/whisper'
import { getWhisperPaths } from './whisper/whisper-setup'

// Slice 1 (runtime enforcement, producer side): ingestProject is the step that runs first at open —
// it reads/parses project.json and delegates to the landed doctor (#63). Real media via ffmpeg so the
// proof runs on real containers, the same pattern doctor.test.ts uses.
const make = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], { stdio: 'pipe' })

const savedBin = process.env.DOME_WHISPER_BIN
const savedModel = process.env.DOME_WHISPER_MODEL
const savedDataDir = process.env.DOME_DATA_DIR
const tempDirs: string[] = []

function makeTempDir(prefix = 'dome-ingest-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeWhisperShim(dir: string, name: string, scriptBody: string): string {
  if (process.platform === 'win32') {
    const jsPath = join(dir, `${name}.mjs`)
    const cmdPath = join(dir, `${name}.cmd`)
    writeFileSync(jsPath, scriptBody, 'utf8')
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8')
    return cmdPath
  }
  const binPath = join(dir, name)
  writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}`, { encoding: 'utf8', mode: 0o755 })
  chmodSync(binPath, 0o755)
  return binPath
}

beforeEach(() => {
  delete process.env.DOME_WHISPER_BIN
  delete process.env.DOME_WHISPER_MODEL
  process.env.DOME_DATA_DIR = makeTempDir('dome-ingest-data-')
})

afterEach(() => {
  if (savedBin === undefined) delete process.env.DOME_WHISPER_BIN
  else process.env.DOME_WHISPER_BIN = savedBin
  if (savedModel === undefined) delete process.env.DOME_WHISPER_MODEL
  else process.env.DOME_WHISPER_MODEL = savedModel
  if (savedDataDir === undefined) delete process.env.DOME_DATA_DIR
  else process.env.DOME_DATA_DIR = savedDataDir
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('ingestProject — the producer step that runs first when a Project opens', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dome-ingest-'))
    make(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], join(root, 'clip.mp4'))
    make(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], join(root, 'vo.mp3'))
    writeFileSync(join(root, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas><script>window.TOTAL=3;window.renderAt=()=>{};window.ready=Promise.resolve();</script>')
    writeFileSync(
      join(root, 'project.json'),
      JSON.stringify({ name: 'Ingest Test', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'], audio: [{ file: 'vo.mp3', start: 0, volume: 1 }] }),
    )
  }, 120_000)

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('yields a complete manifest and writes assets.json at the Project root', async () => {
    const m = await ingestProject(root)
    expect(m.version).toBe(1)
    expect(m.project).toMatchObject({ name: 'Ingest Test', size: { w: 1080, h: 1920 }, fps: 30 })
    // Every media file inventoried, sorted; the VO wired through project.json's audio list.
    expect(m.media.map((e) => e.file)).toEqual(['clip.mp4', 'vo.mp3'])
    const vo = m.media.find((e) => e.file === 'vo.mp3')
    expect(vo).toMatchObject({ kind: 'audio', role: 'voiceover', referencedBy: ['project.json:audio[0]'] })
    // The manifest lands on disk, atomically, identical to what was returned.
    expect(JSON.parse(readFileSync(join(root, 'assets.json'), 'utf8'))).toEqual(m)
  }, 60_000)

  it('a producer throw surfaces as the producer’s named error, never a generic failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-ingest-bad-'))
    try {
      writeFileSync(join(dir, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas>')
      writeFileSync(join(dir, 'project.json'), JSON.stringify({ size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'], audio: [] }))
      writeFileSync(join(dir, 'corrupt.mp4'), Buffer.from('not a media file, just bytes'))
      // The doctor names the file it could not probe — that error propagates intact through the seam.
      await expect(ingestProject(dir)).rejects.toThrow(/corrupt\.mp4/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('auto-discovers script.txt / script.md / <vo>.txt inside Project, ignores symlink escapes, upgrades v1 cache to v2, and uses zero-env managed setup', async () => {
    const parentDir = makeTempDir('dome-ingest-whisper-')
    const dir = join(parentDir, 'project')
    mkdirSync(dir, { recursive: true })
    const voPath = join(dir, 'launch-vo.mp3')
    make(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.8', '-c:a', 'libmp3lame'], voPath)
    writeFileSync(join(dir, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas>')
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'DOME Launch',
        size: { w: 1080, h: 1920 },
        fps: 30,
        scenes: ['scene-1.html'],
        audio: [{ file: 'launch-vo.mp3', start: 0, volume: 1 }],
      }),
    )

    // Seed old v1 cache
    const voKey = whisperCacheKey(readFileSync(voPath))
    const cacheDir = join(dir, '.dome-cache', 'whisper')
    const cacheFile = join(cacheDir, `${voKey}.json`)
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(
      cacheFile,
      JSON.stringify({ file: 'launch-vo.mp3', segments: [{ start: 0, end: 2.7, text: 'Legacy v1' }] }),
      'utf8',
    )

    // Symlink escape script.txt outside project must be ignored cleanly
    const outsideSecret = join(parentDir, 'secret.txt')
    writeFileSync(outsideSecret, 'TOPSECRET_OUTSIDE_TOKEN', 'utf8')
    let symlinkCreated = false
    try {
      symlinkSync(outsideSecret, join(dir, 'script.txt'))
      symlinkCreated = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    }

    // Per-VO script launch-vo.txt serves as fallback when script.txt is missing/rejected
    writeFileSync(join(dir, 'launch-vo.txt'), 'Welcome to DOME, where code draws every frame.', 'utf8')

    const binDir = makeTempDir('dome-ingest-bin-')
    const callLog = join(binDir, 'calls.json')
    const shim = writeWhisperShim(
      binDir,
      'whisper-cli',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(callLog)};
const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
prev.push(args);
fs.writeFileSync(logFile, JSON.stringify(prev), 'utf8');
const outPrefix = args[args.indexOf('-of') + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  transcription: [{
    offsets: { from: 0, to: 2680 },
    text: ' Welcome to DOM, where code draws every frame.',
    tokens: [
      { text: '[_BEG_]', offsets: { from: 0, to: 0 } },
      { text: ' Welcome', offsets: { from: 10, to: 490 } },
      { text: ' to', offsets: { from: 490, to: 630 } },
      { text: ' DOM', offsets: { from: 630, to: 840 } },
      { text: ',', offsets: { from: 840, to: 890 } },
      { text: ' where', offsets: { from: 1140, to: 1320 } },
      { text: ' code', offsets: { from: 1410, to: 1610 } },
      { text: ' draws', offsets: { from: 1610, to: 1910 } },
      { text: ' every', offsets: { from: 1960, to: 2230 } },
      { text: ' frame', offsets: { from: 2340, to: 2650 } },
      { text: '.', offsets: { from: 2680, to: 2680 } },
      { text: '[_TT_134]', offsets: { from: 2680, to: 2680 } }
    ]
  }]
}), 'utf8');
`,
    )

    const consoleLogs: string[] = []
    const formatLog = (...args: unknown[]) =>
      args
        .map((arg) => {
          if (typeof arg === 'string') return arg
          try {
            return JSON.stringify(arg)
          } catch {
            return String(arg)
          }
        })
        .join(' ')
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => {
      consoleLogs.push(formatLog(...args))
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args) => {
      consoleLogs.push(formatLog(...args))
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      consoleLogs.push(formatLog(...args))
    })

    try {
      await ingestProject(dir, { whisper: { binary: shim, model: '/models/ggml-base.en.bin' } })
      const cacheRaw = readFileSync(cacheFile, 'utf8')
      const savedV2 = JSON.parse(cacheRaw)
      expect(savedV2.version).toBe(2)
      expect(savedV2.words[2]).toEqual({ word: 'DOME,', start: 0.63, end: 0.89 })
      expect(typeof savedV2.promptHash).toBe('string')
      expect(typeof savedV2.scriptHash).toBe('string')

      const calls = JSON.parse(readFileSync(callLog, 'utf8')) as string[][]
      expect(calls).toHaveLength(1)
      const promptArg = calls[0][calls[0].indexOf('--prompt') + 1]
      expect(promptArg).toContain('DOME Launch')

      const assetsRaw = readFileSync(join(dir, 'assets.json'), 'utf8')
      const assetsJson = JSON.parse(assetsRaw) as { media: Array<{ file: string }>; missing: Array<{ file: string }> }
      expect(assetsJson.media.map((e) => e.file)).toEqual(['launch-vo.mp3'])
      expect(assetsJson.missing).toEqual([])
      expect(assetsRaw).not.toContain('script.txt')
      expect(assetsRaw).not.toContain('TOPSECRET_OUTSIDE_TOKEN')

      if (symlinkCreated) {
        for (const call of calls) {
          for (const arg of call) {
            expect(arg).not.toContain('TOPSECRET_OUTSIDE_TOKEN')
          }
        }
        expect(promptArg).not.toContain('TOPSECRET_OUTSIDE_TOKEN')
        expect(cacheRaw).not.toContain('TOPSECRET_OUTSIDE_TOKEN')
        expect(consoleLogs.join('\n')).not.toContain('TOPSECRET_OUTSIDE_TOKEN')
      }

      // Warm re-run hits cache with 0 spawns
      await ingestProject(dir, { whisper: { binary: shim, model: '/models/ggml-base.en.bin' } })
      expect(JSON.parse(readFileSync(callLog, 'utf8'))).toHaveLength(1)

      // Test script.md discovery + zero-env managed dataDir
      if (process.platform !== 'win32') {
        rmSync(join(dir, 'launch-vo.txt'))
        if (symlinkCreated) rmSync(join(dir, 'script.txt'))
        writeFileSync(join(dir, 'script.md'), 'Welcome to DOME, every frame matters.', 'utf8')
        const paths = getWhisperPaths({ dataDir: process.env.DOME_DATA_DIR! })
        mkdirSync(paths.binDir, { recursive: true })
        mkdirSync(paths.modelsDir, { recursive: true })
        writeFileSync(paths.managedModelPath, 'model-bytes')
        writeFileSync(paths.managedBinaryPath, readFileSync(shim), { mode: 0o755 })
        chmodSync(paths.managedBinaryPath, 0o755)

        await ingestProject(dir)
        expect(JSON.parse(readFileSync(callLog, 'utf8'))).toHaveLength(2)
        const savedFromMd = JSON.parse(readFileSync(cacheFile, 'utf8'))
        expect(savedFromMd.version).toBe(2)
        expect(savedFromMd.words.map((w: { word: string }) => w.word)).toEqual([
          'Welcome',
          'to',
          'DOME,',
          'every',
          'frame',
          'matters.',
        ])
      }
      expect(consoleLogs.join('\n')).not.toContain('TOPSECRET_OUTSIDE_TOKEN')
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errorSpy.mockRestore()
    }
  }, 60_000)
})
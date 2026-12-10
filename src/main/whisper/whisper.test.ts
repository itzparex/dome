import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssetsManifest } from '../doctor/doctor'
import { ingestProject } from '../ingest'
import { listFiles } from '../project-files'
import { isDomeCachePath } from '../proxies/proxies'
import {
  WHISPER_CACHE_VERSION,
  defaultRunWhisper,
  isWhisperConfigured,
  transcribeProjectVoiceovers,
  transcribeVoiceover,
  verifyCachedVoiceovers,
  whisperCacheKey,
  type WhisperSegment,
} from './whisper'
import { getWhisperPaths } from './whisper-setup'

const makeAudio = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], {
    stdio: 'pipe',
    timeout: 30_000,
  })

const walkFiles = (root: string): string[] => {
  if (!existsSync(root)) return []
  const out: string[] = []
  const walk = (dir: string, rel = '') => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) walk(join(dir, d.name), p)
      else out.push(p)
    }
  }
  walk(root)
  return out
}

function writeWhisperShim(dir: string, name: string, scriptBody: string): string {
  if (process.platform === 'win32') {
    const jsPath = join(dir, `${name}.cjs`)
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

const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-whisper-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const savedBin = process.env.DOME_WHISPER_BIN
const savedModel = process.env.DOME_WHISPER_MODEL
const savedDataDir = process.env.DOME_DATA_DIR

beforeEach(() => {
  delete process.env.DOME_WHISPER_BIN
  delete process.env.DOME_WHISPER_MODEL
  process.env.DOME_DATA_DIR = makeTempDir('dome-whisper-data-')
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

describe('whisperCacheKey & isWhisperConfigured', () => {
  it('computes deterministic sha256 hex digest from audio bytes', () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const expected = createHash('sha256').update(bytes).digest('hex')
    expect(whisperCacheKey(bytes)).toBe(expected)
    expect(whisperCacheKey(bytes)).toMatch(/^[a-f0-9]{64}$/)
    expect(whisperCacheKey(new Uint8Array([1, 2, 3, 5]))).not.toBe(expected)
  })

  it('reports configured state from options, environment variables, or zero-env managed setup', () => {
    expect(isWhisperConfigured()).toBe(false)
    expect(isWhisperConfigured({ binary: '   ', model: '' })).toBe(false)
    expect(isWhisperConfigured({ runWhisper: async () => [] })).toBe(true)
    expect(isWhisperConfigured({ binary: '/usr/local/bin/whisper-cli' })).toBe(true)
    expect(isWhisperConfigured({ model: '/models/ggml-base.bin' })).toBe(true)

    process.env.DOME_WHISPER_BIN = '  whisper-cli  '
    expect(isWhisperConfigured()).toBe(true)
    delete process.env.DOME_WHISPER_BIN

    process.env.DOME_WHISPER_MODEL = '/models/ggml-small.bin'
    expect(isWhisperConfigured()).toBe(true)
    delete process.env.DOME_WHISPER_MODEL

    // Zero env vars: becomes configured once both managed binary and managed model exist under dataDir
    const dataDir = process.env.DOME_DATA_DIR!
    const paths = getWhisperPaths({ dataDir })
    mkdirSync(paths.binDir, { recursive: true })
    mkdirSync(paths.modelsDir, { recursive: true })
    writeFileSync(paths.managedBinaryPath, '#!/bin/sh\necho ok\n', { mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(paths.managedBinaryPath, 0o755)
    expect(isWhisperConfigured()).toBe(false) // model still missing
    writeFileSync(paths.managedModelPath, 'ggml-bytes', 'utf8')
    expect(isWhisperConfigured()).toBe(true)
  })
})

describe('transcribeVoiceover caching and fail-closed validation', () => {
  it('writes atomic cache on miss, hits cache with 0 runner calls, and invalidates when audio bytes change', async () => {
    const dir = makeTempDir()
    const voPath = join(dir, 'vo.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], voPath)

    const initialBytes = readFileSync(voPath)
    const initialKey = whisperCacheKey(initialBytes)
    const segmentsV1: WhisperSegment[] = [{ start: 0, end: 1.0, text: 'Hello DOME' }]

    const expectedWords1 = [
      { word: 'Hello', start: 0, end: 0.5 },
      { word: 'DOME', start: 0.5, end: 1.0 },
    ]
    const runner = vi.fn(async () => segmentsV1)
    const first = await transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })

    expect(runner).toHaveBeenCalledTimes(1)
    expect(runner).toHaveBeenCalledWith(voPath)
    expect(first).toEqual({
      file: 'vo.mp3',
      cachePath: join(dir, '.dome-cache', 'whisper', `${initialKey}.json`),
      cached: false,
      segments: segmentsV1,
      words: expectedWords1,
    })
    expect(JSON.parse(readFileSync(first.cachePath, 'utf8'))).toEqual({
      version: WHISPER_CACHE_VERSION,
      file: 'vo.mp3',
      promptHash: null,
      scriptHash: null,
      segments: segmentsV1,
      words: expectedWords1,
    })
    expect(walkFiles(join(dir, '.dome-cache')).filter((f) => f.endsWith('.tmp'))).toEqual([])

    const neverCalled = vi.fn(async () => {
      throw new Error('should not spawn Whisper on cache hit')
    })
    const second = await transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: neverCalled })
    expect(neverCalled).not.toHaveBeenCalled()
    expect(second).toEqual({
      file: 'vo.mp3',
      cachePath: first.cachePath,
      cached: true,
      segments: segmentsV1,
      words: expectedWords1,
    })

    // Change audio bytes -> cache key changes -> runner invoked again
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=660:duration=1.5', '-c:a', 'libmp3lame'], voPath)
    const updatedKey = whisperCacheKey(readFileSync(voPath))
    expect(updatedKey).not.toBe(initialKey)

    const segmentsV2: WhisperSegment[] = [{ start: 0, end: 1.5, text: 'Updated voiceover' }]
    const runner2 = vi.fn(async () => segmentsV2)
    const third = await transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner2 })
    expect(runner2).toHaveBeenCalledTimes(1)
    expect(third).toEqual({
      file: 'vo.mp3',
      cachePath: join(dir, '.dome-cache', 'whisper', `${updatedKey}.json`),
      cached: false,
      segments: segmentsV2,
      words: [
        { word: 'Updated', start: 0, end: 0.75 },
        { word: 'voiceover', start: 0.75, end: 1.5 },
      ],
    })
  }, 60_000)

  it('invalidates v1 cache, missing words, or promptHash/scriptHash mismatches while keeping corrupt schema fail-closed', async () => {
    const dir = makeTempDir()
    const voPath = join(dir, 'vo.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], voPath)
    const key = whisperCacheKey(readFileSync(voPath))
    const cacheDir = join(dir, '.dome-cache', 'whisper')
    const cachePath = join(cacheDir, `${key}.json`)
    mkdirSync(cacheDir, { recursive: true })

    // Seed old v1 sentence-only cache -> must invalidate and regenerate v2 cache cleanly
    writeFileSync(cachePath, JSON.stringify({ file: 'vo.mp3', segments: [{ start: 0, end: 1, text: 'Old v1' }] }), 'utf8')
    const runner = vi.fn(async () => ({
      segments: [{ start: 0, end: 1, text: 'Welcome DOME' }],
      words: [
        { word: 'Welcome', start: 0.05, end: 0.45 },
        { word: 'DOM', start: 0.45, end: 0.9 },
      ],
    }))

    const regenerated = await transcribeVoiceover(
      dir,
      { file: 'vo.mp3' },
      { runWhisper: runner, projectName: 'DOME', script: 'Welcome DOME' },
    )
    expect(runner).toHaveBeenCalledTimes(1)
    expect(regenerated.cached).toBe(false)
    expect(regenerated.words).toEqual([
      { word: 'Welcome', start: 0.05, end: 0.45 },
      { word: 'DOME', start: 0.45, end: 0.9 },
    ])
    const saved = JSON.parse(readFileSync(cachePath, 'utf8'))
    expect(saved.version).toBe(2)
    expect(typeof saved.promptHash).toBe('string')
    expect(typeof saved.scriptHash).toBe('string')

    // Matching prompt/script hits cache
    const cachedHit = await transcribeVoiceover(
      dir,
      { file: 'vo.mp3' },
      { runWhisper: runner, projectName: 'DOME', script: 'Welcome DOME' },
    )
    expect(cachedHit.cached).toBe(true)
    expect(runner).toHaveBeenCalledTimes(1)

    // Changing script or prompt invalidates cache
    await transcribeVoiceover(
      dir,
      { file: 'vo.mp3' },
      { runWhisper: runner, projectName: 'DOME', script: 'Welcome DOME!' },
    )
    expect(runner).toHaveBeenCalledTimes(2)

    await transcribeVoiceover(
      dir,
      { file: 'vo.mp3' },
      { runWhisper: runner, prompt: 'Different bias', projectName: 'DOME', script: 'Welcome DOME!' },
    )
    expect(runner).toHaveBeenCalledTimes(3)

    // Version 2 missing words array -> cache miss -> regenerates cleanly
    writeFileSync(
      cachePath,
      JSON.stringify({ version: 2, file: 'vo.mp3', promptHash: null, scriptHash: null, segments: [{ start: 0, end: 1, text: 'No words' }] }),
      'utf8',
    )
    const missingWordsRes = await transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })
    expect(missingWordsRes.cached).toBe(false)
    expect(runner).toHaveBeenCalledTimes(4)

    // Corrupt words schema still fails closed without invoking Whisper
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: 2,
        file: 'vo.mp3',
        promptHash: null,
        scriptHash: null,
        segments: [{ start: 0, end: 1, text: 'ok' }],
        words: [{ word: 'bad', start: 0.8, end: 0.2 }],
      }),
      'utf8',
    )
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )
    expect(runner).toHaveBeenCalledTimes(4)
  }, 60_000)

  it('fails closed when source audio file is missing', async () => {
    const dir = makeTempDir()
    await expect(
      transcribeVoiceover(dir, { file: 'missing-vo.mp3' }, { runWhisper: async () => [] }),
    ).rejects.toThrow(/Whisper failed for missing-vo\.mp3/)
  })

  it('fails closed on corrupt JSON or invalid segment schema in cached transcript without invoking Whisper', async () => {
    const dir = makeTempDir()
    const voPath = join(dir, 'vo.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], voPath)
    const key = whisperCacheKey(readFileSync(voPath))
    const cacheDir = join(dir, '.dome-cache', 'whisper')
    const cachePath = join(cacheDir, `${key}.json`)
    mkdirSync(cacheDir, { recursive: true })

    const runner = vi.fn(async () => [{ start: 0, end: 1, text: 'fallback' }])

    writeFileSync(cachePath, '{not valid json', 'utf8')
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )
    expect(runner).not.toHaveBeenCalled()

    writeFileSync(
      cachePath,
      JSON.stringify({ file: 'vo.mp3', segments: [{ start: 2, end: 1, text: 'backwards' }] }),
      'utf8',
    )
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )

    writeFileSync(
      cachePath,
      JSON.stringify({ file: 'vo.mp3', segments: [{ start: -0.5, end: 1, text: 'negative' }] }),
      'utf8',
    )
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )

    writeFileSync(cachePath, JSON.stringify({ file: 'vo.mp3', segments: 'not-an-array' }), 'utf8')
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )
    expect(runner).not.toHaveBeenCalled()
  }, 60_000)

  it('fails closed with zero .tmp residue when binary is missing, exits non-zero, or emits malformed CLI JSON', async () => {
    const dir = makeTempDir()
    const binDir = makeTempDir('dome-whisper-bin-')
    const voPath = join(dir, 'vo.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], voPath)

    // 1. Missing binary (ENOENT)
    await expect(
      transcribeVoiceover(dir, { file: 'vo.mp3' }, { binary: join(binDir, 'does-not-exist-whisper') }),
    ).rejects.toThrow(/Whisper failed for vo\.mp3/)
    expect(walkFiles(join(dir, '.dome-cache')).filter((f) => f.endsWith('.tmp'))).toEqual([])

    // 2. Non-zero exit code
    const failingShim = writeWhisperShim(
      binDir,
      'whisper-fail',
      `console.error('simulated whisper crash'); process.exit(2);`,
    )
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { binary: failingShim })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )
    expect(walkFiles(join(dir, '.dome-cache')).filter((f) => f.endsWith('.tmp'))).toEqual([])

    // 3. Malformed CLI JSON output
    const malformedShim = writeWhisperShim(
      binDir,
      'whisper-bad-json',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
const ofIdx = args.indexOf('-of');
const outPrefix = args[ofIdx + 1];
fs.writeFileSync(outPrefix + '.json', '{broken-json', 'utf8');
`,
    )
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { binary: malformedShim })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )
    expect(walkFiles(join(dir, '.dome-cache')).filter((f) => f.endsWith('.tmp'))).toEqual([])

    // 4. Invalid segment in CLI JSON output
    const invalidSegShim = writeWhisperShim(
      binDir,
      'whisper-bad-seg',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
const outPrefix = args[args.indexOf('-of') + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  transcription: [{ offsets: { from: 500, to: 100 }, text: 'bad' }]
}), 'utf8');
`,
    )
    await expect(transcribeVoiceover(dir, { file: 'vo.mp3' }, { binary: invalidSegShim })).rejects.toThrow(
      /Whisper failed for vo\.mp3/,
    )
    expect(walkFiles(join(dir, '.dome-cache')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  }, 60_000)

  it('spawns local whisper-cli shim with -ojf -np -of <prefix> -f <input>, optional --prompt, merges tokens into whole words, transcodes .m4a, and cleans temp dirs', async () => {
    const dir = makeTempDir()
    const binDir = makeTempDir('dome-whisper-shim-')
    const logPath = join(binDir, 'calls.json')

    const voMp3 = join(dir, 'vo.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.3', '-c:a', 'libmp3lame'], voMp3)

    const shim = writeWhisperShim(
      binDir,
      'whisper-cli',
      `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const ofIdx = args.indexOf('-of');
const fIdx = args.indexOf('-f');
const outPrefix = args[ofIdx + 1];
const inputFile = args[fIdx + 1];
const logFile = ${JSON.stringify(logPath)};
const prev = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, 'utf8')) : [];
prev.push({ args, inputExists: fs.existsSync(inputFile), inputExt: path.extname(inputFile), workDir: path.dirname(outPrefix) });
fs.writeFileSync(logFile, JSON.stringify(prev), 'utf8');
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  transcription: [
    {
      offsets: { from: 0, to: 1250 },
      text: ' Welcome to DOM,',
      tokens: [
        { text: '[_BEG_]', offsets: { from: 0, to: 0 } },
        { text: ' Welcome', offsets: { from: 10, to: 490 } },
        { text: ' to', offsets: { from: 490, to: 630 } },
        { text: ' DOM', offsets: { from: 630, to: 840 } },
        { text: ',', offsets: { from: 840, to: 890 } },
        { text: '[_TT_125]', offsets: { from: 1250, to: 1250 } }
      ]
    },
    { offsets: { from: 1250, to: 2500 }, text: ' Second line ' }
  ]
}), 'utf8');
`,
    )

    const mp3Res = await transcribeVoiceover(
      dir,
      { file: 'vo.mp3' },
      {
        binary: shim,
        model: '/models/ggml-base.en.bin',
        projectName: 'DOME',
        script: 'Welcome to DOME, Second line',
      },
    )
    expect(mp3Res.cached).toBe(false)
    expect(mp3Res.segments).toEqual([
      { start: 0, end: 1.25, text: 'Welcome to DOM,' },
      { start: 1.25, end: 2.5, text: 'Second line' },
    ])
    expect(mp3Res.words).toEqual([
      { word: 'Welcome', start: 0.01, end: 0.49 },
      { word: 'to', start: 0.49, end: 0.63 },
      { word: 'DOME,', start: 0.63, end: 0.89 },
      { word: 'Second', start: 1.25, end: 1.875 },
      { word: 'line', start: 1.875, end: 2.5 },
    ])

    // Now test .m4a transcoding through defaultRunWhisper -> 16 kHz mono WAV before invoking shim
    const voM4a = join(dir, 'vo-take.m4a')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=520:duration=1', '-c:a', 'aac'], voM4a)

    const m4aOut = await defaultRunWhisper(voM4a, { binary: shim })
    expect(m4aOut.segments).toEqual([
      { start: 0, end: 1.25, text: 'Welcome to DOM,' },
      { start: 1.25, end: 2.5, text: 'Second line' },
    ])
    expect(m4aOut.words).toEqual([
      { word: 'Welcome', start: 0.01, end: 0.49 },
      { word: 'to', start: 0.49, end: 0.63 },
      { word: 'DOM,', start: 0.63, end: 0.89 },
      { word: 'Second', start: 1.25, end: 1.875 },
      { word: 'line', start: 1.875, end: 2.5 },
    ])

    const calls = JSON.parse(readFileSync(logPath, 'utf8')) as Array<{
      args: string[]
      inputExists: boolean
      inputExt: string
      workDir: string
    }>
    expect(calls).toHaveLength(2)

    expect(calls[0].args).toContain('-m')
    expect(calls[0].args).toContain('/models/ggml-base.en.bin')
    expect(calls[0].args).toContain('--prompt')
    expect(calls[0].args[calls[0].args.indexOf('--prompt') + 1]).toContain('DOME')
    expect(calls[0].args).toContain('-ojf')
    expect(calls[0].args).not.toContain('-oj')
    expect(calls[0].args).toContain('-np')
    expect(calls[0].args[calls[0].args.indexOf('-f') + 1]).toBe(voMp3)
    expect(calls[0].inputExt).toBe('.mp3')
    expect(existsSync(calls[0].workDir)).toBe(false)

    // .m4a was transcoded to a temp .wav and cleaned up in finally, without --prompt or -m
    expect(calls[1].args).not.toContain('-m')
    expect(calls[1].args).not.toContain('--prompt')
    expect(calls[1].args).toContain('-ojf')
    expect(calls[1].inputExists).toBe(true)
    expect(calls[1].inputExt).toBe('.wav')
    expect(existsSync(calls[1].workDir)).toBe(false)

    // Also verify { segments: [...] } CLI JSON shape and cleanup when shim outputs segments schema
    const segmentsShim = writeWhisperShim(
      binDir,
      'whisper-segments',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
const outPrefix = args[args.indexOf('-of') + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  segments: [{ start: 0.25, end: 1.5, text: 'Segment format' }]
}), 'utf8');
`,
    )
    const segResult = await defaultRunWhisper(voMp3, { binary: segmentsShim })
    expect(segResult).toEqual({
      segments: [{ start: 0.25, end: 1.5, text: 'Segment format' }],
      words: [
        { word: 'Segment', start: 0.25, end: 0.875 },
        { word: 'format', start: 0.875, end: 1.5 },
      ],
    })
  }, 60_000)

  it('uses managed dataDir binary and model with zero env vars', async () => {
    const dir = makeTempDir()
    const voMp3 = join(dir, 'vo.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], voMp3)

    const dataDir = process.env.DOME_DATA_DIR!
    const paths = getWhisperPaths({ dataDir })
    mkdirSync(paths.binDir, { recursive: true })
    mkdirSync(paths.modelsDir, { recursive: true })
    writeFileSync(paths.managedModelPath, 'ggml-model-placeholder', 'utf8')

    if (process.platform === 'win32') {
      // On Windows, exercise managed binary via PATH/cmd shim or managed .exe placeholder check
      expect(isWhisperConfigured()).toBe(false)
      return
    }

    const argLog = join(dir, 'managed-args.json')
    writeFileSync(
      paths.managedBinaryPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argLog)}, JSON.stringify(args), 'utf8');
const outPrefix = args[args.indexOf('-of') + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  transcription: [{
    offsets: { from: 0, to: 1000 },
    text: ' Zero env',
    tokens: [
      { text: ' Zero', offsets: { from: 0, to: 450 } },
      { text: ' env', offsets: { from: 450, to: 950 } }
    ]
  }]
}), 'utf8');
`,
      { encoding: 'utf8', mode: 0o755 },
    )
    chmodSync(paths.managedBinaryPath, 0o755)

    expect(isWhisperConfigured()).toBe(true)
    const res = await transcribeVoiceover(dir, { file: 'vo.mp3' })
    expect(res.words).toEqual([
      { word: 'Zero', start: 0, end: 0.45 },
      { word: 'env', start: 0.45, end: 0.95 },
    ])
    const args = JSON.parse(readFileSync(argLog, 'utf8')) as string[]
    expect(args[args.indexOf('-m') + 1]).toBe(paths.managedModelPath)
  }, 60_000)
})

describe('transcribeProjectVoiceovers & ingestProject wiring', () => {
  it('transcribes only voiceover audio, excludes .dome-cache from listFiles/assets.json, and verifies cached transcripts fail-closed', async () => {
    const dir = makeTempDir()
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], join(dir, 'vo.mp3'))
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=1', '-c:a', 'libmp3lame'], join(dir, 'music.mp3'))
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', '-c:a', 'libmp3lame'], join(dir, 'sfx.mp3'))
    writeFileSync(join(dir, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas>')
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'Whisper Ingest',
        size: { w: 1080, h: 1920 },
        fps: 30,
        scenes: ['scene-1.html'],
        audio: [
          { file: 'vo.mp3', start: 0, volume: 1 },
          { file: 'music.mp3', start: 0, volume: 0.3 },
          { file: 'sfx.mp3', start: 0, volume: 0.5 },
        ],
      }),
    )

    const seenAudio: string[] = []
    const runWhisper = vi.fn(async (audioPath: string) => {
      seenAudio.push(audioPath)
      return [{ start: 0, end: 1, text: 'Narration line' }]
    })

    const m1 = await ingestProject(dir, { whisper: { runWhisper } })
    expect(m1.media.map((e) => e.file)).toEqual(['music.mp3', 'sfx.mp3', 'vo.mp3'])
    expect(seenAudio).toEqual([join(dir, 'vo.mp3')])
    expect(runWhisper).toHaveBeenCalledTimes(1)

    const voKey = whisperCacheKey(readFileSync(join(dir, 'vo.mp3')))
    const cacheFile = join(dir, '.dome-cache', 'whisper', `${voKey}.json`)
    expect(existsSync(cacheFile)).toBe(true)

    // .dome-cache never leaks into listFiles or subsequent ingestProject inventories
    const listed = await listFiles(dir)
    expect(listed).toEqual(['music.mp3', 'scene-1.html', 'sfx.mp3', 'vo.mp3'])
    expect(listed.some((f) => isDomeCachePath(f))).toBe(false)

    // Repeat ingestProject without whisper options validates existing cache cleanly and leaves media unchanged
    const m2 = await ingestProject(dir)
    expect(m2.media.map((e) => e.file)).toEqual(['music.mp3', 'sfx.mp3', 'vo.mp3'])

    // Direct transcribeProjectVoiceovers also hits cache with 0 spawns and skips music/unwired/video/image
    const neverCalled = vi.fn(async () => [])
    const manifestWithOtherKinds: AssetsManifest = {
      ...m2,
      media: [
        ...m2.media,
        {
          file: 'clip.mp4',
          kind: 'video',
          role: 'footage',
          referencedBy: [],
          duration: 1,
          width: 1080,
          height: 1920,
          fps: 30,
          frameRateMode: 'cfr',
          codec: 'h264',
          pixFmt: 'yuv420p',
          color: { space: null, transfer: null, primaries: null },
          dv: false,
          hdr: false,
        },
        {
          file: 'still.png',
          kind: 'image',
          role: 'footage',
          referencedBy: [],
          duration: null,
          width: 1080,
          height: 1920,
          codec: 'png',
        },
      ],
    }
    const batchResults = await transcribeProjectVoiceovers(dir, manifestWithOtherKinds, { runWhisper: neverCalled })
    expect(neverCalled).not.toHaveBeenCalled()
    expect(batchResults).toHaveLength(1)
    expect(batchResults[0]).toMatchObject({ file: 'vo.mp3', cached: true })

    // Corrupting the cached transcript makes unconfigured ingestProject(dir) fail-closed via verifyCachedVoiceovers
    writeFileSync(cacheFile, '{corrupt', 'utf8')
    await expect(verifyCachedVoiceovers(dir, m2)).rejects.toThrow(/Whisper failed for vo\.mp3/)
    await expect(ingestProject(dir)).rejects.toThrow(/Whisper failed for vo\.mp3/)

    // Explicit { whisper: false } bypasses verification/transcription
    await expect(ingestProject(dir, { whisper: false })).resolves.toMatchObject({ version: 1 })

    // Missing cache file is skipped cleanly by verifyCachedVoiceovers
    rmSync(cacheFile)
    await expect(verifyCachedVoiceovers(dir, m2)).resolves.toBeUndefined()

    // When DOME_WHISPER_BIN is set, unparameterized ingestProject(dir) triggers Whisper transcription
    const binDir = makeTempDir('dome-whisper-env-')
    const envShim = writeWhisperShim(
      binDir,
      'whisper-env',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
const outPrefix = args[args.indexOf('-of') + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  transcription: [{ offsets: { from: 0, to: 1000 }, text: ' From env shim ' }]
}), 'utf8');
`,
    )
    process.env.DOME_WHISPER_BIN = envShim
    await ingestProject(dir)
    const envSaved = JSON.parse(readFileSync(cacheFile, 'utf8'))
    expect(envSaved).toMatchObject({
      version: 2,
      file: 'vo.mp3',
      scriptHash: null,
      segments: [{ start: 0, end: 1, text: 'From env shim' }],
      words: [
        { word: 'From', start: 0, end: 1 / 3 },
        { word: 'env', start: 1 / 3, end: 2 / 3 },
        { word: 'shim', start: 2 / 3, end: 1 },
      ],
    })
    expect(typeof envSaved.promptHash).toBe('string')
  }, 60_000)

  it('rejects traversal, outside paths, and symlink escapes across transcribe and verify while supporting relative dir', async () => {
    const parentDir = makeTempDir('dome-whisper-contain-')
    const dir = join(parentDir, 'project')
    mkdirSync(join(dir, 'sub'), { recursive: true })

    const outsideAudio = join(parentDir, 'outside.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], outsideAudio)
    // Also place outside.mp3 inside dir so leading-slash join(dir, '/outside.mp3') would succeed without containment
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], join(dir, 'outside.mp3'))
    const voPath = join(dir, 'vo.mp3')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=520:duration=1', '-c:a', 'libmp3lame'], voPath)

    const manifestFor = (file: string): AssetsManifest => ({
      version: 1,
      project: { size: { w: 1080, h: 1920 }, fps: 30 },
      media: [
        {
          file,
          kind: 'audio',
          role: 'voiceover',
          referencedBy: [],
          duration: 1,
          sampleRate: 44100,
          channels: 1,
          codec: 'mp3',
          loudnessLufs: -16,
          loudnessRange: 2,
        },
      ],
      missing: [],
      tools: { ffmpeg: '7.0', ffprobe: '7.0' },
    })

    const runner = vi.fn(async () => [{ start: 0, end: 1, text: 'Should never run' }])
    const badPaths = ['../outside.mp3', 'sub/../../outside.mp3', 'a\\..\\..\\outside.mp3', '/outside.mp3', '.', '']

    for (const badFile of badPaths) {
      const m = manifestFor(badFile)
      await expect(transcribeVoiceover(dir, { file: badFile }, { runWhisper: runner })).rejects.toThrow(
        /Whisper failed for .*: must be a file inside the Project folder/,
      )
      await expect(transcribeProjectVoiceovers(dir, m, { runWhisper: runner })).rejects.toThrow(
        /Whisper failed for .*: must be a file inside the Project folder/,
      )
      await expect(verifyCachedVoiceovers(dir, m)).rejects.toThrow(
        /Whisper failed for .*: must be a file inside the Project folder/,
      )
    }
    expect(runner).not.toHaveBeenCalled()
    expect(existsSync(join(dir, '.dome-cache'))).toBe(false)

    // Symlink escape test (run whenever OS permits symlinks)
    const linkPath = join(dir, 'vo-link.mp3')
    let symlinkCreated = false
    try {
      symlinkSync(outsideAudio, linkPath)
      symlinkCreated = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    }
    if (symlinkCreated) {
      const mLink = manifestFor('vo-link.mp3')
      await expect(transcribeVoiceover(dir, { file: 'vo-link.mp3' }, { runWhisper: runner })).rejects.toThrow(
        /Whisper failed for vo-link\.mp3: must be a file inside the Project folder/,
      )
      await expect(transcribeProjectVoiceovers(dir, mLink, { runWhisper: runner })).rejects.toThrow(
        /Whisper failed for vo-link\.mp3: must be a file inside the Project folder/,
      )
      await expect(verifyCachedVoiceovers(dir, mLink)).rejects.toThrow(
        /Whisper failed for vo-link\.mp3: must be a file inside the Project folder/,
      )
      expect(runner).not.toHaveBeenCalled()
      expect(existsSync(join(dir, '.dome-cache'))).toBe(false)
    }

    // Relative dir ('.') succeeds for valid Project file and still fails closed for '../outside.mp3'
    const voKey = whisperCacheKey(readFileSync(voPath))
    const prevCwd = process.cwd()
    process.chdir(dir)
    try {
      const relRes = await transcribeVoiceover(
        '.',
        { file: 'vo.mp3' },
        { runWhisper: async () => [{ start: 0, end: 1, text: 'Relative dir ok' }] },
      )
      expect(relRes).toEqual({
        file: 'vo.mp3',
        cachePath: join(resolve('.'), '.dome-cache', 'whisper', `${voKey}.json`),
        cached: false,
        segments: [{ start: 0, end: 1, text: 'Relative dir ok' }],
        words: [
          { word: 'Relative', start: 0, end: 1 / 3 },
          { word: 'dir', start: 1 / 3, end: 2 / 3 },
          { word: 'ok', start: 2 / 3, end: 1 },
        ],
      })
      await expect(transcribeVoiceover('.', { file: '../outside.mp3' }, { runWhisper: runner })).rejects.toThrow(
        /Whisper failed for \.\.\/outside\.mp3: must be a file inside the Project folder/,
      )
      await expect(verifyCachedVoiceovers('.', manifestFor('../outside.mp3'))).rejects.toThrow(
        /Whisper failed for \.\.\/outside\.mp3: must be a file inside the Project folder/,
      )
      expect(runner).not.toHaveBeenCalled()
    } finally {
      process.chdir(prevCwd)
    }
  }, 60_000)

  it('aligns ingestProject({ whisper: {} / whitespace }) and defaultRunWhisper model fallback with isWhisperConfigured', async () => {
    const dir = makeTempDir('dome-whisper-cfg-')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], join(dir, 'vo.mp3'))
    writeFileSync(join(dir, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas>')
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'Config Alignment',
        size: { w: 1080, h: 1920 },
        fps: 30,
        scenes: ['scene-1.html'],
        audio: [{ file: 'vo.mp3', start: 0, volume: 1 }],
      }),
    )

    expect(isWhisperConfigured({})).toBe(false)
    expect(isWhisperConfigured({ binary: '   ' })).toBe(false)

    // Unconfigured {} and { binary: '   ' } must not spawn whisper-cli or create .dome-cache/whisper
    await expect(ingestProject(dir, { whisper: {} })).resolves.toMatchObject({ version: 1 })
    await expect(ingestProject(dir, { whisper: { binary: '   ' } })).resolves.toMatchObject({ version: 1 })
    expect(existsSync(join(dir, '.dome-cache', 'whisper'))).toBe(false)

    // defaultRunWhisper falls back to DOME_WHISPER_MODEL when opts.model is whitespace, matching isWhisperConfigured
    const binDir = makeTempDir('dome-whisper-model-cfg-')
    const argLog = join(binDir, 'args.json')
    const shim = writeWhisperShim(
      binDir,
      'whisper-model-check',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argLog)}, JSON.stringify(args), 'utf8');
const outPrefix = args[args.indexOf('-of') + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({ segments: [{ start: 0, end: 1, text: 'Env model' }] }), 'utf8');
`,
    )
    process.env.DOME_WHISPER_MODEL = '/models/env-base.bin'
    const segs = await defaultRunWhisper(join(dir, 'vo.mp3'), { binary: shim, model: '   ' })
    expect(segs).toEqual({
      segments: [{ start: 0, end: 1, text: 'Env model' }],
      words: [
        { word: 'Env', start: 0, end: 0.5 },
        { word: 'model', start: 0.5, end: 1 },
      ],
    })
    const passedArgs = JSON.parse(readFileSync(argLog, 'utf8')) as string[]
    expect(passedArgs).toContain('-m')
    expect(passedArgs).toContain('/models/env-base.bin')
  }, 60_000)
})

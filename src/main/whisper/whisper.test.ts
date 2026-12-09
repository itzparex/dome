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
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssetsManifest } from '../doctor/doctor'
import { ingestProject } from '../ingest'
import { listFiles } from '../project-files'
import { isDomeCachePath } from '../proxies/proxies'
import {
  defaultRunWhisper,
  isWhisperConfigured,
  transcribeProjectVoiceovers,
  transcribeVoiceover,
  verifyCachedVoiceovers,
  whisperCacheKey,
  type WhisperSegment,
} from './whisper'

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

const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-whisper-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const savedBin = process.env.DOME_WHISPER_BIN
const savedModel = process.env.DOME_WHISPER_MODEL

beforeEach(() => {
  delete process.env.DOME_WHISPER_BIN
  delete process.env.DOME_WHISPER_MODEL
})

afterEach(() => {
  if (savedBin === undefined) delete process.env.DOME_WHISPER_BIN
  else process.env.DOME_WHISPER_BIN = savedBin
  if (savedModel === undefined) delete process.env.DOME_WHISPER_MODEL
  else process.env.DOME_WHISPER_MODEL = savedModel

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

  it('reports configured state from options or environment variables', () => {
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

    const runner = vi.fn(async () => segmentsV1)
    const first = await transcribeVoiceover(dir, { file: 'vo.mp3' }, { runWhisper: runner })

    expect(runner).toHaveBeenCalledTimes(1)
    expect(runner).toHaveBeenCalledWith(voPath)
    expect(first).toEqual({
      file: 'vo.mp3',
      cachePath: join(dir, '.dome-cache', 'whisper', `${initialKey}.json`),
      cached: false,
      segments: segmentsV1,
    })
    expect(JSON.parse(readFileSync(first.cachePath, 'utf8'))).toEqual({
      file: 'vo.mp3',
      segments: segmentsV1,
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
    })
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

  it('spawns local whisper-cli shim with -oj -np -of <prefix> -f <input>, parses ms offsets, transcodes .m4a, and cleans temp dirs', async () => {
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
    { offsets: { from: 0, to: 1250 }, text: ' Hello DOME ' },
    { offsets: { from: 1250, to: 2500 }, text: ' Second line ' }
  ]
}), 'utf8');
`,
    )

    const mp3Res = await transcribeVoiceover(
      dir,
      { file: 'vo.mp3' },
      { binary: shim, model: '/models/ggml-base.en.bin' },
    )
    expect(mp3Res.cached).toBe(false)
    expect(mp3Res.segments).toEqual([
      { start: 0, end: 1.25, text: 'Hello DOME' },
      { start: 1.25, end: 2.5, text: 'Second line' },
    ])

    // Now test .m4a transcoding through defaultRunWhisper -> 16 kHz mono WAV before invoking shim
    const voM4a = join(dir, 'vo-take.m4a')
    makeAudio(['-f', 'lavfi', '-i', 'sine=frequency=520:duration=1', '-c:a', 'aac'], voM4a)

    const m4aSegments = await defaultRunWhisper(voM4a, { binary: shim })
    expect(m4aSegments).toEqual([
      { start: 0, end: 1.25, text: 'Hello DOME' },
      { start: 1.25, end: 2.5, text: 'Second line' },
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
    expect(calls[0].args).toContain('-oj')
    expect(calls[0].args).toContain('-np')
    expect(calls[0].args[calls[0].args.indexOf('-f') + 1]).toBe(voMp3)
    expect(calls[0].inputExt).toBe('.mp3')
    expect(existsSync(calls[0].workDir)).toBe(false)

    // .m4a was transcoded to a temp .wav and cleaned up in finally
    expect(calls[1].args).not.toContain('-m')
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
    expect(segResult).toEqual([{ start: 0.25, end: 1.5, text: 'Segment format' }])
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
    expect(JSON.parse(readFileSync(cacheFile, 'utf8'))).toEqual({
      file: 'vo.mp3',
      segments: [{ start: 0, end: 1, text: 'From env shim' }],
    })
  }, 60_000)
})

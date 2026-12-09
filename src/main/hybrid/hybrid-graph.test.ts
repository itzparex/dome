import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AudioInput } from '../mix'
import { buildHybridArgs, buildHybridSequenceArgs, type HybridArgsOptions, type HybridSequenceOptions } from './hybrid-graph'
import { mapPixelFormat, type HybridPixFmt } from './pixel-format'

// Real ffmpeg, as Export runs it. CI installs it before Vitest; a machine without it skips these, CI never does.
const skip = !process.env.CI && !!spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error

const MAX_BUFFER = 64 * 1024 * 1024

function ff(args: string[], input?: Buffer) {
  const res = spawnSync('ffmpeg', args, {
    input,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    timeout: 30_000,
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed (${res.status}): ${res.stderr?.toString('utf8').slice(-500) ?? ''}`)
  }
  return res
}

type ProbeStream = {
  codec_name: string
  color_space?: string
  color_transfer?: string
  color_primaries?: string
}

function probeStreams(file: string): ProbeStream[] {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    timeout: 30_000,
  })
  return (JSON.parse(out) as { streams: ProbeStream[] }).streams
}

function probeFormatDuration(file: string): number {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
    { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, timeout: 30_000 },
  )
  return Number(out.trim())
}

function baseOpts(overrides: Partial<HybridArgsOptions> = {}): HybridArgsOptions {
  return {
    footage: 'footage.mp4',
    overlay: { width: 1080, height: 1920, fps: 30, pixFmt: 'bgra' },
    targetSize: { w: 1080, h: 1920 },
    crf: 20,
    audio: [],
    out: 'out.mp4',
    ...overrides,
  }
}

describe('buildHybridArgs', () => {
  it('builds ffmpeg argv without audio', () => {
    const args = buildHybridArgs(baseOpts({ overlay: { width: 1080, height: 1920, fps: 30, pixFmt: mapPixelFormat('RGBA') } }))
    expect(args).toEqual([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', 'footage.mp4',
      '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '1080x1920', '-r', '30', '-i', 'pipe:0',
      '-filter_complex', '[0:v]scale=1080:1920,setsar=1[base];[1:v]scale=1080:1920,setsar=1[ov];[base][ov]overlay=0:0:format=auto:shortest=1,format=yuv420p[v]',
      '-map', '[v]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      '-movflags', '+faststart', '-f', 'mp4', 'out.mp4',
    ])
  })

  it('builds ffmpeg argv with audio starting at input index 2', () => {
    const audio: AudioInput[] = [
      { file: 'vo.wav', path: '/tmp/vo.wav', start: 0.5, volume: 1 },
      { file: 'bgm.wav', path: '/tmp/bgm.wav', start: 0, volume: 0.25 },
    ]
    const args = buildHybridArgs(baseOpts({ targetSize: { w: 540, h: 960 }, crf: 28, audio }))
    expect(args).toEqual([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', 'footage.mp4',
      '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', '1080x1920', '-r', '30', '-i', 'pipe:0',
      '-i', '/tmp/vo.wav',
      '-i', '/tmp/bgm.wav',
      '-filter_complex',
      '[0:v]scale=540:960,setsar=1[base];[1:v]scale=540:960,setsar=1[ov];[base][ov]overlay=0:0:format=auto:shortest=1,format=yuv420p[v];' +
      '[2:a]pan=stereo|FL=FL+FC+0.707*SL+0.707*BL|FR=FR+FC+0.707*SR+0.707*BR,aresample=48000,volume=1,adelay=500:all=1[a0];' +
      '[3:a]pan=stereo|FL=FL+FC+0.707*SL+0.707*BL|FR=FR+FC+0.707*SR+0.707*BR,aresample=48000,volume=0.25,adelay=0:all=1[a1];' +
      '[a0][a1]amix=inputs=2:normalize=0,apad[mix]',
      '-map', '[v]', '-map', '[mix]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      '-c:a', 'aac', '-b:a', '192k', '-shortest',
      '-movflags', '+faststart', '-f', 'mp4', 'out.mp4',
    ])
  })

  it('fails closed on invalid pixFmt, odd/non-positive dimensions, bad fps, bad crf, and bad audio fields', () => {
    for (const badFmt of ['BGRX', 'RGBX', 'I420', 'BGRA', '', null, undefined]) {
      expect(() =>
        buildHybridArgs(baseOpts({ overlay: { width: 1080, height: 1920, fps: 30, pixFmt: badFmt as unknown as HybridPixFmt } })),
      ).toThrow()
    }

    for (const badDim of [1079, 1, 0, -2, 1080.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildHybridArgs(baseOpts({ overlay: { width: badDim, height: 1920, fps: 30, pixFmt: 'bgra' } }))).toThrow()
      expect(() => buildHybridArgs(baseOpts({ overlay: { width: 1080, height: badDim, fps: 30, pixFmt: 'bgra' } }))).toThrow()
      expect(() => buildHybridArgs(baseOpts({ targetSize: { w: badDim, h: 1920 } }))).toThrow()
      expect(() => buildHybridArgs(baseOpts({ targetSize: { w: 1080, h: badDim } }))).toThrow()
    }

    for (const badFps of [0, -30, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildHybridArgs(baseOpts({ overlay: { width: 1080, height: 1920, fps: badFps, pixFmt: 'bgra' } }))).toThrow()
    }

    for (const badCrf of [-1, 52, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildHybridArgs(baseOpts({ crf: badCrf }))).toThrow()
    }
    expect(() => buildHybridArgs(baseOpts({ crf: 0 }))).not.toThrow()
    expect(() => buildHybridArgs(baseOpts({ crf: 51 }))).not.toThrow()

    const badAudio: Array<Partial<AudioInput>> = [
      { start: -0.1, volume: 1 },
      { start: Number.NaN, volume: 1 },
      { start: Number.POSITIVE_INFINITY, volume: 1 },
      { start: '0,amovie=x' as unknown as number, volume: 1 },
      { start: 0, volume: -0.01 },
      { start: 0, volume: 1.01 },
      { start: 0, volume: Number.NaN },
      { start: 0, volume: Number.POSITIVE_INFINITY },
      { start: 0, volume: '1[x]' as unknown as number },
    ]
    for (const bad of badAudio) {
      expect(() => buildHybridArgs(baseOpts({ audio: [{ file: 'a.wav', path: '/tmp/a.wav', start: 0, volume: 1, ...bad }] }))).toThrow()
    }
  })
})

function baseSeqOpts(overrides: Partial<HybridSequenceOptions> = {}): HybridSequenceOptions {
  return {
    clips: [
      { file: 's1.mp4', duration: 3 },
      { file: 's2.mp4', duration: 3 },
      { file: 's3.mp4', duration: 3 },
    ],
    transitions: [
      { kind: 'crossfade', duration: 0.5 },
      { kind: 'crossfade', duration: 0.5 },
    ],
    targetSize: { w: 1080, h: 1920 },
    fps: 30,
    crf: 20,
    out: 'sequence.mp4',
    ...overrides,
  }
}

describe('buildHybridSequenceArgs', () => {
  it('builds a normalized single-clip sequence without transitions or audio', () => {
    const args = buildHybridSequenceArgs(
      baseSeqOpts({ clips: [{ file: 'only.mp4', duration: 3 }], transitions: undefined }),
    )
    expect(args).toEqual([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', 'only.mp4',
      '-filter_complex', '[0:v]fps=30,scale=1080:1920,setsar=1,format=yuv420p,settb=AVTB[c0];[c0]null[v]',
      '-map', '[v]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      '-movflags', '+faststart', '-f', 'mp4', 'sequence.mp4',
    ])
  })

  it('chains symmetric xfade stages and mixes optional audio starting at clips.length', () => {
    const args = buildHybridSequenceArgs(
      baseSeqOpts({
        targetSize: { w: 320, h: 240 },
        crf: 18,
        audio: [{ file: 'vo.wav', path: '/tmp/vo.wav', start: 0.5, volume: 0.8 }],
      }),
    )
    expect(args).toEqual([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', 's1.mp4', '-i', 's2.mp4', '-i', 's3.mp4', '-i', '/tmp/vo.wav',
      '-filter_complex',
      '[0:v]fps=30,scale=320:240,setsar=1,format=yuv420p,settb=AVTB[c0];' +
      '[1:v]fps=30,scale=320:240,setsar=1,format=yuv420p,settb=AVTB[c1];' +
      '[2:v]fps=30,scale=320:240,setsar=1,format=yuv420p,settb=AVTB[c2];' +
      '[c0][c1]xfade=transition=fade:duration=0.5:offset=2.5[x0];' +
      '[x0][c2]xfade=transition=fade:duration=0.5:offset=5[v];' +
      '[3:a]pan=stereo|FL=FL+FC+0.707*SL+0.707*BL|FR=FR+FC+0.707*SR+0.707*BR,aresample=48000,volume=0.8,adelay=500:all=1[a0];' +
      '[a0]amix=inputs=1:normalize=0,apad[mix]',
      '-map', '[v]', '-map', '[mix]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
      '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      '-c:a', 'aac', '-b:a', '192k', '-shortest',
      '-movflags', '+faststart', '-f', 'mp4', 'sequence.mp4',
    ])
  })

  it('fails closed on invalid clips, transition counts, asymmetric/unsupported kinds, overlaps, and encode params', () => {
    expect(() => buildHybridSequenceArgs(baseSeqOpts({ clips: [], transitions: [] }))).toThrow()
    expect(() => buildHybridSequenceArgs(baseSeqOpts({ clips: [{ file: 's1.mp4', duration: 0 }], transitions: [] }))).toThrow()
    expect(() =>
      buildHybridSequenceArgs(baseSeqOpts({ clips: [{ file: 's1.mp4', duration: Number.NaN }], transitions: [] })),
    ).toThrow()

    expect(() =>
      buildHybridSequenceArgs(baseSeqOpts({ clips: [{ file: 'only.mp4', duration: 3 }], transitions: [{ kind: 'crossfade', duration: 0.5 }] })),
    ).toThrow()
    expect(() => buildHybridSequenceArgs(baseSeqOpts({ transitions: undefined }))).toThrow()
    expect(() => buildHybridSequenceArgs(baseSeqOpts({ transitions: [{ kind: 'crossfade', duration: 0.5 }] }))).toThrow()

    const badTrans = [
      { kind: 'wipe', duration: 0.5 },
      { kind: 'crossfade', duration: 0 },
      { kind: 'crossfade', duration: -0.5 },
      { kind: 'crossfade', duration: 0.5, inDuration: 0.25 },
      { kind: 'crossfade', duration: 0.5, direction: 'left' },
      null,
    ]
    for (const t of badTrans) {
      expect(() =>
        buildHybridSequenceArgs(baseSeqOpts({ transitions: [t as never, { kind: 'crossfade', duration: 0.5 }] })),
      ).toThrow()
    }

    // Overlap safety per clip
    expect(() =>
      buildHybridSequenceArgs(
        baseSeqOpts({
          clips: [
            { file: 's1.mp4', duration: 3 },
            { file: 's2.mp4', duration: 1 },
            { file: 's3.mp4', duration: 3 },
          ],
          transitions: [
            { kind: 'crossfade', duration: 0.5 },
            { kind: 'crossfade', duration: 0.5 },
          ],
        }),
      ),
    ).toThrow(/clip 1/i)
    expect(() =>
      buildHybridSequenceArgs(
        baseSeqOpts({
          clips: [
            { file: 's1.mp4', duration: 0.5 },
            { file: 's2.mp4', duration: 3 },
          ],
          transitions: [{ kind: 'crossfade', duration: 0.5 }],
        }),
      ),
    ).toThrow(/clip 0/i)

    expect(() => buildHybridSequenceArgs(baseSeqOpts({ targetSize: { w: 321, h: 240 } }))).toThrow()
    expect(() => buildHybridSequenceArgs(baseSeqOpts({ fps: 0 }))).toThrow()
    expect(() => buildHybridSequenceArgs(baseSeqOpts({ crf: 52 }))).toThrow()
    expect(() =>
      buildHybridSequenceArgs(baseSeqOpts({ audio: [{ file: 'a.wav', path: '/tmp/a.wav', start: -1, volume: 1 }] })),
    ).toThrow()
    expect(() =>
      buildHybridSequenceArgs(baseSeqOpts({ audio: [{ file: 'a.wav', path: '/tmp/a.wav', start: 0, volume: 1.2 }] })),
    ).toThrow()
  })
})

function makeOverlayFrame(w: number, h: number, pixFmt: HybridPixFmt): Buffer {
  const frame = Buffer.alloc(w * h * 4)
  const third = Math.floor(w / 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const off = (y * w + x) * 4
      if (x < third) {
        // Region A: transparent (alpha = 0) with non-zero green payload to prove alpha=0 suppresses RGB
        frame[off] = 0
        frame[off + 1] = 255
        frame[off + 2] = 0
        frame[off + 3] = 0
      } else if (x < third * 2) {
        // Region B: opaque pure red (alpha = 255)
        frame[off] = pixFmt === 'rgba' ? 255 : 0
        frame[off + 1] = 0
        frame[off + 2] = pixFmt === 'bgra' ? 255 : 0
        frame[off + 3] = 255
      } else {
        // Region C: 50% translucent red (alpha = 128)
        frame[off] = pixFmt === 'rgba' ? 255 : 0
        frame[off + 1] = 0
        frame[off + 2] = pixFmt === 'bgra' ? 255 : 0
        frame[off + 3] = 128
      }
    }
  }
  return frame
}

function makeParityOverlayFrame(w: number, h: number): Buffer {
  const frame = Buffer.alloc(w * h * 4) // transparent by default
  for (let y = 1400; y < 1760; y++) {
    for (let x = 0; x < w; x++) {
      const off = (y * w + x) * 4
      // Semi-transparent dark caption strip (bgra)
      frame[off] = 0
      frame[off + 1] = 0
      frame[off + 2] = 0
      frame[off + 3] = 140
    }
  }
  for (let y = 1480; y < 1680; y++) {
    for (let x = 120; x < 960; x++) {
      const off = (y * w + x) * 4
      // Opaque amber bar (R=245, G=158, B=11 -> BGRA)
      frame[off] = 11
      frame[off + 1] = 158
      frame[off + 2] = 245
      frame[off + 3] = 255
    }
  }
  return frame
}

function sampleRgb24(buf: Buffer, width: number, x: number, y: number) {
  const off = (y * width + x) * 3
  return { r: buf[off], g: buf[off + 1], b: buf[off + 2] }
}

describe.skipIf(skip)('hybrid-graph real ffmpeg probes (ADR 0009 Open #1)', () => {
  let dir: string
  let blueFootage: string
  let testsrcFootage: string
  let smallFootage: string
  let toneWav: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dome-hybrid-'))
    blueFootage = join(dir, 'blue-1080.mp4')
    testsrcFootage = join(dir, 'testsrc-1080.mp4')
    smallFootage = join(dir, 'small-64.mp4')
    toneWav = join(dir, 'tone-440.wav')

    ff([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x0000FF:s=1080x1920:r=10:d=0.5',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
      blueFootage,
    ])
    ff([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=10:duration=1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '20',
      testsrcFootage,
    ])
    ff([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      smallFootage,
    ])
    ff([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      toneWav,
    ])
  }, 30_000)

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it.each(['bgra', 'rgba'] as const)('Criterion 1: preserves alpha and channels for %s rawvideo pipe', (pixFmt) => {
    const w = 1080
    const h = 1920
    const frame = makeOverlayFrame(w, h, pixFmt)
    const rawFrames = Buffer.concat(Array.from({ length: 5 }, () => frame))
    const out = join(dir, `alpha-${pixFmt}.mp4`)

    ff(
      buildHybridArgs({
        footage: blueFootage,
        overlay: { width: w, height: h, fps: 10, pixFmt },
        targetSize: { w, h },
        crf: 18,
        audio: [],
        out,
      }),
      rawFrames,
    )

    const decoded = ff([
      '-hide_banner', '-loglevel', 'error',
      '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ]).stdout

    expect(decoded.length).toBe(w * h * 3)

    const regionA = sampleRgb24(decoded, w, 180, 960)
    expect(regionA.b).toBeGreaterThan(200)
    expect(regionA.r).toBeLessThan(30)
    expect(regionA.g).toBeLessThan(35)

    const regionB = sampleRgb24(decoded, w, 540, 960)
    expect(regionB.r).toBeGreaterThan(200)
    expect(regionB.b).toBeLessThan(30)
    expect(regionB.g).toBeLessThan(35)

    const regionC = sampleRgb24(decoded, w, 900, 960)
    expect(regionC.r).toBeGreaterThanOrEqual(90)
    expect(regionC.r).toBeLessThanOrEqual(165)
    expect(regionC.b).toBeGreaterThanOrEqual(90)
    expect(regionC.b).toBeLessThanOrEqual(165)
    expect(regionC.g).toBeLessThan(35)
  }, 30_000)

  it('Criterion 3: achieves >= 38 dB PSNR between 1080p export and 540p proxy using the same filtergraph', () => {
    const w = 1080
    const h = 1920
    const frame = makeParityOverlayFrame(w, h)
    const rawFrames = Buffer.concat(Array.from({ length: 10 }, () => frame))
    const out1080 = join(dir, 'parity-1080.mp4')
    const out540 = join(dir, 'parity-540.mp4')

    ff(
      buildHybridArgs({
        footage: testsrcFootage,
        overlay: { width: w, height: h, fps: 10, pixFmt: 'bgra' },
        targetSize: { w: 1080, h: 1920 },
        crf: 20,
        audio: [],
        out: out1080,
      }),
      rawFrames,
    )
    ff(
      buildHybridArgs({
        footage: testsrcFootage,
        overlay: { width: w, height: h, fps: 10, pixFmt: 'bgra' },
        targetSize: { w: 540, h: 960 },
        crf: 28,
        audio: [],
        out: out540,
      }),
      rawFrames,
    )

    const psnrRun = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-i', out1080, '-i', out540, '-filter_complex', '[0:v]scale=540:960,psnr', '-f', 'null', '-'],
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, timeout: 30_000 },
    )
    expect(psnrRun.status).toBe(0)
    const rawAverage = /average:([\d.]+|inf)/.exec(`${psnrRun.stderr}\n${psnrRun.stdout}`)?.[1]
    expect(rawAverage).toBeDefined()
    const psnr = rawAverage === 'inf' ? Number.POSITIVE_INFINITY : Number(rawAverage)
    expect(psnr).toBeGreaterThanOrEqual(38)
  }, 30_000)

  it('Criterion 4: mixes non-silent 440 Hz audio with bt709 video and supports audio-free output', () => {
    const w = 64
    const h = 64
    const rawFrames = Buffer.alloc(w * h * 4 * 10)
    const outWithAudio = join(dir, 'with-audio.mp4')
    const outNoAudio = join(dir, 'no-audio.mp4')

    ff(
      buildHybridArgs({
        footage: smallFootage,
        overlay: { width: w, height: h, fps: 10, pixFmt: 'bgra' },
        targetSize: { w, h },
        crf: 20,
        audio: [{ file: 'tone-440.wav', path: toneWav, start: 0, volume: 1 }],
        out: outWithAudio,
      }),
      rawFrames,
    )

    const audioStreams = probeStreams(outWithAudio)
    expect(audioStreams.map((s) => s.codec_name)).toEqual(['h264', 'aac'])
    expect(audioStreams[0]).toMatchObject({
      color_space: 'bt709',
      color_transfer: 'bt709',
      color_primaries: 'bt709',
    })

    const volRun = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-i', outWithAudio, '-map', '0:a', '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, timeout: 30_000 },
    )
    expect(volRun.status).toBe(0)
    const meanDb = /mean_volume: (\S+) dB/.exec(volRun.stderr)?.[1]
    expect(meanDb).toBeDefined()
    expect(meanDb === '-inf' ? Number.NEGATIVE_INFINITY : Number(meanDb)).toBeGreaterThan(-40)

    ff(
      buildHybridArgs({
        footage: smallFootage,
        overlay: { width: w, height: h, fps: 10, pixFmt: 'rgba' },
        targetSize: { w, h },
        crf: 20,
        audio: [],
        out: outNoAudio,
      }),
      rawFrames,
    )

    const videoOnlyStreams = probeStreams(outNoAudio)
    expect(videoOnlyStreams.map((s) => s.codec_name)).toEqual(['h264'])
    expect(videoOnlyStreams[0]).toMatchObject({
      color_space: 'bt709',
      color_transfer: 'bt709',
      color_primaries: 'bt709',
    })
  }, 30_000)

  it('A12: cross-fades three 3.0 s solid clips with two 0.5 s transitions to ~8.0 s and blends midpoint yellow', () => {
    const w = 320
    const h = 240
    const makeSolidClip = (name: string, hex: string) => {
      const file = join(dir, name)
      ff([
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `color=c=${hex}:s=${w}x${h}:r=30:d=3`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
        file,
      ])
      return file
    }

    const red = makeSolidClip('seq-red.mp4', '0xff0000')
    const green = makeSolidClip('seq-green.mp4', '0x00ff00')
    const blue = makeSolidClip('seq-blue.mp4', '0x0000ff')
    const out = join(dir, 'seq-crossfade.mp4')

    ff(
      buildHybridSequenceArgs({
        clips: [
          { file: red, duration: 3 },
          { file: green, duration: 3 },
          { file: blue, duration: 3 },
        ],
        transitions: [
          { kind: 'crossfade', duration: 0.5 },
          { kind: 'crossfade', duration: 0.5 },
        ],
        targetSize: { w, h },
        fps: 30,
        crf: 18,
        out,
      }),
    )

    expect(probeFormatDuration(out)).toBeCloseTo(8.0, 1)
    expect(probeStreams(out)[0]).toMatchObject({
      color_space: 'bt709',
      color_transfer: 'bt709',
      color_primaries: 'bt709',
    })

    const sampleAt = (t: number) => {
      const buf = ff([
        '-hide_banner', '-loglevel', 'error',
        '-i', out, '-ss', String(t), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
      ]).stdout
      expect(buf.length).toBe(w * h * 3)
      return sampleRgb24(buf, w, w / 2, h / 2)
    }

    const atRed = sampleAt(0.5)
    expect(atRed.r).toBeGreaterThan(200)
    expect(atRed.g).toBeLessThan(35)
    expect(atRed.b).toBeLessThan(35)

    const atMidpoint = sampleAt(2.75)
    expect(atMidpoint.r).toBeGreaterThan(90)
    expect(atMidpoint.g).toBeGreaterThan(90)
    expect(atMidpoint.b).toBeLessThan(35)

    const atGreen = sampleAt(4.0)
    expect(atGreen.g).toBeGreaterThan(200)
    expect(atGreen.r).toBeLessThan(35)
    expect(atGreen.b).toBeLessThan(35)

    const atBlue = sampleAt(7.5)
    expect(atBlue.b).toBeGreaterThan(200)
    expect(atBlue.r).toBeLessThan(35)
    expect(atBlue.g).toBeLessThan(35)
  }, 30_000)

  it('shortest=1 stops overlay output at the overlay stream length when footage is longer', () => {
    const w = 64
    const h = 64
    const longFootage = join(dir, 'long-4s.mp4')
    ff([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=0x0000FF:s=${w}x${h}:r=30:d=4`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      longFootage,
    ])
    const out = join(dir, 'trimmed-105.mp4')
    const raw105 = Buffer.alloc(w * h * 4 * 105)
    ff(
      buildHybridArgs({
        footage: longFootage,
        overlay: { width: w, height: h, fps: 30, pixFmt: 'bgra' },
        targetSize: { w, h },
        crf: 20,
        audio: [],
        out,
      }),
      raw105,
    )
    const frames = execFileSync(
      'ffprobe',
      ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', out],
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true, timeout: 30_000 },
    ).trim()
    expect(frames).toBe('105')
  }, 30_000)
})

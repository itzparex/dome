import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

type LookPreset = 'clean-tech' | 'warm-film' | 'teal-orange' | 'cold-noir' | 'high-contrast-bw'
type ReframeMode = 'blurred-glass' | 'cover-crop' | 'stacked-split'

type SliceSpec = {
  slices: Array<{ file: string; start: number; duration: number }>
  size?: { w: number; h: number }
  fps?: number
  out?: string
  look?: LookPreset
  reframe?: ReframeMode
  topClip?: string
  bottomClip?: string
  extractVo?: string
  cleanAudio?: boolean
}

type SliceResult = {
  outPath: string
  outFile: string
  width: number
  height: number
  fps: number
  duration: number
  frames: number
  extractVoPath?: string
  extractVoFile?: string
  extractVoDuration?: number
}

type MixDuckedResult = {
  outPath: string
  outFile: string
  duration: number
  cleanVoPath?: string
  cleanVoFile?: string
}

const SCRIPT_PATH = resolve('skills/dome/slice-footage.mjs')
const SCRIPT_URL = new URL('../../skills/dome/slice-footage.mjs', import.meta.url).href

async function loadSliceModule() {
  return (await import(SCRIPT_URL)) as {
    sliceProjectFootage: (opts: { projectDir: string; spec: SliceSpec | string; out?: string }) => Promise<SliceResult>
    mixDuckedAudio: (opts: {
      projectDir: string
      musicFile: string
      voFile: string
      duration: number
      out: string
      cleanVoOut?: string
    }) => Promise<MixDuckedResult>
  }
}

async function loadSliceFootage(): Promise<(opts: { projectDir: string; spec: SliceSpec | string; out?: string }) => Promise<SliceResult>> {
  const mod = await loadSliceModule()
  return mod.sliceProjectFootage
}

const MAX_BUFFER = 32 * 1024 * 1024
const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    timeout: 60_000,
    maxBuffer: MAX_BUFFER,
  })

const ffprobe = (file: string) =>
  JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_BUFFER },
    ),
  ) as {
    streams: Array<{
      codec_type: string
      codec_name: string
      width?: number
      height?: number
      pix_fmt?: string
      r_frame_rate?: string
      avg_frame_rate?: string
      nb_read_frames?: string
      color_primaries?: string
      color_transfer?: string
      color_space?: string
    }>
    format: { duration?: string }
  }

const temps: string[] = []
afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true })
  }
})

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

describe('slice-footage.mjs — validation, containment, ffprobe bounds, and deterministic concat', () => {
  it('rejects empty slices, bad timings, bad fps, and non-even or non-positive size without writing output', async () => {
    const sliceProjectFootage = await loadSliceFootage()
    const dir = makeTemp('dome-slice-val-')
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#38bdf8:s=320x240:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'a.mp4')])

    const badSpecs: SliceSpec[] = [
      { slices: [] },
      { slices: [{ file: 'a.mp4', start: -0.1, duration: 1 }] },
      { slices: [{ file: 'a.mp4', start: Number.NaN, duration: 1 }] },
      { slices: [{ file: 'a.mp4', start: 0, duration: 0 }] },
      { slices: [{ file: 'a.mp4', start: 0, duration: -1 }] },
      { slices: [{ file: 'a.mp4', start: 0, duration: Number.POSITIVE_INFINITY }] },
      { slices: [{ file: '', start: 0, duration: 1 }] },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], fps: 0 },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], fps: -30 },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], fps: Number.NaN },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], size: { w: 1921, h: 1080 } },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], size: { w: 1920, h: 1081 } },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], size: { w: 0, h: 1080 } },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], size: { w: -640, h: 480 } },
      { slices: [{ file: 'a.mp4', start: 0, duration: 1 }], size: { w: 640.5, h: 480 } },
    ]

    for (const spec of badSpecs) {
      await expect(sliceProjectFootage({ projectDir: dir, spec })).rejects.toThrow()
      expect(existsSync(join(dir, 'footage-base.mp4'))).toBe(false)
    }
    expect(readdirSync(dir)).toEqual(['a.mp4'])
  })

  it('enforces strict in-Project containment for slice files and output paths including symlinks', async () => {
    const sliceProjectFootage = await loadSliceFootage()
    const dir = makeTemp('dome-slice-contain-')
    const outsideDir = makeTemp('dome-slice-outside-')

    const insideClip = join(dir, 'inside.mp4')
    const outsideClip = join(outsideDir, 'outside.mp4')
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#22c55e:s=320x240:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', insideClip])
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#ef4444:s=320x240:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', outsideClip])

    symlinkSync(outsideClip, join(dir, 'escape-clip.mp4'))
    symlinkSync(outsideDir, join(dir, 'escape-dir'))
    const outsideOutTarget = join(outsideDir, 'escaped-out.mp4')
    writeFileSync(outsideOutTarget, 'sentinel')
    symlinkSync(outsideOutTarget, join(dir, 'escape-out.mp4'))

    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: '../outside.mp4', start: 0, duration: 1 }] } }),
    ).rejects.toThrow()
    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: outsideClip, start: 0, duration: 1 }] } }),
    ).rejects.toThrow()
    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: 'sub\\inside.mp4', start: 0, duration: 1 }] } }),
    ).rejects.toThrow()
    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: 'escape-clip.mp4', start: 0, duration: 1 }] } }),
    ).rejects.toThrow()
    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: 'escape-dir/outside.mp4', start: 0, duration: 1 }] } }),
    ).rejects.toThrow()
    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: 'missing.mp4', start: 0, duration: 1 }] } }),
    ).rejects.toThrow(/missing\.mp4/)

    for (const badOut of ['../out.mp4', '/tmp/out.mp4', 'sub\\out.mp4', 'escape-out.mp4', 'escape-dir/out.mp4']) {
      await expect(
        sliceProjectFootage({
          projectDir: dir,
          spec: { slices: [{ file: 'inside.mp4', start: 0, duration: 1 }], out: badOut },
        }),
      ).rejects.toThrow()
    }
    expect(readFileSync(outsideOutTarget, 'utf8')).toBe('sentinel')
  })

  it('fails closed via ffprobe when a clip lacks a video stream or window exceeds probed duration, preserving existing files', async () => {
    const sliceProjectFootage = await loadSliceFootage()
    const dir = makeTemp('dome-slice-probe-')

    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#38bdf8:s=320x240:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'short-clip.mp4')])
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', join(dir, 'audio-only.mp4')])

    const existingOut = join(dir, 'footage-base.mp4')
    writeFileSync(existingOut, 'existing-content')

    await expect(
      sliceProjectFootage({
        projectDir: dir,
        spec: { slices: [{ file: 'audio-only.mp4', start: 0, duration: 1 }] },
      }),
    ).rejects.toThrow(/audio-only\.mp4/)

    await expect(
      sliceProjectFootage({
        projectDir: dir,
        spec: { slices: [{ file: 'short-clip.mp4', start: 1.5, duration: 0.6 }] }, // 2.1 > 2.0 + 0.05
      }),
    ).rejects.toThrow(/short-clip\.mp4/)

    expect(readFileSync(existingOut, 'utf8')).toBe('existing-content')
    expect(readdirSync(dir).some((f) => f.includes('.tmp'))).toBe(false)
  })

  it('normalizes mixed-resolution/framerate clips into deterministic CFR BT.709 H.264 MP4 via API and CLI', async () => {
    const sliceProjectFootage = await loadSliceFootage()
    const dir = makeTemp('dome-slice-ok-')
    mkdirSync(join(dir, 'clips'), { recursive: true })

    // Clip 1: 640x360 @ 25 fps, 3s
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:d=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      join(dir, 'clips', 'part1.mp4'),
    ])
    // Clip 2: 720x1280 portrait @ 60 fps, 3s (triggers #07080B pillarbox padding)
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=#f0a726:s=720x1280:r=60:d=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      join(dir, 'clips', 'part2.mp4'),
    ])

    const spec: SliceSpec = {
      size: { w: 1280, h: 720 },
      fps: 30,
      slices: [
        { file: 'clips/part1.mp4', start: 0.5, duration: 1.5 },
        { file: 'clips/part2.mp4', start: 0.5, duration: 2.0 },
      ],
    }

    const res = await sliceProjectFootage({ projectDir: dir, spec })
    expect(res.outFile).toBe('footage-base.mp4')
    expect(res.width).toBe(1280)
    expect(res.height).toBe(720)
    expect(res.fps).toBe(30)
    expect(res.frames).toBe(105)
    expect(existsSync(res.outPath)).toBe(true)
    expect(readdirSync(dir).some((f) => f.includes('.tmp'))).toBe(false)

    const info = ffprobe(res.outPath)
    const v = info.streams.find((s) => s.codec_type === 'video')
    expect(v).toMatchObject({
      codec_name: 'h264',
      width: 1280,
      height: 720,
      pix_fmt: 'yuv420p',
      r_frame_rate: '30/1',
      avg_frame_rate: '30/1',
      nb_read_frames: '105',
      color_primaries: 'bt709',
      color_transfer: 'bt709',
      color_space: 'bt709',
    })
    expect(Number(info.format.duration)).toBeCloseTo(3.5, 2)

    // Verify pillarbox border color on frame 65 (inside portrait part2 slice) is dark #07080B
    const px = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-i', res.outPath, '-vf', 'select=eq(n\\,65),crop=2:2:8:8', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { maxBuffer: MAX_BUFFER },
    )
    expect(px[0]).toBeLessThan(20)
    expect(px[1]).toBeLessThan(20)
    expect(px[2]).toBeLessThan(25)

    // CLI invocation with default 1920x1080 and explicit --out
    const specFile = join(dir, 'slice-spec.json')
    writeFileSync(specFile, JSON.stringify({ slices: [{ file: 'clips/part1.mp4', start: 0, duration: 1.5 }] }))
    const cliOk = spawnSync('node', [SCRIPT_PATH, '--project', dir, '--spec', specFile, '--out', 'cli-base.mp4'], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(cliOk.status, cliOk.stderr).toBe(0)
    const cliInfo = ffprobe(join(dir, 'cli-base.mp4')).streams.find((s) => s.codec_type === 'video')
    expect(cliInfo).toMatchObject({
      width: 1920,
      height: 1080,
      r_frame_rate: '30/1',
      nb_read_frames: '45',
    })

    // CLI fails cleanly on bad spec without writing partial output
    const badSpecFile = join(dir, 'bad-spec.json')
    writeFileSync(badSpecFile, JSON.stringify({ slices: [] }))
    const cliFail = spawnSync('node', [SCRIPT_PATH, '--project', dir, '--spec', badSpecFile, '--out', 'should-not-exist.mp4'], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(cliFail.status).not.toBe(0)
    expect(existsSync(join(dir, 'should-not-exist.mp4'))).toBe(false)
  }, 60_000)
})

describe('slice-footage.mjs — non-destructive safety, look presets, reframe modes, extractVo, and ducked audio mixing', () => {
  const maxVolumeDb = (file: string): number => {
    const res = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    const combined = `${res.stderr ?? ''}\n${res.stdout ?? ''}`
    const m = /max_volume:\s*([-\d.]+|-inf)\s*dB/i.exec(combined)
    expect(m, `volumedetect output:\n${combined}`).not.toBeNull()
    return m![1].toLowerCase() === '-inf' ? Number.NEGATIVE_INFINITY : Number(m![1])
  }

  it('rejects outputs colliding with any input file realpath and fails closed on unknown look or reframe values', async () => {
    const { sliceProjectFootage, mixDuckedAudio } = await loadSliceModule()
    const dir = makeTemp('dome-slice-nondestruct-')
    const rawClip = join(dir, 'raw.mp4')
    const music = join(dir, 'music.wav')
    const vo = join(dir, 'vo.wav')

    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#38bdf8:s=320x240:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', rawClip])
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2', '-c:a', 'pcm_s16le', music])
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:a', 'pcm_s16le', vo])

    const rawBefore = readFileSync(rawClip)
    const musicBefore = readFileSync(music)
    const voBefore = readFileSync(vo)

    symlinkSync(rawClip, join(dir, 'alias-raw.mp4'))
    symlinkSync(vo, join(dir, 'alias-vo.wav'))

    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: 'raw.mp4', start: 0, duration: 1 }], out: 'raw.mp4' } }),
    ).rejects.toThrow(/overwrite|input|collision/i)
    await expect(
      sliceProjectFootage({ projectDir: dir, spec: { slices: [{ file: 'raw.mp4', start: 0, duration: 1 }], out: 'alias-raw.mp4' } }),
    ).rejects.toThrow(/overwrite|input|collision/i)
    await expect(
      sliceProjectFootage({
        projectDir: dir,
        spec: { slices: [{ file: 'raw.mp4', start: 0, duration: 1 }], extractVo: 'raw.mp4' },
      }),
    ).rejects.toThrow(/overwrite|input|collision/i)

    // Unknown look / reframe (including Object prototype property names) fail closed
    for (const badLook of ['neon-slop', 'toString', 'constructor']) {
      await expect(
        sliceProjectFootage({
          projectDir: dir,
          spec: { slices: [{ file: 'raw.mp4', start: 0, duration: 1 }], look: badLook as LookPreset },
        }),
      ).rejects.toThrow(/Invalid look/i)
    }
    await expect(
      sliceProjectFootage({
        projectDir: dir,
        spec: { slices: [{ file: 'raw.mp4', start: 0, duration: 1 }], reframe: 'stretch' as ReframeMode },
      }),
    ).rejects.toThrow(/reframe/i)

    // mixDuckedAudio refuses colliding outputs
    await expect(
      mixDuckedAudio({ projectDir: dir, musicFile: 'music.wav', voFile: 'vo.wav', duration: 2, out: 'music.wav' }),
    ).rejects.toThrow(/overwrite|input|collision/i)
    await expect(
      mixDuckedAudio({ projectDir: dir, musicFile: 'music.wav', voFile: 'vo.wav', duration: 2, out: 'alias-vo.wav' }),
    ).rejects.toThrow(/overwrite|input|collision/i)
    await expect(
      mixDuckedAudio({
        projectDir: dir,
        musicFile: 'music.wav',
        voFile: 'vo.wav',
        duration: 2,
        out: 'mix.wav',
        cleanVoOut: 'vo.wav',
      }),
    ).rejects.toThrow(/overwrite|input|collision/i)

    expect(readFileSync(rawClip).equals(rawBefore)).toBe(true)
    expect(readFileSync(music).equals(musicBefore)).toBe(true)
    expect(readFileSync(vo).equals(voBefore)).toBe(true)
  })

  it('applies all 5 look presets cleanly into BT.709 H.264 MP4 with exact CFR frame count', async () => {
    const { sliceProjectFootage } = await loadSliceModule()
    const dir = makeTemp('dome-slice-look-')
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'src.mp4')])

    const looks: LookPreset[] = ['clean-tech', 'warm-film', 'teal-orange', 'cold-noir', 'high-contrast-bw']
    for (const look of looks) {
      const res = await sliceProjectFootage({
        projectDir: dir,
        spec: {
          size: { w: 640, h: 360 },
          fps: 30,
          look,
          out: `out-${look}.mp4`,
          slices: [{ file: 'src.mp4', start: 0, duration: 1.5 }],
        },
      })
      expect(res.frames).toBe(45)
      const v = ffprobe(res.outPath).streams.find((s) => s.codec_type === 'video')
      expect(v).toMatchObject({
        codec_name: 'h264',
        width: 640,
        height: 360,
        r_frame_rate: '30/1',
        nb_read_frames: '45',
        color_primaries: 'bt709',
        color_transfer: 'bt709',
        color_space: 'bt709',
      })
    }

    // Verify high-contrast-bw produces monochrome pixels (R ~= G ~= B)
    const px = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-i', join(dir, 'out-high-contrast-bw.mp4'), '-vf', 'select=eq(n\\,10),crop=4:4:80:80', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
      { maxBuffer: MAX_BUFFER },
    )
    expect(Math.abs(px[0] - px[1])).toBeLessThanOrEqual(4)
    expect(Math.abs(px[1] - px[2])).toBeLessThanOrEqual(4)

    // CLI --look works too
    const specFile = join(dir, 'spec.json')
    writeFileSync(specFile, JSON.stringify({ size: { w: 640, h: 360 }, fps: 30, slices: [{ file: 'src.mp4', start: 0, duration: 1.0 }] }))
    const cliLook = spawnSync('node', [SCRIPT_PATH, '--project', dir, '--spec', specFile, '--look', 'teal-orange', '--out', 'cli-look.mp4'], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(cliLook.status, cliLook.stderr).toBe(0)
    expect(ffprobe(join(dir, 'cli-look.mp4')).streams.find((s) => s.codec_type === 'video')?.nb_read_frames).toBe('30')
  }, 60_000)

  it('reframes 16:9 clip to 9:16 1080x1920 across blurred-glass, cover-crop, and stacked-split (crop fallback & topClip/bottomClip)', async () => {
    const { sliceProjectFootage } = await loadSliceModule()
    const dir = makeTemp('dome-slice-reframe-')

    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'wide.mp4')])
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#ef4444:s=640x360:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'top.mp4')])
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#38bdf8:s=640x360:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'bot.mp4')])

    for (const reframe of ['blurred-glass', 'cover-crop', 'stacked-split'] as const) {
      const res = await sliceProjectFootage({
        projectDir: dir,
        spec: {
          size: { w: 1080, h: 1920 },
          fps: 30,
          reframe,
          out: `reframe-${reframe}.mp4`,
          slices: [{ file: 'wide.mp4', start: 0, duration: 1.0 }],
        },
      })
      expect(res.width).toBe(1080)
      expect(res.height).toBe(1920)
      expect(res.frames).toBe(30)
      const v = ffprobe(res.outPath).streams.find((s) => s.codec_type === 'video')
      expect(v).toMatchObject({ width: 1080, height: 1920, nb_read_frames: '30', color_primaries: 'bt709' })
    }

    // stacked-split with explicit topClip & bottomClip places distinct top/bottom content cleanly
    const splitSpec = join(dir, 'split-spec.json')
    writeFileSync(
      splitSpec,
      JSON.stringify({
        size: { w: 1080, h: 1920 },
        fps: 30,
        reframe: 'stacked-split',
        topClip: 'top.mp4',
        bottomClip: 'bot.mp4',
        slices: [{ file: 'wide.mp4', start: 0, duration: 1.0 }],
      }),
    )
    const cliSplit = spawnSync('node', [SCRIPT_PATH, '--project', dir, '--spec', splitSpec, '--out', 'split-pair.mp4'], {
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(cliSplit.status, cliSplit.stderr).toBe(0)
    const splitPx = execFileSync(
      'ffmpeg',
      [
        '-v', 'error', '-i', join(dir, 'split-pair.mp4'),
        '-filter_complex', '[0:v]select=eq(n\\,10),split=2[t][b];[t]crop=2:2:540:300[tc];[b]crop=2:2:540:1500[bc];[tc][bc]vstack',
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
      ],
      { maxBuffer: MAX_BUFFER },
    )
    // Top region should be predominantly red (#ef4444), bottom region predominantly blue (#38bdf8)
    expect(splitPx[0]).toBeGreaterThan(180)
    expect(splitPx[2]).toBeLessThan(110)
    const botIdx = 2 * 2 * 3 // second 2x2 block starts at row 2
    expect(splitPx[botIdx + 2]).toBeGreaterThan(180)
    expect(splitPx[botIdx]).toBeLessThan(110)
  }, 60_000)

  it('extracts frame-synced concatenated audio via --extract-vo / extractVo (with anullsrc for muted slices + cleanAudio)', async () => {
    const { sliceProjectFootage } = await loadSliceModule()
    const dir = makeTemp('dome-slice-extract-vo-')

    // Slice 1: video + 440 Hz audio (2s)
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=#38bdf8:s=320x240:r=30:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      join(dir, 'with-audio.mp4'),
    ])
    // Slice 2: muted video-only (2s)
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=#f0a726:s=320x240:r=30:d=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      join(dir, 'muted.mp4'),
    ])

    const res = await sliceProjectFootage({
      projectDir: dir,
      spec: {
        size: { w: 640, h: 360 },
        fps: 30,
        out: 'base.mp4',
        extractVo: 'vo-extracted.m4a',
        cleanAudio: true,
        slices: [
          { file: 'with-audio.mp4', start: 0, duration: 1.5 },
          { file: 'muted.mp4', start: 0, duration: 1.5 },
        ],
      },
    })

    expect(res.frames).toBe(90)
    expect(res.extractVoFile).toBe('vo-extracted.m4a')
    expect(existsSync(join(dir, 'vo-extracted.m4a'))).toBe(true)

    const voInfo = ffprobe(join(dir, 'vo-extracted.m4a'))
    const aStream = voInfo.streams.find((s) => s.codec_type === 'audio')
    expect(aStream).toBeDefined()
    expect(Number(voInfo.format.duration)).toBeCloseTo(3.0, 1)
    expect(maxVolumeDb(join(dir, 'vo-extracted.m4a'))).toBeGreaterThan(-40)
  }, 60_000)

  it('mixDuckedAudio and CLI --duck-music produce valid non-silent mixed audio with afade + sidechaincompress and cleanVoOut', async () => {
    const { mixDuckedAudio } = await loadSliceModule()
    const dir = makeTemp('dome-slice-duck-')

    const musicPath = join(dir, 'music-bed.wav')
    const voPath = join(dir, 'vo-host.wav')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=4', '-c:a', 'pcm_s16le', musicPath])
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.5', '-c:a', 'pcm_s16le', voPath])
    const musicBefore = readFileSync(musicPath)
    const voBefore = readFileSync(voPath)

    const apiMix = await mixDuckedAudio({
      projectDir: dir,
      musicFile: 'music-bed.wav',
      voFile: 'vo-host.wav',
      duration: 3.5,
      out: 'mixed-audio.m4a',
      cleanVoOut: 'vo-clean.wav',
    })

    expect(apiMix.outFile).toBe('mixed-audio.m4a')
    expect(apiMix.cleanVoFile).toBe('vo-clean.wav')
    expect(existsSync(join(dir, 'mixed-audio.m4a'))).toBe(true)
    expect(existsSync(join(dir, 'vo-clean.wav'))).toBe(true)
    expect(Number(ffprobe(join(dir, 'mixed-audio.m4a')).format.duration)).toBeCloseTo(3.5, 1)
    expect(maxVolumeDb(join(dir, 'mixed-audio.m4a'))).toBeGreaterThan(-30)
    expect(maxVolumeDb(join(dir, 'vo-clean.wav'))).toBeGreaterThan(-30)

    // CLI --duck-music -> .mp3
    const cliDuck = spawnSync(
      'node',
      [
        SCRIPT_PATH,
        '--project', dir,
        '--duck-music', 'music-bed.wav',
        '--vo', 'vo-host.wav',
        '--duration', '3.0',
        '--out', 'cli-mixed.mp3',
      ],
      { encoding: 'utf8', timeout: 60_000 },
    )
    expect(cliDuck.status, cliDuck.stderr).toBe(0)
    expect(existsSync(join(dir, 'cli-mixed.mp3'))).toBe(true)
    expect(Number(ffprobe(join(dir, 'cli-mixed.mp3')).format.duration)).toBeCloseTo(3.0, 1)
    expect(maxVolumeDb(join(dir, 'cli-mixed.mp3'))).toBeGreaterThan(-30)

    // Inputs untouched
    expect(readFileSync(musicPath).equals(musicBefore)).toBe(true)
    expect(readFileSync(voPath).equals(voBefore)).toBe(true)
  }, 60_000)

  it('mixDuckedAudio preserves exact requested duration when voFile is longer than duration (with and without cleanVoOut)', async () => {
    const { mixDuckedAudio } = await loadSliceModule()
    const dir = makeTemp('dome-slice-duck-longvo-')

    const musicPath = join(dir, 'music-short.wav')
    const voPath = join(dir, 'vo-long.wav')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2.0', '-c:a', 'pcm_s16le', musicPath])
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.0', '-c:a', 'pcm_s16le', voPath])

    const wavMix = await mixDuckedAudio({
      projectDir: dir,
      musicFile: 'music-short.wav',
      voFile: 'vo-long.wav',
      duration: 3.5,
      out: 'mix-no-clean.wav',
    })
    expect(wavMix.duration).toBeGreaterThanOrEqual(3.45)
    expect(wavMix.duration).toBeLessThanOrEqual(3.60)
    expect(Number(ffprobe(wavMix.outPath).format.duration)).toBeGreaterThanOrEqual(3.45)
    expect(Number(ffprobe(wavMix.outPath).format.duration)).toBeLessThanOrEqual(3.60)

    const m4aMix = await mixDuckedAudio({
      projectDir: dir,
      musicFile: 'music-short.wav',
      voFile: 'vo-long.wav',
      duration: 3.5,
      out: 'mix-with-clean.m4a',
      cleanVoOut: 'vo-clean-out.wav',
    })
    expect(m4aMix.duration).toBeGreaterThanOrEqual(3.45)
    expect(m4aMix.duration).toBeLessThanOrEqual(3.60)
    expect(Number(ffprobe(m4aMix.outPath).format.duration)).toBeGreaterThanOrEqual(3.45)
    expect(Number(ffprobe(m4aMix.outPath).format.duration)).toBeLessThanOrEqual(3.60)
    expect(Number(ffprobe(m4aMix.cleanVoPath!).format.duration)).toBeGreaterThanOrEqual(4.9)
  }, 60_000)
})

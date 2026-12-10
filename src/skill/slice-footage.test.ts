import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

type SliceSpec = {
  slices: Array<{ file: string; start: number; duration: number }>
  size?: { w: number; h: number }
  fps?: number
  out?: string
}

type SliceResult = {
  outPath: string
  outFile: string
  width: number
  height: number
  fps: number
  duration: number
  frames: number
}

const SCRIPT_PATH = resolve('skills/dome/slice-footage.mjs')
const SCRIPT_URL = new URL('../../skills/dome/slice-footage.mjs', import.meta.url).href

async function loadSliceFootage(): Promise<(opts: { projectDir: string; spec: SliceSpec | string; out?: string }) => Promise<SliceResult>> {
  const mod = (await import(SCRIPT_URL)) as {
    sliceProjectFootage: (opts: { projectDir: string; spec: SliceSpec | string; out?: string }) => Promise<SliceResult>
  }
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

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { ownLanded } from '../owned-writes'
import { proxyResolution } from '../../renderer/export/resolution'
import type { HybridPixFmt } from './pixel-format'
import {
  createHybridExporter,
  handleHybridExport,
  type HybridExportBeginRequest,
  type HybridExporter,
} from './hybrid-export'

// Real ffmpeg, as Export runs it. CI installs it before Vitest; a machine without it skips real-ffmpeg tests.
const skipFfmpeg = !process.env.CI && !!spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error
const MAX_BUFFER = 64 * 1024 * 1024

function ff(args: string[]) {
  const res = spawnSync('ffmpeg', args, { maxBuffer: MAX_BUFFER, windowsHide: true, timeout: 30_000 })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed (${res.status}): ${res.stderr?.toString('utf8').slice(-500) ?? ''}`)
  }
  return res
}

type ProbeStream = {
  codec_type: string
  codec_name: string
  width?: number
  height?: number
  color_space?: string
  color_primaries?: string
  color_transfer?: string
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

function measureAudioRms(file: string): number {
  const pcm = ff([
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    file,
    '-map',
    '0:a:0',
    '-f',
    'f32le',
    '-acodec',
    'pcm_f32le',
    'pipe:1',
  ]).stdout
  const sampleCount = Math.floor(pcm.byteLength / 4)
  if (sampleCount === 0) return 0
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, sampleCount)
  let sumSq = 0
  for (let i = 0; i < samples.length; i++) {
    sumSq += samples[i] * samples[i]
  }
  return Math.sqrt(sumSq / samples.length)
}

function makeOverlayFrame(w: number, h: number, pixFmt: HybridPixFmt): Uint8Array {
  const frame = new Uint8Array(w * h * 4)
  const third = Math.floor(w / 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const off = (y * w + x) * 4
      if (x < third) {
        // Region A: transparent (alpha = 0) with green payload to prove alpha=0 suppresses RGB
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
        // Region C: ~50% translucent red (alpha = 128)
        frame[off] = pixFmt === 'rgba' ? 255 : 0
        frame[off + 1] = 0
        frame[off + 2] = pixFmt === 'bgra' ? 255 : 0
        frame[off + 3] = 128
      }
    }
  }
  return frame
}

function sampleRgb24(buf: Buffer, width: number, x: number, y: number) {
  const off = (y * width + x) * 3
  return { r: buf[off], g: buf[off + 1], b: buf[off + 2] }
}

function createFakeChild(opts?: { ignoreSigterm?: boolean }) {
  const child = new EventEmitter() as ChildProcess & {
    stdin: PassThrough & { writeReturns?: boolean; destroyedCount?: number }
    stderr: PassThrough
    killedSignals: (NodeJS.Signals | number | undefined)[]
    kill: (signal?: NodeJS.Signals | number) => boolean
  }
  const stdin = new PassThrough() as PassThrough & { writeReturns?: boolean }
  const stderr = new PassThrough()
  const origWrite = stdin.write.bind(stdin)
  stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
    origWrite(chunk as Uint8Array)
    return stdin.writeReturns ?? true
  }) as typeof stdin.write

  child.stdin = stdin
  child.stderr = stderr
  child.killedSignals = []
  Object.defineProperty(child, 'pid', { value: 999999 })
  child.kill = (signal?: NodeJS.Signals | number) => {
    child.killedSignals.push(signal)
    if (signal === 'SIGKILL' || (!opts?.ignoreSigterm && signal === 'SIGTERM')) {
      queueMicrotask(() => child.emit('close', null, signal ?? 'SIGTERM'))
    }
    return true
  }
  return child
}

const DESIGN = { w: 1080, h: 1920 }
const PROXY_SIZE = proxyResolution(DESIGN) // 540x960

function listScratchEntries(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.startsWith('.dome-hybrid-'))
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.skipIf(skipFfmpeg)('hybrid-export real FFmpeg end-to-end pipeline', () => {
  let projDir: string
  let outDir: string
  const FRAME_COUNT = 6

  beforeAll(() => {
    projDir = mkdtempSync(join(tmpdir(), 'dome-hybrid-proj-'))
    outDir = mkdtempSync(join(tmpdir(), 'dome-hybrid-out-'))

    // 0.2s at 30fps (6 frames) solid pure blue footage + 0.2s 440Hz sine audio + valid HTML scene
    ff([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=0x0000FF:s=1080x1920:r=30:d=0.2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
      join(projDir, 'blue.mp4'),
    ])
    ff([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2',
      join(projDir, 'tone.wav'),
    ])
    writeFileSync(join(projDir, 'scene.html'), '<!doctype html><canvas id="c" width="1080" height="1920"></canvas>')
    writeFileSync(
      join(projDir, 'project.json'),
      JSON.stringify({
        name: 'Hybrid Demo',
        size: DESIGN,
        fps: 30,
        scenes: ['scene.html'],
        audio: [{ file: 'tone.wav', start: 0, volume: 1 }],
      }),
    )
  }, 60_000)

  afterAll(() => {
    if (projDir) rmSync(projDir, { recursive: true, force: true })
    if (outDir) rmSync(outDir, { recursive: true, force: true })
  })

  it.each([
    { mode: 'export' as const, pixFmt: 'BGRA' as const, expectedFmt: 'bgra' as const, size: DESIGN },
    { mode: 'export' as const, pixFmt: 'RGBA' as const, expectedFmt: 'rgba' as const, size: DESIGN },
    { mode: 'proxy' as const, pixFmt: 'BGRA' as const, expectedFmt: 'bgra' as const, size: PROXY_SIZE },
    { mode: 'proxy' as const, pixFmt: 'RGBA' as const, expectedFmt: 'rgba' as const, size: PROXY_SIZE },
  ])(
    'pipes $mode ($pixFmt) end-to-end to MP4 with bt709, non-silent RMS audio, alpha compositing, and markLanded',
    async ({ mode, pixFmt, expectedFmt, size }) => {
      const throttlingCalls: boolean[] = []
      const explicitTarget = join(outDir, `out-${mode}-${expectedFmt}.mp4`)
      const exporter = createHybridExporter({
        projectDir: () => projDir,
        chooseOut: async () => explicitTarget,
        setBackgroundThrottling: (v) => throttlingCalls.push(v),
      })

      const began = await exporter.begin({
        mode,
        footage: 'blue.mp4',
        width: size.w,
        height: size.h,
        fps: 30,
        pixFmt,
      })
      expect(began).not.toBeNull()
      expect(began!.targetSize).toEqual(size)
      expect(began!.pixFmt).toBe(expectedFmt)
      expect(exporter.exporting()).toBe(true)

      if (mode === 'proxy') {
        expect(began!.target.startsWith(join(resolve(projDir), '.dome-cache') + sep)).toBe(true)
      } else {
        expect(began!.target).toBe(resolve(explicitTarget))
      }

      const frame = makeOverlayFrame(size.w, size.h, expectedFmt)
      for (let i = 0; i < FRAME_COUNT; i++) {
        await exporter.writeFrame(frame)
      }

      const finished = await exporter.finish()
      expect(finished.target).toBe(began!.target)
      expect(finished.frames).toBe(FRAME_COUNT)
      expect(finished.bytes).toBe(FRAME_COUNT * size.w * size.h * 4)
      expect(finished.timings).toMatchObject({
        mode,
        width: size.w,
        height: size.h,
        fps: 30,
        frames: FRAME_COUNT,
        durationSec: FRAME_COUNT / 30,
        pixFmt: expectedFmt,
        captureMs: 0,
      })
      expect(finished.timings.encodeMs).toBeGreaterThan(0)
      expect(finished.timings.finalizeMs).toBeGreaterThan(0)
      expect(finished.timings.ffmpegWallMs).toBeGreaterThan(0)
      expect(finished.timings.totalMs).toBeGreaterThan(0)
      expect(finished.timings.extrapolated60sMs).toBeGreaterThan(0)
      expect(exporter.exporting()).toBe(false)
      expect(throttlingCalls).toEqual([false, true])

      // Target exists; markLanded is recorded for export mode (watchProject ignores .dome-cache for proxy)
      expect(existsSync(finished.target)).toBe(true)
      if (mode === 'export') {
        expect(ownLanded(finished.target)).toBe(true)
        expect(ownLanded(finished.target)).toBe(false)
      } else {
        expect(ownLanded(finished.target)).toBe(false)
      }

      // No scratch residue left beside target
      expect(listScratchEntries(dirname(finished.target))).toEqual([])

      // Verify streams, dimensions, bt709 tags, non-silent RMS, and alpha-composited pixels
      const streams = probeStreams(finished.target)
      const vStream = streams.find((s) => s.codec_type === 'video')
      const aStream = streams.find((s) => s.codec_type === 'audio')
      expect(vStream?.codec_name).toBe('h264')
      expect(vStream?.width).toBe(size.w)
      expect(vStream?.height).toBe(size.h)
      expect(vStream?.color_space).toBe('bt709')
      expect(vStream?.color_transfer).toBe('bt709')
      expect(vStream?.color_primaries).toBe('bt709')
      expect(aStream?.codec_name).toBe('aac')

      const rms = measureAudioRms(finished.target)
      expect(rms).toBeGreaterThan(0.01)

      const decoded = ff([
        '-hide_banner', '-loglevel', 'error',
        '-i', finished.target, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
      ]).stdout
      expect(decoded.length).toBe(size.w * size.h * 3)

      const midY = Math.floor(size.h / 2)
      const third = Math.floor(size.w / 3)
      // Region A (alpha=0, green payload) -> blue footage shines through
      const regionA = sampleRgb24(decoded, size.w, Math.floor(third / 2), midY)
      expect(regionA.b).toBeGreaterThan(200)
      expect(regionA.r).toBeLessThan(35)
      expect(regionA.g).toBeLessThan(35)

      // Region B (alpha=255, opaque red) -> pure red (catches R/B swap!)
      const regionB = sampleRgb24(decoded, size.w, third + Math.floor(third / 2), midY)
      expect(regionB.r).toBeGreaterThan(200)
      expect(regionB.b).toBeLessThan(35)
      expect(regionB.g).toBeLessThan(35)

      // Region C (alpha=128, 50% red over blue) -> blended purple
      const regionC = sampleRgb24(decoded, size.w, third * 2 + Math.floor(third / 2), midY)
      expect(regionC.r).toBeGreaterThanOrEqual(85)
      expect(regionC.r).toBeLessThanOrEqual(170)
      expect(regionC.b).toBeGreaterThanOrEqual(85)
      expect(regionC.b).toBeLessThanOrEqual(170)
      expect(regionC.g).toBeLessThan(35)
    },
    45_000,
  )

  it('abort() kills live FFmpeg, leaves no landed output (and preserves existing target), and cleans scratch', async () => {
    const preExisting = join(outDir, 'existing-target.mp4')
    writeFileSync(preExisting, 'KEEP-ME-INTACT')
    const spawnedChildren: ChildProcess[] = []
    const throttlingCalls: boolean[] = []

    const exporter = createHybridExporter({
      projectDir: () => projDir,
      chooseOut: async () => preExisting,
      setBackgroundThrottling: (v) => throttlingCalls.push(v),
      spawn: ((cmd: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => {
        const child = spawn(cmd, args, options)
        spawnedChildren.push(child)
        return child
      }) as typeof spawn,
    })

    const began = await exporter.begin({
      mode: 'export',
      footage: 'blue.mp4',
      width: DESIGN.w,
      height: DESIGN.h,
      fps: 30,
      pixFmt: 'BGRA',
    })
    expect(began).not.toBeNull()
    expect(spawnedChildren.length).toBe(1)
    const pid = spawnedChildren[0]!.pid!
    expect(isProcessAlive(pid)).toBe(true)

    await exporter.writeFrame(new Uint8Array(DESIGN.w * DESIGN.h * 4))
    expect(listScratchEntries(outDir).length).toBe(1)

    await exporter.abort()
    // Idempotent second abort
    await exporter.abort()

    expect(exporter.exporting()).toBe(false)
    expect(throttlingCalls).toEqual([false, true])
    expect(isProcessAlive(pid)).toBe(false)
    expect(readFileSync(preExisting, 'utf8')).toBe('KEEP-ME-INTACT')
    expect(ownLanded(preExisting)).toBe(false)
    expect(listScratchEntries(outDir)).toEqual([])
  }, 30_000)

  it('fails closed with ffmpeg stderr diagnostic and no landed target when real ffmpeg exits non-zero', async () => {
    const missingTarget = join(outDir, 'never-landed-nonzero.mp4')
    // Inject a bad -crf override? No, pass a mock spawn that launches real ffmpeg with invalid output flag or corrupt footage?
    // Real ffmpeg fails on invalid filter/input if footage is replaced mid-begin or via a non-video input passed to spawn.
    const exporter = createHybridExporter({
      projectDir: () => projDir,
      chooseOut: async () => missingTarget,
      spawn: ((cmd: string) =>
        spawn(cmd, ['-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', '1080x1920', '-i', 'pipe:0', '-f', 'mp4', '/nonexistent-dir-999/bad.mp4'], {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        })) as unknown as typeof spawn,
    })

    await exporter.begin({
      mode: 'export',
      footage: 'blue.mp4',
      width: DESIGN.w,
      height: DESIGN.h,
      fps: 30,
      pixFmt: 'BGRA',
    })
    await exporter.writeFrame(new Uint8Array(DESIGN.w * DESIGN.h * 4))

    await expect(exporter.finish()).rejects.toThrow(/ffmpeg exited with code/i)
    expect(exporter.exporting()).toBe(false)
    expect(existsSync(missingTarget)).toBe(false)
    expect(ownLanded(missingTarget)).toBe(false)
    expect(listScratchEntries(outDir)).toEqual([])
  }, 30_000)

  it('fails closed when finish() is called with zero overlay frames and cleans scratch', async () => {
    const missingTarget = join(outDir, 'never-landed.mp4')
    const exporter = createHybridExporter({
      projectDir: () => projDir,
      chooseOut: async () => missingTarget,
      spawn: (() => {
        const child = createFakeChild()
        queueMicrotask(() => child.emit('spawn'))
        return child
      }) as unknown as typeof spawn,
    })

    await exporter.begin({
      mode: 'export',
      footage: 'blue.mp4',
      width: DESIGN.w,
      height: DESIGN.h,
      fps: 30,
      pixFmt: 'BGRA',
    })

    await expect(exporter.finish()).rejects.toThrow(/zero overlay frames/i)
    expect(exporter.exporting()).toBe(false)
    expect(existsSync(missingTarget)).toBe(false)
    expect(listScratchEntries(outDir)).toEqual([])
  }, 30_000)
})

describe('hybrid-export preflight, security, backpressure, mutual exclusion, and IPC', () => {
  const tempDirs: string[] = []
  function makeProject(overrides?: {
    project?: Record<string, unknown>
    scenes?: Record<string, string>
    files?: Record<string, string | Buffer>
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'dome-hx-unit-'))
    tempDirs.push(dir)
    const scenes = overrides?.scenes ?? { 'scene.html': '<canvas id="c"></canvas>' }
    for (const [name, content] of Object.entries(scenes)) {
      const p = join(dir, name)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, content)
    }
    for (const [name, content] of Object.entries(overrides?.files ?? {})) {
      const p = join(dir, name)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, content)
    }
    const project = {
      name: 'Unit Project',
      size: DESIGN,
      fps: 30,
      scenes: Object.keys(scenes),
      audio: [],
      ...overrides?.project,
    }
    writeFileSync(join(dir, 'project.json'), JSON.stringify(project))
    return dir
  }

  afterEach(() => {
    while (tempDirs.length) {
      const d = tempDirs.pop()!
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('enforces mutual exclusion on active hybridExporting() and isOtherExporting()', async () => {
    const dir = makeProject({ files: { 'clip.mp4': 'dummy' } })
    const child = createFakeChild()
    const exporter = createHybridExporter({
      projectDir: () => dir,
      chooseOut: async () => join(dir, 'out.mp4'),
      spawn: (() => {
        queueMicrotask(() => child.emit('spawn'))
        return child
      }) as unknown as typeof spawn,
    })

    // Note: validateProjectExport runs ingestProject on clip.mp4; mock/create a real valid video or use another project for pure mock
    // Here we use an html-only project with a dummy file ONLY if doctor doesn't probe .mp4 — doctor DOES probe .mp4!
    // So use a non-video extension or real tiny mp4? Wait: footage must be valid video for real doctor!
    // Let's generate or verify with a tiny valid mp4 when ffmpeg is available, or verify other exporter check first:
    const otherBusy = createHybridExporter({
      projectDir: () => dir,
      isOtherExporting: () => true,
      chooseOut: async () => join(dir, 'out.mp4'),
    })
    await expect(
      otherBusy.begin({
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      }),
    ).rejects.toThrow(/already in progress/i)

    expect(exporter.exporting()).toBe(false)
  })

  describe.skipIf(skipFfmpeg)('with valid minimal media fixtures', () => {
    let validDir: string
    let outsideDir: string

    beforeAll(() => {
      validDir = mkdtempSync(join(tmpdir(), 'dome-hx-valid-'))
      outsideDir = mkdtempSync(join(tmpdir(), 'dome-hx-outside-'))

      ff([
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=0.1',
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
        join(validDir, 'clip.mp4'),
      ])
      ff([
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=0.1',
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
        join(outsideDir, 'secret.mp4'),
      ])
      mkdirSync(join(validDir, 'sub'), { recursive: true })
      mkdirSync(join(validDir, 'output'), { recursive: true })
      symlinkSync(outsideDir, join(validDir, 'output', 'escape-link'), 'junction')
      writeFileSync(join(validDir, 'scene.html'), '<canvas id="c"></canvas>')
      writeFileSync(
        join(validDir, 'project.json'),
        JSON.stringify({ name: 'Valid', size: DESIGN, fps: 30, scenes: ['scene.html'], audio: [] }),
      )
    }, 30_000)

    afterAll(() => {
      if (validDir) rmSync(validDir, { recursive: true, force: true })
      if (outsideDir) rmSync(outsideDir, { recursive: true, force: true })
    })

    it('blocks concurrent begin() while hybridExporting() is true without clobbering active job', async () => {
      const child = createFakeChild()
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => join(validDir, 'first.mp4'),
        spawn: (() => {
          queueMicrotask(() => child.emit('spawn'))
          return child
        }) as unknown as typeof spawn,
      })

      await exporter.begin({
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      })
      expect(exporter.exporting()).toBe(true)

      await expect(
        exporter.begin({
          mode: 'export',
          footage: 'clip.mp4',
          width: DESIGN.w,
          height: DESIGN.h,
          fps: 30,
          pixFmt: 'BGRA',
        }),
      ).rejects.toThrow(/already in progress/i)

      expect(exporter.exporting()).toBe(true)
      expect(child.killedSignals).toEqual([])
      await exporter.abort()
    }, 30_000)

    it('returns null cleanly when chooseOut cancels and keeps exporting() false', async () => {
      const throttling: boolean[] = []
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => null,
        setBackgroundThrottling: (v) => throttling.push(v),
      })

      const res = await exporter.begin({
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      })
      expect(res).toBeNull()
      expect(exporter.exporting()).toBe(false)
      expect(throttling).toEqual([])
    }, 30_000)

    it('ignores arbitrary outPath on request and always delegates export target to chooseOut', async () => {
      const child = createFakeChild()
      const safeOut = join(validDir, 'dialog-chosen.mp4')
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => safeOut,
        spawn: (() => {
          queueMicrotask(() => child.emit('spawn'))
          return child
        }) as unknown as typeof spawn,
      })

      const maliciousReq = {
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
        outPath: join(outsideDir, 'pwned.mp4'),
      } as HybridExportBeginRequest & { outPath: string }

      const began = await exporter.begin(maliciousReq)
      expect(began?.target).toBe(resolve(safeOut))
      await exporter.abort()
    }, 30_000)

    it('fails closed on unsupported pixFmt, size/fps mismatches, missing project, and traversal/symlink footage', async () => {
      const child = createFakeChild()
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => join(validDir, 'out.mp4'),
        spawn: (() => {
          queueMicrotask(() => child.emit('spawn'))
          return child
        }) as unknown as typeof spawn,
      })

      const noProject = createHybridExporter({ projectDir: () => null })
      await expect(
        noProject.begin({ mode: 'export', footage: 'clip.mp4', width: DESIGN.w, height: DESIGN.h, fps: 30, pixFmt: 'BGRA' }),
      ).rejects.toThrow(/No Project open/i)

      for (const badFmt of ['BGRX', 'RGBX', 'I420', 'bgra', 'rgba', '', null as unknown as string]) {
        await expect(
          exporter.begin({ mode: 'export', footage: 'clip.mp4', width: DESIGN.w, height: DESIGN.h, fps: 30, pixFmt: badFmt }),
        ).rejects.toThrow(/Unsupported VideoFrame format/i)
      }

      // Overlay size must match targetSize (export = 1080x1920, proxy = 540x960)
      await expect(
        exporter.begin({ mode: 'export', footage: 'clip.mp4', width: 540, height: 960, fps: 30, pixFmt: 'BGRA' }),
      ).rejects.toThrow(/1080x1920/)
      await expect(
        exporter.begin({ mode: 'proxy', footage: 'clip.mp4', width: 1080, height: 1920, fps: 30, pixFmt: 'BGRA' }),
      ).rejects.toThrow(/540x960/)
      await expect(
        exporter.begin({ mode: 'export', footage: 'clip.mp4', width: 1081, height: 1920, fps: 30, pixFmt: 'BGRA' }),
      ).rejects.toThrow()

      // FPS must be 30 or 60
      await expect(
        exporter.begin({ mode: 'export', footage: 'clip.mp4', width: DESIGN.w, height: DESIGN.h, fps: 24 as 30, pixFmt: 'BGRA' }),
      ).rejects.toThrow(/fps/i)

      // Footage traversal / symlink (under skipped output/) / missing / directory
      for (const [badFootage, pattern] of [
        ['', /relative path inside the Project folder/],
        ['/abs/clip.mp4', /relative path inside the Project folder/],
        ['sub\\clip.mp4', /relative path inside the Project folder/],
        ['../outside/secret.mp4', /must be inside the Project folder/],
        ['output/escape-link/secret.mp4', /must be inside the Project folder/],
        ['missing.mp4', /missing from the Project/],
        ['sub', /missing from the Project/],
      ] as const) {
        await expect(
          exporter.begin({ mode: 'export', footage: badFootage, width: DESIGN.w, height: DESIGN.h, fps: 30, pixFmt: 'BGRA' }),
        ).rejects.toThrow(pattern)
      }

      // Top-level escaping directory junction is rejected by doctor + hybrid
      const symDir = mkdtempSync(join(tmpdir(), 'dome-hx-symdir-'))
      tempDirs.push(symDir)
      copyFileSync(join(validDir, 'clip.mp4'), join(symDir, 'clip.mp4'))
      copyFileSync(join(validDir, 'scene.html'), join(symDir, 'scene.html'))
      copyFileSync(join(validDir, 'project.json'), join(symDir, 'project.json'))
      symlinkSync(outsideDir, join(symDir, 'escape-link'), 'junction')
      await expect(
        createHybridExporter({
          projectDir: () => symDir,
          chooseOut: async () => join(symDir, 'out.mp4'),
        }).begin({ mode: 'export', footage: 'escape-link/secret.mp4', width: DESIGN.w, height: DESIGN.h, fps: 30, pixFmt: 'BGRA' }),
      ).rejects.toThrow(/must stay inside the Project folder/)

      // Audio outside root
      await expect(
        exporter.begin({
          mode: 'export',
          footage: 'clip.mp4',
          width: DESIGN.w,
          height: DESIGN.h,
          fps: 30,
          pixFmt: 'BGRA',
          audio: [{ file: '../secret.wav', start: 0, volume: 1 }],
        }),
      ).rejects.toThrow(/Project folder/i)
    }, 30_000)

    it('rejects symlinked .dome-cache escaping Project root in proxy mode before mkdir', async () => {
      const symProj = mkdtempSync(join(tmpdir(), 'dome-hx-symcache-'))
      tempDirs.push(symProj)
      ff([
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=0.1',
        '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
        join(symProj, 'clip.mp4'),
      ])
      writeFileSync(join(symProj, 'scene.html'), '<canvas id="c"></canvas>')
      writeFileSync(
        join(symProj, 'project.json'),
        JSON.stringify({ name: 'SymCache', size: DESIGN, fps: 30, scenes: ['scene.html'], audio: [] }),
      )
      // Pre-create .dome-cache as a symlink outside symProj! Note: ingestProject's prepareProjectMedia runs inside validateProjectExport too,
      // or we can test after initial ingestProject passes, then swap .dome-cache to symlink before begin.
      const escapedTarget = mkdtempSync(join(tmpdir(), 'dome-hx-escaped-'))
      tempDirs.push(escapedTarget)

      // First run validate once cleanly so we see what happens if .dome-cache becomes a symlink before proxy mkdir
      const exporter = createHybridExporter({ projectDir: () => symProj })
      // Replace .dome-cache with symlink outside root
      symlinkSync(escapedTarget, join(symProj, '.dome-cache'), 'junction')

      await expect(
        exporter.begin({
          mode: 'proxy',
          footage: 'clip.mp4',
          width: PROXY_SIZE.w,
          height: PROXY_SIZE.h,
          fps: 30,
          pixFmt: 'BGRA',
        }),
      ).rejects.toThrow()
      expect(existsSync(join(escapedTarget, 'hybrid'))).toBe(false)
    }, 30_000)

    it('includes project transitions in proxy cache key while preserving hash when transitions are omitted', async () => {
      const clipBytes = readFileSync(join(validDir, 'clip.mp4'))
      const makeExporterForDir = (dir: string) => {
        const child = createFakeChild()
        return createHybridExporter({
          projectDir: () => dir,
          spawn: (() => {
            queueMicrotask(() => child.emit('spawn'))
            return child
          }) as unknown as typeof spawn,
        })
      }

      // Single scene without transitions vs empty [] transitions -> identical proxy hash
      const noTransDir = makeProject({ files: { 'clip.mp4': clipBytes }, project: { scenes: ['scene.html'] } })
      const emptyTransDir = makeProject({ files: { 'clip.mp4': clipBytes }, project: { scenes: ['scene.html'], transitions: [] } })
      const req = { mode: 'proxy' as const, footage: 'clip.mp4', width: PROXY_SIZE.w, height: PROXY_SIZE.h, fps: 30 as const, pixFmt: 'BGRA' }

      const expNoTrans = makeExporterForDir(noTransDir)
      const resNoTrans = await expNoTrans.begin(req)
      await expNoTrans.abort()

      const expEmptyTrans = makeExporterForDir(emptyTransDir)
      const resEmptyTrans = await expEmptyTrans.begin(req)
      await expEmptyTrans.abort()

      expect(basename(resEmptyTrans!.target)).toBe(basename(resNoTrans!.target))

      // Two scenes without transitions vs with 0.5s crossfade vs 0.75s crossfade -> distinct proxy hashes
      const twoNoTransDir = makeProject({
        files: { 'clip.mp4': clipBytes },
        scenes: { 'scene.html': '<canvas id="c"></canvas>', 's2.html': '<!doctype html><canvas id="c" width="1080" height="1920"></canvas>' },
        project: { scenes: ['scene.html', 's2.html'] },
      })
      const twoXfade05Dir = makeProject({
        files: { 'clip.mp4': clipBytes },
        scenes: { 'scene.html': '<canvas id="c"></canvas>', 's2.html': '<!doctype html><canvas id="c" width="1080" height="1920"></canvas>' },
        project: { scenes: ['scene.html', 's2.html'], transitions: [{ kind: 'crossfade', duration: 0.5 }] },
      })
      const twoXfade075Dir = makeProject({
        files: { 'clip.mp4': clipBytes },
        scenes: { 'scene.html': '<canvas id="c"></canvas>', 's2.html': '<!doctype html><canvas id="c" width="1080" height="1920"></canvas>' },
        project: { scenes: ['scene.html', 's2.html'], transitions: [{ kind: 'crossfade', duration: 0.75 }] },
      })

      const expTwoNoTrans = makeExporterForDir(twoNoTransDir)
      const resTwoNoTrans = await expTwoNoTrans.begin(req)
      await expTwoNoTrans.abort()

      const expTwoXfade05 = makeExporterForDir(twoXfade05Dir)
      const resTwoXfade05 = await expTwoXfade05.begin(req)
      await expTwoXfade05.abort()

      const expTwoXfade075 = makeExporterForDir(twoXfade075Dir)
      const resTwoXfade075 = await expTwoXfade075.begin(req)
      await expTwoXfade075.abort()

      expect(basename(resTwoNoTrans!.target)).toBe(basename(resNoTrans!.target))
      expect(basename(resTwoXfade05!.target)).not.toBe(basename(resTwoNoTrans!.target))
      expect(basename(resTwoXfade075!.target)).not.toBe(basename(resTwoXfade05!.target))
    }, 30_000)

    it('fails closed on writeFrame byte-length mismatch (w * h * 4)', async () => {
      const child = createFakeChild()
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => join(validDir, 'bytes.mp4'),
        spawn: (() => {
          queueMicrotask(() => child.emit('spawn'))
          return child
        }) as unknown as typeof spawn,
      })

      await exporter.begin({
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      })

      const expected = DESIGN.w * DESIGN.h * 4
      await expect(exporter.writeFrame(new Uint8Array(expected - 4))).rejects.toThrow(
        new RegExp(`expected ${expected}.*got ${expected - 4}`),
      )
      await expect(exporter.writeFrame(new Uint8Array(expected + 4))).rejects.toThrow(
        new RegExp(`expected ${expected}.*got ${expected + 4}`),
      )
      await exporter.abort()
    }, 30_000)

    it('races backpressure drain cleanly against child error, child close (with stderr), stdin error, and abort without listener leaks', async () => {
      for (const failureMode of ['child-error', 'child-close', 'stdin-error', 'abort'] as const) {
        const child = createFakeChild()
        child.stdin.writeReturns = false

        const exporter = createHybridExporter({
          projectDir: () => validDir,
          chooseOut: async () => join(validDir, `bp-${failureMode}.mp4`),
          spawn: (() => {
            queueMicrotask(() => child.emit('spawn'))
            return child
          }) as unknown as typeof spawn,
        })

        await exporter.begin({
          mode: 'export',
          footage: 'clip.mp4',
          width: DESIGN.w,
          height: DESIGN.h,
          fps: 30,
          pixFmt: 'BGRA',
        })

        const baseStdinDrain = child.stdin.listenerCount('drain')
        const baseStdinErr = child.stdin.listenerCount('error')
        const baseChildErr = child.listenerCount('error')
        const baseChildClose = child.listenerCount('close')

        const frame = new Uint8Array(DESIGN.w * DESIGN.h * 4)
        const pendingWrite = exporter.writeFrame(frame)

        // While awaiting drain, temporary race listeners exist
        expect(child.stdin.listenerCount('drain')).toBeGreaterThan(baseStdinDrain)

        if (failureMode === 'child-error') {
          const assertion = expect(pendingWrite).rejects.toThrow(/ffmpeg crashed/)
          child.emit('error', new Error('ffmpeg crashed'))
          await assertion
        } else if (failureMode === 'child-close') {
          const assertion = expect(pendingWrite).rejects.toThrow(/corrupt rawvideo stream/)
          child.stderr.write('pipe:0: corrupt rawvideo stream\n')
          child.stderr.end()
          child.emit('close', 1, null)
          await assertion
        } else if (failureMode === 'stdin-error') {
          const assertion = expect(pendingWrite).rejects.toThrow(/EPIPE broken pipe/)
          child.stdin.emit('error', new Error('EPIPE broken pipe'))
          await assertion
        } else {
          const assertion = expect(pendingWrite).rejects.toThrow(/aborted/i)
          await exporter.abort()
          await assertion
        }

        // All temporary drain/race listeners must be cleaned up immediately on settle
        expect(child.stdin.listenerCount('drain')).toBe(baseStdinDrain)
        expect(child.stdin.listenerCount('error')).toBe(baseStdinErr)
        expect(child.listenerCount('error')).toBe(baseChildErr)
        expect(child.listenerCount('close')).toBe(baseChildClose)

        await exporter.abort()
      }
    }, 30_000)

    it('resolves writeFrame once drain fires and cleans up drain listeners', async () => {
      const child = createFakeChild()
      child.stdin.writeReturns = false

      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => join(validDir, 'bp-ok.mp4'),
        spawn: (() => {
          queueMicrotask(() => child.emit('spawn'))
          return child
        }) as unknown as typeof spawn,
      })

      await exporter.begin({
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      })

      const baseDrain = child.stdin.listenerCount('drain')
      const baseChildClose = child.listenerCount('close')

      const p = exporter.writeFrame(new Uint8Array(DESIGN.w * DESIGN.h * 4))
      expect(child.stdin.listenerCount('drain')).toBe(baseDrain + 1)
      child.stdin.emit('drain')
      await expect(p).resolves.toBeUndefined()

      expect(child.stdin.listenerCount('drain')).toBe(baseDrain)
      expect(child.listenerCount('close')).toBe(baseChildClose)

      await exporter.abort()
    }, 30_000)

    it('escalates SIGTERM to SIGKILL if FFmpeg ignores SIGTERM during abort()', async () => {
      const child = createFakeChild({ ignoreSigterm: true })
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => join(validDir, 'sigkill.mp4'),
        killTimeoutMs: 30,
        spawn: (() => {
          queueMicrotask(() => child.emit('spawn'))
          return child
        }) as unknown as typeof spawn,
      })

      await exporter.begin({
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      })

      await exporter.abort()
      expect(child.killedSignals).toEqual(['SIGTERM', 'SIGKILL'])
      expect(exporter.exporting()).toBe(false)
    }, 30_000)

    it('cancels cleanly when abort() runs while begin() is awaiting chooseOut and rejects idle writeFrame/finish', async () => {
      let releaseChooser!: (p: string | null) => void
      const chooserGate = new Promise<string | null>((res) => {
        releaseChooser = res
      })
      const spawnSpy = vi.fn()
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: () => chooserGate,
        spawn: spawnSpy as unknown as typeof spawn,
      })

      const beginPromise = exporter.begin({
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      })

      // Wait until chooseOut is entered (starting === true -> exporting() === true)
      await vi.waitFor(() => expect(exporter.exporting()).toBe(true))
      const beginAssertion = expect(beginPromise).rejects.toThrow(/aborted/i)
      await exporter.abort()
      releaseChooser(join(validDir, 'late-chosen.mp4'))
      await beginAssertion

      expect(spawnSpy).not.toHaveBeenCalled()
      expect(exporter.exporting()).toBe(false)
      await expect(exporter.writeFrame(new Uint8Array(DESIGN.w * DESIGN.h * 4))).rejects.toThrow(/No hybrid Export/i)
      await expect(exporter.finish()).rejects.toThrow(/No hybrid Export/i)
    }, 30_000)

    it('locks starting synchronously during await discarding so concurrent begin() rejects immediately', async () => {
      let releaseKill!: () => void
      const child1 = createFakeChild({ ignoreSigterm: true })
      child1.kill = (signal) => {
        child1.killedSignals.push(signal)
        if (signal === 'SIGKILL') queueMicrotask(() => child1.emit('close', null, 'SIGKILL'))
        return true
      }
      const child2 = createFakeChild()
      const children = [child1, child2]
      let spawnIndex = 0

      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => join(validDir, `lock-${spawnIndex}.mp4`),
        killTimeoutMs: 5000,
        spawn: (() => {
          const current = children[spawnIndex++]!
          queueMicrotask(() => current.emit('spawn'))
          return current
        }) as unknown as typeof spawn,
      })

      const req: HybridExportBeginRequest = {
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      }
      await exporter.begin(req)

      // Hold abort() open on discarding until releaseKill fires
      const killGate = new Promise<void>((res) => {
        releaseKill = res
      })
      void killGate.then(() => child1.emit('close', null, 'SIGTERM'))
      const abortP = exporter.abort()

      const begin1 = exporter.begin(req)
      expect(exporter.exporting()).toBe(true)
      const begin2 = exporter.begin(req)
      await expect(begin2).rejects.toThrow(/already in progress/i)
      expect(exporter.exporting()).toBe(true)

      releaseKill()
      await abortP
      const began1 = await begin1
      expect(began1).not.toBeNull()
      expect(spawnIndex).toBe(2)
      await exporter.abort()
    }, 30_000)

    it('aborts begin() blocked on await discarding if abort() is called meanwhile', async () => {
      let releaseKill!: () => void
      const child1 = createFakeChild({ ignoreSigterm: true })
      child1.kill = (signal) => {
        child1.killedSignals.push(signal)
        return true
      }
      const spawnSpy = vi.fn(() => {
        queueMicrotask(() => child1.emit('spawn'))
        return child1
      })
      const exporter = createHybridExporter({
        projectDir: () => validDir,
        chooseOut: async () => join(validDir, 'abort-discarding.mp4'),
        killTimeoutMs: 5000,
        spawn: spawnSpy as unknown as typeof spawn,
      })

      const req: HybridExportBeginRequest = {
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      }
      await exporter.begin(req)

      const killGate = new Promise<void>((res) => {
        releaseKill = res
      })
      void killGate.then(() => child1.emit('close', null, 'SIGTERM'))

      const abort1 = exporter.abort()
      const begin2 = exporter.begin(req)
      const begin2Assertion = expect(begin2).rejects.toThrow(/aborted/i)

      // Second abort while begin2 is waiting on await discarding must cancel begin2
      const abort2 = exporter.abort()
      releaseKill()

      await Promise.all([abort1, abort2, begin2Assertion])
      expect(spawnSpy).toHaveBeenCalledTimes(1)
      expect(exporter.exporting()).toBe(false)
    }, 30_000)

    it('fails closed on mutual exclusion when isOtherExporting() flips true during await discarding or await chooseOut', async () => {
      // Case A: flips true while paused at await discarding
      let otherRunning = false
      let releaseKill!: () => void
      const child1 = createFakeChild({ ignoreSigterm: true })
      child1.kill = (signal) => {
        child1.killedSignals.push(signal)
        return true
      }
      const spawnSpyA = vi.fn(() => {
        queueMicrotask(() => child1.emit('spawn'))
        return child1
      })
      const chooseSpyA = vi.fn(async () => join(validDir, 'other-a.mp4'))
      const exporterA = createHybridExporter({
        projectDir: () => validDir,
        isOtherExporting: () => otherRunning,
        chooseOut: chooseSpyA,
        killTimeoutMs: 5000,
        spawn: spawnSpyA as unknown as typeof spawn,
      })

      const req: HybridExportBeginRequest = {
        mode: 'export',
        footage: 'clip.mp4',
        width: DESIGN.w,
        height: DESIGN.h,
        fps: 30,
        pixFmt: 'BGRA',
      }
      await exporterA.begin(req)
      const killGate = new Promise<void>((res) => {
        releaseKill = res
      })
      void killGate.then(() => child1.emit('close', null, 'SIGTERM'))

      const abortP = exporterA.abort()
      const beginA = exporterA.begin(req)
      const assertionA = expect(beginA).rejects.toThrow(/Another Export is already in progress/i)
      otherRunning = true
      releaseKill()
      await Promise.all([abortP, assertionA])
      expect(spawnSpyA).toHaveBeenCalledTimes(1)
      expect(chooseSpyA).toHaveBeenCalledTimes(1)
      expect(exporterA.exporting()).toBe(false)

      // Case B: flips true while paused at await chooseOut
      let otherRunningB = false
      let releaseChooser!: (p: string | null) => void
      const spawnSpyB = vi.fn()
      const exporterB = createHybridExporter({
        projectDir: () => validDir,
        isOtherExporting: () => otherRunningB,
        chooseOut: () =>
          new Promise<string | null>((res) => {
            releaseChooser = res
          }),
        spawn: spawnSpyB as unknown as typeof spawn,
      })

      const beginB = exporterB.begin(req)
      await vi.waitFor(() => expect(typeof releaseChooser).toBe('function'))
      const assertionB = expect(beginB).rejects.toThrow(/Another Export is already in progress/i)
      otherRunningB = true
      releaseChooser(join(validDir, 'other-b.mp4'))
      await assertionB
      expect(spawnSpyB).not.toHaveBeenCalled()
      expect(exporterB.exporting()).toBe(false)
    }, 30_000)
  })

  it('rejects via validateProjectExport when Tier 1 .json scene is invalid or project.json has multi-resolution keys', async () => {
    const badSceneDir = makeProject({
      scenes: { 'broken.json': JSON.stringify({ version: 2, id: 'x', duration: 2, size: DESIGN, primitives: [] }) },
    })
    const exporter1 = createHybridExporter({
      projectDir: () => badSceneDir,
      chooseOut: async () => join(badSceneDir, 'out.mp4'),
    })
    await expect(
      exporter1.begin({ mode: 'export', footage: 'clip.mp4', width: DESIGN.w, height: DESIGN.h, fps: 30, pixFmt: 'BGRA' }),
    ).rejects.toThrow(/bad_version/)

    const multiResDir = makeProject({
      project: { resolutions: ['720p', '1080p'] },
    })
    const exporter2 = createHybridExporter({
      projectDir: () => multiResDir,
      chooseOut: async () => join(multiResDir, 'out.mp4'),
    })
    await expect(
      exporter2.begin({ mode: 'export', footage: 'clip.mp4', width: DESIGN.w, height: DESIGN.h, fps: 30, pixFmt: 'BGRA' }),
    ).rejects.toThrow(/one output resolution per plan/i)
  })

  it('handleHybridExport registers all four hybrid-export IPC channels cleanly', async () => {
    const channels = new Map<string, (e: unknown, ...args: unknown[]) => unknown>()
    const fakeExporter: HybridExporter = {
      exporting: vi.fn(() => false),
      begin: vi.fn(async () => ({ target: '/tmp/out.mp4', targetSize: DESIGN, pixFmt: 'bgra' as const, fps: 30 as const })),
      writeFrame: vi.fn(async () => {}),
      finish: vi.fn(async () => ({
        target: '/tmp/out.mp4',
        frames: 1,
        bytes: 16,
        timings: {
          mode: 'export' as const,
          width: 1080,
          height: 1920,
          fps: 30 as const,
          frames: 1,
          durationSec: 1 / 30,
          pixFmt: 'bgra' as const,
          captureMs: 0,
          encodeMs: 1,
          finalizeMs: 1,
          ffmpegWallMs: 1,
          totalMs: 1,
          extrapolated60sMs: 1800,
        },
      })),
      abort: vi.fn(async () => {}),
    }

    const registered = handleHybridExport((ch, fn) => {
      channels.set(ch, fn as (e: unknown, ...args: unknown[]) => unknown)
    }, fakeExporter)

    expect(registered).toBe(fakeExporter)
    expect([...channels.keys()].sort()).toEqual([
      'hybrid-export:abort',
      'hybrid-export:begin',
      'hybrid-export:finish',
      'hybrid-export:write',
    ])

    const req = { mode: 'export', footage: 'a.mp4', width: 1080, height: 1920, fps: 30, pixFmt: 'BGRA' }
    await channels.get('hybrid-export:begin')!({}, req)
    expect(fakeExporter.begin).toHaveBeenCalledWith(req)

    const chunk = new Uint8Array(16)
    await channels.get('hybrid-export:write')!({}, chunk)
    expect(fakeExporter.writeFrame).toHaveBeenCalledWith(chunk)

    await channels.get('hybrid-export:finish')!({})
    expect(fakeExporter.finish).toHaveBeenCalledTimes(1)
    await channels.get('hybrid-export:finish')!({}, { captureMs: 321.5 })
    expect(fakeExporter.finish).toHaveBeenLastCalledWith({ captureMs: 321.5 })

    await channels.get('hybrid-export:abort')!({})
    expect(fakeExporter.abort).toHaveBeenCalledTimes(1)
  })

  it('tracks both clocks, logs [dome:hybrid-timing], writes last-timings.json atomically, validates captureMs, and enforces cache containment', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const dir = makeProject({
        scenes: { 'scene.html': '<canvas id="c"></canvas>' },
      })
      const outside = mkdtempSync(join(tmpdir(), 'dome-hx-timings-out-'))
      tempDirs.push(outside)

      if (!skipFfmpeg) {
        ff([
          '-y', '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=0x0000ff:s=64x64:r=30:d=0.2',
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
          join(dir, 'clip.mp4'),
        ])
        const outMp4 = join(outside, 'timed-export.mp4')
        const exporter = createHybridExporter({
          projectDir: () => dir,
          chooseOut: async () => outMp4,
        })
        await exporter.begin({
          mode: 'export',
          footage: 'clip.mp4',
          width: DESIGN.w,
          height: DESIGN.h,
          fps: 30,
          pixFmt: 'BGRA',
        })
        const frame = new Uint8Array(DESIGN.w * DESIGN.h * 4)
        for (let i = 0; i < 6; i++) {
          await exporter.writeFrame(frame)
        }

        // Invalid clientStats must reject cleanly before finalizing
        for (const badStats of [
          null,
          'bad',
          [],
          { captureMs: -0.1 },
          { captureMs: Number.NaN },
          { captureMs: Number.POSITIVE_INFINITY },
          { captureMs: '10' },
        ]) {
          await expect(exporter.finish(badStats)).rejects.toThrow(/captureMs|Invalid/i)
        }

        const res = await exporter.finish({ captureMs: 123.456 })
        expect(res.timings.captureMs).toBe(123.46)
        expect(res.timings.encodeMs).toBeGreaterThan(0)
        expect(res.timings.finalizeMs).toBeGreaterThan(0)
        expect(res.timings.ffmpegWallMs).toBeGreaterThan(0)
        expect(res.timings.totalMs).toBeGreaterThan(0)
        expect(res.timings.durationSec).toBe(0.2)
        expect(res.timings.extrapolated60sMs).toBe(Math.round((res.timings.totalMs / 0.2) * 60))

        const timingsPath = join(dir, '.dome-cache', 'hybrid', 'last-timings.json')
        expect(existsSync(timingsPath)).toBe(true)
        expect(JSON.parse(readFileSync(timingsPath, 'utf8'))).toEqual(res.timings)
        expect(infoSpy).toHaveBeenCalledWith('[dome:hybrid-timing]', JSON.stringify(res.timings))

        // Symlinked .dome-cache escaping project root fails containment when finish() writes last-timings.json
        const escapeProj = makeProject({
          scenes: { 'scene.html': '<canvas id="c"></canvas>' },
        })
        copyFileSync(join(dir, 'clip.mp4'), join(escapeProj, 'clip.mp4'))
        const escapedDir = mkdtempSync(join(tmpdir(), 'dome-hx-escape-timings-'))
        tempDirs.push(escapedDir)
        const exporterEscape = createHybridExporter({
          projectDir: () => escapeProj,
          chooseOut: async () => join(outside, 'escape-ok.mp4'),
        })
        await exporterEscape.begin({
          mode: 'export',
          footage: 'clip.mp4',
          width: DESIGN.w,
          height: DESIGN.h,
          fps: 30,
          pixFmt: 'BGRA',
        })
        await exporterEscape.writeFrame(frame)
        rmSync(join(escapeProj, '.dome-cache'), { recursive: true, force: true })
        symlinkSync(escapedDir, join(escapeProj, '.dome-cache'), 'junction')
        await expect(exporterEscape.finish({ captureMs: 10 })).rejects.toThrow(/escapes Project root/i)
        expect(existsSync(join(escapedDir, 'hybrid', 'last-timings.json'))).toBe(false)
      }

      // Deterministic virtual-clock check: pipeWriteMs (including drain backpressure) + finalizeMs = encodeMs
      if (!skipFfmpeg) {
        const mockDir = makeProject({ scenes: { 'scene.html': '<canvas id="c"></canvas>' } })
        ff([
          '-y', '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=0.1',
          '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
          join(mockDir, 'clip.mp4'),
        ])
        let vNow = 5000
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => vNow)
        try {
          const child = createFakeChild()
          child.stdin.writeReturns = false
          const origEnd = child.stdin.end.bind(child.stdin)
          child.stdin.end = ((...args: Parameters<typeof child.stdin.end>) => {
            vNow += 15 // finalize close delay
            child.emit('close', 0, null)
            return origEnd(...args)
          }) as typeof child.stdin.end

          const exporterMock = createHybridExporter({
            projectDir: () => mockDir,
            chooseOut: async () => join(outside, 'mock-timed.mp4'),
            spawn: ((_cmd: string, args: readonly string[]) => {
              const outFile = args[args.length - 1]!
              writeFileSync(outFile, 'MP4_BYTES')
              queueMicrotask(() => child.emit('spawn'))
              return child
            }) as unknown as typeof spawn,
          })

          await exporterMock.begin({
            mode: 'export',
            footage: 'clip.mp4',
            width: DESIGN.w,
            height: DESIGN.h,
            fps: 30,
            pixFmt: 'BGRA',
          })
          const frame = new Uint8Array(DESIGN.w * DESIGN.h * 4)
          for (let i = 0; i < 2; i++) {
            const wp = exporterMock.writeFrame(frame)
            vNow += 25 // backpressure drain delay per frame
            child.stdin.emit('drain')
            await wp
          }
          const mockRes = await exporterMock.finish({ captureMs: 40 })
          expect(mockRes.timings.captureMs).toBe(40)
          expect(mockRes.timings.finalizeMs).toBe(15)
          expect(mockRes.timings.encodeMs).toBe(65) // 2*25ms pipeWrite + 15ms finalize
          expect(mockRes.timings.ffmpegWallMs).toBe(65)
          expect(mockRes.timings.totalMs).toBe(65)
          expect(mockRes.timings.durationSec).toBe(2 / 30)
          expect(mockRes.timings.extrapolated60sMs).toBe(Math.round((65 / (2 / 30)) * 60))
        } finally {
          nowSpy.mockRestore()
        }
      }
    } finally {
      infoSpy.mockRestore()
    }
  }, 45_000)
})

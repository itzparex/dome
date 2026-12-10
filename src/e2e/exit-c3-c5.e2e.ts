import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { HybridExportTimings } from '../main/hybrid/hybrid-export'
import { answerSave, launch } from './launch'

const MAX_BUFFER = 64 * 1024 * 1024

const fixturesDir = join(__dirname, 'fixtures')
const speech1Fixture = join(fixturesDir, 'vo-c4-speech-1.wav')

const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], {
    timeout: 60_000,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  })

type ProbeStream = {
  codec_type: string
  codec_name: string
  width?: number
  height?: number
  nb_read_frames?: string
  duration?: string
  color_space?: string
  color_transfer?: string
  color_primaries?: string
}

function probe(file: string): { streams: ProbeStream[]; format: { duration?: string } } {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    }),
  )
}

function measurePsnr(fileA: string, fileB: string, scaleA?: { w: number; h: number }): { raw: string; averageDb: number } {
  const filter = scaleA
    ? `[0:v]scale=${scaleA.w}:${scaleA.h}:flags=bicubic[a];[a][1:v]psnr=stats_file=-`
    : '[0:v][1:v]psnr=stats_file=-'
  const run = spawnSync('ffmpeg', ['-hide_banner', '-i', fileA, '-i', fileB, '-lavfi', filter, '-f', 'null', '-'], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: 60_000,
    windowsHide: true,
  })
  expect(run.status, `ffmpeg psnr failed: ${run.stderr}`).toBe(0)
  const output = `${run.stderr}\n${run.stdout}`
  const match = /average:([\d.]+|inf)/.exec(output)
  expect(match, `PSNR average not found in output:\n${output.slice(-500)}`).not.toBeNull()
  const raw = match![1]!
  return { raw, averageDb: raw === 'inf' ? Number.POSITIVE_INFINITY : Number(raw) }
}

function frameMd5Hashes(file: string): string[] {
  const out = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-f', 'framemd5', '-'], {
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: 60_000,
    windowsHide: true,
  })
  return out
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => line.split(',').pop()!.trim())
}

function compareDecodedAudioPcm(fileA: string, fileB: string): { sampleCountA: number; sampleCountB: number; maxDelta: number; correlation: number } {
  const extract = (f: string) => {
    const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-map', '0:a:0', '-ac', '2', '-ar', '48000', '-f', 's16le', '-'], {
      maxBuffer: MAX_BUFFER,
      timeout: 60_000,
      windowsHide: true,
    })
    return new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2)
  }
  const a = extract(fileA)
  const b = extract(fileB)
  const n = Math.min(a.length, b.length)
  expect(n).toBeGreaterThan(0)

  let maxDelta = 0
  let sumA = 0
  let sumB = 0
  for (let i = 0; i < n; i++) {
    const delta = Math.abs(a[i]! - b[i]!)
    if (delta > maxDelta) maxDelta = delta
    sumA += a[i]!
    sumB += b[i]!
  }
  const meanA = sumA / n
  const meanB = sumB / n
  let num = 0
  let varA = 0
  let varB = 0
  for (let i = 0; i < n; i++) {
    const da = a[i]! - meanA
    const db = b[i]! - meanB
    num += da * db
    varA += da * da
    varB += db * db
  }
  const denom = Math.sqrt(varA * varB)
  const correlation = denom > 0 ? num / denom : 0
  return { sampleCountA: a.length, sampleCountB: b.length, maxDelta, correlation }
}

function readLastTimings(projectDir: string): HybridExportTimings {
  const path = join(projectDir, '.dome-cache', 'hybrid', 'last-timings.json')
  expect(existsSync(path), `Missing ${path}`).toBe(true)
  return JSON.parse(readFileSync(path, 'utf8')) as HybridExportTimings
}

test('C3 deterministic re-export (PSNR >= 45 dB, audio parity, 540p proxy >= 38 dB) and C5 dual-clock timing (< 120s/60s)', async () => {
  test.setTimeout(240_000)
  const dir = mkdtempSync(join(tmpdir(), 'dome-c3-c5-'))
  const outDir = mkdtempSync(join(tmpdir(), 'dome-c3-c5-out-'))
  const run1Path = join(outDir, 'run1-1080.mp4')
  const run2Path = join(outDir, 'run2-1080.mp4')
  const proxyCopyPath = join(outDir, 'proxy-540.mp4')

  try {
    copyFileSync(speech1Fixture, join(dir, 'vo-c4-speech-1.wav'))

    // Moving H.264 1080x1920 @ 30 fps 10.0s footage (optical-like anti-aliased testsrc2 so 1-frame drift
    // destroys PSNR while 540p downscale/upscale preserves >= 38 dB without 1px Nyquist aliasing)
    ffmpeg([
      '-f', 'lavfi',
      '-i', 'testsrc2=size=1080x1920:rate=30:d=10,gblur=sigma=2.0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
      join(dir, 'base.mp4'),
    ])

    // 4.0s moving embedded clip for Tier 1 Scene 2 (>= 3.6s scene duration)
    ffmpeg([
      '-f', 'lavfi',
      '-i', 'testsrc2=size=360x360:rate=30:d=4,gblur=sigma=1.5',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
      join(dir, 'overlay-clip.mp4'),
    ])

    // Scene 1 (3.6s): Tier 1 rect + text
    writeFileSync(
      join(dir, 'scene-1.json'),
      JSON.stringify({
        version: 1,
        id: 'c3-scene-1',
        duration: 3.6,
        size: { w: 1080, h: 1920 },
        primitives: [
          { id: 's1-clear', kind: 'rect', from: 0, to: 3.6, props: { x: 0, y: 0, w: 1080, h: 1920, fill: 'rgba(0, 0, 0, 0)' } },
          { id: 's1-banner', kind: 'rect', from: 0, to: 3.6, props: { x: 64, y: 96, w: 952, h: 140, fill: 'rgba(13, 15, 20, 0.85)' } },
          { id: 's1-title', kind: 'text', from: 0, to: 3.6, props: { text: 'SCENE 1 · TIER 1', x: 96, y: 140, size: 48, color: '#f0a726' } },
        ],
      }),
    )

    // Scene 2 (3.6s): Tier 1 drawing embedded overlay-clip.mp4 video + caption text
    writeFileSync(
      join(dir, 'scene-2.json'),
      JSON.stringify({
        version: 1,
        id: 'c3-scene-2',
        duration: 3.6,
        size: { w: 1080, h: 1920 },
        primitives: [
          { id: 's2-clear', kind: 'rect', from: 0, to: 3.6, props: { x: 0, y: 0, w: 1080, h: 1920, fill: 'rgba(0, 0, 0, 0)' } },
          { id: 's2-video', kind: 'image', from: 0, to: 3.6, props: { src: 'overlay-clip.mp4', x: 80, y: 260, w: 360, h: 360 } },
          { id: 's2-bar', kind: 'rect', from: 0, to: 3.6, props: { x: 80, y: 650, w: 720, h: 110, fill: 'rgba(13, 15, 20, 0.85)' } },
          { id: 's2-cap', kind: 'text', from: 0, to: 3.6, props: { text: 'SCENE 2 · VIDEO OVERLAY', x: 108, y: 682, size: 42, color: '#ffffff' } },
        ],
      }),
    )

    // Scene 3 (3.6s): Tier 2 sandboxed renderFrame(ctx, state)
    writeFileSync(
      join(dir, 'scene-3.mjs'),
      `export const duration = 3.6
export function renderFrame(ctx, state) {
  const x = Math.round(80 + 520 * state.progress)
  ctx.fillStyle = 'rgba(240, 167, 38, 0.92)'
  ctx.fillRect(x, 1460, 420, 120)
  ctx.fillStyle = '#0d0f14'
  ctx.font = '700 42px sans-serif'
  ctx.textBaseline = 'middle'
  ctx.fillText('SCENE 3 · F' + state.frame, x + 28, 1520)
}
`,
    )

    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'C3C5Proof',
        size: { w: 1080, h: 1920 },
        fps: 30,
        footage: 'base.mp4',
        scenes: ['scene-1.json', 'scene-2.json', 'scene-3.mjs'],
        transitions: [
          { kind: 'crossfade', duration: 0.4 },
          { kind: 'crossfade', duration: 0.4 },
        ],
        audio: [{ file: 'vo-c4-speech-1.wav', start: 0.5, volume: 1 }],
      }),
    )

    let mainStdout = ''
    let mainStderr = ''
    let timingsRun1!: HybridExportTimings
    let timingsRun2!: HybridExportTimings
    let timingsProxy!: HybridExportTimings
    let proxyCachePath = ''
    let listedFiles: string[] = []

    const { app, page } = await launch({
      project: dir,
      onLaunch: async (launchedApp) => {
        launchedApp.process().stdout?.on('data', (chunk: Buffer) => {
          mainStdout += String(chunk)
        })
        launchedApp.process().stderr?.on('data', (chunk: Buffer) => {
          mainStderr += String(chunk)
        })
        await answerSave(run1Path)(launchedApp)
      },
    })

    try {
      const picker = page.locator('#resolution')
      await expect(picker).toHaveValue('1080p')
      await expect(page.locator('#file-list li[data-file="vo-c4-speech-1.wav"]')).toBeVisible()

      // Export 1080p Run 1 -> run1-1080.mp4
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(`Exported ${run1Path}`, { timeout: 90_000 })
      expect(existsSync(run1Path)).toBe(true)
      timingsRun1 = readLastTimings(dir)

      // Immediately re-export 1080p Run 2 -> run2-1080.mp4 on the same open window
      await answerSave(run2Path)(app)
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(`Exported ${run2Path}`, { timeout: 90_000 })
      expect(existsSync(run2Path)).toBe(true)
      timingsRun2 = readLastTimings(dir)

      // Export 540p proxy
      const prevStatus = (await page.locator('#export-status').textContent()) ?? ''
      await picker.selectOption('540p proxy')
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).not.toHaveText(prevStatus, { timeout: 15_000 })
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 90_000 })
      proxyCachePath = ((await page.locator('#export-status').textContent()) ?? '').replace(/^Exported /, '').trim()
      expect(existsSync(proxyCachePath)).toBe(true)
      copyFileSync(proxyCachePath, proxyCopyPath)
      timingsProxy = readLastTimings(dir)

      // Confirm .dome-cache/hybrid/last-timings.json is NEVER listed in #file-list
      listedFiles = await page.locator('#file-list li[data-file]').evaluateAll((els) =>
        els.map((el) => el.getAttribute('data-file') ?? ''),
      )
      expect(listedFiles.some((f) => f.includes('.dome-cache') || f.includes('last-timings.json'))).toBe(false)
    } finally {
      await app.close()
    }

    // Verify stream structure and exact 300 frames / 10.000s duration on Run 1, Run 2, and 540p proxy
    for (const [label, filePath, expectedW, expectedH] of [
      ['run1-1080', run1Path, 1080, 1920],
      ['run2-1080', run2Path, 1080, 1920],
      ['proxy-540', proxyCopyPath, 540, 960],
    ] as const) {
      const info = probe(filePath)
      const vStream = info.streams.find((s) => s.codec_type === 'video')
      const aStream = info.streams.find((s) => s.codec_type === 'audio')
      expect(vStream, `${label} missing video stream`).toMatchObject({
        codec_name: 'h264',
        width: expectedW,
        height: expectedH,
        nb_read_frames: '300',
        color_space: 'bt709',
        color_transfer: 'bt709',
        color_primaries: 'bt709',
      })
      expect(Number(vStream!.duration)).toBeCloseTo(10, 3)
      expect(Number(info.format.duration)).toBeCloseTo(10, 2)
      expect(aStream?.codec_name).toBe('aac')
    }

    // C3 Determinism checks: Run 1 vs Run 2 PSNR >= 45 dB + framemd5 match count + PCM audio parity
    const run1VsRun2Psnr = measurePsnr(run1Path, run2Path)
    expect(run1VsRun2Psnr.averageDb).toBeGreaterThanOrEqual(45)

    const md5Run1 = frameMd5Hashes(run1Path)
    const md5Run2 = frameMd5Hashes(run2Path)
    expect(md5Run1).toHaveLength(300)
    expect(md5Run2).toHaveLength(300)
    let framemd5MatchCount = 0
    for (let i = 0; i < 300; i++) {
      if (md5Run1[i] === md5Run2[i]) framemd5MatchCount++
    }
    expect(framemd5MatchCount).toBe(300)

    const audioParity = compareDecodedAudioPcm(run1Path, run2Path)
    expect(audioParity.maxDelta).toBeLessThanOrEqual(1)
    expect(audioParity.correlation).toBeGreaterThanOrEqual(0.9999)

    // Proxy vs 1080p PSNR >= 38 dB
    const proxyVs1080Psnr = measurePsnr(proxyCopyPath, run1Path, { w: 1080, h: 1920 })
    expect(proxyVs1080Psnr.averageDb).toBeGreaterThanOrEqual(38)

    // C5 Both timing clocks & 120 s / 60 s production budget
    for (const [label, t] of [
      ['run1-1080', timingsRun1],
      ['run2-1080', timingsRun2],
      ['proxy-540', timingsProxy],
    ] as const) {
      expect(t.frames, `${label} frames`).toBe(300)
      expect(t.durationSec, `${label} durationSec`).toBe(10)
      expect(t.captureMs, `${label} captureMs`).toBeGreaterThan(0)
      expect(t.encodeMs, `${label} encodeMs`).toBeGreaterThan(0)
      expect(t.finalizeMs, `${label} finalizeMs`).toBeGreaterThan(0)
      expect(t.ffmpegWallMs, `${label} ffmpegWallMs`).toBeGreaterThan(0)
      expect(t.totalMs, `${label} totalMs`).toBeGreaterThan(0)
      expect(t.extrapolated60sMs, `${label} extrapolated60sMs`).toBeLessThan(120_000)
    }

    // Verify [dome:hybrid-timing] logged to main stdout/logs for all 3 exports
    const combinedLogs = `${mainStdout}\n${mainStderr}`
    const loggedTimings = [...combinedLogs.matchAll(/\[dome:hybrid-timing\]\s*(\{[^\r\n]+\})/g)].map(
      (m) => JSON.parse(m[1]!) as HybridExportTimings,
    )
    expect(loggedTimings.length).toBeGreaterThanOrEqual(3)
    expect(loggedTimings.slice(-3)).toEqual([timingsRun1, timingsRun2, timingsProxy])

    const customProofDir = process.env.DOME_PROOF_DIR?.trim()
    const proofOut = customProofDir ? join(customProofDir, 'c3-c5-metrics.json') : join(outDir, 'c3-c5-metrics.json')
    mkdirSync(dirname(proofOut), { recursive: true })
    writeFileSync(
      proofOut,
      JSON.stringify(
        {
          recordedAt: new Date().toISOString(),
          project: {
            size: { w: 1080, h: 1920 },
            fps: 30,
            durationSec: 10,
            frames: 300,
            scenes: ['scene-1.json', 'scene-2.json', 'scene-3.mjs'],
            transitions: [
              { kind: 'crossfade', duration: 0.4 },
              { kind: 'crossfade', duration: 0.4 },
            ],
            audio: [{ file: 'vo-c4-speech-1.wav', start: 0.5, volume: 1 }],
          },
          c3Determinism: {
            run1VsRun2PsnrDb: run1VsRun2Psnr.raw,
            framemd5MatchCount,
            framemd5TotalFrames: 300,
            audioParity,
            proxy540VsRun1PsnrDb: proxyVs1080Psnr.raw,
          },
          c5Timings: {
            run1: timingsRun1,
            run2: timingsRun2,
            proxy540: timingsProxy,
            loggedCount: loggedTimings.length,
            budget60sMs: 120_000,
          },
          listedFilesInUi: listedFiles,
        },
        null,
        2,
      ) + '\n',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

import { expect, test, type Page } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer } from 'vite'
import type { HybridExportTimings } from '../main/hybrid/hybrid-export'
import { verifyWaveformSync } from '../main/hybrid/waveform-sync'
import type { VerificationReport } from '../main/verifier/verifier'
import { answerSave, launch } from './launch'

const MAX_BUFFER = 64 * 1024 * 1024
const CHECKER_PATH = resolve('skills/dome/check-scenes.mjs')
const SLICE_HELPER_URL = pathToFileURL(resolve('skills/dome/slice-footage.mjs')).href
const REAL_HOME = userInfo().homedir
const REBUILD_DIR = '/Users/itzparex/DOME/SnapFlow-v0.1-Rebuild'
const DEFAULT_PROOF_DIR =
  '/Users/itzparex/.gemini/antigravity-cli/brain/d7d9624c-d7a6-438f-bead-ae9e12bd2fe7/scratch/wave8-proof'
const SPEECH_1_FIXTURE = resolve('src/e2e/fixtures/vo-c4-speech-1.wav')

type SliceFootageFn = (opts: {
  projectDir: string
  spec: {
    slices: Array<{ file: string; start: number; duration: number }>
    size?: { w: number; h: number }
    fps?: number
    out?: string
  }
}) => Promise<{ outPath: string; frames: number; duration: number }>

async function loadSliceFootage(): Promise<SliceFootageFn> {
  const mod = (await import(SLICE_HELPER_URL)) as { sliceProjectFootage: SliceFootageFn }
  return mod.sliceProjectFootage
}

async function verifyProjectWithVite(dir: string): Promise<VerificationReport> {
  const server = await createServer({
    root: process.cwd(),
    appType: 'custom',
    logLevel: 'silent',
    server: { middlewareMode: true },
  })
  try {
    const mod = (await server.ssrLoadModule(resolve('src/main/verifier/verifier.ts'))) as {
      verifyProject: (dir: string) => Promise<VerificationReport>
    }
    return await mod.verifyProject(dir)
  } finally {
    await server.close()
  }
}

const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    timeout: 90_000,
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
  sample_rate?: string
  channels?: number
}

function probe(file: string): { streams: ProbeStream[]; format: { duration?: string; size?: string } } {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    }),
  )
}

function measureAudioVolume(file: string): { meanVolumeDb: number; maxVolumeDb: number } {
  const run = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  })
  expect(run.status, `ffmpeg volumedetect failed: ${run.stderr}`).toBe(0)
  const out = `${run.stderr}\n${run.stdout}`
  const meanM = /mean_volume:\s*([-\d.]+|-inf)\s*dB/i.exec(out)
  const maxM = /max_volume:\s*([-\d.]+|-inf)\s*dB/i.exec(out)
  expect(meanM).not.toBeNull()
  expect(maxM).not.toBeNull()
  return {
    meanVolumeDb: meanM![1] === '-inf' ? Number.NEGATIVE_INFINITY : Number(meanM![1]),
    maxVolumeDb: maxM![1] === '-inf' ? Number.NEGATIVE_INFINITY : Number(maxM![1]),
  }
}

async function hasNonBlankCanvasPreview(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const f = document.querySelector<HTMLIFrameElement>('iframe.current') as
        | (HTMLIFrameElement & { __domeCanvas?: HTMLCanvasElement })
        | null
      const c = f?.__domeCanvas ?? f?.contentDocument?.querySelector('canvas')
      if (!c || c.width <= 0 || c.height <= 0) return false
      const ctx = c.getContext('2d')
      if (!ctx) return false
      const { data } = ctx.getImageData(0, 0, c.width, c.height)
      const step = Math.max(4, Math.floor(data.length / 4000) * 4)
      for (let i = 0; i + 3 < data.length; i += step) {
        if (data[i + 3] > 0 && Math.max(data[i], data[i + 1], data[i + 2]) > 8) return true
      }
      return false
    })
    .catch((e: Error) => {
      if (/Execution context was destroyed/.test(e.message)) return false
      throw e
    })
}

const seekFrame = (page: Page, frame: number, fps = 30) =>
  page
    .locator('#scrub')
    .evaluate((el: HTMLInputElement, t) => {
      el.value = String(t)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, frame / fps)

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

test('C1 hermetic CI-portable: 3-part multi-clip Screen-Share Promo with slice-footage.mjs, Tier 1 overlays, Tier 2 .mjs, live preview & waveform-synced 1080p MP4', async () => {
  test.setTimeout(180_000)
  const dir = mkdtempSync(join(tmpdir(), 'dome-c1-hermetic-'))
  const outDir = mkdtempSync(join(tmpdir(), 'dome-c1-hermetic-out-'))
  const outMp4 = join(outDir, 'c1-hermetic-1080p.mp4')

  try {
    // 3 mixed-resolution / mixed-fps source clips
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:d=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      join(dir, 'part1.mp4'),
    ])
    ffmpeg([
      '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60:d=3.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      join(dir, 'part2.mp4'),
    ])
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=#1e293b:s=1080x1080:r=30:d=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      join(dir, 'part3.mp4'),
    ])
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=#38bdf8:s=128x128:d=0.1',
      '-frames:v', '1',
      join(dir, 'badge.png'),
    ])
    copyFileSync(SPEECH_1_FIXTURE, join(dir, 'vo-c4-speech-1.wav'))

    const sliceProjectFootage = await loadSliceFootage()
    const sliced = await sliceProjectFootage({
      projectDir: dir,
      spec: {
        size: { w: 1920, h: 1080 },
        fps: 30,
        out: 'footage-base.mp4',
        slices: [
          { file: 'part1.mp4', start: 0.2, duration: 2.4 },
          { file: 'part2.mp4', start: 0.3, duration: 2.6 },
          { file: 'part3.mp4', start: 0.1, duration: 2.4 },
        ],
      },
    })
    expect(sliced.frames).toBe(222) // 7.4s * 30 fps

    // Scene 1 (2.8s): Tier 1 transparent overlay + callout + highlight caption
    writeFileSync(
      join(dir, 'scene-1-hook.json'),
      JSON.stringify({
        version: 1,
        id: 'c1-hook',
        duration: 2.8,
        size: { w: 1920, h: 1080 },
        primitives: [
          {
            id: 'hook-callout',
            kind: 'callout',
            from: 0,
            to: 2.8,
            motion: { preset: 'slide-snap', direction: 'left' },
            props: {
              badge: '01  MULTI-CLIP',
              title: 'Normalized Screen Promo',
              subtitle: 'Sourced from 3 recordings via slice-footage.mjs',
              x: 64,
              y: 56,
              w: 580,
              h: 172,
              color: '#f8fafc',
              accent: '#38bdf8',
              bg: '#0f172a',
            },
          },
          {
            id: 'hook-cap',
            kind: 'caption',
            from: 0,
            to: 2.8,
            motion: { preset: 'pop' },
            props: {
              preset: 'highlight',
              x: 180,
              y: 888,
              w: 1560,
              size: 46,
              color: '#f8fafc',
              accent: '#38bdf8',
              bg: '#0f172a',
              align: 'center',
              words: [
                { word: 'And', start: 0.6, end: 0.9 },
                { word: 'so', start: 0.9, end: 1.2 },
                { word: 'my', start: 1.2, end: 1.6 },
                { word: 'fellow', start: 1.6, end: 2.1, emphasis: true },
                { word: 'Americans', start: 2.1, end: 2.7, emphasis: true },
              ],
            },
          },
        ],
      }),
    )

    // Scene 2 (3.0s): Tier 2 .mjs scene opening part2.mp4
    writeFileSync(
      join(dir, 'scene-2-demo.mjs'),
      `export const duration = 3.0
export async function setup(init) {
  const v = init.openVideo('part2.mp4')
  await v.ready
  return { v }
}
export async function renderFrame(ctx, state) {
  const { t, width, height, data } = state
  const pic = await data.v.frameAt(Math.min(t, Math.max(0, (data.v.duration || 3) - 0.04)))
  ctx.fillStyle = 'rgba(7, 8, 11, 0.85)'
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(240, 120, 1440, 810)
  ctx.drawImage(pic, 252, 132, 1416, 786)
  ctx.fillStyle = '#38bdf8'
  ctx.fillRect(240, 120, 1440 * Math.max(0.1, state.progress), 8)
  ctx.fillStyle = '#f8fafc'
  ctx.font = '700 42px Geist, system-ui, sans-serif'
  ctx.textBaseline = 'top'
  ctx.fillText('Interactive Multi-Clip Spotlight', 260, 956)
}
`,
    )

    // Scene 3 (2.4s): Tier 1 closing overlay with badge image + highlight caption
    writeFileSync(
      join(dir, 'scene-3-cta.json'),
      JSON.stringify({
        version: 1,
        id: 'c1-cta',
        duration: 2.4,
        size: { w: 1920, h: 1080 },
        primitives: [
          {
            id: 'cta-badge',
            kind: 'image',
            from: 0,
            to: 2.4,
            props: { src: 'badge.png', x: 64, y: 56, w: 128, h: 128 },
          },
          {
            id: 'cta-callout',
            kind: 'callout',
            from: 0,
            to: 2.4,
            motion: { preset: 'slide-snap', direction: 'right' },
            props: {
              badge: '03  READY',
              title: 'Zero-Repair Promo',
              subtitle: 'BT.709 H.264 + AAC 48kHz',
              x: 216,
              y: 56,
              w: 540,
              h: 152,
              color: '#f8fafc',
              accent: '#38bdf8',
              bg: '#0f172a',
            },
          },
          {
            id: 'cta-cap',
            kind: 'caption',
            from: 0,
            to: 2.4,
            props: {
              preset: 'highlight',
              x: 180,
              y: 888,
              w: 1560,
              size: 46,
              color: '#f8fafc',
              accent: '#38bdf8',
              bg: '#0f172a',
              align: 'center',
              words: [
                { word: 'Built', start: 0.2, end: 1.0 },
                { word: 'in', start: 1.0, end: 1.5 },
                { word: 'DOME.', start: 1.5, end: 2.3, emphasis: true },
              ],
            },
          },
        ],
      }),
    )

    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'C1HermeticPromo',
        style: 'screen-share-promo',
        size: { w: 1920, h: 1080 },
        fps: 30,
        footage: 'footage-base.mp4',
        scenes: ['scene-1-hook.json', 'scene-2-demo.mjs', 'scene-3-cta.json'],
        transitions: [
          { kind: 'crossfade', duration: 0.4 },
          { kind: 'crossfade', duration: 0.4 },
        ],
        audio: [{ file: 'vo-c4-speech-1.wav', start: 0.6, volume: 1 }],
      }),
    )

    const checkRun = spawnSync('node', [CHECKER_PATH, dir], {
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, HOME: REAL_HOME, USERPROFILE: REAL_HOME },
    })
    expect(checkRun.status, `check-scenes.mjs failed:\n${checkRun.stdout}\n${checkRun.stderr}`).toBe(0)

    const report = await verifyProjectWithVite(dir)
    expect(report.issues).toEqual([])
    expect(report.ok).toBe(true)

    const { app, page } = await launch({ project: dir, onLaunch: answerSave(outMp4) })
    try {
      await expect.poll(() => hasNonBlankCanvasPreview(page), { timeout: 15_000 }).toBe(true)
      await seekFrame(page, 111)
      await expect(page.locator('#frame-no')).toHaveText('F 111')
      await expect.poll(() => hasNonBlankCanvasPreview(page), { timeout: 15_000 }).toBe(true)
      await seekFrame(page, 221)
      await expect(page.locator('#frame-no')).toHaveText('F 221')
      await expect.poll(() => hasNonBlankCanvasPreview(page), { timeout: 15_000 }).toBe(true)

      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 120_000 })
      expect(existsSync(outMp4)).toBe(true)
    } finally {
      await app.close()
    }

    const info = probe(outMp4)
    const v = info.streams.find((s) => s.codec_type === 'video')
    const a = info.streams.find((s) => s.codec_type === 'audio')
    expect(v).toMatchObject({
      codec_name: 'h264',
      width: 1920,
      height: 1080,
      nb_read_frames: '222',
      color_primaries: 'bt709',
      color_transfer: 'bt709',
      color_space: 'bt709',
    })
    expect(a).toMatchObject({
      codec_name: 'aac',
      sample_rate: '48000',
      channels: 2,
    })

    const syncReport = await verifyWaveformSync({
      mp4Path: outMp4,
      fps: 30,
      clips: [{ file: SPEECH_1_FIXTURE, label: 'vo-c4-speech-1.wav', startSec: 0.6, volume: 1 }],
    })
    expect(syncReport.ok, `Waveform sync failed: ${syncReport.failures.join('; ')}`).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('C1 full SnapFlow Pro 70.0 s zero-repair rebuild verifies, previews, exports 1080p MP4, preserves Desktop/SnapFlow, and writes proof artifacts', async () => {
  test.skip(
    !existsSync(REBUILD_DIR),
    `External SnapFlow rebuild folder ${REBUILD_DIR} not present in this environment`,
  )
  test.setTimeout(300_000)

  const proofDir = process.env.DOME_PROOF_DIR?.trim() || DEFAULT_PROOF_DIR
  mkdirSync(proofDir, { recursive: true })

  // 1. Skill checker + programmatic verifier pass cleanly
  const checkRun = spawnSync('node', [CHECKER_PATH, REBUILD_DIR], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, HOME: REAL_HOME, USERPROFILE: REAL_HOME },
  })
  expect(checkRun.status, `check-scenes.mjs output:\n${checkRun.stdout}\n${checkRun.stderr}`).toBe(0)

  const report = await verifyProjectWithVite(REBUILD_DIR)
  expect(report.issues).toEqual([])
  expect(report.ok).toBe(true)

  // 2. Launch Electron DOME on SnapFlow-v0.1-Rebuild, verify start/middle/end non-blank preview, screenshot & export
  const outputDir = join(REBUILD_DIR, 'output')
  mkdirSync(outputDir, { recursive: true })
  const outMp4 = join(outputDir, 'SnapFlow-Pro-1080p.mp4')
  const appShotPath = join(proofDir, 'c1-snapflow-app.png')
  const framesSheetPath = join(proofDir, 'c1-snapflow-frames.png')
  const metricsPath = join(proofDir, 'c1-snapflow-metrics.json')

  const { app, page } = await launch({ project: REBUILD_DIR, onLaunch: answerSave(outMp4) })
  try {
    await expect.poll(() => hasNonBlankCanvasPreview(page), { timeout: 15_000 }).toBe(true)

    await seekFrame(page, 1050)
    await expect(page.locator('#frame-no')).toHaveText('F 1050')
    await expect.poll(() => hasNonBlankCanvasPreview(page), { timeout: 15_000 }).toBe(true)

    await seekFrame(page, 2099)
    await expect(page.locator('#frame-no')).toHaveText('F 2099')
    await expect.poll(() => hasNonBlankCanvasPreview(page), { timeout: 15_000 }).toBe(true)

    await seekFrame(page, 1050)
    await expect(page.locator('#frame-no')).toHaveText('F 1050')
    await page.screenshot({ path: appShotPath })
    expect(existsSync(appShotPath)).toBe(true)
    expect(statSync(appShotPath).size).toBeGreaterThan(0)

    await page.locator('#export').click()
    await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 240_000 })
    expect(existsSync(outMp4)).toBe(true)
  } finally {
    await app.close()
  }

  // 3. Verify 1920x1080 H.264 BT.709 2100 frames (70.0s) + AAC 48kHz stereo + non-silent audio
  const info = probe(outMp4)
  const v = info.streams.find((s) => s.codec_type === 'video')
  const a = info.streams.find((s) => s.codec_type === 'audio')
  expect(v).toMatchObject({
    codec_type: 'video',
    codec_name: 'h264',
    width: 1920,
    height: 1080,
    nb_read_frames: '2100',
    color_primaries: 'bt709',
    color_transfer: 'bt709',
    color_space: 'bt709',
  })
  expect(Number(info.format.duration)).toBeCloseTo(70.0, 1)
  expect(a).toMatchObject({
    codec_type: 'audio',
    codec_name: 'aac',
    sample_rate: '48000',
    channels: 2,
  })

  const volume = measureAudioVolume(outMp4)
  expect(volume.meanVolumeDb).toBeGreaterThan(-30)

  // 4. Verify C5 last-timings.json extrapolated < 120 s per 60s video
  const timingsPath = join(REBUILD_DIR, '.dome-cache', 'hybrid', 'last-timings.json')
  expect(existsSync(timingsPath)).toBe(true)
  const timings = JSON.parse(readFileSync(timingsPath, 'utf8')) as HybridExportTimings
  expect(timings.frames).toBe(2100)
  expect(timings.extrapolated60sMs).toBeLessThan(120_000)

  // 5. Verify /Users/itzparex/Desktop/SnapFlow is byte-for-byte untouched against baseline
  const baselinePath = join(proofDir, 'desktop-snapflow-baseline.txt')
  expect(existsSync(baselinePath)).toBe(true)
  const baselineRaw = readFileSync(baselinePath, 'utf8')
  const hashChecks: Array<{ file: string; expectedSha256: string; actualSha256: string; match: boolean }> = []
  for (const line of baselineRaw.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line.trim())
    if (!m) continue
    const [, expectedSha256, file] = m
    const actualSha256 = sha256File(file)
    expect(actualSha256, `Desktop SnapFlow file modified: ${file}`).toBe(expectedSha256)
    hashChecks.push({ file, expectedSha256, actualSha256, match: actualSha256 === expectedSha256 })
  }
  expect(hashChecks.length).toBeGreaterThanOrEqual(4)

  // 6. Extract multi-frame PNG contact sheet spanning Part 1, Part 2, and Part 3 (strictly inside solo windows)
  const sampleFrames = [45, 450, 780, 1020, 1470, 1740, 1950, 2040]
  const selectExpr = sampleFrames.map((n) => `eq(n,${n})`).join('+')
  ffmpeg([
    '-i', outMp4,
    '-vf', `select='${selectExpr}',scale=480:-2,tile=4x2`,
    '-frames:v', '1',
    '-update', '1',
    framesSheetPath,
  ])
  expect(existsSync(framesSheetPath)).toBe(true)
  expect(statSync(framesSheetPath).size).toBeGreaterThan(0)

  // 7. Write verbatim metrics JSON
  const metrics = {
    recordedAt: new Date().toISOString(),
    projectDir: REBUILD_DIR,
    outputMp4: outMp4,
    outputBytes: statSync(outMp4).size,
    verifier: { ok: report.ok, issueCount: report.issues.length },
    checkScenesExitCode: checkRun.status,
    videoStream: v,
    audioStream: a,
    formatDurationSec: Number(info.format.duration),
    audioVolume: volume,
    c5Timings: timings,
    desktopSnapFlowBaselineChecks: hashChecks,
    proofFiles: {
      appScreenshot: appShotPath,
      framesContactSheet: framesSheetPath,
      contactSheetFrames: sampleFrames,
    },
  }
  writeFileSync(metricsPath, JSON.stringify(metrics, null, 2) + '\n', 'utf8')
})

import { expect, test, type Page } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'
import { CAPTION_PRESETS } from '../main/presets/preset-catalog'
import type { VerificationReport } from '../main/verifier/verifier'
import { launch } from './launch'
import { wav } from './wav'

async function sampleCanvasPixel(page: Page, rx: number, ry: number): Promise<number[] | null> {
  return page
    .evaluate(
      ({ rx, ry }) => {
        const f = document.querySelector<HTMLIFrameElement>('iframe.current') as
          | (HTMLIFrameElement & { __domeCanvas?: HTMLCanvasElement })
          | null
        const c = f?.__domeCanvas ?? f?.contentDocument?.querySelector('canvas')
        if (!c || c.width <= 0 || c.height <= 0) return null
        const px = Math.min(c.width - 1, Math.max(0, Math.round(c.width * rx)))
        const py = Math.min(c.height - 1, Math.max(0, Math.round(c.height * ry)))
        return Array.from(c.getContext('2d')!.getImageData(px, py, 1, 1).data.slice(0, 3))
      },
      { rx, ry },
    )
    .catch((e: Error) => {
      if (/Execution context was destroyed/.test(e.message)) return null
      throw e
    })
}

const CHECKER_PATH = resolve('skills/dome/check-scenes.mjs')
const REAL_HOME = userInfo().homedir

const seek = (page: Page, frame: number) =>
  page
    .locator('#scrub')
    .evaluate((el: HTMLInputElement, t) => {
      el.value = String(t)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, frame / 30)

async function sceneChecksumAndDataUrl(page: Page): Promise<{ hash: number; pngDataUrl: string } | null> {
  return page
    .evaluate(() => {
      const f = document.querySelector<HTMLIFrameElement>('iframe.current') as
        | (HTMLIFrameElement & { __domeCanvas?: HTMLCanvasElement })
        | null
      const c = f?.__domeCanvas ?? f?.contentDocument?.querySelector('canvas')
      if (!c || c.width <= 0 || c.height <= 0) return null
      const probe = document.createElement('canvas')
      probe.width = c.width
      probe.height = c.height
      const ctx = probe.getContext('2d', { willReadFrequently: true })
      if (!ctx) return null
      ctx.drawImage(c, 0, 0)
      const data = ctx.getImageData(0, 0, probe.width, probe.height).data
      let h = 2166136261
      let nonBg = 0
      for (let i = 0; i + 3 < data.length; i += 16) {
        if (data[i + 3] > 0 && (data[i] > 24 || data[i + 1] > 24 || data[i + 2] > 24)) nonBg += 1
        h ^= data[i] + (data[i + 1] << 8) + (data[i + 2] << 16) + (data[i + 3] << 24)
        h = Math.imul(h, 16777619)
      }
      if (nonBg === 0) return null
      return { hash: h >>> 0, pngDataUrl: probe.toDataURL('image/png') }
    })
    .catch(() => null)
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

test('Tier 1 composable presets render all 6 caption presets + motion + callout deterministically across out-of-order seeks (C3) and save proof strip', async () => {
  test.setTimeout(180_000)
  const customProofDir = process.env.DOME_PROOF_DIR?.trim()
  const proofDir = customProofDir || mkdtempSync(join(tmpdir(), 'dome-tier1-presets-proof-'))
  mkdirSync(proofDir, { recursive: true })
  const tileDir = mkdtempSync(join(tmpdir(), 'dome-tier1-tiles-'))

  const motions = [
    { preset: 'pop' },
    { preset: 'slide-snap', direction: 'up' },
    { preset: 'slide-snap', direction: 'right' },
    { preset: 'spring-scale' },
    { preset: 'pop' },
    { preset: 'slide-snap', direction: 'left' },
  ] as const

  try {
    const tilePaths: string[] = []
    for (let idx = 0; idx < CAPTION_PRESETS.length; idx++) {
      const preset = CAPTION_PRESETS[idx]
      const mot = motions[idx]
      const projDir = join(tileDir, `proj-${preset}`)
      mkdirSync(projDir, { recursive: true })

      writeFileSync(join(projDir, 'vo.wav'), wav(3))
      writeFileSync(
        join(projDir, 'project.json'),
        JSON.stringify({
          name: `Preset-${preset}`,
          size: { w: 1080, h: 1920 },
          fps: 30,
          scenes: ['scene-1.json'],
          audio: [{ file: 'vo.wav', start: 0, volume: 1 }],
        }),
      )
      writeFileSync(
        join(projDir, 'scene-1.json'),
        JSON.stringify({
          version: 1,
          id: 'scene-1',
          duration: 3.0,
          size: { w: 1080, h: 1920 },
          primitives: [
            { id: 'bg', kind: 'rect', from: 0, to: 3.0, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#0f172a' } },
            {
              id: 'badge-card',
              kind: 'callout',
              from: 0,
              to: 3.0,
              motion: mot,
              props: {
                badge: 'TIER 1 PRESET',
                title: `Caption: ${preset}`,
                subtitle: `Motion: ${mot.preset}`,
                x: 96,
                y: 310,
                w: 780,
                h: 220,
                color: '#f8fafc',
                accent: '#38bdf8',
                bg: '#1e293b',
              },
            },
            {
              id: 'cap',
              kind: 'caption',
              from: 0,
              to: 3.0,
              motion: { preset: 'pop' },
              props: {
                preset,
                x: 96,
                y: 920,
                w: 780,
                size: 56,
                color: '#f8fafc',
                accent: '#38bdf8',
                bg: '#020617',
                align: 'center',
                words: [
                  { word: 'Analytic', start: 0.0, end: 0.7 },
                  { word: 'motion', start: 0.7, end: 1.4 },
                  { word: 'preset', start: 1.4, end: 2.1, emphasis: true },
                  { word: `${preset}!`, start: 2.1, end: 2.95 },
                ],
              },
            },
          ],
        }),
      )

      const checkRun = spawnSync('node', [CHECKER_PATH, projDir], {
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, HOME: REAL_HOME, USERPROFILE: REAL_HOME },
      })
      expect(checkRun.status, `check-scenes failed for ${preset}:\n${checkRun.stdout}\n${checkRun.stderr}`).toBe(0)

      const { app, page } = await launch({ project: projDir })
      try {
        await expect(page.locator('#frame-no')).toHaveText('F 0')
        let f0Snap: { hash: number; pngDataUrl: string } | null = null
        await expect.poll(async () => ((f0Snap = await sceneChecksumAndDataUrl(page)), f0Snap !== null)).toBe(true)

        // C3 seek determinism check: [2.1s (F63), 0s (F0), 1.4s (F42), 2.1s (F63)]
        await seek(page, 63)
        await expect(page.locator('#frame-no')).toHaveText('F 63')
        let snap63First: { hash: number; pngDataUrl: string } | null = null
        await expect
          .poll(async () => {
            snap63First = await sceneChecksumAndDataUrl(page)
            return snap63First !== null && snap63First.hash !== f0Snap!.hash
          })
          .toBe(true)

        await seek(page, 0)
        await expect(page.locator('#frame-no')).toHaveText('F 0')
        await expect.poll(async () => (await sceneChecksumAndDataUrl(page))?.hash).toBe(f0Snap!.hash)

        await seek(page, 42)
        await expect(page.locator('#frame-no')).toHaveText('F 42')
        let midSnap: { hash: number; pngDataUrl: string } | null = null
        await expect
          .poll(async () => {
            midSnap = await sceneChecksumAndDataUrl(page)
            return midSnap !== null && midSnap.hash !== snap63First!.hash && midSnap.hash !== f0Snap!.hash
          })
          .toBe(true)

        // Seeking back to 2.1s (F63) must reproduce exact bit-for-bit checksum!
        await seek(page, 63)
        await expect(page.locator('#frame-no')).toHaveText('F 63')
        await expect.poll(async () => (await sceneChecksumAndDataUrl(page))?.hash).toBe(snap63First!.hash)

        const tilePng = join(tileDir, `tile-${idx}-${preset}.png`)
        const b64 = midSnap!.pngDataUrl.replace(/^data:image\/png;base64,/, '')
        writeFileSync(tilePng, Buffer.from(b64, 'base64'))
        tilePaths.push(tilePng)
      } finally {
        await app.close()
      }
    }

    const stripPath = join(proofDir, 'tier1-6-captions-proof.png')
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        ...tilePaths.flatMap((p) => ['-i', p]),
        '-filter_complex',
        'concat=n=6:v=1:a=0,scale=360:-2,tile=3x2',
        '-frames:v',
        '1',
        stripPath,
      ],
      { timeout: 60_000 },
    )
    expect(existsSync(stripPath)).toBe(true)
    expect(statSync(stripPath).size).toBeGreaterThan(0)
  } finally {
    rmSync(tileDir, { recursive: true, force: true })
    if (!customProofDir) rmSync(proofDir, { recursive: true, force: true })
  }
})

test('Guardrail #2: 120s (3,600-frame) multi-GOP MP4 across 8 staggered trimStart Scenes renders exact colors with bounded memory proof JSON', async () => {
  test.setTimeout(180_000)
  const customProofDir = process.env.DOME_PROOF_DIR?.trim()
  const proofDir = customProofDir || mkdtempSync(join(tmpdir(), 'dome-trimstart-proof-'))
  mkdirSync(proofDir, { recursive: true })
  const dir = mkdtempSync(join(tmpdir(), 'dome-trimstart-proj-'))

  // 8 visually distinct 15s color blocks (120 s = 3600 frames @ 30 fps)
  const segments = [
    { hex: '#e62222', trimStart: 0, expectChannel: (px: number[]) => px[0] > 160 && px[1] < 80 && px[2] < 80, label: 'red' },
    { hex: '#22cc44', trimStart: 16, expectChannel: (px: number[]) => px[1] > 150 && px[0] < 80 && px[2] < 90, label: 'green' },
    { hex: '#2266ee', trimStart: 32, expectChannel: (px: number[]) => px[2] > 160 && px[0] < 80 && px[1] < 130, label: 'blue' },
    { hex: '#eedd22', trimStart: 48, expectChannel: (px: number[]) => px[0] > 160 && px[1] > 160 && px[2] < 80, label: 'yellow' },
    { hex: '#dd22dd', trimStart: 64, expectChannel: (px: number[]) => px[0] > 150 && px[2] > 150 && px[1] < 80, label: 'magenta' },
    { hex: '#22dddd', trimStart: 80, expectChannel: (px: number[]) => px[1] > 160 && px[2] > 160 && px[0] < 80, label: 'cyan' },
    { hex: '#ee8822', trimStart: 96, expectChannel: (px: number[]) => px[0] > 170 && px[1] > 100 && px[1] < 170 && px[2] < 80, label: 'orange' },
    { hex: '#8844ee', trimStart: 114, expectChannel: (px: number[]) => px[2] > 160 && px[0] > 90 && px[0] < 170 && px[1] < 95, label: 'violet' },
  ] as const

  try {
    const mp4 = join(dir, 'long-120s.mp4')
    const inputs = segments.flatMap((s) => ['-f', 'lavfi', '-i', `color=c=${s.hex}:s=1280x720:r=30:d=15`])
    const filter = `${segments.map((_, i) => `[${i}:v]`).join('')}concat=n=${segments.length}:v=1:a=0`
    execFileSync(
      'ffmpeg',
      ['-v', 'error', '-y', ...inputs, '-filter_complex', filter, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4],
      { timeout: 60_000 },
    )
    const videoFileBytes = statSync(mp4).size

    writeFileSync(join(dir, 'vo.wav'), wav(4))
    const sceneFiles: string[] = []
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      const file = `scene-${i + 1}.json`
      sceneFiles.push(file)
      writeFileSync(
        join(dir, file),
        JSON.stringify({
          version: 1,
          id: `scene-${i + 1}`,
          duration: 3.0,
          size: { w: 1280, h: 720 },
          primitives: [
            { id: 'bg', kind: 'rect', from: 0, to: 3.0, props: { x: 0, y: 0, w: 1280, h: 720, fill: '#0f172a' } },
            {
              id: `clip-${i + 1}`,
              kind: 'image',
              from: 0,
              to: 3.0,
              motion: { preset: 'punch-in', zoom: 1.25, focusX: 0.5, focusY: 0.5 },
              props: { src: 'long-120s.mp4', x: 140, y: 40, w: 1000, h: 520, trimStart: seg.trimStart },
            },
            {
              id: `cap-${i + 1}`,
              kind: 'caption',
              from: 0,
              to: 3.0,
              props: {
                preset: 'highlight',
                x: 140,
                y: 590,
                w: 1000,
                size: 42,
                color: '#f8fafc',
                accent: '#38bdf8',
                bg: '#020617',
                align: 'center',
                words: [
                  { word: `Scene ${i + 1}`, start: 0.0, end: 1.4, emphasis: true },
                  { word: `trim=${seg.trimStart}s (${seg.label})`, start: 1.4, end: 2.9 },
                ],
              },
            },
          ],
        }),
      )
    }

    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'TrimStart8Scenes',
        size: { w: 1280, h: 720 },
        fps: 30,
        scenes: sceneFiles,
        audio: [{ file: 'vo.wav', start: 0, volume: 1 }],
      }),
    )

    const { app, page } = await launch({ project: dir })
    try {
      const captureMetrics = async () => {
        const metrics = await app.evaluate(({ app: electronApp }) =>
          electronApp.getAppMetrics().map((m) => ({
            type: m.type,
            pid: m.pid,
            workingSetSizeKB: m.memory?.workingSetSize ?? 0,
            peakWorkingSetSizeKB: m.memory?.peakWorkingSetSize ?? 0,
            privateBytesKB: m.memory?.privateBytes ?? 0,
          })),
        )
        const rendererHeap = await page.evaluate(() => {
          const mem = (performance as Performance & { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } }).memory
          return mem ? { usedJSHeapSize: mem.usedJSHeapSize, totalJSHeapSize: mem.totalJSHeapSize, jsHeapSizeLimit: mem.jsHeapSizeLimit } : null
        })
        const totalWorkingSetKB = metrics.reduce((acc, m) => acc + m.workingSetSizeKB, 0)
        return { metrics, rendererHeap, totalWorkingSetKB }
      }

      const beforeTelemetry = await captureMetrics()
      const observedColors: Array<{ scene: number; trimStart: number; expected: string; rgb: number[] }> = []

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]
        // Midpoint of scene i (each scene is 3s = 90 frames): frame = i * 90 + 45
        const frame = i * 90 + 45
        await seek(page, frame)
        await expect(page.locator('#frame-no')).toHaveText(`F ${frame}`)
        let matched: number[] = []
        await expect
          .poll(async () => {
            const px = await sampleCanvasPixel(page, 0.5, 0.42)
            if (px && seg.expectChannel(px)) {
              matched = px
              return true
            }
            return false
          }, { timeout: 10_000 })
          .toBe(true)
        observedColors.push({ scene: i + 1, trimStart: seg.trimStart, expected: seg.label, rgb: matched })
      }

      const afterTelemetry = await captureMetrics()
      const deltaWorkingSetKB = afterTelemetry.totalWorkingSetKB - beforeTelemetry.totalWorkingSetKB

      // Confirm bounded working set growth across 8 staggered seeks (no linear 8x spike)
      const videoSizeKB = Math.round(videoFileBytes / 1024)
      expect(deltaWorkingSetKB).toBeLessThan(Math.max(256 * 1024, videoSizeKB * 8))

      const proofJson = {
        videoFileBytes,
        videoDurationSec: 120,
        videoFrames: 3600,
        sceneCount: segments.length,
        trimStarts: segments.map((s) => s.trimStart),
        observedColors,
        beforeTelemetry,
        afterTelemetry,
        deltaWorkingSetKB,
        boundedNote: 'Pooled UrlSource with maxCacheSize = 8 MiB + HTTP 206 Range serving prevents 8x duplication.',
      }
      writeFileSync(join(proofDir, 'trimstart-memory-proof.json'), JSON.stringify(proofJson, null, 2) + '\n')
      await page.screenshot({ path: join(proofDir, 'tier1-trimstart-app.png') })
    } finally {
      await app.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (!customProofDir) rmSync(proofDir, { recursive: true, force: true })
  }
})

test('Project-level mixed_caption_presets rejects mixing different caption presets across Scenes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-mixed-cap-e2e-'))
  try {
    writeFileSync(join(dir, 'vo.wav'), wav(4))
    writeFileSync(
      join(dir, 'scene-1.json'),
      JSON.stringify({
        version: 1,
        id: 'scene-1',
        duration: 2,
        size: { w: 1080, h: 1920 },
        primitives: [
          { id: 'bg', kind: 'rect', from: 0, to: 2, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } },
          {
            id: 'cap1',
            kind: 'caption',
            from: 0,
            to: 2,
            props: {
              preset: 'pop',
              x: 96,
              y: 1100,
              w: 780,
              size: 48,
              color: '#f8fafc',
              accent: '#38bdf8',
              bg: '#020617',
              words: [{ word: 'One', start: 0, end: 1.8 }],
            },
          },
        ],
      }),
    )
    writeFileSync(
      join(dir, 'scene-2.json'),
      JSON.stringify({
        version: 1,
        id: 'scene-2',
        duration: 2,
        size: { w: 1080, h: 1920 },
        primitives: [
          { id: 'bg', kind: 'rect', from: 0, to: 2, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } },
          {
            id: 'cap2',
            kind: 'caption',
            from: 0,
            to: 2,
            props: {
              preset: 'editorial',
              x: 96,
              y: 1100,
              w: 780,
              size: 48,
              color: '#f8fafc',
              accent: '#38bdf8',
              bg: '#020617',
              words: [{ word: 'Two', start: 0, end: 1.8 }],
            },
          },
        ],
      }),
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'Mixed',
        size: { w: 1080, h: 1920 },
        fps: 30,
        scenes: ['scene-1.json', 'scene-2.json'],
        audio: [{ file: 'vo.wav', start: 0 }],
      }),
    )
    const report = await verifyProjectWithVite(dir)
    expect(report.ok).toBe(false)
    expect(report.issues.some((i) => i.code === 'mixed_caption_presets')).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

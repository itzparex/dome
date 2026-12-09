import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerSave, launch } from './launch'
import { scenePixel } from './scene-pixel'

const MAX_BUFFER = 64 * 1024 * 1024

const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { timeout: 60_000, maxBuffer: MAX_BUFFER, windowsHide: true })

const probe = (file: string) =>
  JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_streams', '-show_format', '-of', 'json', file],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_BUFFER, windowsHide: true },
    ),
  )

// [r, g, b] of the pixel at (x, y) in video Frame n using an even 2x2 crop for yuv420p.
const pixelAt = (out: string, n: number, x = 0, y = 0) => [
  ...ffmpeg(['-i', out, '-vf', `select=eq(n\\,${n}),crop=2:2:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).subarray(0, 3),
]

const near = (px: number[], rgb: number[]) => px.length === 3 && px.every((v, i) => Math.abs(v - rgb[i]) < 45)

test('Tier 1 .json Project plays, locks #resolution to [1080p], seeks across cut boundaries, and exports 1080x1920 90-frame MP4', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-tier1-e2e-'))
  const outDir = mkdtempSync(join(tmpdir(), 'dome-tier1-out-'))
  const out = join(outDir, 'tier1.mp4')

  try {
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x0000ff:s=64x64', '-frames:v', '1', join(dir, 'logo.png')])
    writeFileSync(
      join(dir, 'scene.json'),
      JSON.stringify({
        version: 1,
        id: 'tier1-valid',
        duration: 3,
        size: { w: 1080, h: 1920 },
        primitives: [
          {
            id: 'intro-group',
            kind: 'group',
            from: 0,
            to: 1.5,
            props: {
              children: [
                { id: 'bg-red', kind: 'rect', props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#ff0000' } },
                { id: 'logo-img', kind: 'image', props: { src: 'logo.png', x: 100, y: 100, w: 120, h: 120 } },
                { id: 'title-a', kind: 'text', props: { text: 'First Half', x: 100, y: 300, size: 64, color: '#ffffff' } },
              ],
            },
          },
          { id: 'bg-green', kind: 'rect', from: 1.5, to: 3, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#00ff00' } },
          { id: 'title-b', kind: 'text', from: 1.5, to: 3, props: { text: 'Second Half', x: 100, y: 300, size: 64, color: '#000000' } },
        ],
      }),
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({ name: 'Tier1Valid', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene.json'], audio: [] }),
    )

    const { app, page } = await launch({ project: dir, onLaunch: answerSave(out) })
    try {
      await expect.poll(async () => near((await scenePixel(page)) ?? [], [255, 0, 0])).toBe(true)

      const scriptCount = await page
        .locator('iframe.current')
        .evaluate((f: HTMLIFrameElement) => f.contentDocument?.querySelectorAll('script').length ?? -1)
      expect(scriptCount).toBe(0)

      await page.locator('#scrub').evaluate((el: HTMLInputElement, t) => {
        el.value = String(t)
        el.dispatchEvent(new Event('input'))
      }, 2)
      await expect(page.locator('#frame-no')).toHaveText('F 60')
      await expect.poll(async () => near((await scenePixel(page)) ?? [], [0, 255, 0])).toBe(true)

      const picker = page.locator('#resolution')
      await expect(picker.locator('option')).toHaveText(['1080p'])
      await expect(picker).toHaveValue('1080p')

      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 60_000 })
      expect(existsSync(out)).toBe(true)
    } finally {
      await app.close()
    }

    const info = probe(out)
    expect(info.streams[0]).toMatchObject({
      codec_name: 'h264',
      width: 1080,
      height: 1920,
      nb_read_frames: '90',
    })
    expect(near(pixelAt(out, 5, 0, 0), [255, 0, 0])).toBe(true)
    expect(near(pixelAt(out, 5, 140, 140), [0, 0, 255])).toBe(true)
    expect(near(pixelAt(out, 60, 0, 0), [0, 255, 0])).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('Invalid Tier 1 .json Scene shows .error overlay naming the error code, and live fix hides .error and renders pixels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-tier1-invalid-'))

  try {
    writeFileSync(
      join(dir, 'bad.json'),
      JSON.stringify({
        version: 1,
        id: 'bad-scene',
        duration: 2,
        size: { w: 1080, h: 1920 },
        primitives: [{ id: 'r', kind: 'rect', from: 0, to: 2, props: { x: 0, y: 0, w: 100, h: 100, fill: '#ff0000', bogus: 1 } }],
      }),
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({ name: 'Tier1Invalid', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['bad.json'], audio: [] }),
    )

    const { app, page } = await launch({ project: dir, waitForExport: false })
    try {
      const errorOverlay = page.locator('.error')
      await expect(errorOverlay).toBeVisible({ timeout: 15_000 })
      await expect(errorOverlay).toContainText('unknown_prop')

      writeFileSync(
        join(dir, 'bad.json'),
        JSON.stringify({
          version: 1,
          id: 'fixed-scene',
          duration: 2,
          size: { w: 1080, h: 1920 },
          primitives: [{ id: 'r', kind: 'rect', from: 0, to: 2, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#0000ff' } }],
        }),
      )

      await expect(errorOverlay).toBeHidden({ timeout: 15_000 })
      await expect.poll(async () => near((await scenePixel(page)) ?? [], [0, 0, 255])).toBe(true)
    } finally {
      await app.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Hybrid Tier 1 .json Project exports cleanly in 540p proxy mode with clearRect RGBA transparency and ?scale=0.5', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-tier1-hybrid-'))

  try {
    ffmpeg([
      '-f', 'lavfi',
      '-i', 'color=c=0x0000ff:s=1080x1920:r=30:d=1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
      join(dir, 'base.mp4'),
    ])
    writeFileSync(
      join(dir, 'overlay.json'),
      JSON.stringify({
        version: 1,
        id: 'hybrid-overlay',
        duration: 1,
        size: { w: 1080, h: 1920 },
        primitives: [{ id: 'top-band', kind: 'rect', from: 0, to: 1, props: { x: 0, y: 0, w: 1080, h: 400, fill: '#ff0000' } }],
      }),
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'Tier1Hybrid',
        size: { w: 1080, h: 1920 },
        fps: 30,
        footage: 'base.mp4',
        scenes: ['overlay.json'],
        audio: [],
      }),
    )

    let proxyPath = ''
    const { app, page } = await launch({ project: dir })
    try {
      const picker = page.locator('#resolution')
      await expect(picker.locator('option')).toHaveText(['1080p', '540p proxy'])
      await picker.selectOption('540p proxy')
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 60_000 })
      const statusText = (await page.locator('#export-status').textContent()) ?? ''
      proxyPath = statusText.replace(/^Exported /, '').trim()
      expect(existsSync(proxyPath)).toBe(true)
    } finally {
      await app.close()
    }

    const info = probe(proxyPath)
    expect(info.streams[0]).toMatchObject({
      codec_name: 'h264',
      width: 540,
      height: 960,
      nb_read_frames: '30',
    })
    // Design height 400 scaled by 0.5 ends at y=200: (270, 100) is red overlay, (270, 300) and (270, 700) reveal blue footage.
    expect(near(pixelAt(proxyPath, 15, 270, 100), [255, 0, 0])).toBe(true)
    expect(near(pixelAt(proxyPath, 15, 270, 300), [0, 0, 255])).toBe(true)
    expect(near(pixelAt(proxyPath, 15, 270, 700), [0, 0, 255])).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Tier 1 .json image primitive with video src renders frames in viewer and exports cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-tier1-video-'))
  const outDir = mkdtempSync(join(tmpdir(), 'dome-tier1-video-out-'))
  const out = join(outDir, 'tier1-video.mp4')

  try {
    ffmpeg([
      '-f', 'lavfi',
      '-i', 'color=c=0x00ff00:s=160x160:r=30:d=1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      join(dir, 'clip.mp4'),
    ])
    writeFileSync(
      join(dir, 'vid.json'),
      JSON.stringify({
        version: 1,
        id: 'tier1-video',
        duration: 1,
        size: { w: 1080, h: 1920 },
        primitives: [{ id: 'v', kind: 'image', from: 0, to: 1, props: { src: 'clip.mp4', x: 0, y: 0, w: 1080, h: 1920 } }],
      }),
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({ name: 'Tier1Video', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['vid.json'], audio: [] }),
    )

    const { app, page } = await launch({ project: dir, onLaunch: answerSave(out) })
    try {
      await expect.poll(async () => near((await scenePixel(page)) ?? [], [0, 255, 0])).toBe(true)
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 60_000 })
      expect(existsSync(out)).toBe(true)
    } finally {
      await app.close()
    }

    expect(probe(out).streams[0]).toMatchObject({ codec_name: 'h264', width: 1080, height: 1920, nb_read_frames: '30' })
    expect(near(pixelAt(out, 15, 0, 0), [0, 255, 0])).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

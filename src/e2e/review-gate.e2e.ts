import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './launch'
import { wav } from './wav'

const makeMedia = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], {
    stdio: 'pipe',
    timeout: 30_000,
  })

function seedReviewAssets(dir: string) {
  makeMedia(
    [
      '-f',
      'lavfi',
      '-i',
      'color=c=#d9534f:size=360x640:rate=30:duration=2',
      '-f',
      'lavfi',
      '-i',
      'color=c=#2e86de:size=360x640:rate=30:duration=2',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
    ],
    join(dir, 'clip.mp4'),
  )
  makeMedia(
    ['-f', 'lavfi', '-i', 'color=c=#68b86b:size=360x640:duration=0.1', '-frames:v', '1'],
    join(dir, 'card.png'),
  )
  writeFileSync(join(dir, 'vo-intro.wav'), wav(4))
  writeFileSync(
    join(dir, 'script.txt'),
    'First visual hook for DOME\nSecond card shows pacing\nFinal call to action\n',
  )
}

const previewPixel = (page: import('@playwright/test').Page, x: number, y: number) =>
  page.locator('#review-preview').evaluate(
    (c: HTMLCanvasElement, pt) => Array.from(c.getContext('2d')!.getImageData(pt.x, pt.y, 1, 1).data.slice(0, 3)),
    { x, y },
  )

const previewChecksum = (page: import('@playwright/test').Page) =>
  page.locator('#review-preview').evaluate((c: HTMLCanvasElement) => {
    const data = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data
    let h = 2166136261
    for (let i = 0; i < data.length; i += 16) {
      h ^= data[i] + (data[i + 1] << 8) + (data[i + 2] << 16)
      h = Math.imul(h, 16777619)
    }
    return h >>> 0
  })

test('SET_UP state without project.json opens Review Gate from #setup-review, generates real sprites, and preserves project.json absence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-review-setup-'))
  seedReviewAssets(dir)
  const { app, page } = await launch({ project: dir, waitForExport: false })
  try {
    await expect(page.locator('.set-up')).toBeVisible()
    await expect(page.locator('.set-up')).toContainText('Drop your files in.Your Agent builds the rest.')
    await expect(page.locator('#setup-review')).toBeVisible()
    await expect(page.locator('#review-open')).toBeEnabled()

    await page.locator('#setup-review').click()
    await expect(page.locator('#review-panel')).toBeVisible()
    await expect(page.locator('#review-frames .review-frame-btn')).toHaveCount(5)
    expect(existsSync(join(dir, 'project.json'))).toBe(false)

    await page.locator('#review-close').click()
    await expect(page.locator('#review-panel')).toBeHidden()
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

test('Review Gate previews actual frames, switches 3 pacing variants, updates canvas live on structured knobs, locks .dome/review.json, and restores across relaunch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dome-review-e2e-'))
  const customProofDir = process.env.DOME_PROOF_DIR?.trim()
  const proofDir = customProofDir || mkdtempSync(join(tmpdir(), 'dome-a9-proof-'))
  const dir = join(root, 'proj')
  const userData = join(root, 'user')
  mkdirSync(dir, { recursive: true })
  seedReviewAssets(dir)
  writeFileSync(
    join(dir, 'scene-1.html'),
    '<canvas id="c" width="1080" height="1920"></canvas><script>window.TOTAL=2;window.renderAt=()=>{}</script>',
  )
  writeFileSync(
    join(dir, 'project.json'),
    JSON.stringify({
      name: 'ReviewGate',
      size: { w: 1080, h: 1920 },
      fps: 30,
      scenes: ['scene-1.html'],
      audio: [{ file: 'vo-intro.wav', start: 0, volume: 1 }],
    }),
  )

  mkdirSync(proofDir, { recursive: true })
  let { app, page } = await launch({ project: dir, userData })
  try {
    await page.setViewportSize({ width: 1280, height: 860 })
    await page.locator('#review-open').click()
    await expect(page.locator('#review-panel')).toBeVisible()

    // 4 video sprite thumbnails + 1 still image = 5 frame buttons with non-zero dimensions
    const frameButtons = page.locator('#review-frames .review-frame-btn')
    await expect(frameButtons).toHaveCount(5)
    const firstBox = await frameButtons.first().locator('.review-thumb').boundingBox()
    expect(firstBox!.width).toBeGreaterThan(20)
    expect(firstBox!.height).toBeGreaterThan(20)

    // Clicking first video frame (#d9534f red), last video frame (#2e86de blue), and card.png (#68b86b green)
    // draws real extracted pixels onto #review-preview (sampled at x=180, y=240 above caption pill & below top HUD).
    await frameButtons.nth(0).click()
    await expect
      .poll(async () => {
        const [r, , b] = await previewPixel(page, 180, 240)
        return r > 160 && r > b + 40
      })
      .toBe(true)

    await frameButtons.nth(3).click()
    await expect
      .poll(async () => {
        const [r, , b] = await previewPixel(page, 180, 240)
        return b > 160 && b > r + 40
      })
      .toBe(true)

    await frameButtons.nth(4).click()
    await expect
      .poll(async () => {
        const [r, g, b] = await previewPixel(page, 180, 240)
        return g > 140 && g > r + 30 && g > b + 30
      })
      .toBe(true)

    // Return to first real video frame for Balanced proof screenshot
    await frameButtons.nth(0).click()
    await expect
      .poll(async () => {
        const [r, , b] = await previewPixel(page, 180, 240)
        return r > 160 && r > b + 40
      })
      .toBe(true)

    await page.locator('#review-variants input[value="balanced"]').locator('..').click()
    await expect(page.locator('#review-beats .review-beat-btn')).toHaveCount(3)
    const balancedShot = join(proofDir, 'a9-review-gate-balanced.png')
    await page.screenshot({ path: balancedShot })
    expect(statSync(balancedShot).size).toBeGreaterThan(0)

    // Switch across all 3 pacing variants and verify beat schedule + preview repaint
    const balancedSum = await previewChecksum(page)
    await page.locator('#review-variants input[value="snappy"]').locator('..').click()
    await expect(page.locator('#review-beats .review-beat-btn')).toHaveCount(4)
    await expect.poll(() => previewChecksum(page)).not.toBe(balancedSum)
    const snappyShot = join(proofDir, 'a9-review-gate-snappy.png')
    await page.screenshot({ path: snappyShot })
    expect(statSync(snappyShot).size).toBeGreaterThan(0)

    const snappySum = await previewChecksum(page)
    await page.locator('#review-variants input[value="editorial"]').locator('..').click()
    await expect(page.locator('#review-beats .review-beat-btn')).toHaveCount(2)
    await expect.poll(() => previewChecksum(page)).not.toBe(snappySum)

    // Adjust structured knobs and verify #review-preview repaints in < 1 s each
    const setRange = async (selector: string, val: string) => {
      await page.locator(selector).evaluate((el: HTMLInputElement, v) => {
        el.value = v
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
      }, val)
    }

    let prev = await previewChecksum(page)
    await setRange('#review-caption-y', '38')
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)

    prev = await previewChecksum(page)
    await setRange('#review-caption-scale', '130')
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)

    prev = await previewChecksum(page)
    await page.locator('#review-safe-zone').click()
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)
    prev = await previewChecksum(page)
    await page.locator('#review-safe-zone').click() // restore safe zone ON
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)

    prev = await previewChecksum(page)
    await setRange('#review-crossfade', '0.8')
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)

    // Preset overrides update #review-preset-reason and repaint #review-preview synchronously (< 50 ms)
    await expect(page.locator('#review-caption-preset')).toHaveValue('auto')
    await expect(page.locator('#review-preset-reason')).not.toBeEmpty()

    const livePresetResult = await page.evaluate(() => {
      const c = document.getElementById('review-preview') as HTMLCanvasElement
      const ctx = c.getContext('2d')!
      const hash = () => {
        const data = ctx.getImageData(0, 0, c.width, c.height).data
        let h = 2166136261
        for (let i = 0; i < data.length; i += 16) {
          h ^= data[i] + (data[i + 1] << 8) + (data[i + 2] << 16)
          h = Math.imul(h, 16777619)
        }
        return h >>> 0
      }
      const before = hash()
      const sel = document.getElementById('review-caption-preset') as HTMLSelectElement
      const t0 = performance.now()
      sel.value = 'karaoke'
      sel.dispatchEvent(new Event('change', { bubbles: true }))
      const after = hash()
      const dtMs = performance.now() - t0
      return { changed: before !== after, dtMs }
    })
    expect(livePresetResult.changed).toBe(true)
    expect(livePresetResult.dtMs).toBeLessThan(50)
    await expect(page.locator('#review-preset-reason')).toContainText(/karaoke/i)

    prev = await previewChecksum(page)
    await page.locator('#review-motion-preset').selectOption('spring-scale')
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)

    prev = await previewChecksum(page)
    await page.locator('#review-framing-preset').selectOption('callout-pill')
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)

    prev = await previewChecksum(page)
    await page.locator('#review-framing-preset').selectOption('punch-in-callout')
    await expect.poll(() => previewChecksum(page), { timeout: 1_000 }).not.toBe(prev)

    // W-SEC-01b: untrusted click on #review-lock / #review-copy must not write .dome/review.json
    await page.evaluate(() => {
      document.getElementById('review-lock')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      document.getElementById('review-copy')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await page.waitForTimeout(150)
    expect(existsSync(join(dir, '.dome', 'review.json'))).toBe(false)

    // Genuine click on #review-copy locks .dome/review.json and copies Connect prompt with locked plan
    await app.evaluate(({ clipboard }) => clipboard.writeText(''))
    await page.locator('#review-copy').click()
    await expect(page.locator('#review-lock-badge')).toBeVisible()
    await expect(page.locator('#toast')).toBeVisible()

    await expect.poll(() => existsSync(join(dir, '.dome', 'review.json'))).toBe(true)
    const saved = JSON.parse(readFileSync(join(dir, '.dome', 'review.json'), 'utf8'))
    expect(saved.locked).toBe(true)
    expect(saved.selectedVariant).toBe('editorial')
    expect(saved.knobs).toMatchObject({
      aspect: '9:16',
      fps: 30,
      safeZone: true,
      captionY: 38,
      captionScale: 130,
      crossfadeSec: 0.8,
      captionPreset: 'karaoke',
      motionPreset: 'spring-scale',
      framingPreset: 'punch-in-callout',
    })
    expect(saved.presetSelection).toMatchObject({
      mode: 'locked',
      effectiveCaption: 'karaoke',
      effectiveMotion: 'spring-scale',
      effectiveFraming: 'punch-in-callout',
    })

    const clip = await app.evaluate(({ clipboard }) => clipboard.readText())
    expect(clip).toContain('.dome/review.json')
    expect(clip).toContain('editorial (Measured)')
    expect(clip).toContain('captionY=38%')
    expect(clip).toContain('captionScale=130%')
    expect(clip).toContain('crossfadeSec=0.8s')
    expect(clip).toContain('LOCKED USER PRESET')
    expect(clip).toContain('caption=karaoke')
    expect(clip).toContain('motion=spring-scale')
    expect(clip).toContain('framing=punch-in-callout')
    expect(clip).toContain('scene-1')
    expect(clip).toContain('scene-2')
    await app.close()

    // Relaunch restores locked Review Gate state and Connect prompt includes locked plan
    ;({ app, page } = await launch({ project: dir, userData }))
    await expect(page.locator('#review-open')).toHaveClass(/locked/)

    await app.evaluate(({ clipboard }) => clipboard.writeText(''))
    await page.locator('#connect').click()
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toContain('LOCKED USER PRESET')

    await page.locator('#review-open').click()
    await expect(page.locator('#review-panel')).toBeVisible()
    await expect(page.locator('#review-lock-badge')).toBeVisible()
    await expect(page.locator('#review-variants input[value="editorial"]')).toBeChecked()
    await expect(page.locator('#review-caption-preset')).toHaveValue('karaoke')
    await expect(page.locator('#review-motion-preset')).toHaveValue('spring-scale')
    await expect(page.locator('#review-framing-preset')).toHaveValue('punch-in-callout')
    await expect(page.locator('#review-caption-y')).toHaveValue('38')
    await expect(page.locator('#review-caption-scale')).toHaveValue('130')
    await expect(page.locator('#review-crossfade')).toHaveValue('0.8')
  } finally {
    await app.close().catch(() => {})
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
    if (!customProofDir) rmSync(proofDir, { recursive: true, force: true, maxRetries: 10 })
  }
})

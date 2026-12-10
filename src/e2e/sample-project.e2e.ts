import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { answerSave, launch } from './launch'

const REAL_SAMPLE_DIR = resolve('resources/sample-project')

const probe = (file: string) =>
  JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
    }),
  ) as {
    streams: Array<{
      codec_type: string
      codec_name: string
      width?: number
      height?: number
      nb_read_frames?: string
    }>
  }

async function hasNonBlankStageCanvas(page: Page): Promise<boolean> {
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
    .catch(() => false)
}

async function allReviewThumbsPainted(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const thumbs = [...document.querySelectorAll<HTMLCanvasElement>('#review-frames .review-frame-btn .review-thumb')]
      if (thumbs.length === 0) return false
      return thumbs.every((c) => {
        const rect = c.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0 || c.width <= 0 || c.height <= 0) return false
        const ctx = c.getContext('2d')
        if (!ctx) return false
        const { data } = ctx.getImageData(0, 0, c.width, c.height)
        for (let i = 0; i + 3 < data.length; i += 16) {
          // Review thumb placeholder fills #15120f (21, 18, 15); loaded media paints distinct pixels.
          if (Math.abs(data[i] - 21) > 4 || Math.abs(data[i + 1] - 18) > 4 || Math.abs(data[i + 2] - 15) > 4) {
            return true
          }
        }
        return false
      })
    })
    .catch(() => false)
}

function assertSampleTemplateClean() {
  for (const generated of ['assets.json', '.dome', '.dome-cache', 'notes.json']) {
    expect(existsSync(join(REAL_SAMPLE_DIR, generated)), `template must not contain ${generated}`).toBe(false)
  }
}

test('W-ONB-01: one-click bundled sample loads, reviews, locks, exports 330F 1080p MP4 with audio, relaunches, and resets cleanly', async () => {
  test.setTimeout(180_000)

  const root = mkdtempSync(join(tmpdir(), 'dome-w-onb-01-'))
  const userData = join(root, 'userData')
  const outDir = join(root, 'out')
  mkdirSync(userData, { recursive: true })
  mkdirSync(outDir, { recursive: true })
  const outMp4 = join(outDir, 'dome-sample-promo.mp4')
  const proofDir = process.env.DOME_PROOF_DIR?.trim()
  if (proofDir) mkdirSync(proofDir, { recursive: true })

  let { app, page } = await launch({ userData, waitForExport: false })
  try {
    // 1. Empty DOME launch welcome actions
    await expect(page.locator('#welcome-open-folder')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('#welcome-open-sample')).toBeVisible()
    await expect(page.locator('#asset-blocker')).toBeHidden()
    const [errBox, warnBox] = await Promise.all([
      page.locator('#stage .error').boundingBox(),
      page.locator('#stage .error .model-warning').boundingBox(),
    ])
    expect(errBox).not.toBeNull()
    expect(warnBox).not.toBeNull()
    expect(Math.abs((warnBox!.x + warnBox!.width / 2) - (errBox!.x + errBox!.width / 2))).toBeLessThanOrEqual(2)
    if (proofDir) {
      const shot = join(proofDir, 'w-onb-01-welcome.png')
      await page.screenshot({ path: shot })
      expect(statSync(shot).size).toBeGreaterThan(0)
    }

    // 2. Click #welcome-open-sample -> DOME Sample Promo (30 fps) loads from <userData>/DOME Sample
    await page.locator('#welcome-open-sample').click()
    await expect(page.locator('#export')).toBeEnabled({ timeout: 20_000 })
    await expect(page.locator('#project')).toContainText('DOME Sample Promo')
    await expect(page.locator('#project')).toContainText('30 fps')
    await expect(page.locator('#scene-list > li')).toHaveCount(3)
    await expect(page.locator('#asset-blocker')).toBeHidden()
    await expect(page.locator('#lanes')).toBeVisible()
    await expect(page.locator('#lanes')).toContainText('vo-promo.wav')
    await expect.poll(() => hasNonBlankStageCanvas(page), { timeout: 15_000 }).toBe(true)

    const materializedDir = join(userData, 'DOME Sample')
    expect(existsSync(join(materializedDir, 'project.json'))).toBe(true)
    assertSampleTemplateClean()

    await page.setViewportSize({ width: 1280, height: 860 })
    await expect
      .poll(
        () =>
          page
            .evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
            .catch(() => false),
        { timeout: 5_000 },
      )
      .toBe(true)
    if (proofDir) {
      const shot = join(proofDir, 'w-onb-01-sample-loaded.png')
      await page.screenshot({ path: shot })
      expect(statSync(shot).size).toBeGreaterThan(0)
    }

    // 3. Open #review-open -> zero blockers, actual rendered frames, 3 pacing variants, auto presets, lock .dome/review.json
    await page.locator('#review-open').click()
    await expect(page.locator('#review-panel')).toBeVisible()
    await expect(page.locator('#review-lock')).toBeEnabled({ timeout: 15_000 })
    await expect(page.locator('#review-warnings')).toBeHidden()
    await expect(page.locator('#review-frames .review-frame-btn')).toHaveCount(5)
    await expect.poll(() => allReviewThumbsPainted(page), { timeout: 15_000 }).toBe(true)
    await page
      .locator('#review-panel')
      .evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => null))))
    await expect(page.locator('#review-variants input[name="review-variant"]')).toHaveCount(3)
    await expect(page.locator('#review-caption-preset')).toHaveValue('auto')
    await expect(page.locator('#review-motion-preset')).toHaveValue('auto')
    await expect(page.locator('#review-framing-preset')).toHaveValue('auto')
    await expect(page.locator('#review-preset-reason')).not.toBeEmpty()
    await expect(page.locator('#review-preset-reason')).toContainText(/brand colors/i)

    if (proofDir) {
      const shot = join(proofDir, 'w-onb-01-sample-review.png')
      await page.screenshot({ path: shot })
      expect(statSync(shot).size).toBeGreaterThan(0)
    }

    await page.locator('#review-lock').click()
    await expect(page.locator('#review-lock-badge')).toBeVisible()
    await expect(page.locator('#review-open')).toHaveClass(/locked/)
    await expect.poll(() => existsSync(join(materializedDir, '.dome', 'review.json'))).toBe(true)
    const savedReview = JSON.parse(readFileSync(join(materializedDir, '.dome', 'review.json'), 'utf8'))
    expect(savedReview.presetSelection?.signalsUsed).toContain('brand colors')
    await page.locator('#review-close').click()
    await expect(page.locator('#review-panel')).toBeHidden()

    // 4. Stub save dialog BEFORE clicking #export -> Export MP4 -> ffprobe verification
    await answerSave(outMp4)(app)
    await page.locator('#export').click()
    await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 120_000 })

    expect(statSync(outMp4).size).toBeGreaterThan(20_000)
    const probed = probe(outMp4)
    const videoStream = probed.streams.find((s) => s.codec_type === 'video')
    const audioStream = probed.streams.find((s) => s.codec_type === 'audio')
    expect(videoStream).toMatchObject({
      codec_name: 'h264',
      width: 1920,
      height: 1080,
      nb_read_frames: '330',
    })
    expect(audioStream).toMatchObject({
      codec_name: 'aac',
    })

    // 5. Relaunch & Reset
    await app.close()
    const pristineBrief = readFileSync(join(REAL_SAMPLE_DIR, 'brief.md'), 'utf8')
    const sampleBrief = join(materializedDir, 'brief.md')
    writeFileSync(sampleBrief, readFileSync(sampleBrief, 'utf8') + '\nUSER EDIT\n')

    ;({ app, page } = await launch({ userData }))
    await expect(page.locator('#project')).toContainText('DOME Sample Promo')
    await expect(page.locator('#review-open')).toHaveClass(/locked/)
    expect(existsSync(join(materializedDir, '.dome', 'review.json'))).toBe(true)
    expect(readFileSync(sampleBrief, 'utf8')).toContain('USER EDIT')

    await page.evaluate(() => {
      ;(window as { __beforeSampleReset?: boolean }).__beforeSampleReset = true
    })
    await page.locator('#projects summary').click()
    await page.locator('#open-sample').click()
    await expect
      .poll(
        () =>
          page
            .evaluate(() => {
              const w = window as { __beforeSampleReset?: boolean }
              const exp = document.getElementById('export') as HTMLButtonElement | null
              return !w.__beforeSampleReset && Boolean(exp && !exp.disabled)
            })
            .catch(() => false),
        { timeout: 20_000 },
      )
      .toBe(true)
    await expect(page.locator('#export')).toBeEnabled({ timeout: 20_000 })
    await expect(page.locator('#project')).toContainText('DOME Sample Promo')
    await expect(page.locator('#review-open')).not.toHaveClass(/locked/)
    expect(readFileSync(sampleBrief, 'utf8')).toBe(pristineBrief)
    expect(existsSync(join(materializedDir, '.dome', 'review.json'))).toBe(false)
    assertSampleTemplateClean()
  } finally {
    await app.close().catch(() => {})
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
})

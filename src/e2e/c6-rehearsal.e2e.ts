import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerSave, launch } from './launch'
import { wav } from './wav'

const MAX_BUFFER = 64 * 1024 * 1024

const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: 'pipe',
    timeout: 60_000,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  })

const ffprobe = (file: string) =>
  JSON.parse(
    execFileSync(
      'ffprobe',
      ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: MAX_BUFFER, windowsHide: true },
    ),
  )

async function dropFiles(page: Page, selector: string, paths: string[]) {
  await page.evaluate(() =>
    document.body.append(Object.assign(document.createElement('input'), { type: 'file', multiple: true, id: 'e2e-files', hidden: true })),
  )
  await page.locator('#e2e-files').setInputFiles(paths)
  await page.evaluate((sel) => {
    const input = document.querySelector<HTMLInputElement>('#e2e-files')
    const el = document.querySelector(sel)
    if (!input?.files || !el) throw new Error(`#e2e-files or ${sel} missing from the page`)
    const dt = new DataTransfer()
    for (const f of input.files) dt.items.add(f)
    input.remove()
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }))
    }
  }, selector)
}

function assertPlainEnglish(text: string) {
  expect(text).not.toMatch(/moov atom|Invalid data found/i)
  expect(text).not.toMatch(/\bffprobe\b/i)
  expect(text).not.toMatch(/\bENOENT\b|\bEACCES\b|\bSyntaxError\b/)
  expect(text).not.toMatch(/\bat\s+\S+\s+\(.*:\d+:\d+\)/)
}

test('SET_UP mode: corrupt .mp3 drop triggers #asset-blocker, #files-status, and Review Gate hard blocker without covering Files, then clears on removal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-c6-setup-'))
  const dropSrc = mkdtempSync(join(tmpdir(), 'dome-c6-setup-drop-'))

  try {
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#68b86b:size=360x640', '-frames:v', '1', join(dir, 'card.png')])
    writeFileSync(join(dir, 'vo-intro.wav'), wav(3))

    const badMp3 = join(dropSrc, 'corrupt-audio.mp3')
    writeFileSync(badMp3, Buffer.alloc(128, 0))

    const { app, page } = await launch({ project: dir, waitForExport: false })
    try {
      await page.setViewportSize({ width: 1280, height: 860 })
      await expect(page.locator('.set-up')).toBeVisible()
      await expect(page.locator('#asset-blocker')).toBeHidden()

      await dropFiles(page, '#stage', [badMp3])

      const blocker = page.locator('#asset-blocker')
      await expect(blocker).toBeVisible({ timeout: 15_000 })
      const blockerText = (await blocker.textContent()) ?? ''
      expect(blockerText).toContain('corrupt-audio.mp3 cannot be read')
      expect(blockerText).toContain('Replace or remove corrupt-audio.mp3')
      assertPlainEnglish(blockerText)

      const filesStatusText = (await page.locator('#files-status').textContent()) ?? ''
      expect(filesStatusText).toContain('corrupt-audio.mp3 cannot be read')
      assertPlainEnglish(filesStatusText)

      // #asset-blocker must not cover #files
      const [blockerBox, filesBox] = await Promise.all([blocker.boundingBox(), page.locator('#files').boundingBox()])
      expect(blockerBox).not.toBeNull()
      expect(filesBox).not.toBeNull()
      expect(blockerBox!.x).toBeGreaterThanOrEqual(filesBox!.x + filesBox!.width - 1)

      // Review Gate opens in SET_UP mode, shows blocker, and disables Lock/Copy
      await page.locator('#setup-review').click()
      await expect(page.locator('#review-panel')).toBeVisible()
      const warnings = page.locator('#review-warnings')
      await expect(warnings).toBeVisible()
      await expect(warnings).toHaveAttribute('data-blocking', 'true')
      expect((await warnings.textContent()) ?? '').toContain('corrupt-audio.mp3 cannot be read')
      await expect(page.locator('#review-lock')).toBeDisabled()
      await expect(page.locator('#review-copy')).toBeDisabled()

      await page.locator('#review-close').click()
      await expect(page.locator('#review-panel')).toBeHidden()

      // Removing the broken file automatically clears #asset-blocker
      rmSync(join(dir, 'corrupt-audio.mp3'))
      await expect(blocker).toBeHidden({ timeout: 15_000 })
      expect(existsSync(join(dir, 'project.json'))).toBe(false)
    } finally {
      await app.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    rmSync(dropSrc, { recursive: true, force: true, maxRetries: 10 })
  }
})

test('Project mode rehearsal: missing asset + corrupt-clip.mp4 block UI & Review Gate fail-closed, then replacing with valid MP4 unlocks, locks .dome/review.json, and exports valid MP4', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dome-c6-project-'))
  const customProofDir = process.env.DOME_PROOF_DIR?.trim()
  const proofDir = customProofDir || mkdtempSync(join(tmpdir(), 'dome-c6-proof-'))
  const dir = join(root, 'proj')
  const dropSrc = join(root, 'drop')
  const outDir = join(root, 'out')
  const outMp4 = join(outDir, 'c6-recovered.mp4')
  mkdirSync(dir, { recursive: true })
  mkdirSync(dropSrc, { recursive: true })
  mkdirSync(outDir, { recursive: true })
  mkdirSync(proofDir, { recursive: true })

  try {
    ffmpeg([
      '-f', 'lavfi', '-i', 'color=c=#d9534f:size=360x640:rate=30:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
      join(dir, 'clip.mp4'),
    ])
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=#68b86b:size=360x640', '-frames:v', '1', join(dir, 'card.png')])
    writeFileSync(join(dir, 'vo-intro.wav'), wav(3))
    writeFileSync(
      join(dir, 'scene-1.html'),
      `<canvas id="c" width="1080" height="1920"></canvas><script>
        const g = document.getElementById('c').getContext('2d');
        window.TOTAL = 2;
        window.renderAt = () => { g.fillStyle = '#2e86de'; g.fillRect(0, 0, 1080, 1920); };
      </script>`,
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'C6Rehearsal',
        size: { w: 1080, h: 1920 },
        fps: 30,
        scenes: ['scene-1.html'],
        audio: [{ file: 'vo-intro.wav', start: 0, volume: 1 }],
      }),
    )

    const corruptDropPath = join(dropSrc, 'corrupt-clip.mp4')
    writeFileSync(corruptDropPath, Buffer.alloc(512, 0))

    const { app, page } = await launch({ project: dir, onLaunch: answerSave(outMp4) })
    try {
      await page.setViewportSize({ width: 1280, height: 860 })
      await expect(page.locator('#asset-blocker')).toBeHidden()

      // Briefly verify missing referenced asset detection before moving to the corrupt-clip drop rehearsal
      writeFileSync(
        join(dir, 'scene-1.html'),
        `<canvas id="c" width="1080" height="1920"></canvas><script>
          const g = document.getElementById('c').getContext('2d');
          if (false) domeVideo('missing-broll.mp4');
          window.TOTAL = 2;
          window.renderAt = () => { g.fillStyle = '#2e86de'; g.fillRect(0, 0, 1080, 1920); };
        </script>`,
      )
      await expect(page.locator('#asset-blocker')).toBeVisible({ timeout: 15_000 })
      expect((await page.locator('#asset-blocker').textContent()) ?? '').toContain('missing-broll.mp4 is referenced by your project')

      // Restore clean scene-1.html and confirm blocker clears
      writeFileSync(
        join(dir, 'scene-1.html'),
        `<canvas id="c" width="1080" height="1920"></canvas><script>
          const g = document.getElementById('c').getContext('2d');
          window.TOTAL = 2;
          window.renderAt = () => { g.fillStyle = '#2e86de'; g.fillRect(0, 0, 1080, 1920); };
        </script>`,
      )
      await expect(page.locator('#asset-blocker')).toBeHidden({ timeout: 15_000 })

      // 1-2. Drop corrupt-clip.mp4 -> #asset-blocker + #files-status report plain-English blocker immediately
      await dropFiles(page, '#stage', [corruptDropPath])

      const blocker = page.locator('#asset-blocker')
      await expect(blocker).toBeVisible({ timeout: 15_000 })
      const blockerText = (await blocker.textContent()) ?? ''
      expect(blockerText).toContain('corrupt-clip.mp4 cannot be read because the file appears damaged or unsupported.')
      expect(blockerText).toContain('Replace or remove corrupt-clip.mp4 in the Project folder to continue.')
      assertPlainEnglish(blockerText)

      const filesStatusText = (await page.locator('#files-status').textContent()) ?? ''
      expect(filesStatusText).toContain('corrupt-clip.mp4 cannot be read')
      assertPlainEnglish(filesStatusText)

      // 3. Open Review Gate -> #review-warnings[data-blocking="true"], buttons disabled, dome.review.save fails closed
      await page.locator('#review-open').click()
      await expect(page.locator('#review-panel')).toBeVisible()
      const warnings = page.locator('#review-warnings')
      await expect(warnings).toBeVisible()
      await expect(warnings).toHaveAttribute('data-blocking', 'true')
      const warnText = (await warnings.textContent()) ?? ''
      expect(warnText).toContain('corrupt-clip.mp4 cannot be read')
      expect(warnText).toContain('Replace or remove corrupt-clip.mp4')
      assertPlainEnglish(warnText)

      await expect(page.locator('#review-lock')).toBeDisabled()
      await expect(page.locator('#review-copy')).toBeDisabled()

      // 4. Save blocked proof screenshot
      const blockedShot = join(proofDir, 'c6-rehearsal-blocked.png')
      await page.screenshot({ path: blockedShot })
      expect(statSync(blockedShot).size).toBeGreaterThan(0)

      // Prove main-process dome.review.save fails closed even if DOM disabled attribute is bypassed
      await page.evaluate(() => {
        ;(document.getElementById('review-lock') as HTMLButtonElement).disabled = false
      })
      await page.locator('#review-lock').click()
      await expect(page.locator('#review-status')).toContainText('corrupt-clip.mp4 cannot be read', { timeout: 10_000 })
      expect(existsSync(join(dir, '.dome', 'review.json'))).toBe(false)
      await expect(page.locator('#review-lock')).toBeDisabled()
      await expect(page.locator('#review-copy')).toBeDisabled()

      // 5. Replace corrupt-clip.mp4 with a real valid FFmpeg MP4 -> auto-recovers!
      ffmpeg([
        '-f', 'lavfi', '-i', 'color=c=#2e86de:size=360x640:rate=30:duration=2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
        join(dir, 'corrupt-clip.mp4'),
      ])

      await expect(blocker).toBeHidden({ timeout: 15_000 })
      await expect(warnings).toBeHidden({ timeout: 15_000 })
      await expect(page.locator('#review-lock')).toBeEnabled({ timeout: 15_000 })
      await expect(page.locator('#review-copy')).toBeEnabled({ timeout: 15_000 })

      // Verify real extracted frames render in Review Gate
      const frameButtons = page.locator('#review-frames .review-frame-btn')
      await expect.poll(() => frameButtons.count(), { timeout: 15_000 }).toBeGreaterThanOrEqual(5)
      await frameButtons.first().click()
      await expect
        .poll(() =>
          page.locator('#review-preview').evaluate((c: HTMLCanvasElement) => {
            const px = c.getContext('2d')!.getImageData(180, 240, 1, 1).data
            return px[0] + px[1] + px[2]
          }),
        )
        .toBeGreaterThan(50)

      // Lock .dome/review.json cleanly
      await page.locator('#review-lock').click()
      await expect(page.locator('#review-lock-badge')).toBeVisible({ timeout: 10_000 })
      await expect.poll(() => existsSync(join(dir, '.dome', 'review.json'))).toBe(true)
      const savedReview = JSON.parse(readFileSync(join(dir, '.dome', 'review.json'), 'utf8'))
      expect(savedReview.locked).toBe(true)

      await page.locator('#review-close').click()
      await expect(page.locator('#review-panel')).toBeHidden()

      // Export valid MP4 via #export
      await expect(page.locator('#export')).toBeEnabled()
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 60_000 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
      await expect(page.locator('#export')).toBeInViewport()
      expect(existsSync(outMp4)).toBe(true)

      const info = ffprobe(outMp4)
      expect(info.streams[0]).toMatchObject({ codec_name: 'h264', width: 1080, height: 1920 })
      expect(Number(info.streams[0].nb_read_frames)).toBeGreaterThan(0)

      const recoveredShot = join(proofDir, 'c6-rehearsal-recovered.png')
      await page.screenshot({ path: recoveredShot })
      expect(statSync(recoveredShot).size).toBeGreaterThan(0)
    } finally {
      await app.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
    if (!customProofDir) rmSync(proofDir, { recursive: true, force: true, maxRetries: 10 })
  }
})

import { expect, test } from '@playwright/test'
import { answerSave, launch } from './launch'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'

const MAX_BUFFER = 64 * 1024 * 1024

const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { timeout: 60_000, maxBuffer: MAX_BUFFER, windowsHide: true })

type ProbeStream = {
  codec_type: string
  codec_name: string
  width?: number
  height?: number
  nb_read_frames?: string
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

function sampleFramePixels(
  file: string,
  frame: number,
  width: number,
  height: number,
  coords: readonly [number, number][],
): [number, number, number][] {
  const raw = ffmpeg(['-i', file, '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
  expect(raw.length, `Decoded frame ${frame} byte size for ${width}x${height}`).toBe(width * height * 3)
  return coords.map(([x, y]) => {
    const off = (y * width + x) * 3
    return [raw[off], raw[off + 1], raw[off + 2]]
  })
}

function listHybridScratch(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.startsWith('.dome-hybrid-') || name.startsWith('.dome-export-'))
}

function bandOverlayScene(total: number, topColor: string, middleColor?: string): string {
  const middleDraw = middleColor
    ? `g.fillStyle = '${middleColor}'
        g.fillRect(0, 400, 1080, 400)`
    : ''
  return `<!doctype html><html><body><canvas id="c"></canvas><script>
    const k = Number(new URLSearchParams(location.search).get('scale') ?? 1)
    const c = document.getElementById('c')
    c.width = 2 * Math.round((1080 * k) / 2)
    c.height = 2 * Math.round((1920 * k) / 2)
    const g = c.getContext('2d')
    window.TOTAL = ${total}
    window.renderAt = () => {
      g.setTransform(1, 0, 0, 1, 0, 0)
      g.clearRect(0, 0, c.width, c.height)
      g.setTransform(k, 0, 0, k, 0, 0)
      g.fillStyle = '${topColor}'
      g.fillRect(0, 0, 1080, 400)
      ${middleDraw}
    }
  </script></body></html>`
}

function makeSolidBlueFootage(outPath: string, durationSeconds: number): void {
  ffmpeg([
    '-f', 'lavfi',
    '-i', `color=c=0x0000ff:s=1080x1920:r=30:d=${durationSeconds}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
    outPath,
  ])
}

test('Hybrid #resolution lock, 1080p full export + 540p proxy cache, BT.709, RGBA alpha, PSNR >= 35 dB, non-silent audio', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-hybrid-e2e-'))
  const outDir = mkdtempSync(join(tmpdir(), 'dome-hybrid-out-'))
  const out1080 = join(outDir, 'hybrid-1080.mp4')

  try {
    makeSolidBlueFootage(join(dir, 'base.mp4'), 1)
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'pcm_s16le', join(dir, 'tone.wav')])
    writeFileSync(join(dir, 'overlay.html'), bandOverlayScene(1, 'rgba(255, 0, 0, 1)', 'rgba(0, 255, 0, 0.5)'))
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'HybridProof',
        size: { w: 1080, h: 1920 },
        fps: 30,
        footage: 'base.mp4',
        scenes: ['overlay.html'],
        audio: [{ file: 'tone.wav', start: 0, volume: 1 }],
      }),
    )

    const { app, page } = await launch({ project: dir, onLaunch: answerSave(out1080) })
    let proxyPath = ''
    try {
      const picker = page.locator('#resolution')
      await expect(picker.locator('option')).toHaveText(['1080p', '540p proxy'])
      expect(await picker.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).title))).toEqual([
        '1080x1920',
        '540x960',
      ])
      await expect(picker).toHaveValue('1080p')

      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 60_000 })
      const firstStatus = (await page.locator('#export-status').textContent()) ?? ''
      expect(existsSync(out1080)).toBe(true)

      await picker.selectOption('540p proxy')
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).not.toHaveText(firstStatus, { timeout: 15_000 })
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 60_000 })
      const statusText = (await page.locator('#export-status').textContent()) ?? ''
      proxyPath = statusText.replace(/^Exported /, '').trim()

      const expectedCacheDir = realpathSync(join(dir, '.dome-cache', 'hybrid'))
      expect(existsSync(proxyPath)).toBe(true)
      expect(realpathSync(dirname(proxyPath))).toBe(expectedCacheDir)
      expect(realpathSync(proxyPath).startsWith(expectedCacheDir + sep)).toBe(true)
      expect(basename(proxyPath)).toMatch(/^[0-9a-f]{64}\.mp4$/)
    } finally {
      await app.close()
    }

    const probe1080 = probe(out1080)
    expect(probe1080.streams[0]).toMatchObject({
      codec_name: 'h264',
      width: 1080,
      height: 1920,
      nb_read_frames: '30',
      color_space: 'bt709',
      color_transfer: 'bt709',
      color_primaries: 'bt709',
    })
    expect(probe1080.streams.map((s) => s.codec_type)).toEqual(['video', 'audio'])
    expect(probe1080.streams[1]?.codec_name).toBe('aac')
    const mp4Bytes = readFileSync(out1080).toString('latin1')
    expect(mp4Bytes.indexOf('moov')).toBeGreaterThan(-1)
    expect(mp4Bytes.indexOf('moov')).toBeLessThan(mp4Bytes.indexOf('mdat'))

    const probe540 = probe(proxyPath)
    expect(probe540.streams[0]).toMatchObject({
      codec_name: 'h264',
      width: 540,
      height: 960,
      nb_read_frames: '30',
      color_space: 'bt709',
    })

    for (const frame of [0, 15]) {
      const [top1080, mid1080, bot1080] = sampleFramePixels(out1080, frame, 1080, 1920, [
        [540, 100],
        [540, 600],
        [540, 1400],
      ])
      expect(top1080[0], `out1080 f${frame} top R`).toBeGreaterThan(210)
      expect(top1080[1], `out1080 f${frame} top G`).toBeLessThan(45)
      expect(top1080[2], `out1080 f${frame} top B`).toBeLessThan(45)

      expect(mid1080[0], `out1080 f${frame} mid R`).toBeLessThan(45)
      expect(mid1080[1], `out1080 f${frame} mid G`).toBeGreaterThanOrEqual(85)
      expect(mid1080[1], `out1080 f${frame} mid G`).toBeLessThanOrEqual(180)
      expect(mid1080[2], `out1080 f${frame} mid B`).toBeGreaterThanOrEqual(85)
      expect(mid1080[2], `out1080 f${frame} mid B`).toBeLessThanOrEqual(180)

      expect(bot1080[0], `out1080 f${frame} bot R`).toBeLessThan(45)
      expect(bot1080[1], `out1080 f${frame} bot G`).toBeLessThan(45)
      expect(bot1080[2], `out1080 f${frame} bot B`).toBeGreaterThan(200)

      const [top540, mid540, bot540] = sampleFramePixels(proxyPath, frame, 540, 960, [
        [270, 50],
        [270, 300],
        [270, 700],
      ])
      expect(top540[0], `proxy f${frame} top R`).toBeGreaterThan(210)
      expect(top540[1], `proxy f${frame} top G`).toBeLessThan(45)
      expect(top540[2], `proxy f${frame} top B`).toBeLessThan(45)

      expect(mid540[0], `proxy f${frame} mid R`).toBeLessThan(45)
      expect(mid540[1], `proxy f${frame} mid G`).toBeGreaterThanOrEqual(85)
      expect(mid540[1], `proxy f${frame} mid G`).toBeLessThanOrEqual(180)
      expect(mid540[2], `proxy f${frame} mid B`).toBeGreaterThanOrEqual(85)
      expect(mid540[2], `proxy f${frame} mid B`).toBeLessThanOrEqual(180)

      expect(bot540[0], `proxy f${frame} bot R`).toBeLessThan(45)
      expect(bot540[1], `proxy f${frame} bot G`).toBeLessThan(45)
      expect(bot540[2], `proxy f${frame} bot B`).toBeGreaterThan(200)
    }

    const psnrRun = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-i', proxyPath, '-i', out1080, '-lavfi', '[0:v]scale=1080:1920:flags=bicubic[p];[p][1:v]psnr=stats_file=-', '-f', 'null', '-'],
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: 30_000, windowsHide: true },
    )
    expect(psnrRun.status).toBe(0)
    const psnrMatch = /average:([\d.]+|inf)/.exec(`${psnrRun.stderr}\n${psnrRun.stdout}`)
    expect(psnrMatch).not.toBeNull()
    const psnrAvg = psnrMatch![1] === 'inf' ? Number.POSITIVE_INFINITY : Number(psnrMatch![1])
    expect(psnrAvg).toBeGreaterThanOrEqual(35)

    const volRun = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-i', out1080, '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: 30_000, windowsHide: true },
    )
    expect(volRun.status).toBe(0)
    const volMatch = /mean_volume:\s*([-\d.]+|-inf)\s*dB/.exec(volRun.stderr)
    expect(volMatch).not.toBeNull()
    const meanVolume = volMatch![1] === '-inf' ? Number.NEGATIVE_INFINITY : Number(volMatch![1])
    expect(meanVolume).toBeGreaterThan(-35)

    expect(listHybridScratch(dir)).toEqual([])
    expect(listHybridScratch(join(dir, '.dome-cache', 'hybrid'))).toEqual([])
    expect(listHybridScratch(outDir)).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('Hybrid export with --disable-gpu normalizes premultiplied VideoFrame alpha for 540p proxy overlay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dome-hybrid-disable-gpu-'))

  try {
    makeSolidBlueFootage(join(dir, 'base.mp4'), 1)
    writeFileSync(join(dir, 'overlay.html'), bandOverlayScene(1, 'rgba(255, 0, 0, 1)', 'rgba(0, 255, 0, 0.5)'))
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'HybridDisableGpu',
        size: { w: 1080, h: 1920 },
        fps: 30,
        footage: 'base.mp4',
        scenes: ['overlay.html'],
        audio: [],
      }),
    )

    let proxyPath = ''
    const { app, page } = await launch({ project: dir, extraArgs: ['--disable-gpu'] })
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

    const probe540 = probe(proxyPath)
    expect(probe540.streams[0]).toMatchObject({
      codec_name: 'h264',
      width: 540,
      height: 960,
      nb_read_frames: '30',
    })

    for (const frame of [0, 15]) {
      const [top540, mid540, bot540] = sampleFramePixels(proxyPath, frame, 540, 960, [
        [270, 50],
        [270, 300],
        [270, 700],
      ])
      expect(top540[0], `proxy f${frame} top R`).toBeGreaterThan(210)
      expect(top540[1], `proxy f${frame} top G`).toBeLessThan(45)
      expect(top540[2], `proxy f${frame} top B`).toBeLessThan(45)

      expect(mid540[0], `proxy f${frame} mid R`).toBeLessThan(45)
      expect(mid540[1], `proxy f${frame} mid G`).toBeGreaterThanOrEqual(85)
      expect(mid540[1], `proxy f${frame} mid G`).toBeLessThanOrEqual(180)
      expect(mid540[2], `proxy f${frame} mid B`).toBeGreaterThanOrEqual(85)
      expect(mid540[2], `proxy f${frame} mid B`).toBeLessThanOrEqual(180)

      expect(bot540[0], `proxy f${frame} bot R`).toBeLessThan(45)
      expect(bot540[1], `proxy f${frame} bot G`).toBeLessThan(45)
      expect(bot540[2], `proxy f${frame} bot B`).toBeGreaterThan(200)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test.describe('Multi-Scene hybrid symmetric crossfade (A12 + A7) and mid-open cancel safety', () => {
  test('Subtest A: symmetric crossfade across two Scenes composites 105 frames and blends at midpoint', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'dome-hybrid-xfade-'))

    try {
      makeSolidBlueFootage(join(dirA, 'base.mp4'), 4)
      writeFileSync(join(dirA, 's1.html'), bandOverlayScene(2, 'rgba(255, 0, 0, 1)'))
      writeFileSync(join(dirA, 's2.html'), bandOverlayScene(2, 'rgba(0, 255, 0, 1)'))
      writeFileSync(
        join(dirA, 'project.json'),
        JSON.stringify({
          name: 'HybridCrossfade',
          size: { w: 1080, h: 1920 },
          fps: 30,
          footage: 'base.mp4',
          scenes: ['s1.html', 's2.html'],
          transitions: [{ kind: 'crossfade', duration: 0.5 }],
        }),
      )

      let proxyPath = ''
      const { app: appA, page: pageA } = await launch({ project: dirA })
      try {
        await pageA.locator('#resolution').selectOption('540p proxy')
        await pageA.locator('#export').click()
        await expect(pageA.locator('#export-status')).toHaveText(/^Exported /, { timeout: 60_000 })
        const statusText = (await pageA.locator('#export-status').textContent()) ?? ''
        proxyPath = statusText.replace(/^Exported /, '').trim()
        expect(existsSync(proxyPath)).toBe(true)
      } finally {
        await appA.close()
      }

      const probeXfade = probe(proxyPath)
      expect(probeXfade.streams[0]?.nb_read_frames).toBe('105')

      const [top10, bot10] = sampleFramePixels(proxyPath, 10, 540, 960, [
        [270, 50],
        [270, 700],
      ])
      expect(top10[0], 'frame 10 top R').toBeGreaterThan(200)
      expect(top10[1], 'frame 10 top G').toBeLessThan(50)
      expect(bot10[2], 'frame 10 bottom B').toBeGreaterThan(195)

      const [top52, bot52] = sampleFramePixels(proxyPath, 52, 540, 960, [
        [270, 50],
        [270, 700],
      ])
      expect(top52[0], 'frame 52 top R').toBeGreaterThan(70)
      expect(top52[1], 'frame 52 top G').toBeGreaterThan(70)
      expect(top52[2], 'frame 52 top B').toBeLessThan(55)
      expect(bot52[2], 'frame 52 bottom B').toBeGreaterThan(195)

      const [top95, bot95] = sampleFramePixels(proxyPath, 95, 540, 960, [
        [270, 50],
        [270, 700],
      ])
      expect(top95[1], 'frame 95 top G').toBeGreaterThan(200)
      expect(top95[0], 'frame 95 top R').toBeLessThan(50)
      expect(bot95[2], 'frame 95 bottom B').toBeGreaterThan(195)

      expect(listHybridScratch(dirA)).toEqual([])
      expect(listHybridScratch(join(dirA, '.dome-cache', 'hybrid'))).toEqual([])
    } finally {
      rmSync(dirA, { recursive: true, force: true })
    }
  })

  test('Subtest B: mid-open cancel safety in 540p proxy mode leaves zero cache or scratch artifacts', async () => {
    const dirB = mkdtempSync(join(tmpdir(), 'dome-hybrid-cancel-'))

    try {
      makeSolidBlueFootage(join(dirB, 'base.mp4'), 1)
      writeFileSync(
        join(dirB, 'one.html'),
        `<!doctype html><html><body><canvas id="c"></canvas><script>
          const k = Number(new URLSearchParams(location.search).get('scale') ?? 1)
          const c = document.getElementById('c')
          c.width = 2 * Math.round((1080 * k) / 2)
          c.height = 2 * Math.round((1920 * k) / 2)
          window.TOTAL = 1
          window.renderAt = () => {}
          if (location.search.includes('scale=')) window.ready = new Promise(() => {})
        </script></body></html>`,
      )
      writeFileSync(
        join(dirB, 'project.json'),
        JSON.stringify({
          name: 'HybridCancel',
          size: { w: 1080, h: 1920 },
          fps: 30,
          footage: 'base.mp4',
          scenes: ['one.html'],
        }),
      )

      const { app: appB, page: pageB } = await launch({ project: dirB })
      try {
        await pageB.locator('#resolution').selectOption('540p proxy')
        await pageB.locator('#export').click()
        await expect(pageB.locator('#export-status')).toHaveText('Opening Scenes at 540x960')
        await expect(pageB.locator('#export')).toHaveText(/Cancel/)
        await expect(pageB.locator('#resolution')).toBeDisabled()

        await pageB.locator('#export').click()
        await expect(pageB.locator('#export-status')).toHaveText('Export cancelled')
        await expect(pageB.locator('iframe[data-export]')).toHaveCount(0)
        await expect(pageB.locator('#export')).toHaveText(/Export/)
        await expect(pageB.locator('#export')).toBeEnabled()
        await expect(pageB.locator('#resolution')).toBeEnabled()
      } finally {
        await appB.close()
      }

      const hybridCacheDir = join(dirB, '.dome-cache', 'hybrid')
      const cachedMp4s = existsSync(hybridCacheDir) ? readdirSync(hybridCacheDir).filter((f) => f.endsWith('.mp4')) : []
      expect(cachedMp4s).toEqual([])
      expect(listHybridScratch(dirB)).toEqual([])
      expect(listHybridScratch(hybridCacheDir)).toEqual([])
    } finally {
      rmSync(dirB, { recursive: true, force: true })
    }
  })
})

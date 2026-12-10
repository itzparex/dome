import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'vite'
import type { VerificationReport } from '../main/verifier/verifier'
import { answerSave, launch } from './launch'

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

const MAX_BUFFER = 64 * 1024 * 1024
const CHECKER_PATH = resolve('skills/dome/check-scenes.mjs')
const REAL_HOME = userInfo().homedir

type StyleSpec = {
  style: 'screen-share-promo' | 'kinetic-typography' | 'aroll-broll-captions'
  width: number
  height: number
  expectedFrames: string
  stripFrames: [number, number, number]
}

const STYLE_SPECS: readonly StyleSpec[] = [
  {
    style: 'screen-share-promo',
    width: 1920,
    height: 1080,
    expectedFrames: '330',
    stripFrames: [20, 160, 285],
  },
  {
    style: 'kinetic-typography',
    width: 1080,
    height: 1920,
    expectedFrames: '300',
    stripFrames: [30, 155, 255],
  },
  {
    style: 'aroll-broll-captions',
    width: 1080,
    height: 1920,
    expectedFrames: '282',
    stripFrames: [25, 130, 240],
  },
]

const probe = (file: string) =>
  JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: MAX_BUFFER,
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

async function hasNonBlankCanvasPreview(page: import('@playwright/test').Page): Promise<boolean> {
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

for (const spec of STYLE_SPECS) {
  test(`A10 example "${spec.style}" verifies cleanly, renders non-blank preview, exports MP4, and saves visual proof`, async () => {
    test.setTimeout(180_000)
    const customProofDir = process.env.DOME_PROOF_DIR?.trim()
    const proofDir = customProofDir || mkdtempSync(join(tmpdir(), `dome-a10-proof-${spec.style}-`))
    mkdirSync(proofDir, { recursive: true })
    const tempDir = mkdtempSync(join(tmpdir(), `dome-a10-${spec.style}-`))
    const outDir = mkdtempSync(join(tmpdir(), `dome-a10-out-${spec.style}-`))
    const outMp4 = join(outDir, `${spec.style}.mp4`)
    const appProofPath = join(proofDir, `a10-${spec.style}-app.png`)
    const stripPath = join(proofDir, `a10-${spec.style}-frames.png`)

    try {
      cpSync(resolve('examples', spec.style), tempDir, { recursive: true })

      // 1. Programmatic verifier passes cleanly
      const report = await verifyProjectWithVite(tempDir)
      expect(report.issues).toEqual([])
      expect(report.ok).toBe(true)

      // 2. Skill checker CLI exits 0
      const checkRun = spawnSync('node', [CHECKER_PATH, tempDir], {
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, HOME: REAL_HOME, USERPROFILE: REAL_HOME },
      })
      expect(checkRun.status, `check-scenes.mjs output:\n${checkRun.stdout}\n${checkRun.stderr}`).toBe(0)

      // 3. Launch Electron, verify non-blank canvas, screenshot app, and export MP4
      const { app, page } = await launch({ project: tempDir, onLaunch: answerSave(outMp4) })
      try {
        await expect.poll(() => hasNonBlankCanvasPreview(page), { timeout: 15_000 }).toBe(true)
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
        await page.screenshot({ path: appProofPath })
        expect(existsSync(appProofPath)).toBe(true)
        expect(statSync(appProofPath).size).toBeGreaterThan(0)

        await page.locator('#export').click()
        await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 120_000 })
        expect(existsSync(outMp4)).toBe(true)
      } finally {
        await app.close()
      }

      // 4. Verify exported H.264 dimensions, exact frame count, and AAC audio stream
      const info = probe(outMp4)
      const videoStream = info.streams.find((s) => s.codec_type === 'video')
      const audioStream = info.streams.find((s) => s.codec_type === 'audio')
      expect(videoStream).toMatchObject({
        codec_type: 'video',
        codec_name: 'h264',
        width: spec.width,
        height: spec.height,
        nb_read_frames: spec.expectedFrames,
      })
      expect(audioStream).toMatchObject({
        codec_type: 'audio',
        codec_name: 'aac',
      })

      // 5. Extract 3-frame proof strip via ffmpeg
      const [f0, f1, f2] = spec.stripFrames
      execFileSync(
        'ffmpeg',
        [
          '-v', 'error', '-y',
          '-i', outMp4,
          '-vf', `select='eq(n,${f0})+eq(n,${f1})+eq(n,${f2})',scale=540:-2,tile=3x1`,
          '-frames:v', '1',
          '-update', '1',
          stripPath,
        ],
        { timeout: 60_000, maxBuffer: MAX_BUFFER, windowsHide: true },
      )
      expect(existsSync(stripPath)).toBe(true)
      expect(statSync(stripPath).size).toBeGreaterThan(0)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
      rmSync(outDir, { recursive: true, force: true })
      if (!customProofDir) rmSync(proofDir, { recursive: true, force: true })
    }
  })
}

test('A10 negative E2E: aroll-broll-captions missing B-roll or voiceover is blocked at Export with style_source_gate', async () => {
  test.setTimeout(120_000)
  const dirNoBroll = mkdtempSync(join(tmpdir(), 'dome-a10-neg-broll-'))
  const dirNoVo = mkdtempSync(join(tmpdir(), 'dome-a10-neg-vo-'))
  const outDir = mkdtempSync(join(tmpdir(), 'dome-a10-neg-out-'))
  const outNoBroll = join(outDir, 'no-broll.mp4')
  const outNoVo = join(outDir, 'no-vo.mp4')

  try {
    // Case A: missing B-roll (only A-roll footage + A-roll caption scene)
    cpSync(resolve('examples', 'aroll-broll-captions'), dirNoBroll, { recursive: true })
    rmSync(join(dirNoBroll, 'broll-cutaway.mp4'))
    const pBroll = JSON.parse(readFileSync(join(dirNoBroll, 'project.json'), 'utf8'))
    pBroll.scenes = ['scene-1-aroll.json', 'scene-3-callout.mjs']
    writeFileSync(join(dirNoBroll, 'project.json'), JSON.stringify(pBroll, null, 2))

    const runA = await launch({ project: dirNoBroll, onLaunch: answerSave(outNoBroll) })
    try {
      await runA.page.locator('#export').click()
      await expect(runA.page.locator('#export-status')).toContainText('style_source_gate', { timeout: 30_000 })
      expect(existsSync(outNoBroll)).toBe(false)
    } finally {
      await runA.app.close()
    }

    // Case B: missing voiceover (non-voiceover audio or empty audio list)
    cpSync(resolve('examples', 'aroll-broll-captions'), dirNoVo, { recursive: true })
    const pVo = JSON.parse(readFileSync(join(dirNoVo, 'project.json'), 'utf8'))
    pVo.audio = []
    writeFileSync(join(dirNoVo, 'project.json'), JSON.stringify(pVo, null, 2))

    const runB = await launch({ project: dirNoVo, onLaunch: answerSave(outNoVo) })
    try {
      await runB.page.locator('#export').click()
      await expect(runB.page.locator('#export-status')).toContainText('style_source_gate', { timeout: 30_000 })
      expect(existsSync(outNoVo)).toBe(false)
    } finally {
      await runB.app.close()
    }
  } finally {
    rmSync(dirNoBroll, { recursive: true, force: true })
    rmSync(dirNoVo, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

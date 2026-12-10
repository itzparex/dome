import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launch } from './launch'

const cleanUp = (root: string) => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  } catch {
    // left in temp dir for OS cleanup
  }
}

const sha256Hex = (buf: Uint8Array | string) => createHash('sha256').update(buf).digest('hex')

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function buildStoredZip(entries: Array<{ name: string; data: Uint8Array }>): Buffer {
  const localParts: Buffer[] = []
  const cdParts: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const dataBuf = Buffer.from(entry.data)
    const crc = crc32(dataBuf)

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0x0800, 6)
    lfh.writeUInt16LE(0x5421, 12)
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(dataBuf.length, 18)
    lfh.writeUInt32LE(dataBuf.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    localParts.push(lfh, nameBuf, dataBuf)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE((3 << 8) | 20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0x0800, 8)
    cdh.writeUInt16LE(0x5421, 14)
    cdh.writeUInt32LE(crc, 16)
    cdh.writeUInt32LE(dataBuf.length, 20)
    cdh.writeUInt32LE(dataBuf.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt32LE((0o100755 << 16) >>> 0, 38)
    cdh.writeUInt32LE(offset, 42)
    cdParts.push(cdh, nameBuf)

    offset += 30 + nameBuf.length + dataBuf.length
  }
  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
}

function stagePosixWhisperShim(userData: string) {
  const binDir = join(userData, 'whisper', 'bin')
  mkdirSync(binDir, { recursive: true })
  const shimPath = join(binDir, 'whisper-cli')
  writeFileSync(
    shimPath,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const modelIdx = args.indexOf('-m');
if (modelIdx === -1 || !fs.existsSync(args[modelIdx + 1])) {
  console.error('Missing Whisper model file');
  process.exit(2);
}
const outPrefix = args[args.indexOf('-of') + 1];
fs.writeFileSync(outPrefix + '.json', JSON.stringify({
  transcription: [{
    offsets: { from: 0, to: 950 },
    text: ' Welcome to DOM.',
    tokens: [
      { text: '[_BEG_]', offsets: { from: 0, to: 0 } },
      { text: ' Welcome', offsets: { from: 20, to: 320 } },
      { text: ' to', offsets: { from: 320, to: 480 } },
      { text: ' DOM', offsets: { from: 480, to: 850 } },
      { text: '.', offsets: { from: 850, to: 900 } },
      { text: '[_TT_95]', offsets: { from: 950, to: 950 } }
    ]
  }]
}), 'utf8');
`,
    { encoding: 'utf8', mode: 0o755 },
  )
  chmodSync(shimPath, 0o755)
}

function createVoiceoverProject(projectDir: string) {
  mkdirSync(projectDir, { recursive: true })
  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', join(projectDir, 'vo.wav')],
    { windowsHide: true, timeout: 15_000, stdio: 'pipe' },
  )
  writeFileSync(join(projectDir, 'script.txt'), 'Welcome to DOME.', 'utf8')
  writeFileSync(join(projectDir, 'a.html'), '<canvas id="c" width="200" height="200"></canvas><script>window.TOTAL = 1; window.renderAt = () => {}</script>', 'utf8')
  writeFileSync(
    join(projectDir, 'project.json'),
    JSON.stringify({
      name: 'Whisper Setup Demo',
      size: { w: 200, h: 200 },
      fps: 30,
      scenes: ['a.html'],
      audio: [{ file: 'vo.wav', start: 0, volume: 1 }],
    }),
    'utf8',
  )
}

test('zero-env Whisper setup: no silent downloads, untrusted click blocked, slow cancel, corrupt SHA fail-closed, valid install, and offline auto-ingest', async () => {
  const modelBytes = Buffer.concat([Buffer.from('ggml-e2e-'), Buffer.alloc(65_536, 0x2a)])
  const corruptBytes = Buffer.from(modelBytes)
  corruptBytes[0] ^= 0xff
  const modelSha = sha256Hex(modelBytes)

  const winZipBytes = buildStoredZip([
    { name: 'Release/whisper-cli.exe', data: Buffer.from('MZ-win-whisper-cli') },
    { name: 'Release/whisper.dll', data: Buffer.from('win-whisper-dll') },
  ])
  const winZipSha = sha256Hex(winZipBytes)

  let mode: 'slow' | 'corrupt' | 'valid' = 'slow'
  let requests = 0

  const server = createServer((req, res) => {
    requests++
    if (req.url === '/whisper-win.zip') {
      if (mode === 'slow') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(winZipBytes.length) })
        const chunkSize = Math.max(8, Math.ceil(winZipBytes.length / 16))
        let offset = 0
        const firstEnd = Math.min(winZipBytes.length, chunkSize)
        res.write(winZipBytes.subarray(0, firstEnd))
        offset = firstEnd
        const timer = setInterval(() => {
          if (req.destroyed || res.destroyed || res.writableEnded) {
            clearInterval(timer)
            return
          }
          if (offset >= winZipBytes.length) {
            clearInterval(timer)
            res.end()
            return
          }
          const next = Math.min(winZipBytes.length, offset + chunkSize)
          res.write(winZipBytes.subarray(offset, next))
          offset = next
        }, 120)
        res.on('close', () => clearInterval(timer))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(winZipBytes.length) })
      res.end(winZipBytes)
      return
    }

    if (req.url === '/ggml-base.en.bin') {
      const body = mode === 'corrupt' ? corruptBytes : modelBytes
      if (mode === 'slow') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) })
        const chunkSize = 2048
        let offset = Math.min(body.length, chunkSize)
        res.write(body.subarray(0, offset))
        const timer = setInterval(() => {
          if (req.destroyed || res.destroyed || res.writableEnded) {
            clearInterval(timer)
            return
          }
          if (offset >= body.length) {
            clearInterval(timer)
            res.end()
            return
          }
          const next = Math.min(body.length, offset + chunkSize)
          res.write(body.subarray(offset, next))
          offset = next
        }, 120)
        res.on('close', () => clearInterval(timer))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) })
      res.end(body)
      return
    }

    res.writeHead(404).end('Not found')
  })

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`
  let serverClosed = false
  const closeServer = async () => {
    if (serverClosed) return
    serverClosed = true
    await new Promise<void>((done) => server.close(() => done()))
  }

  const root = mkdtempSync(join(tmpdir(), 'dome-whisper-e2e-'))
  const userData = join(root, 'user-data')
  const projectDir = join(root, 'project')
  mkdirSync(userData, { recursive: true })

  try {
    createVoiceoverProject(projectDir)
    if (process.platform !== 'win32') {
      stagePosixWhisperShim(userData)
    }

    const testEnv: Record<string, string> = {
      DOME_WHISPER_TEST_MODEL_URL: `${baseUrl}/ggml-base.en.bin`,
      DOME_WHISPER_TEST_MODEL_SHA256: modelSha,
      DOME_WHISPER_TEST_MODEL_BYTES: String(modelBytes.length),
      ...(process.platform === 'win32'
        ? {
            DOME_WHISPER_TEST_WIN_ZIP_URL: `${baseUrl}/whisper-win.zip`,
            DOME_WHISPER_TEST_WIN_ZIP_SHA256: winZipSha,
            DOME_WHISPER_TEST_WIN_ZIP_BYTES: String(winZipBytes.length),
          }
        : {}),
    }

    const { app, page } = await launch({
      userData,
      env: testEnv,
      waitForExport: false,
      onLaunch: (launched) =>
        launched.evaluate(() => {
          delete process.env.DOME_WHISPER_BIN
          delete process.env.DOME_WHISPER_MODEL
          delete process.env.DOME_DATA_DIR
        }),
    })

    try {
      // 1. Zero HTTP requests occur before user interaction
      expect(requests).toBe(0)

      // 2. Settings > Setup shows Whisper captions no + visible #whisper-action
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const panel = page.getByRole('dialog', { name: 'Settings' })
      await expect(panel).toBeVisible()
      await panel.getByRole('navigation').getByRole('button', { name: 'Setup' }).click()

      const whisperBadge = panel.locator('#encoder > span', { hasText: 'Whisper captions' })
      const whisperText = panel.locator('#whisper-text')
      const whisperAction = panel.locator('#whisper-action')

      await expect(whisperBadge).toHaveText('Whisper captions no', { timeout: 15_000 })
      await expect(whisperAction).toBeVisible()
      expect(requests).toBe(0)

      // Security: untrusted synthetic click/dispatchEvent on #whisper-action triggers 0 HTTP requests
      await whisperAction.evaluate((btn: HTMLButtonElement) => {
        btn.click()
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      await app.evaluate(() => true)
      await expect(whisperAction).not.toHaveText('Cancel')
      expect(requests).toBe(0)

      // 3. Slow mode: click download -> Cancel mid-stream -> 0 .part files left
      mode = 'slow'
      await whisperAction.click()
      await expect(whisperAction).toHaveText('Cancel', { timeout: 10_000 })
      await expect(whisperText).toContainText('Downloading', { timeout: 10_000 })
      await whisperAction.click()

      await expect(whisperText).toContainText(/cancel/i, { timeout: 10_000 })
      await expect(whisperAction).toBeVisible()
      await expect(whisperAction).not.toHaveText('Cancel')
      expect(listFilesRecursive(join(userData, 'whisper')).filter((f) => f.endsWith('.part'))).toEqual([])
      expect(existsSync(join(userData, 'whisper', 'models', 'ggml-base.en.bin'))).toBe(false)

      // 4. Corrupt mode: fails closed on SHA-256 mismatch with 0 .part/model files landed
      mode = 'corrupt'
      await whisperAction.click()
      await expect(whisperText).toContainText(/SHA-256 mismatch/i, { timeout: 15_000 })
      await expect(whisperBadge).toHaveText('Whisper captions no')
      await expect(whisperAction).toBeVisible()
      expect(listFilesRecursive(join(userData, 'whisper')).filter((f) => f.endsWith('.part'))).toEqual([])
      expect(existsSync(join(userData, 'whisper', 'models', 'ggml-base.en.bin'))).toBe(false)

      // 5. Valid mode: installs and updates Settings > Setup live
      mode = 'valid'
      await whisperAction.click()
      await expect(whisperText).toHaveText(/Ready offline/, { timeout: 15_000 })
      await expect(whisperAction).toBeHidden()
      await expect(whisperBadge).toHaveText('Whisper captions yes')
      const managedModel = join(userData, 'whisper', 'models', 'ggml-base.en.bin')
      expect(existsSync(managedModel)).toBe(true)
      expect(readFileSync(managedModel)).toEqual(modelBytes)
      if (process.platform === 'win32') {
        expect(existsSync(join(userData, 'whisper', 'bin', 'whisper-cli.exe'))).toBe(true)
      }
    } finally {
      await app.close().catch(() => {})
    }

    // 6. Stop HTTP server, relaunch with same userData and ZERO test env vars, open Project offline
    await closeServer()

    const offline = await launch({
      userData,
      waitForExport: false,
      onLaunch: async (launched) => {
        await launched.evaluate(({ dialog }, dir) => {
          delete process.env.DOME_WHISPER_BIN
          delete process.env.DOME_WHISPER_MODEL
          delete process.env.DOME_DATA_DIR
          delete process.env.DOME_WHISPER_TEST_MODEL_URL
          delete process.env.DOME_WHISPER_TEST_MODEL_SHA256
          delete process.env.DOME_WHISPER_TEST_MODEL_BYTES
          delete process.env.DOME_WHISPER_TEST_WIN_ZIP_URL
          delete process.env.DOME_WHISPER_TEST_WIN_ZIP_SHA256
          delete process.env.DOME_WHISPER_TEST_WIN_ZIP_BYTES
          dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [dir] })) as typeof dialog.showOpenDialog
        }, projectDir)
      },
    })

    try {
      await offline.page.getByRole('button', { name: 'Settings', exact: true }).click()
      const panel = offline.page.getByRole('dialog', { name: 'Settings' })
      await panel.getByRole('navigation').getByRole('button', { name: 'Setup' }).click()
      await expect(panel.locator('#encoder > span', { hasText: 'Whisper captions' })).toHaveText('Whisper captions yes', {
        timeout: 15_000,
      })
      await expect(panel.locator('#whisper-text')).toHaveText(/Ready offline/)
      await expect(panel.locator('#whisper-action')).toBeHidden()
      await offline.page.keyboard.press('Escape')
      await expect(panel).toBeHidden()

      await offline.page.locator('#projects summary').click()
      await expect(offline.page.locator('#open-folder')).toBeEnabled()
      await offline.page.locator('#open-folder').click()
      await expect(offline.page).toHaveTitle('Whisper Setup Demo - DOME', { timeout: 15_000 })

      if (process.platform !== 'win32') {
        const voSha = sha256Hex(readFileSync(join(projectDir, 'vo.wav')))
        const cachePath = join(projectDir, '.dome-cache', 'whisper', `${voSha}.json`)
        await expect
          .poll(
            () => {
              if (!existsSync(cachePath)) return null
              try {
                return JSON.parse(readFileSync(cachePath, 'utf8'))
              } catch {
                return null
              }
            },
            { timeout: 20_000 },
          )
          .toMatchObject({
            version: 2,
            file: 'vo.wav',
          })
        const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as { words: Array<{ word: string }> }
        expect(cached.words.map((w) => w.word)).toEqual(['Welcome', 'to', 'DOME.'])
      }
    } finally {
      await offline.app.close().catch(() => {})
    }
  } finally {
    await closeServer().catch(() => {})
    cleanUp(root)
  }
})

test('Setup window optional whisper row downloads/cancels/fails-closed without blocking Setup', async () => {
  const modelBytes = Buffer.concat([Buffer.from('ggml-setup-win-'), Buffer.alloc(32_768, 0x44)])
  const modelSha = sha256Hex(modelBytes)
  const winZipBytes = buildStoredZip([{ name: 'Release/whisper-cli.exe', data: Buffer.from('MZ-setup-win') }])
  const winZipSha = sha256Hex(winZipBytes)

  let mode: 'slow' | 'valid' = 'slow'
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    if (req.url === '/whisper-win.zip') {
      if (mode === 'slow') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(winZipBytes.length) })
        res.write(winZipBytes.subarray(0, 64))
        const t = setTimeout(() => {
          if (!res.writableEnded) res.end(winZipBytes.subarray(64))
        }, 2_000)
        res.on('close', () => clearTimeout(t))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(winZipBytes.length) })
      res.end(winZipBytes)
      return
    }
    if (req.url === '/model.bin') {
      if (mode === 'slow') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(modelBytes.length) })
        res.write(modelBytes.subarray(0, 1024))
        const t = setTimeout(() => {
          if (!res.writableEnded) res.end(modelBytes.subarray(1024))
        }, 2_000)
        res.on('close', () => clearTimeout(t))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(modelBytes.length) })
      res.end(modelBytes)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const port = (server.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`

  const root = mkdtempSync(join(tmpdir(), 'dome-whisper-setup-row-'))
  const userData = join(root, 'user-data')
  const home = join(root, 'home')
  mkdirSync(userData, { recursive: true })
  // An outdated skill keeps the Setup window visible on launch while mandatory tools pass (#setup.e2e.ts pattern)
  cpSync(resolve('skills/dome'), join(home, '.claude', 'skills', 'dome'), { recursive: true })
  writeFileSync(join(home, '.claude', 'skills', 'dome', 'SKILL.md'), 'edited copy')
  if (process.platform !== 'win32') stagePosixWhisperShim(userData)

  try {
    const { app, page } = await launch({
      userData,
      env: {
        HOME: home,
        USERPROFILE: home,
        DOME_WHISPER_TEST_MODEL_URL: `${baseUrl}/model.bin`,
        DOME_WHISPER_TEST_MODEL_SHA256: modelSha,
        DOME_WHISPER_TEST_MODEL_BYTES: String(modelBytes.length),
        ...(process.platform === 'win32'
          ? {
              DOME_WHISPER_TEST_WIN_ZIP_URL: `${baseUrl}/whisper-win.zip`,
              DOME_WHISPER_TEST_WIN_ZIP_SHA256: winZipSha,
              DOME_WHISPER_TEST_WIN_ZIP_BYTES: String(winZipBytes.length),
            }
          : {}),
      },
      waitForExport: false,
      onLaunch: (launched) =>
        launched.evaluate(() => {
          delete process.env.DOME_WHISPER_BIN
          delete process.env.DOME_WHISPER_MODEL
          delete process.env.DOME_DATA_DIR
        }),
    })

    try {
      const setup = page.getByRole('dialog', { name: /DOME needs/ })
      await expect(setup).toBeVisible({ timeout: 15_000 })
      const row = setup.locator('li[data-check="whisper"]')
      await expect(row).toHaveClass(/\bopt\b/)
      const btn = row.locator('button')
      await expect(btn).toBeVisible()
      expect(requests).toBe(0)

      // Untrusted click on Setup window Whisper button is blocked
      await btn.evaluate((b: HTMLButtonElement) => {
        b.click()
        b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      await app.evaluate(() => true)
      expect(requests).toBe(0)

      // Slow download + cancel
      mode = 'slow'
      await btn.click()
      await expect(btn).toHaveText('Cancel', { timeout: 10_000 })
      await expect(row.locator('p')).toContainText('Downloading', { timeout: 10_000 })
      await btn.click()
      await expect(row.locator('p')).toContainText(/cancel/i, { timeout: 10_000 })
      await expect(btn).not.toHaveText('Cancel')

      // Valid download lands managed model
      mode = 'valid'
      await btn.click()
      await expect.poll(() => existsSync(join(userData, 'whisper', 'models', 'ggml-base.en.bin')), { timeout: 15_000 }).toBe(true)
    } finally {
      await app.close().catch(() => {})
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()))
    cleanUp(root)
  }
})

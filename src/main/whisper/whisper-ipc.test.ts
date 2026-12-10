import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Checks } from '../setup-checks'
import { createWhisperInstaller, type WhisperProgressState } from './whisper-ipc'
import { DEFAULT_WHISPER_MODEL, getWhisperPaths, WINDOWS_WHISPER_BINARIES } from './whisper-setup'

const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-whisper-ipc-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sha256Hex = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')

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

/** Builds a valid STORED (uncompressed) ZIP archive extractable by both `unzip` and Windows `Expand-Archive`. */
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
    lfh.writeUInt16LE(20, 4) // version needed
    lfh.writeUInt16LE(0x0800, 6) // UTF-8
    lfh.writeUInt16LE(0, 8) // method 0: stored
    lfh.writeUInt16LE(0x5421, 12) // DOS date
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
    cdh.writeUInt16LE(0, 10)
    cdh.writeUInt16LE(0x5421, 14) // DOS date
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

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

const baseChecks = (ready = false): Checks => ({
  ffmpeg: true,
  ffmpegVersion: '7.1',
  ffprobe: true,
  agent: 'codex',
  agents: ['codex'],
  skill: 'current',
  browser: true,
  brew: true,
  whisper: { ready, binary: ready, model: ready, modelBytes: DEFAULT_WHISPER_MODEL.bytes },
})

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('createWhisperInstaller', () => {
  it('starts idle with zero silent network downloads before install() is called', async () => {
    const dataDir = makeTempDir('dome-ipc-idle-')
    let requests = 0
    const srv = await startServer((_req, res) => {
      requests++
      res.writeHead(200)
      res.end('unexpected')
    })

    try {
      const events: WhisperProgressState[] = []
      const installer = createWhisperInstaller({
        dataDir: () => dataDir,
        isPackaged: false,
        env: {
          DOME_WHISPER_TEST_MODEL_URL: `${srv.baseUrl}/model.bin`,
          DOME_WHISPER_TEST_MODEL_SHA256: 'a'.repeat(64),
        },
        platform: 'win32',
        arch: 'x64',
        sendProgress: (p) => events.push(p),
        runChecks: async () => baseChecks(false),
      })

      await new Promise((r) => setTimeout(r, 50))
      expect(installer.status()).toEqual({ state: 'idle' })
      expect(events).toEqual([])
      expect(requests).toBe(0)
    } finally {
      await srv.close()
    }
  })

  it('installs Windows binary + model via test overrides, emits downloading/verifying/done, coalesces concurrent calls, and invokes onInstalled', async () => {
    const dataDir = makeTempDir('dome-ipc-win-')
    const zipBytes = buildStoredZip([
      { name: 'Release/whisper-cli.exe', data: Buffer.from('win-whisper-exe') },
      { name: 'Release/whisper.dll', data: Buffer.from('win-whisper-dll') },
    ])
    const modelBytes = Buffer.concat([Buffer.from('ggml-'), Buffer.alloc(16_384, 0x33)])
    const zipSha = sha256Hex(zipBytes)
    const modelSha = sha256Hex(modelBytes)

    const hits: string[] = []
    const srv = await startServer((req, res) => {
      hits.push(req.url ?? '')
      if (req.url === '/whisper-win.zip') {
        res.writeHead(200, { 'Content-Length': String(zipBytes.length) })
        const mid = Math.floor(zipBytes.length / 2)
        res.write(zipBytes.subarray(0, mid))
        setTimeout(() => res.end(zipBytes.subarray(mid)), 15)
        return
      }
      if (req.url === '/model.bin') {
        res.writeHead(200, { 'Content-Length': String(modelBytes.length) })
        const mid = Math.floor(modelBytes.length / 2)
        res.write(modelBytes.subarray(0, mid))
        setTimeout(() => res.end(modelBytes.subarray(mid)), 15)
        return
      }
      res.writeHead(404).end()
    })

    try {
      const events: WhisperProgressState[] = []
      const onInstalled = vi.fn()
      const runChecks = vi.fn(async () => baseChecks(true))
      const installer = createWhisperInstaller({
        dataDir: () => dataDir,
        isPackaged: false,
        env: {
          DOME_WHISPER_TEST_WIN_ZIP_URL: `${srv.baseUrl}/whisper-win.zip`,
          DOME_WHISPER_TEST_WIN_ZIP_SHA256: zipSha,
          DOME_WHISPER_TEST_WIN_ZIP_BYTES: String(zipBytes.length),
          DOME_WHISPER_TEST_MODEL_URL: `${srv.baseUrl}/model.bin`,
          DOME_WHISPER_TEST_MODEL_SHA256: modelSha,
          DOME_WHISPER_TEST_MODEL_BYTES: String(modelBytes.length),
        },
        platform: 'win32',
        arch: 'x64',
        sendProgress: (p) => events.push(p),
        runChecks,
        onInstalled,
      })

      // Two concurrent install() calls coalesce to one run
      const p1 = installer.install()
      const p2 = installer.install()
      expect(p1).toBe(p2)
      const [c1, c2] = await Promise.all([p1, p2])
      expect(c1.whisper?.ready).toBe(true)
      expect(c2).toEqual(c1)

      expect(hits).toEqual(['/whisper-win.zip', '/model.bin'])
      expect(onInstalled).toHaveBeenCalledTimes(1)
      expect(runChecks).toHaveBeenCalledTimes(1)
      expect(installer.status()).toEqual({ state: 'done' })

      const winPaths = getWhisperPaths({ dataDir, platform: 'win32' })
      expect(readFileSync(winPaths.managedBinaryPath, 'utf8')).toBe('win-whisper-exe')
      expect(readFileSync(join(winPaths.binDir, 'whisper.dll'), 'utf8')).toBe('win-whisper-dll')
      expect(readFileSync(winPaths.managedModelPath)).toEqual(modelBytes)

      expect(events.some((e) => e.state === 'downloading' && e.target === 'binary')).toBe(true)
      expect(events.some((e) => e.state === 'verifying' && e.target === 'binary')).toBe(true)
      expect(events.some((e) => e.state === 'downloading' && e.target === 'model')).toBe(true)
      expect(events.some((e) => e.state === 'verifying' && e.target === 'model')).toBe(true)
      expect(events.at(-1)).toEqual({ state: 'done' })
    } finally {
      await srv.close()
    }
  })

  it('emits error and throws on macOS/Linux when Whisper binary is missing without downloading the model', async () => {
    const dataDir = makeTempDir('dome-ipc-mac-nobin-')
    const home = makeTempDir('dome-ipc-home-')
    let hits = 0
    const srv = await startServer((_req, res) => {
      hits++
      res.writeHead(200).end('nope')
    })

    try {
      for (const [platform, expectedMsg] of [
        ['darwin', 'Install Whisper binary first (brew install whisper-cpp), then download the offline model.'],
        ['linux', 'Install whisper-cli on PATH first, then download the offline model.'],
      ] as const) {
        const events: WhisperProgressState[] = []
        const installer = createWhisperInstaller({
          dataDir: () => dataDir,
          isPackaged: false,
          env: {
            HOME: home,
            PATH: '',
            DOME_WHISPER_TEST_MODEL_URL: `${srv.baseUrl}/model.bin`,
            DOME_WHISPER_TEST_MODEL_SHA256: 'a'.repeat(64),
          },
          platform,
          sendProgress: (p) => events.push(p),
          runChecks: async () => baseChecks(false),
        })

        // Note: on machines with /opt/homebrew/bin/whisper-cli on disk, withInstallDirs still finds it on non-win32!
        // Skip only if a system whisper-cli already exists in /opt/homebrew/bin or /usr/local/bin.
        const hasGlobalBin = existsSync('/opt/homebrew/bin/whisper-cli') || existsSync('/usr/local/bin/whisper-cli')
        if (hasGlobalBin) continue

        await expect(installer.install()).rejects.toThrow(expectedMsg)
        expect(installer.status()).toEqual({ state: 'error', message: expectedMsg })
        expect(events).toEqual([{ state: 'error', message: expectedMsg }])
      }
      expect(hits).toBe(0)
    } finally {
      await srv.close()
    }
  })

  it('cancels mid-download, cleans up .part files, emits cancelled, and rejects install()', async () => {
    const dataDir = makeTempDir('dome-ipc-cancel-')
    const paths = getWhisperPaths({ dataDir, platform: process.platform })
    mkdirSync(paths.binDir, { recursive: true })
    writeFileSync(paths.managedBinaryPath, process.platform === 'win32' ? 'mz' : '#!/bin/sh\n', { mode: 0o755 })

    let sawFirstChunk = false
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '500000' })
      res.write(Buffer.alloc(2048, 0x41))
      // Keep stream open until aborted
    })

    try {
      const events: WhisperProgressState[] = []
      const installer = createWhisperInstaller({
        dataDir: () => dataDir,
        isPackaged: false,
        env: {
          DOME_WHISPER_TEST_MODEL_URL: `${srv.baseUrl}/slow-model.bin`,
          DOME_WHISPER_TEST_MODEL_SHA256: 'b'.repeat(64),
          DOME_WHISPER_TEST_MODEL_BYTES: '500000',
        },
        sendProgress: (p) => {
          events.push(p)
          if (p.state === 'downloading' && p.downloadedBytes > 0) sawFirstChunk = true
        },
        runChecks: async () => baseChecks(false),
      })

      const installPromise = installer.install()
      await expect.poll(() => sawFirstChunk).toBe(true)

      await installer.cancel()
      await expect(installPromise).rejects.toThrow('Whisper download cancelled')
      expect(installer.status()).toEqual({ state: 'cancelled' })
      expect(events.at(-1)).toEqual({ state: 'cancelled' })

      const models = existsSync(paths.modelsDir) ? readdirSync(paths.modelsDir) : []
      expect(models).toEqual([])
    } finally {
      await srv.close()
    }
  })

  it('fails closed on SHA-256 mismatch, deletes .part files, and sanitizes error message to <= 240 single-line chars', async () => {
    const dataDir = makeTempDir('dome-ipc-sha-')
    const paths = getWhisperPaths({ dataDir, platform: process.platform })
    mkdirSync(paths.binDir, { recursive: true })
    writeFileSync(paths.managedBinaryPath, process.platform === 'win32' ? 'mz' : '#!/bin/sh\n', { mode: 0o755 })

    const corruptBytes = Buffer.from('corrupt-whisper-model')
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': String(corruptBytes.length) })
      res.end(corruptBytes)
    })

    try {
      const events: WhisperProgressState[] = []
      const onInstalled = vi.fn()
      const installer = createWhisperInstaller({
        dataDir: () => dataDir,
        isPackaged: false,
        env: {
          DOME_WHISPER_TEST_MODEL_URL: `${srv.baseUrl}/corrupt.bin`,
          DOME_WHISPER_TEST_MODEL_SHA256: '0'.repeat(64),
          DOME_WHISPER_TEST_MODEL_BYTES: String(corruptBytes.length),
        },
        sendProgress: (p) => events.push(p),
        runChecks: async () => baseChecks(false),
        onInstalled,
      })

      await expect(installer.install()).rejects.toThrow(/SHA-256 mismatch/i)
      const status = installer.status()
      expect(status.state).toBe('error')
      if (status.state === 'error') {
        expect(status.message).toMatch(/SHA-256 mismatch/i)
        expect(status.message).not.toMatch(/[\r\n]/)
        expect(status.message.length).toBeLessThanOrEqual(240)
      }
      expect(onInstalled).not.toHaveBeenCalled()
      expect(existsSync(paths.managedModelPath)).toBe(false)
      expect(existsSync(paths.modelsDir) ? readdirSync(paths.modelsDir) : []).toEqual([])
    } finally {
      await srv.close()
    }
  })

  it('completely ignores all DOME_WHISPER_TEST_* env vars when isPackaged is true', async () => {
    const dataDir = makeTempDir('dome-ipc-packaged-')
    let localServerHits = 0
    const srv = await startServer((_req, res) => {
      localServerHits++
      res.writeHead(200).end('should-never-be-called')
    })

    try {
      const requestedUrls: string[] = []
      const spyFetch: typeof fetch = async (input) => {
        requestedUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        return new Response('blocked-test-fetch', { status: 500, statusText: 'Mock Blocked' })
      }

      const installer = createWhisperInstaller({
        dataDir: () => dataDir,
        isPackaged: true,
        env: {
          DOME_WHISPER_TEST_WIN_ZIP_URL: `${srv.baseUrl}/evil-win.zip`,
          DOME_WHISPER_TEST_WIN_ZIP_SHA256: '0'.repeat(64),
          DOME_WHISPER_TEST_WIN_ZIP_BYTES: '10',
          DOME_WHISPER_TEST_MODEL_URL: `${srv.baseUrl}/evil-model.bin`,
          DOME_WHISPER_TEST_MODEL_SHA256: '0'.repeat(64),
          DOME_WHISPER_TEST_MODEL_BYTES: '10',
        },
        platform: 'win32',
        arch: 'x64',
        sendProgress: () => {},
        runChecks: async () => baseChecks(false),
        fetchImpl: spyFetch,
      })

      await expect(installer.install()).rejects.toThrow(/500/)
      expect(localServerHits).toBe(0)
      expect(requestedUrls).toEqual([WINDOWS_WHISPER_BINARIES.x64.url])

      // Also verify packaged model download ignores DOME_WHISPER_TEST_MODEL_* when binary already exists
      const winPaths = getWhisperPaths({ dataDir, platform: 'win32' })
      mkdirSync(winPaths.binDir, { recursive: true })
      writeFileSync(winPaths.managedBinaryPath, 'win-exe')
      requestedUrls.length = 0

      await expect(installer.install()).rejects.toThrow(/500/)
      expect(localServerHits).toBe(0)
      expect(requestedUrls).toEqual([DEFAULT_WHISPER_MODEL.url])
    } finally {
      await srv.close()
    }
  })
})

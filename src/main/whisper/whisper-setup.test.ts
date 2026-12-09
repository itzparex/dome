import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_WHISPER_MODEL,
  WINDOWS_WHISPER_BINARIES,
  downloadVerifiedFile,
  downloadWhisperModel,
  getWhisperPaths,
  inspectWhisperSetup,
  installWindowsWhisperBinary,
  resolveWhisperPaths,
  sha256File,
  type DownloadProgress,
} from './whisper-setup'

const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-whisper-setup-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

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

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('pinned artifacts and managed path resolution', () => {
  it('exposes exact pinned SHA-256 digests and byte lengths for model and Windows binaries', () => {
    expect(DEFAULT_WHISPER_MODEL).toEqual({
      id: 'ggml-base.en',
      filename: 'ggml-base.en.bin',
      url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
      sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
      bytes: 147964211,
    })
    expect(WINDOWS_WHISPER_BINARIES.x64).toEqual({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip',
      sha256: '49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a',
      bytes: 8194445,
      binaryName: 'whisper-cli.exe',
    })
    expect(WINDOWS_WHISPER_BINARIES.ia32).toEqual({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-Win32.zip',
      sha256: 'de170719aebcb4794d695d449e179002db1fe03b862f21f5c34b2909a7cf8f22',
      bytes: 5189502,
      binaryName: 'whisper-cli.exe',
    })
    expect(WINDOWS_WHISPER_BINARIES.arm64).toEqual({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cpu-arm64.zip',
      sha256: '4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd',
      bytes: 4379517,
      binaryName: 'whisper-cli.exe',
    })
  })

  it('resolves managed binary and model with zero env vars following option > env > managed > PATH precedence', () => {
    const dataDir = makeTempDir('dome-data-')
    const home = makeTempDir('dome-home-')
    const pathBinDir = join(home, '.local', 'bin')
    mkdirSync(pathBinDir, { recursive: true })

    // Isolated empty state (use win32 platform if host has /opt/homebrew/bin/whisper-cli, or verify empty PATH + win32)
    const emptyWin = inspectWhisperSetup({ dataDir, home, env: { PATH: '' }, platform: 'win32' })
    expect(emptyWin.ready).toBe(false)
    expect(emptyWin.binary).toBeNull()
    expect(emptyWin.binarySource).toBeNull()
    expect(emptyWin.model).toBeNull()
    expect(emptyWin.modelSource).toBeNull()
    expect(emptyWin.macBrewCommand).toBe('brew install whisper-cpp')
    expect(emptyWin.modelInfo).toEqual(DEFAULT_WHISPER_MODEL)

    // Populate managed model and binary
    const paths = getWhisperPaths({ dataDir, platform: 'darwin' })
    mkdirSync(paths.binDir, { recursive: true })
    mkdirSync(paths.modelsDir, { recursive: true })
    writeFileSync(paths.managedBinaryPath, '#!/bin/sh\necho ok\n', { mode: 0o755 })
    chmodSync(paths.managedBinaryPath, 0o755)
    writeFileSync(paths.managedModelPath, 'ggml-bytes', 'utf8')

    // Managed paths work with ZERO env vars
    const managedStatus = inspectWhisperSetup({ dataDir, home, env: {}, platform: 'darwin' })
    expect(managedStatus).toMatchObject({
      ready: true,
      binary: paths.managedBinaryPath,
      binarySource: 'managed',
      model: paths.managedModelPath,
      modelSource: 'managed',
    })

    // Non-empty model required (0-byte file ignored)
    const zeroData = makeTempDir('dome-zero-')
    const zeroPaths = getWhisperPaths({ dataDir: zeroData, platform: 'darwin' })
    mkdirSync(zeroPaths.binDir, { recursive: true })
    mkdirSync(zeroPaths.modelsDir, { recursive: true })
    writeFileSync(zeroPaths.managedBinaryPath, '#!/bin/sh\n', { mode: 0o644 }) // not executable
    chmodSync(zeroPaths.managedBinaryPath, 0o644)
    writeFileSync(zeroPaths.managedModelPath, '')
    const zeroResolved = resolveWhisperPaths({ dataDir: zeroData, home, env: { PATH: '' }, platform: 'win32' })
    expect(zeroResolved.model).toBeNull()
    if (process.platform !== 'win32') {
      expect(
        resolveWhisperPaths({ dataDir: zeroData, home, env: { PATH: '' }, platform: process.platform }).binarySource,
      ).not.toBe('managed')
    }

    // Precedence: option > env > managed > PATH
    const envBin = join(makeTempDir(), 'env-whisper')
    const envModel = join(makeTempDir(), 'env-model.bin')
    const optBin = join(makeTempDir(), 'opt-whisper')
    const optModel = join(makeTempDir(), 'opt-model.bin')
    writeFileSync(envBin, '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(optBin, '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(envModel, 'env-model')
    writeFileSync(optModel, 'opt-model')

    const fromEnv = inspectWhisperSetup({
      dataDir,
      home,
      env: { DOME_WHISPER_BIN: envBin, DOME_WHISPER_MODEL: envModel },
      platform: 'darwin',
    })
    expect(fromEnv).toMatchObject({
      ready: true,
      binary: envBin,
      binarySource: 'env',
      model: envModel,
      modelSource: 'env',
    })

    const fromOpt = inspectWhisperSetup({
      dataDir,
      home,
      binary: optBin,
      model: optModel,
      env: { DOME_WHISPER_BIN: envBin, DOME_WHISPER_MODEL: envModel },
      platform: 'darwin',
    })
    expect(fromOpt).toMatchObject({
      ready: true,
      binary: optBin,
      binarySource: 'option',
      model: optModel,
      modelSource: 'option',
    })

    // POSIX PATH discovery includes ~/.local/bin via withInstallDirs
    if (process.platform !== 'win32') {
      const localBin = join(pathBinDir, 'whisper-cli')
      writeFileSync(localBin, '#!/bin/sh\n', { mode: 0o755 })
      chmodSync(localBin, 0o755)
      const pathOnlyData = makeTempDir('dome-path-only-')
      const fromPath = resolveWhisperPaths({
        dataDir: pathOnlyData,
        home,
        env: { PATH: '' },
        platform: process.platform,
      })
      expect(['path']).toContain(fromPath.binarySource)
      expect(fromPath.binary).toBeTruthy()
    }

    // Missing explicit path reports ready: false in inspectWhisperSetup
    const broken = inspectWhisperSetup({
      dataDir,
      binary: join(dataDir, 'missing-bin'),
      model: optModel,
    })
    expect(broken.ready).toBe(false)
    expect(broken.binary).toBeNull()
  })
})

describe('sha256File and verified streaming download', () => {
  it('computes streaming sha256File hex digest', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'sample.bin')
    const payload = Buffer.concat([Buffer.alloc(65_536, 0x41), Buffer.from('dome-whisper')])
    writeFileSync(file, payload)
    await expect(sha256File(file)).resolves.toBe(sha256Hex(payload))
  })

  it('downloads model over HTTP redirect, reports progress, verifies SHA-256, leaves zero .part files, and works offline afterward', async () => {
    const payload = Buffer.concat([
      Buffer.from('ggml-header-'),
      Buffer.alloc(32_768, 0x2a),
      Buffer.from('-whisper-base-en'),
    ])
    const expectedSha = sha256Hex(payload)

    const srv = await startServer((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/cdn/ggml-base.en.bin' })
        res.end()
        return
      }
      if (req.url === '/cdn/ggml-base.en.bin') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(payload.length),
        })
        const mid = Math.floor(payload.length / 2)
        res.write(payload.subarray(0, mid))
        setTimeout(() => {
          res.end(payload.subarray(mid))
        }, 15)
        return
      }
      res.writeHead(404)
      res.end('Not found')
    })

    const dataDir = makeTempDir('dome-dl-data-')
    const home = makeTempDir('dome-dl-home-')
    try {
      const progressEvents: DownloadProgress[] = []
      const result = await downloadWhisperModel({
        dataDir,
        url: `${srv.baseUrl}/start`,
        expectedSha256: expectedSha,
        expectedBytes: payload.length,
        onProgress: (p) => progressEvents.push(p),
      })

      const expectedDest = join(dataDir, 'whisper', 'models', 'ggml-base.en.bin')
      expect(result).toEqual({
        path: expectedDest,
        sha256: expectedSha,
        bytes: payload.length,
      })
      expect(readFileSync(expectedDest)).toEqual(payload)
      expect(readdirSync(join(dataDir, 'whisper', 'models'))).toEqual(['ggml-base.en.bin'])
      expect(progressEvents.length).toBeGreaterThanOrEqual(1)
      expect(progressEvents.at(-1)).toEqual({
        downloadedBytes: payload.length,
        totalBytes: payload.length,
        percent: 100,
      })
      for (let i = 1; i < progressEvents.length; i++) {
        expect(progressEvents[i].downloadedBytes).toBeGreaterThanOrEqual(progressEvents[i - 1].downloadedBytes)
      }
    } finally {
      await srv.close()
    }

    // Server is closed: offline inspection works without env vars
    const binPath = join(dataDir, 'whisper', 'bin', 'whisper-cli')
    mkdirSync(join(dataDir, 'whisper', 'bin'), { recursive: true })
    writeFileSync(binPath, '#!/bin/sh\n', { mode: 0o755 })
    chmodSync(binPath, 0o755)
    const offlineStatus = inspectWhisperSetup({ dataDir, home, env: {}, platform: 'darwin' })
    expect(offlineStatus).toMatchObject({
      ready: true,
      binary: binPath,
      binarySource: 'managed',
      model: join(dataDir, 'whisper', 'models', 'ggml-base.en.bin'),
      modelSource: 'managed',
    })
  })

  it('fails closed on SHA-256 mismatch and HTTP errors while deleting .part files', async () => {
    const badBytes = Buffer.from('corrupt-model-bytes')
    const expectedSha = '0'.repeat(64)
    const gotSha = sha256Hex(badBytes)

    const srv = await startServer((req, res) => {
      if (req.url === '/bad-hash') {
        res.writeHead(200, { 'Content-Length': String(badBytes.length) })
        res.end(badBytes)
        return
      }
      res.writeHead(503, 'Service Unavailable')
      res.end('down')
    })

    const destDir = makeTempDir('dome-dl-fail-')
    try {
      await expect(
        downloadWhisperModel({
          destDir,
          url: `${srv.baseUrl}/bad-hash`,
          expectedSha256: expectedSha,
        }),
      ).rejects.toThrow(new RegExp(`expected ${expectedSha}.*got ${gotSha}`, 'i'))
      expect(readdirSync(destDir)).toEqual([])

      await expect(
        downloadWhisperModel({
          destDir,
          url: `${srv.baseUrl}/missing`,
          expectedSha256: expectedSha,
        }),
      ).rejects.toThrow(/503/)
      expect(readdirSync(destDir)).toEqual([])
    } finally {
      await srv.close()
    }
  })

  it('cleans up .part temp file when aborted mid-stream via AbortSignal', async () => {
    const controller = new AbortController()
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '100000' })
      res.write(Buffer.alloc(1024, 0x55))
      // Keep stream open until aborted
    })

    const destDir = makeTempDir('dome-dl-abort-')
    try {
      const promise = downloadVerifiedFile({
        url: `${srv.baseUrl}/slow`,
        destPath: join(destDir, 'model.bin'),
        expectedSha256: 'a'.repeat(64),
        signal: controller.signal,
        onProgress: (p) => {
          if (p.downloadedBytes > 0) controller.abort()
        },
      })
      await expect(promise).rejects.toThrow(/abort/i)
      expect(existsSync(join(destDir, 'model.bin'))).toBe(false)
      expect(readdirSync(destDir)).toEqual([])
    } finally {
      await srv.close()
    }
  })

  it('verifies Windows binary archive SHA-256, extracts whisper-cli.exe + DLLs into managed bin dir, and cleans up on failure', async () => {
    const fakeZip = Buffer.from('PK-mock-windows-whisper-zip')
    const fakeSha = sha256Hex(fakeZip)

    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': String(fakeZip.length) })
      res.end(fakeZip)
    })

    const dataDir = makeTempDir('dome-win-bin-')
    try {
      const res = await installWindowsWhisperBinary({
        dataDir,
        arch: 'x64',
        url: `${srv.baseUrl}/whisper-bin-x64.zip`,
        expectedSha256: fakeSha,
        expectedBytes: fakeZip.length,
        extractZip: async (_zipPath, stageDir) => {
          const releaseDir = join(stageDir, 'Release')
          mkdirSync(releaseDir, { recursive: true })
          writeFileSync(join(releaseDir, 'whisper-cli.exe'), 'exe-bytes')
          writeFileSync(join(releaseDir, 'whisper.dll'), 'dll-bytes')
        },
      })

      const binDir = join(dataDir, 'whisper', 'bin')
      expect(res.path).toBe(join(binDir, 'whisper-cli.exe'))
      expect(readFileSync(join(binDir, 'whisper-cli.exe'), 'utf8')).toBe('exe-bytes')
      expect(readFileSync(join(binDir, 'whisper.dll'), 'utf8')).toBe('dll-bytes')
      expect(readdirSync(binDir).sort()).toEqual(['whisper-cli.exe', 'whisper.dll'])

      // Bad zip SHA-256 fails closed without calling extractZip or leaving archive files
      let extracted = false
      const cleanDir = makeTempDir('dome-win-bad-')
      await expect(
        installWindowsWhisperBinary({
          dataDir: cleanDir,
          arch: 'x64',
          url: `${srv.baseUrl}/whisper-bin-x64.zip`,
          expectedSha256: 'f'.repeat(64),
          extractZip: async () => {
            extracted = true
          },
        }),
      ).rejects.toThrow(/SHA-256 mismatch/)
      expect(extracted).toBe(false)
      expect(existsSync(join(cleanDir, 'whisper', 'bin', 'whisper-cli.exe'))).toBe(false)
    } finally {
      await srv.close()
    }
  })
})

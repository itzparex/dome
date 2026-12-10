import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_WHISPER_MODEL,
  WINDOWS_WHISPER_BINARIES,
  defaultExtractZip,
  downloadVerifiedFile,
  downloadWhisperModel,
  getWhisperPaths,
  inspectWhisperSetup,
  installWindowsWhisperBinary,
  resolveWhisperPaths,
  sha256File,
  validateZipEntries,
  type DownloadProgress,
} from './whisper-setup'

const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-whisper-setup-test-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

function buildMockZip(entries: Array<{ name: string; mode?: number }>): Buffer {
  const localParts: Buffer[] = []
  const cdParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0x0800, 6)
    lfh.writeUInt16LE(nameBuf.length, 26)
    localParts.push(lfh, nameBuf)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE((3 << 8) | 20, 4) // UNIX creator
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0x0800, 8)
    cdh.writeUInt16LE(nameBuf.length, 28)
    const mode = entry.mode ?? 0o100755
    cdh.writeUInt32LE((mode << 16) >>> 0, 38)
    cdh.writeUInt32LE(offset, 42)
    cdParts.push(cdh, nameBuf)

    offset += 30 + nameBuf.length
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

type TestZipEntrySpec = {
  name: string
  data?: Buffer
  method?: number
  flags?: number
  crcOverride?: number
  uncompressedSizeOverride?: number
  corruptCompressedByte?: boolean
}

function buildZipArchive(entries: TestZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = []
  const cdParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const rawData = entry.data ?? Buffer.alloc(0)
    const method = entry.method ?? 0
    const flags = entry.flags ?? 0x0800
    const isDir = entry.name.endsWith('/') || entry.name.endsWith('\\')
    const payload = method === 8 ? deflateRawSync(rawData) : Buffer.from(rawData)
    if (entry.corruptCompressedByte && payload.length > 0) {
      payload[0] ^= 0xff
    }
    const expectedCrc = entry.crcOverride ?? crc32(rawData)
    const uncompressedSize = entry.uncompressedSizeOverride ?? rawData.length

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(flags, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0x5421, 12) // valid DOS date (2022-01-01)
    lfh.writeUInt32LE(expectedCrc, 14)
    lfh.writeUInt32LE(payload.length, 18)
    lfh.writeUInt32LE(uncompressedSize, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    localParts.push(lfh, nameBuf, payload)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE((3 << 8) | 20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(flags, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt16LE(0x5421, 14)
    cdh.writeUInt32LE(expectedCrc, 16)
    cdh.writeUInt32LE(payload.length, 20)
    cdh.writeUInt32LE(uncompressedSize, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt32LE(((isDir ? 0o040755 : 0o100755) << 16) >>> 0, 38)
    cdh.writeUInt32LE(offset, 42)
    cdParts.push(cdh, nameBuf)

    offset += 30 + nameBuf.length + payload.length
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

    // Simulated Windows PATH uses ';' delimiter even when running on POSIX hosts
    const winEmpty = resolveWhisperPaths({
      dataDir,
      platform: 'win32',
      env: { PATH: 'C:\\missing;C:\\tools\\whisper' },
    })
    expect(winEmpty.binary).toBeNull()
    expect(winEmpty.binarySource).toBeNull()

    const winToolsDir = makeTempDir('dome-win-path-')
    const winExe = join(winToolsDir, 'whisper-cli.exe')
    writeFileSync(winExe, 'mz-exe')
    const winFound = resolveWhisperPaths({
      dataDir: makeTempDir('dome-win-nodir-'),
      platform: 'win32',
      env: { PATH: `C:\\missing;${winToolsDir}` },
    })
    expect(winFound.binary).toBe(winExe)
    expect(winFound.binarySource).toBe('path')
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

  it('validates initial and redirect URL protocols, refuses https -> http downgrades, redirect loops, missing Location, and byte mismatches', async () => {
    const destDir = makeTempDir('dome-url-policy-')
    const destPath = join(destDir, 'model.bin')
    const dummySha = 'a'.repeat(64)

    // Disallowed initial protocols & non-loopback http: fail before calling fetchImpl
    let fetchCalls = 0
    const spyFetch: typeof fetch = async () => {
      fetchCalls++
      return new Response('ok')
    }
    for (const badUrl of [
      'data:text/plain,evil',
      'file:///etc/passwd',
      'ftp://example.com/model.bin',
      'http://example.com/model.bin',
      'http://192.168.1.10/model.bin',
    ]) {
      await expect(
        downloadVerifiedFile({ url: badUrl, destPath, expectedSha256: dummySha, fetchImpl: spyFetch }),
      ).rejects.toThrow(/URL|protocol|insecure/i)
    }
    expect(fetchCalls).toBe(0)
    expect(readdirSync(destDir)).toEqual([])

    // https -> http://127.0.0.1 / localhost downgrade refused
    for (const downgradeTarget of ['http://127.0.0.1/model.bin', 'http://localhost/model.bin', 'http://[::1]/model.bin']) {
      await expect(
        downloadVerifiedFile({
          url: 'https://huggingface.co/start',
          destPath,
          expectedSha256: dummySha,
          fetchImpl: async () => new Response(null, { status: 302, headers: { location: downgradeTarget } }),
        }),
      ).rejects.toThrow(/insecure protocol downgrade/i)
    }

    // Redirect to disallowed scheme (file: / non-loopback http:) refused
    for (const badRedirect of ['file:///etc/passwd', 'http://evil.example/model.bin', 'data:text/plain,bad']) {
      await expect(
        downloadVerifiedFile({
          url: 'https://huggingface.co/start',
          destPath,
          expectedSha256: dummySha,
          fetchImpl: async () => new Response(null, { status: 302, headers: { location: badRedirect } }),
        }),
      ).rejects.toThrow(/URL|protocol|insecure|downgrade/i)
    }

    // Redirect missing Location header fails closed
    await expect(
      downloadVerifiedFile({
        url: 'https://huggingface.co/start',
        destPath,
        expectedSha256: dummySha,
        fetchImpl: async () => new Response(null, { status: 302 }),
      }),
    ).rejects.toThrow(/missing Location/i)

    // > 10 redirect hops fails closed
    let hopCount = 0
    await expect(
      downloadVerifiedFile({
        url: 'https://huggingface.co/loop-0',
        destPath,
        expectedSha256: dummySha,
        fetchImpl: async () =>
          new Response(null, { status: 302, headers: { location: `https://huggingface.co/loop-${++hopCount}` } }),
      }),
    ).rejects.toThrow(/exceeded 10 redirects/i)

    // expectedBytes mismatch fails closed with .part deleted
    const smallPayload = Buffer.from('abc')
    await expect(
      downloadVerifiedFile({
        url: 'https://huggingface.co/ok',
        destPath,
        expectedSha256: sha256Hex(smallPayload),
        expectedBytes: 999,
        fetchImpl: async () => new Response(new Uint8Array(smallPayload), { status: 200 }),
      }),
    ).rejects.toThrow(/Byte length mismatch.*expected 999.*got 3/i)
    expect(readdirSync(destDir)).toEqual([])
  })

  it('rejects zip-slip traversal, absolute/drive paths, null bytes, and symlinks before extraction and guards stageDir post-extraction', async () => {
    const work = makeTempDir('dome-zip-guard-')
    const destDir = join(work, 'extract')
    mkdirSync(destDir, { recursive: true })

    // Place spy unzip / powershell.exe first on PATH to prove defaultExtractZip rejects BEFORE spawning external tools
    const spyBin = makeTempDir('dome-zip-spy-')
    const markerFile = join(work, 'extractor-spawned.txt')
    const savedPath = process.env.PATH
    if (process.platform === 'win32') {
      writeFileSync(join(spyBin, 'powershell.cmd'), `@echo off\r\necho ran > "${markerFile}"\r\nexit /b 1\r\n`, 'utf8')
    } else {
      const spyUnzip = join(spyBin, 'unzip')
      writeFileSync(spyUnzip, `#!/bin/sh\necho ran > ${JSON.stringify(markerFile)}\nexit 1\n`, { mode: 0o755 })
      chmodSync(spyUnzip, 0o755)
    }

    const maliciousZips = [
      { label: 'parent traversal', buf: buildMockZip([{ name: '../evil.exe' }]) },
      { label: 'nested traversal', buf: buildMockZip([{ name: 'Release/../../evil.exe' }]) },
      { label: 'absolute path', buf: buildMockZip([{ name: '/abs.exe' }]) },
      { label: 'windows drive path', buf: buildMockZip([{ name: 'C:\\evil.exe' }]) },
      { label: 'null byte', buf: buildMockZip([{ name: 'good\0evil.exe' }]) },
      { label: 'unix symlink', buf: buildMockZip([{ name: 'Release/whisper-cli.exe', mode: 0o120777 }]) },
      { label: 'corrupt header', buf: Buffer.from('not-a-zip-archive-at-all') },
    ]

    process.env.PATH = `${spyBin}${process.platform === 'win32' ? ';' : ':'}${savedPath ?? ''}`
    try {
      for (let i = 0; i < maliciousZips.length; i++) {
        const zipPath = join(work, `malicious-${i}.zip`)
        writeFileSync(zipPath, maliciousZips[i].buf)
        await expect(validateZipEntries(zipPath, destDir), maliciousZips[i].label).rejects.toThrow(/ZIP|Unsafe|symlink/i)
        await expect(defaultExtractZip(zipPath, destDir), maliciousZips[i].label).rejects.toThrow(/ZIP|Unsafe|symlink/i)
      }
      expect(existsSync(markerFile)).toBe(false)
    } finally {
      process.env.PATH = savedPath
    }

    // Post-extraction lstat/staysUnder guard rejects symlink created inside stageDir by an extractor
    const fakeZip = buildMockZip([{ name: 'Release/whisper-cli.exe' }])
    const fakeSha = sha256Hex(fakeZip)
    const outsideTarget = join(work, 'outside-secret.exe')
    writeFileSync(outsideTarget, 'outside-binary')

    const dataDir = makeTempDir('dome-win-symlink-')
    const probeLink = join(work, 'probe-link')
    let canSymlink = false
    try {
      symlinkSync(outsideTarget, probeLink)
      canSymlink = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    }

    if (canSymlink) {
      await expect(
        installWindowsWhisperBinary({
          dataDir,
          arch: 'x64',
          url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip',
          expectedSha256: fakeSha,
          expectedBytes: fakeZip.length,
          fetchImpl: async () =>
            new Response(new Uint8Array(fakeZip), {
              status: 200,
              headers: { 'content-length': String(fakeZip.length) },
            }),
          extractZip: async (_zipPath, stageDir) => {
            const releaseDir = join(stageDir, 'Release')
            mkdirSync(releaseDir, { recursive: true })
            symlinkSync(outsideTarget, join(releaseDir, 'whisper-cli.exe'))
          },
        }),
      ).rejects.toThrow(/Unsafe|symlink/i)
      expect(existsSync(join(dataDir, 'whisper', 'bin', 'whisper-cli.exe'))).toBe(false)
    }
  })

  it('extracts both Stored (method 0) and Deflate (method 8) ZIP archives in pure Node without spawning unzip/powershell and installs Windows binaries', async () => {
    const work = makeTempDir('dome-zip-pure-node-')
    const spyBin = makeTempDir('dome-zip-pure-spy-')
    const markerFile = join(work, 'external-extractor-ran.txt')
    const savedPath = process.env.PATH
    if (process.platform === 'win32') {
      writeFileSync(join(spyBin, 'powershell.cmd'), `@echo off\r\necho ran > "${markerFile}"\r\nexit /b 1\r\n`, 'utf8')
    } else {
      const spyUnzip = join(spyBin, 'unzip')
      writeFileSync(spyUnzip, `#!/bin/sh\necho ran > ${JSON.stringify(markerFile)}\nexit 1\n`, { mode: 0o755 })
      chmodSync(spyUnzip, 0o755)
    }

    const exeBytes = Buffer.from('MZ-stored-whisper-cli-binary')
    const dllBytes = Buffer.from('Deflate-compressed-runtime-dll-payload-'.repeat(64))
    const emptyBytes = Buffer.alloc(0)
    const zipBuf = buildZipArchive([
      { name: 'Release/', method: 0 },
      { name: 'Release/whisper-cli.exe', data: exeBytes, method: 0 },
      { name: 'Release/whisper.dll', data: dllBytes, method: 8 },
      { name: 'Release/empty.txt', data: emptyBytes, method: 8 },
    ])
    const zipPath = join(work, 'valid.zip')
    writeFileSync(zipPath, zipBuf)

    const stageDir = join(work, 'stage')
    mkdirSync(stageDir, { recursive: true })

    process.env.PATH = `${spyBin}${process.platform === 'win32' ? ';' : ':'}${savedPath ?? ''}`
    try {
      await defaultExtractZip(zipPath, stageDir)
      expect(existsSync(markerFile)).toBe(false)
      expect(readFileSync(join(stageDir, 'Release', 'whisper-cli.exe'))).toEqual(exeBytes)
      expect(readFileSync(join(stageDir, 'Release', 'whisper.dll'))).toEqual(dllBytes)
      expect(readFileSync(join(stageDir, 'Release', 'empty.txt'))).toEqual(emptyBytes)

      // Exercise installWindowsWhisperBinary end-to-end with pure-Node defaultExtractZip
      const dataDir = makeTempDir('dome-win-pure-install-')
      const res = await installWindowsWhisperBinary({
        dataDir,
        arch: 'x64',
        url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip',
        expectedSha256: sha256Hex(zipBuf),
        expectedBytes: zipBuf.length,
        fetchImpl: async () =>
          new Response(new Uint8Array(zipBuf), {
            status: 200,
            headers: { 'content-length': String(zipBuf.length) },
          }),
      })
      expect(existsSync(markerFile)).toBe(false)
      expect(res.path).toBe(join(dataDir, 'whisper', 'bin', 'whisper-cli.exe'))
      expect(readFileSync(res.path)).toEqual(exeBytes)
      expect(readFileSync(join(dataDir, 'whisper', 'bin', 'whisper.dll'))).toEqual(dllBytes)
    } finally {
      process.env.PATH = savedPath
    }
  })

  it('fails closed on CRC-32 mismatch, corrupt deflate payload, unsupported flags/methods, and size mismatch without leaving partial output', async () => {
    const work = makeTempDir('dome-zip-corrupt-')
    const sample = Buffer.from('whisper-payload-content-'.repeat(16))

    const badCases: Array<{ label: string; buf: Buffer; pattern: RegExp }> = [
      {
        label: 'crc mismatch on stored',
        buf: buildZipArchive([{ name: 'Release/whisper-cli.exe', data: sample, method: 0, crcOverride: 0xdeadbeef }]),
        pattern: /CRC-32 mismatch/i,
      },
      {
        label: 'crc mismatch on deflate',
        buf: buildZipArchive([{ name: 'Release/whisper-cli.exe', data: sample, method: 8, crcOverride: 0x12345678 }]),
        pattern: /CRC-32 mismatch/i,
      },
      {
        label: 'corrupt deflate stream',
        buf: buildZipArchive([{ name: 'Release/whisper-cli.exe', data: sample, method: 8, corruptCompressedByte: true }]),
        pattern: /ZIP|deflate|inflate|CRC|size/i,
      },
      {
        label: 'bit 3 data descriptor refused',
        buf: buildZipArchive([{ name: 'Release/whisper-cli.exe', data: sample, method: 8, flags: 0x0808 }]),
        pattern: /data descriptor|bit 3/i,
      },
      {
        label: 'encrypted entry refused',
        buf: buildZipArchive([{ name: 'Release/whisper-cli.exe', data: sample, method: 0, flags: 0x0801 }]),
        pattern: /encrypted/i,
      },
      {
        label: 'unsupported compression method',
        buf: buildZipArchive([{ name: 'Release/whisper-cli.exe', data: sample, method: 99 }]),
        pattern: /compression method/i,
      },
      {
        label: 'uncompressed size mismatch',
        buf: buildZipArchive([
          { name: 'Release/whisper-cli.exe', data: sample, method: 8, uncompressedSizeOverride: sample.length + 10 },
        ]),
        pattern: /size mismatch/i,
      },
      {
        label: 'valid file followed by empty-name non-directory entry leaves zero files',
        buf: buildZipArchive([
          { name: 'Release/good.txt', data: sample, method: 0 },
          { name: '', data: Buffer.from('bad'), method: 0 },
        ]),
        pattern: /invalid file path|Unsafe ZIP/i,
      },
      {
        label: 'valid file followed by dot non-directory entry leaves zero files',
        buf: buildZipArchive([
          { name: 'Release/good.txt', data: sample, method: 0 },
          { name: '.', data: Buffer.from('bad'), method: 0 },
        ]),
        pattern: /invalid file path|Unsafe ZIP/i,
      },
      {
        label: 'duplicate normalized file entries rejected before writing',
        buf: buildZipArchive([
          { name: 'Release/whisper-cli.exe', data: sample, method: 0 },
          { name: 'Release\\whisper-cli.exe', data: Buffer.from('overwrite'), method: 0 },
        ]),
        pattern: /duplicate/i,
      },
      {
        label: 'duplicate dot-relative file entries rejected before writing',
        buf: buildZipArchive([
          { name: 'Release/whisper-cli.exe', data: sample, method: 0 },
          { name: './Release/whisper-cli.exe', data: Buffer.from('overwrite'), method: 0 },
        ]),
        pattern: /duplicate/i,
      },
    ]

    for (let i = 0; i < badCases.length; i++) {
      const { label, buf, pattern } = badCases[i]
      const zipPath = join(work, `bad-${i}.zip`)
      const outDir = join(work, `out-${i}`)
      mkdirSync(outDir, { recursive: true })
      writeFileSync(zipPath, buf)
      await expect(defaultExtractZip(zipPath, outDir), label).rejects.toThrow(pattern)
      expect(readdirSync(outDir), `${label} left files in outDir`).toEqual([])
    }
  })
})

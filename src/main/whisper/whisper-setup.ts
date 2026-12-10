import { createHash } from 'node:crypto'
import { accessSync, constants, createReadStream, createWriteStream, statSync } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { crc32, inflateRawSync } from 'node:zlib'
import { pathCompareKey, staysUnder } from '../file-under'
import { findOnPath, withInstallDirs } from '../setup-checks'

export const DEFAULT_WHISPER_MODEL = {
  id: 'ggml-base.en',
  filename: 'ggml-base.en.bin',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
  sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
  bytes: 147964211,
} as const

export const WINDOWS_WHISPER_BINARIES = {
  x64: {
    url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip',
    sha256: '49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a',
    bytes: 8194445,
    binaryName: 'whisper-cli.exe',
  },
  ia32: {
    url: 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-Win32.zip',
    sha256: 'de170719aebcb4794d695d449e179002db1fe03b862f21f5c34b2909a7cf8f22',
    bytes: 5189502,
    binaryName: 'whisper-cli.exe',
  },
  arm64: {
    url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cpu-arm64.zip',
    sha256: '4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd',
    bytes: 4379517,
    binaryName: 'whisper-cli.exe',
  },
} as const

export const MAC_WHISPER_BREW_COMMAND = 'brew install whisper-cpp'

const MAX_REDIRECTS = 10
let partSeq = 0

export type WhisperBinarySource = 'option' | 'env' | 'managed' | 'path' | null
export type WhisperModelSource = 'option' | 'env' | 'managed' | null

export type WhisperPathOptions = {
  binary?: string
  model?: string
  dataDir?: string
  home?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

export type ResolvedWhisperPaths = {
  binary: string | null
  binarySource: WhisperBinarySource
  model: string | null
  modelSource: WhisperModelSource
}

export type WhisperSetupStatus = ResolvedWhisperPaths & {
  ready: boolean
  macBrewCommand: string
  modelInfo: typeof DEFAULT_WHISPER_MODEL
}

export type DownloadProgress = {
  downloadedBytes: number
  totalBytes: number | null
  percent: number | null
}

export type DownloadVerifiedFileOptions = {
  url: string
  destPath: string
  expectedSha256: string
  expectedBytes?: number
  onProgress?: (progress: DownloadProgress) => void
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export type DownloadWhisperModelOptions = {
  destDir?: string
  dataDir?: string
  home?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  url?: string
  expectedSha256?: string
  expectedBytes?: number
  onProgress?: (progress: DownloadProgress) => void
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export type InstallWindowsWhisperBinaryOptions = {
  dataDir?: string
  home?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: NodeJS.Architecture
  url?: string
  expectedSha256?: string
  expectedBytes?: number
  onProgress?: (progress: DownloadProgress) => void
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  extractZip?: (zipPath: string, destDir: string) => Promise<void>
}

const isNonEmptyFile = (filePath: string): boolean => {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false })
    return Boolean(st?.isFile() && st.size > 0)
  } catch {
    return false
  }
}

const isRunnableBinary = (filePath: string, platform: NodeJS.Platform): boolean => {
  if (!isNonEmptyFile(filePath)) return false
  if (platform === 'win32' || process.platform === 'win32') return true
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Resolves the OS Electron `userData` equivalent without importing `electron` at runtime. */
export function getDefaultDataDir(opts?: Pick<WhisperPathOptions, 'dataDir' | 'home' | 'env' | 'platform'>): string {
  const env = opts?.env ?? process.env
  const platform = opts?.platform ?? process.platform
  const home = opts?.home ?? homedir()
  const explicit = opts?.dataDir?.trim()
  if (explicit) return explicit
  const envDir = env.DOME_DATA_DIR?.trim()
  if (envDir) return envDir
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'DOME')
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'DOME')
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'DOME')
}

/** Returns managed Whisper directories and expected binary/model paths inside `dataDir`. */
export function getWhisperPaths(opts?: Pick<WhisperPathOptions, 'dataDir' | 'home' | 'env' | 'platform'>) {
  const platform = opts?.platform ?? process.platform
  const dataDir = getDefaultDataDir(opts)
  const whisperDir = join(dataDir, 'whisper')
  const binDir = join(whisperDir, 'bin')
  const modelsDir = join(whisperDir, 'models')
  const binaryName = platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'
  return {
    dataDir,
    whisperDir,
    binDir,
    modelsDir,
    managedBinaryPath: join(binDir, binaryName),
    managedModelPath: join(modelsDir, DEFAULT_WHISPER_MODEL.filename),
  }
}

function findBinaryOnPath(name: string, env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string | null {
  if (platform !== 'win32') {
    const pathEnv = { ...env, PATH: withInstallDirs(env.PATH ?? '', home) }
    return findOnPath(name, pathEnv)
  }
  if (process.platform === 'win32') {
    return findOnPath(name, env)
  }
  const rawPath = env.PATH ?? env.Path ?? ''
  const pathSep = platform === 'win32' ? ';' : ':'
  for (const rawDir of rawPath.split(pathSep)) {
    const dir = rawDir.replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const candidate of [name.endsWith('.exe') ? name : `${name}.exe`, name]) {
      const full = join(dir, candidate)
      if (isNonEmptyFile(full)) return full
    }
  }
  return null
}

/**
 * Resolves the active Whisper binary and model paths without requiring any environment variables:
 *   binary: opts.binary -> env.DOME_WHISPER_BIN -> <dataDir>/whisper/bin/whisper-cli[.exe] -> PATH
 *   model:  opts.model  -> env.DOME_WHISPER_MODEL -> <dataDir>/whisper/models/ggml-base.en.bin
 */
export function resolveWhisperPaths(opts?: WhisperPathOptions): ResolvedWhisperPaths {
  const env = opts?.env ?? process.env
  const platform = opts?.platform ?? process.platform
  const home = opts?.home ?? homedir()
  const managed = getWhisperPaths({ ...opts, env, platform, home })

  let binary: string | null = null
  let binarySource: WhisperBinarySource = null
  const optBinary = opts?.binary?.trim()
  const envBinary = env.DOME_WHISPER_BIN?.trim()

  if (optBinary) {
    binary = optBinary
    binarySource = 'option'
  } else if (envBinary) {
    binary = envBinary
    binarySource = 'env'
  } else if (isRunnableBinary(managed.managedBinaryPath, platform)) {
    binary = managed.managedBinaryPath
    binarySource = 'managed'
  } else {
    const onPath = findBinaryOnPath('whisper-cli', env, home, platform)
    if (onPath) {
      binary = onPath
      binarySource = 'path'
    }
  }

  let model: string | null = null
  let modelSource: WhisperModelSource = null
  const optModel = opts?.model?.trim()
  const envModel = env.DOME_WHISPER_MODEL?.trim()

  if (optModel) {
    model = optModel
    modelSource = 'option'
  } else if (envModel) {
    model = envModel
    modelSource = 'env'
  } else if (isNonEmptyFile(managed.managedModelPath)) {
    model = managed.managedModelPath
    modelSource = 'managed'
  }

  return { binary, binarySource, model, modelSource }
}

/**
 * Inspects local Whisper readiness (checking that resolved files actually exist on disk/PATH)
 * without ever spawning Whisper or initiating network downloads.
 */
export function inspectWhisperSetup(opts?: WhisperPathOptions): WhisperSetupStatus {
  const env = opts?.env ?? process.env
  const platform = opts?.platform ?? process.platform
  const home = opts?.home ?? homedir()
  const resolved = resolveWhisperPaths({ ...opts, env, platform, home })

  let { binary, binarySource, model, modelSource } = resolved
  if (binary && (binarySource === 'option' || binarySource === 'env')) {
    const isPath = binary.includes('/') || binary.includes('\\')
    const valid = isPath
      ? isRunnableBinary(binary, platform)
      : Boolean(findBinaryOnPath(binary, env, home, platform))
    if (!valid) {
      binary = null
      binarySource = null
    }
  }

  if (model && (modelSource === 'option' || modelSource === 'env')) {
    if (!isNonEmptyFile(model)) {
      model = null
      modelSource = null
    }
  }

  return {
    ready: Boolean(binary && model),
    binary,
    binarySource,
    model,
    modelSource,
    macBrewCommand: MAC_WHISPER_BREW_COMMAND,
    modelInfo: DEFAULT_WHISPER_MODEL,
  }
}

/** Computes lowercase SHA-256 hex digest of a file using a stream. */
export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function makeAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const msg = typeof signal?.reason === 'string' && signal.reason ? signal.reason : 'Download aborted'
  const err = new Error(msg)
  err.name = 'AbortError'
  return err
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

function validateDownloadUrl(rawUrl: string, prevProtocol?: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`)
  }
  if (parsed.protocol === 'https:') {
    return parsed
  }
  if (parsed.protocol === 'http:') {
    if (prevProtocol === 'https:') {
      throw new Error(`Download redirect refused insecure protocol downgrade: ${rawUrl}`)
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error(`Refused insecure download URL (HTTPS required): ${rawUrl}`)
    }
    return parsed
  }
  throw new Error(`Unsupported download URL protocol "${parsed.protocol}": ${rawUrl}`)
}

async function fetchWithRedirects(url: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Response> {
  let currentUrl = validateDownloadUrl(url)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (signal?.aborted) throw makeAbortError(signal)
    const response = await fetchImpl(currentUrl.toString(), { redirect: 'manual', signal })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) {
        throw new Error(`Download redirect (HTTP ${response.status}) missing Location header for ${currentUrl.toString()}`)
      }
      await response.body?.cancel().catch(() => {})
      let nextRaw: string
      try {
        nextRaw = new URL(location, currentUrl).toString()
      } catch {
        throw new Error(`Invalid redirect Location URL "${location}" from ${currentUrl.toString()}`)
      }
      currentUrl = validateDownloadUrl(nextRaw, currentUrl.protocol)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const detail = response.statusText ? ` ${response.statusText}` : ''
      throw new Error(`Download failed (HTTP ${response.status}${detail}) for ${currentUrl.toString()}`)
    }
    if (!response.body) {
      throw new Error(`Download failed: empty response body for ${currentUrl.toString()}`)
    }
    return response
  }
  throw new Error(`Download exceeded ${MAX_REDIRECTS} redirects for ${url}`)
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(src, dest)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw err
      await sleep(25)
    }
  }
}

/**
 * Streams a URL to a `.part` temp file, tracks progress, verifies exact byte length (when specified)
 * and SHA-256 hex digest BEFORE atomic rename to `destPath`. Cleans up `.part` on any failure or abort.
 */
export async function downloadVerifiedFile(
  opts: DownloadVerifiedFileOptions,
): Promise<{ path: string; sha256: string; bytes: number }> {
  if (opts.signal?.aborted) throw makeAbortError(opts.signal)
  validateDownloadUrl(opts.url)
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const expectedSha = opts.expectedSha256.trim().toLowerCase()
  const destDir = dirname(opts.destPath)
  await mkdir(destDir, { recursive: true })

  const partPath = `${opts.destPath}.${process.pid}-${++partSeq}.part`
  const hash = createHash('sha256')
  const writeStream = createWriteStream(partPath)
  let streamError: unknown = null
  writeStream.on('error', (err) => {
    streamError ??= err
  })

  const closeWriteStream = () =>
    new Promise<void>((resolve) => {
      if (writeStream.closed || writeStream.destroyed) return resolve()
      writeStream.once('close', resolve)
      writeStream.destroy()
    })

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  const onAbort = () => {
    const err = makeAbortError(opts.signal)
    void reader?.cancel(err).catch(() => {})
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const response = await fetchWithRedirects(opts.url, fetchImpl, opts.signal)
    const rawLength = Number(response.headers.get('content-length'))
    const totalBytes = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : (opts.expectedBytes ?? null)
    reader = response.body!.getReader()

    let downloadedBytes = 0
    while (true) {
      if (opts.signal?.aborted) throw makeAbortError(opts.signal)
      if (streamError) throw streamError
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      hash.update(value)
      downloadedBytes += value.byteLength
      if (!writeStream.write(value)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            cleanup()
            resolve()
          }
          const onError = (e: Error) => {
            cleanup()
            reject(e)
          }
          const cleanup = () => {
            writeStream.off('drain', onDrain)
            writeStream.off('error', onError)
          }
          writeStream.on('drain', onDrain)
          writeStream.on('error', onError)
        })
      }

      const percent = totalBytes ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 1000) / 10) : null
      opts.onProgress?.({ downloadedBytes, totalBytes, percent })
    }

    if (streamError) throw streamError
    await new Promise<void>((resolve, reject) => {
      const onFinish = () => {
        writeStream.off('error', onError)
        resolve()
      }
      const onError = (e: Error) => {
        writeStream.off('finish', onFinish)
        reject(e)
      }
      writeStream.once('finish', onFinish)
      writeStream.once('error', onError)
      writeStream.end()
    })

    if (opts.signal?.aborted) throw makeAbortError(opts.signal)

    if (opts.expectedBytes !== undefined && downloadedBytes !== opts.expectedBytes) {
      throw new Error(
        `Byte length mismatch for ${basename(opts.destPath)}: expected ${opts.expectedBytes}, got ${downloadedBytes}`,
      )
    }

    const actualSha = hash.digest('hex').toLowerCase()
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch for ${basename(opts.destPath)}: expected ${expectedSha}, got ${actualSha}`)
    }

    await renameWithRetry(partPath, opts.destPath)
    return { path: opts.destPath, sha256: actualSha, bytes: downloadedBytes }
  } catch (err) {
    await closeWriteStream()
    await rm(partPath, { force: true }).catch(() => {})
    if (opts.signal?.aborted) throw makeAbortError(opts.signal)
    throw err
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
    try {
      reader?.releaseLock()
    } catch {
      // ignore if stream already errored/closed
    }
  }
}

/** Explicitly downloads and SHA-256-verifies the pinned `ggml-base.en.bin` model into `destDir` or managed `modelsDir`. */
export async function downloadWhisperModel(
  opts?: DownloadWhisperModelOptions,
): Promise<{ path: string; sha256: string; bytes: number }> {
  const modelsDir = opts?.destDir?.trim() || getWhisperPaths(opts).modelsDir
  const destPath = join(modelsDir, DEFAULT_WHISPER_MODEL.filename)
  const useDefaultArtifact = opts?.url === undefined
  return downloadVerifiedFile({
    url: opts?.url ?? DEFAULT_WHISPER_MODEL.url,
    destPath,
    expectedSha256: opts?.expectedSha256 ?? DEFAULT_WHISPER_MODEL.sha256,
    expectedBytes: opts?.expectedBytes ?? (useDefaultArtifact ? DEFAULT_WHISPER_MODEL.bytes : undefined),
    onProgress: opts?.onProgress,
    signal: opts?.signal,
    fetchImpl: opts?.fetchImpl,
  })
}

const ZIP_EOCD_SIG = 0x06054b50
const ZIP_CD_SIG = 0x02014b50
const ZIP_LFH_SIG = 0x04034b50
const ZIP_MIN_EOCD = 22
const ZIP_MAX_COMMENT = 0xffff
const ZIP_CD_HEADER_SIZE = 46
const ZIP_LFH_HEADER_SIZE = 30
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024
const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024

type ValidatedZipEntry = {
  rawName: string
  normalizedRel: string
  isDirectory: boolean
  flags: number
  method: number
  expectedCrc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

async function parseAndValidateZip(
  zipPath: string,
  destDir: string,
): Promise<{ buf: Buffer; cdOffset: number; destRoot: string; destPrefix: string; entries: ValidatedZipEntry[] }> {
  const buf = await readFile(zipPath)
  if (buf.length < ZIP_MIN_EOCD) {
    throw new Error('Invalid ZIP archive: file too small')
  }

  const minOffset = Math.max(0, buf.length - ZIP_MIN_EOCD - ZIP_MAX_COMMENT)
  let eocdOffset = -1
  for (let i = buf.length - ZIP_MIN_EOCD; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + ZIP_MIN_EOCD + commentLen === buf.length) {
        eocdOffset = i
        break
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: missing end of central directory')
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4)
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6)
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8)
  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (diskNum !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('Invalid ZIP archive: multi-disk archives are not supported')
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('Invalid ZIP archive: ZIP64 archives are not supported')
  }
  const cdEnd = cdOffset + cdSize
  if (cdOffset > eocdOffset || cdEnd > eocdOffset) {
    throw new Error('Invalid ZIP archive: central directory out of bounds')
  }

  const destRoot = resolve(destDir)
  const destPrefix = destRoot.endsWith(sep) ? destRoot : destRoot + sep
  const entries: ValidatedZipEntry[] = []
  const seenFileKeys = new Set<string>()
  let offset = cdOffset
  for (let idx = 0; idx < totalEntries; idx++) {
    if (offset + ZIP_CD_HEADER_SIZE > cdEnd) {
      throw new Error('Invalid ZIP archive: truncated central directory header')
    }
    if (buf.readUInt32LE(offset) !== ZIP_CD_SIG) {
      throw new Error('Invalid ZIP archive: invalid central directory entry signature')
    }

    const flags = buf.readUInt16LE(offset + 8)
    const method = buf.readUInt16LE(offset + 10)
    const expectedCrc32 = buf.readUInt32LE(offset + 16)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const uncompressedSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const externalAttrs = buf.readUInt32LE(offset + 38)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)
    const entryEnd = offset + ZIP_CD_HEADER_SIZE + nameLen + extraLen + commentLen
    if (entryEnd > cdEnd) {
      throw new Error('Invalid ZIP archive: truncated central directory entry')
    }

    const rawName = buf.subarray(offset + ZIP_CD_HEADER_SIZE, offset + ZIP_CD_HEADER_SIZE + nameLen).toString('utf8')
    if (rawName.includes('\0')) {
      throw new Error('Unsafe ZIP entry contains null byte')
    }
    if (((externalAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`Unsafe ZIP entry symlink refused: ${rawName}`)
    }
    if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/.test(rawName)) {
      throw new Error(`Unsafe ZIP entry absolute or drive path refused: ${rawName}`)
    }
    if (rawName.split(/[\\/]/).includes('..')) {
      throw new Error(`Unsafe ZIP entry traversal refused: ${rawName}`)
    }

    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\')
    const normalizedRel = rawName.replaceAll('\\', '/').replace(/\/+$/, '')
    if (!isDirectory && (!normalizedRel || normalizedRel === '.')) {
      throw new Error(`Unsafe ZIP entry invalid file path: ${rawName}`)
    }
    if (normalizedRel && normalizedRel !== '.') {
      const resolvedTarget = resolve(destRoot, normalizedRel)
      if (!pathCompareKey(resolvedTarget).startsWith(pathCompareKey(destPrefix))) {
        throw new Error(`Unsafe ZIP entry escapes destination directory: ${rawName}`)
      }
      if (!isDirectory) {
        const seenKey = pathCompareKey(resolvedTarget)
        if (seenFileKeys.has(seenKey)) {
          throw new Error(`Unsafe ZIP archive contains duplicate file entry: ${rawName}`)
        }
        seenFileKeys.add(seenKey)
      }
    }

    entries.push({
      rawName,
      normalizedRel,
      isDirectory,
      flags,
      method,
      expectedCrc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    })

    offset = entryEnd
  }

  if (offset !== cdEnd) {
    throw new Error('Invalid ZIP archive: central directory size mismatch')
  }

  return { buf, cdOffset, destRoot, destPrefix, entries }
}

/** Validates ZIP End-of-Central-Directory & Central Directory entries before any extraction runs. */
export async function validateZipEntries(zipPath: string, destDir: string): Promise<void> {
  await parseAndValidateZip(zipPath, destDir)
}

function decodeZipEntryPayload(buf: Buffer, cdOffset: number, entry: ValidatedZipEntry): Buffer | null {
  if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + ZIP_LFH_HEADER_SIZE > cdOffset) {
    throw new Error(`Invalid ZIP archive: local file header out of bounds for ${entry.rawName}`)
  }
  if (buf.readUInt32LE(entry.localHeaderOffset) !== ZIP_LFH_SIG) {
    throw new Error(`Invalid ZIP archive: invalid local file header signature for ${entry.rawName}`)
  }

  const lfhFlags = buf.readUInt16LE(entry.localHeaderOffset + 6)
  const lfhMethod = buf.readUInt16LE(entry.localHeaderOffset + 8)
  const lfhNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26)
  const lfhExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28)

  const flags = lfhFlags | entry.flags
  if ((flags & 0x0001) !== 0) {
    throw new Error(`Unsupported encrypted ZIP entry refused: ${entry.rawName}`)
  }
  if ((flags & 0x0008) !== 0) {
    throw new Error(`Unsupported ZIP data descriptor (bit 3) refused: ${entry.rawName}`)
  }
  if (lfhMethod !== entry.method) {
    throw new Error(`Invalid ZIP archive: compression method mismatch for ${entry.rawName}`)
  }
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.rawName}`)
  }

  const dataOffset = entry.localHeaderOffset + ZIP_LFH_HEADER_SIZE + lfhNameLen + lfhExtraLen
  if (dataOffset > cdOffset || dataOffset + entry.compressedSize > cdOffset) {
    throw new Error(`Invalid ZIP archive: compressed data out of bounds for ${entry.rawName}`)
  }
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
    throw new Error(`Unsafe ZIP entry exceeds ${MAX_ZIP_ENTRY_BYTES} byte limit: ${entry.rawName}`)
  }

  if (entry.isDirectory) return null

  const compressed = buf.subarray(dataOffset, dataOffset + entry.compressedSize)
  let output: Buffer
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(`Invalid ZIP archive: stored entry size mismatch for ${entry.rawName}`)
    }
    output = compressed
  } else {
    try {
      output = inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_ENTRY_BYTES })
    } catch (err) {
      throw new Error(`Invalid ZIP archive: failed to inflate ${entry.rawName}: ${(err as Error).message}`)
    }
  }

  if (output.length !== entry.uncompressedSize) {
    throw new Error(
      `Invalid ZIP archive: uncompressed size mismatch for ${entry.rawName} (expected ${entry.uncompressedSize}, got ${output.length})`,
    )
  }
  const actualCrc32 = crc32(output) >>> 0
  if (actualCrc32 !== entry.expectedCrc32) {
    throw new Error(`Invalid ZIP archive: CRC-32 mismatch for ${entry.rawName}`)
  }
  return output
}

/** Pure-Node fail-closed ZIP extractor supporting Stored (0) and Deflate (8) entries with CRC-32 verification. */
export async function defaultExtractZip(zipPath: string, destDir: string): Promise<void> {
  const { buf, cdOffset, destRoot, destPrefix, entries } = await parseAndValidateZip(zipPath, destDir)

  let totalDeclaredBytes = 0
  const decodedEntries: Array<{ entry: ValidatedZipEntry; output: Buffer | null }> = []
  for (const entry of entries) {
    totalDeclaredBytes += entry.uncompressedSize
    if (totalDeclaredBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`Unsafe ZIP archive exceeds ${MAX_ZIP_TOTAL_BYTES} total byte limit`)
    }
    decodedEntries.push({ entry, output: decodeZipEntryPayload(buf, cdOffset, entry) })
  }

  let totalWrittenBytes = 0
  for (const { entry, output } of decodedEntries) {
    if (entry.isDirectory) {
      if (!entry.normalizedRel || entry.normalizedRel === '.') continue
      const targetDir = resolve(destRoot, entry.normalizedRel)
      if (!pathCompareKey(targetDir).startsWith(pathCompareKey(destPrefix))) {
        throw new Error(`Unsafe ZIP entry escapes destination directory: ${entry.rawName}`)
      }
      await mkdir(targetDir, { recursive: true })
      continue
    }
    if (!entry.normalizedRel || entry.normalizedRel === '.') {
      throw new Error(`Unsafe ZIP entry invalid file path: ${entry.rawName}`)
    }
    const resolvedTarget = resolve(destRoot, entry.normalizedRel)
    if (!pathCompareKey(resolvedTarget).startsWith(pathCompareKey(destPrefix))) {
      throw new Error(`Unsafe ZIP entry escapes destination directory: ${entry.rawName}`)
    }
    totalWrittenBytes += output!.length
    if (totalWrittenBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`Unsafe ZIP archive exceeds ${MAX_ZIP_TOTAL_BYTES} total byte limit`)
    }
    await mkdir(dirname(resolvedTarget), { recursive: true })
    await writeFile(resolvedTarget, output!)
  }
}

async function assertSafeExtractedTree(rootDir: string, currentDir = rootDir): Promise<void> {
  const entries = await readdir(currentDir)
  for (const name of entries) {
    const full = join(currentDir, name)
    const st = await lstat(full)
    if (st.isSymbolicLink() || !staysUnder(rootDir, full)) {
      throw new Error(`Unsafe extracted archive entry: ${name}`)
    }
    if (st.isDirectory()) {
      await assertSafeExtractedTree(rootDir, full)
    }
  }
}

async function findFileRecursive(dir: string, filename: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile() && entry.name.toLowerCase() === filename.toLowerCase()) return full
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(full, filename)
      if (nested) return nested
    }
  }
  return null
}

/**
 * Explicitly downloads a pinned Windows `whisper.cpp` release zip, verifies its exact SHA-256,
 * and installs `whisper-cli.exe` plus sibling runtime DLLs into `<dataDir>/whisper/bin`.
 */
export async function installWindowsWhisperBinary(
  opts?: InstallWindowsWhisperBinaryOptions,
): Promise<{ path: string; sha256: string; bytes: number }> {
  const arch = opts?.arch ?? process.arch
  if (arch !== 'x64' && arch !== 'ia32' && arch !== 'arm64') {
    throw new Error(`Unsupported Windows architecture for prebuilt whisper-cli: ${arch}`)
  }
  const artifact = WINDOWS_WHISPER_BINARIES[arch]
  const { whisperDir, binDir } = getWhisperPaths({ ...opts, platform: 'win32' })
  await mkdir(whisperDir, { recursive: true })

  const tmpDir = await mkdtemp(join(whisperDir, '.tmp-win-'))
  try {
    const zipPath = join(tmpDir, 'whisper-bin.zip')
    const useDefaultArtifact = opts?.url === undefined
    const downloaded = await downloadVerifiedFile({
      url: opts?.url ?? artifact.url,
      destPath: zipPath,
      expectedSha256: opts?.expectedSha256 ?? artifact.sha256,
      expectedBytes: opts?.expectedBytes ?? (useDefaultArtifact ? artifact.bytes : undefined),
      onProgress: opts?.onProgress,
      signal: opts?.signal,
      fetchImpl: opts?.fetchImpl,
    })

    const stageDir = join(tmpDir, 'extracted')
    await mkdir(stageDir, { recursive: true })
    await (opts?.extractZip ?? defaultExtractZip)(zipPath, stageDir)
    await assertSafeExtractedTree(stageDir)

    const exePath = await findFileRecursive(stageDir, artifact.binaryName)
    if (!exePath) {
      throw new Error(`Whisper binary archive missing ${artifact.binaryName}`)
    }
    if (!staysUnder(stageDir, exePath)) {
      throw new Error(`Unsafe extracted binary path outside stage directory: ${basename(exePath)}`)
    }

    const sourceDir = dirname(exePath)
    await mkdir(binDir, { recursive: true })
    for (const entryName of await readdir(sourceDir)) {
      const srcFile = join(sourceDir, entryName)
      const srcStat = await lstat(srcFile)
      if (srcStat.isSymbolicLink() || !staysUnder(stageDir, srcFile)) {
        throw new Error(`Unsafe extracted archive entry: ${entryName}`)
      }
      if (!srcStat.isFile()) continue
      const destFile = join(binDir, entryName)
      if (!staysUnder(whisperDir, destFile)) {
        throw new Error(`Unsafe destination path outside whisper directory: ${entryName}`)
      }
      await copyFile(srcFile, destFile)
    }

    return {
      path: join(binDir, basename(exePath)),
      sha256: downloaded.sha256,
      bytes: downloaded.bytes,
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

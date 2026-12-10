import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { MAX_REALISTIC_VIDEO_FPS, type AssetsManifest } from '../doctor/doctor'
import { fileUnder, pathCompareKey, staysUnder } from '../file-under'
import { writeAtomic } from '../owned-writes'

const PROXY_SHORT_SIDE = 540
const SPRITE_SHORT_SIDE = 180
const MAX_SPRITE_FRAMES = 24
const SPRITE_COLS = 4

let seq = 0

export type SpriteMetadata = {
  file: string
  key: string
  cols: number
  rows: number
  thumbW: number
  thumbH: number
  timestamps: number[]
}

export type PreparedVideoMedia = {
  file: string
  key: string
  proxyPath: string
  spriteImagePath: string
  spriteMetaPath: string
  cached: boolean
  sprite: SpriteMetadata
}

/** True for `.dome-cache` itself or any `/`-separated path inside it, so watcher/listing skips internal cache files. */
export const isDomeCachePath = (file: string): boolean => /(^|\/)\.dome-cache(\/|$)/.test(file)

/** Deterministic cache key for a Project video file from its relative path, byte size, and integer mtimeMs. */
export function proxyCacheKey(relativeFile: string, size: number, mtimeMs: number): string {
  return createHash('sha256').update(JSON.stringify([relativeFile, size, Math.trunc(mtimeMs)])).digest('hex')
}

function defaultRunFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { windowsHide: true, encoding: 'utf8', timeout: 180_000, maxBuffer: 32 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (!err) return resolve()
      reject(new Error(stderr?.trim() || err.message))
    })
  })
}

async function readCachedSprite(
  proxyPath: string,
  spriteImagePath: string,
  spriteMetaPath: string,
  key: string,
  file: string,
): Promise<SpriteMetadata | null> {
  try {
    const [proxyStat, spriteStat, metaRaw] = await Promise.all([
      stat(proxyPath),
      stat(spriteImagePath),
      readFile(spriteMetaPath, 'utf8'),
    ])
    if (!proxyStat.isFile() || proxyStat.size <= 0 || !spriteStat.isFile() || spriteStat.size <= 0) return null
    const parsed: unknown = JSON.parse(metaRaw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const meta = parsed as Partial<SpriteMetadata>
    if (meta.key !== key || meta.file !== file) return null
    return meta as SpriteMetadata
  } catch {
    return null
  }
}

async function runAtomicFfmpeg(
  target: string,
  fileLabel: string,
  runFfmpeg: (args: string[]) => Promise<void>,
  buildArgs: (tmp: string) => string[],
): Promise<void> {
  const tmp = `${target}.${process.pid}-${++seq}.tmp`
  try {
    await runFfmpeg(buildArgs(tmp))
    await rename(tmp, target)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error(`Proxy/sprite generation failed for ${fileLabel}: ${msg}`)
  }
}

const evenScaled = (value: number, scale: number) => Math.max(2, 2 * Math.round((value * scale) / 2))

/**
 * Generates and caches 540p H.264 preview proxies and JPEG contact-sheet sprites under `<dir>/.dome-cache/`
 * for every video entry in `manifest.media`. Existing complete cache entries for matching `(file, size, mtimeMs)`
 * are reused without running FFmpeg; partial/corrupt failures leave zero `.tmp` residue and throw naming the file.
 */
export async function prepareProjectMedia(
  dir: string,
  manifest: AssetsManifest,
  opts?: { runFfmpeg?: (args: string[]) => Promise<void> },
): Promise<PreparedVideoMedia[]> {
  const runFfmpeg = opts?.runFfmpeg ?? defaultRunFfmpeg
  const root = await realpath(dir)
  const rootPrefix = root.endsWith(sep) ? root : root + sep
  const proxiesDir = join(dir, '.dome-cache', 'proxies')
  const spritesDir = join(dir, '.dome-cache', 'sprites')
  const assertCacheSafe = async () => {
    for (const rel of ['.dome-cache', join('.dome-cache', 'proxies'), join('.dome-cache', 'sprites')]) {
      const target = join(dir, rel)
      const lst = await lstat(target).catch(() => null)
      if (!lst) continue
      const real = await realpath(target).catch(() => null)
      if (!real || !pathCompareKey(real).startsWith(pathCompareKey(rootPrefix)) || !staysUnder(root, target)) {
        throw new Error(`Proxy/sprite cache path ${rel} must stay inside the Project folder`)
      }
    }
  }
  const results: PreparedVideoMedia[] = []

  for (const entry of manifest.media) {
    if (entry.kind !== 'video') continue

    const srcPath =
      entry.file.startsWith('/') || entry.file.includes('\\')
        ? null
        : fileUnder(root, '/' + entry.file.split('/').map(encodeURIComponent).join('/'))
    if (!srcPath) {
      throw new Error(`Proxy/sprite generation failed for ${entry.file}: must stay inside the Project folder`)
    }

    let st
    try {
      st = await stat(srcPath)
    } catch (e) {
      throw new Error(`Proxy/sprite generation failed for ${entry.file}: ${(e as Error).message}`)
    }

    await assertCacheSafe()

    const key = proxyCacheKey(entry.file, st.size, st.mtimeMs)
    const proxyPath = join(proxiesDir, `${key}.mp4`)
    const spriteImagePath = join(spritesDir, `${key}.jpg`)
    const spriteMetaPath = join(spritesDir, `${key}.json`)

    const cachedSprite = await readCachedSprite(proxyPath, spriteImagePath, spriteMetaPath, key, entry.file)
    if (cachedSprite) {
      results.push({ file: entry.file, key, proxyPath, spriteImagePath, spriteMetaPath, cached: true, sprite: cachedSprite })
      continue
    }

    await assertCacheSafe()
    await mkdir(proxiesDir, { recursive: true })
    await mkdir(spritesDir, { recursive: true })

    const w = entry.width && entry.width > 0 ? entry.width : manifest.project.size.w
    const h = entry.height && entry.height > 0 ? entry.height : manifest.project.size.h
    const k = PROXY_SHORT_SIDE / Math.min(w, h)
    const pw = evenScaled(w, k)
    const ph = evenScaled(h, k)
    const maxProxyFps = Math.max(60, manifest.project.fps)
    const fps =
      entry.fps && Number.isFinite(entry.fps) && entry.fps > 0 && entry.fps <= MAX_REALISTIC_VIDEO_FPS
        ? Math.max(1, Math.min(maxProxyFps, Math.round(entry.fps)))
        : manifest.project.fps

    await runAtomicFfmpeg(proxyPath, entry.file, runFfmpeg, (proxyTmp) => [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      srcPath,
      '-vf',
      `fps=${fps},scale=${pw}:${ph},setsar=1,format=yuv420p`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-an',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      proxyTmp,
    ])

    const duration = entry.duration && entry.duration > 0 ? entry.duration : 1 / fps
    const count = Math.max(1, Math.min(MAX_SPRITE_FRAMES, Math.ceil(duration)))
    const cols = Math.min(count, SPRITE_COLS)
    const rows = Math.ceil(count / cols)
    const sk = SPRITE_SHORT_SIDE / Math.min(w, h)
    const thumbW = evenScaled(w, sk)
    const thumbH = evenScaled(h, sk)
    const timestamps = Array.from({ length: count }, (_, i) => Number(((i * duration) / count).toFixed(3)))

    await runAtomicFfmpeg(spriteImagePath, entry.file, runFfmpeg, (spriteTmp) => [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      srcPath,
      '-vf',
      `fps=${count / duration},scale=${thumbW}:${thumbH},tile=${cols}x${rows}`,
      '-frames:v',
      '1',
      '-q:v',
      '4',
      '-f',
      'image2',
      '-c:v',
      'mjpeg',
      spriteTmp,
    ])

    const sprite: SpriteMetadata = { file: entry.file, key, cols, rows, thumbW, thumbH, timestamps }
    await writeAtomic(spriteMetaPath, JSON.stringify(sprite, null, 2) + '\n')
    results.push({ file: entry.file, key, proxyPath, spriteImagePath, spriteMetaPath, cached: false, sprite })
  }

  return results
}

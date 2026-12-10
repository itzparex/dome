import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspectProject, type AssetsManifest } from '../doctor/doctor'
import { ingestProject } from '../ingest'
import { listFiles } from '../project-files'
import { isDomeCachePath, prepareProjectMedia, proxyCacheKey } from './proxies'

const makeVideo = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], { stdio: 'pipe' })

const ffprobeStreams = (file: string) => {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return (JSON.parse(out) as { streams: Array<Record<string, unknown>> }).streams
}

const walkFiles = (root: string): string[] => {
  const out: string[] = []
  const walk = (dir: string, rel = '') => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = rel ? `${rel}/${d.name}` : d.name
      if (d.isDirectory()) walk(join(dir, d.name), p)
      else out.push(p)
    }
  }
  walk(root)
  return out
}

const tempDirs: string[] = []
const makeTempDir = (prefix = 'dome-proxies-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('isDomeCachePath', () => {
  it('matches .dome-cache directory and paths inside it, and rejects normal Project paths', () => {
    expect(isDomeCachePath('.dome-cache')).toBe(true)
    expect(isDomeCachePath('.dome-cache/')).toBe(true)
    expect(isDomeCachePath('.dome-cache/proxies/abc.mp4')).toBe(true)
    expect(isDomeCachePath('.dome-cache/sprites/abc.json')).toBe(true)
    expect(isDomeCachePath('nested/.dome-cache/file.mp4')).toBe(true)

    expect(isDomeCachePath('clip.mp4')).toBe(false)
    expect(isDomeCachePath('dome-cache/clip.mp4')).toBe(false)
    expect(isDomeCachePath('.dome-cache-backup/clip.mp4')).toBe(false)
    expect(isDomeCachePath('notes/note-1.png')).toBe(false)
  })
})

describe('proxyCacheKey', () => {
  it('returns a deterministic 64-char sha256 hex key that changes when file, size, or integer mtimeMs changes', () => {
    const k1 = proxyCacheKey('clips/talk.mp4', 1024, 1700000000123.4)
    const k2 = proxyCacheKey('clips/talk.mp4', 1024, 1700000000123.9)
    expect(k1).toMatch(/^[a-f0-9]{64}$/)
    expect(k2).toBe(k1)

    expect(proxyCacheKey('clips/other.mp4', 1024, 1700000000123.4)).not.toBe(k1)
    expect(proxyCacheKey('clips/talk.mp4', 2048, 1700000000123.4)).not.toBe(k1)
    expect(proxyCacheKey('clips/talk.mp4', 1024, 1700000000124)).not.toBe(k1)
  })
})

describe('prepareProjectMedia', () => {
  const setupProjectWithVideo = (opts: { w: number; h: number; duration: number; file?: string } = { w: 1080, h: 1920, duration: 2 }) => {
    const dir = makeTempDir()
    const file = opts.file ?? 'speaker.mp4'
    if (file.includes('/')) mkdirSync(join(dir, file.slice(0, file.lastIndexOf('/'))), { recursive: true })
    makeVideo(
      [
        '-f',
        'lavfi',
        '-i',
        `testsrc2=size=${opts.w}x${opts.h}:rate=30:duration=${opts.duration}`,
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=440:duration=${opts.duration}`,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-shortest',
      ],
      join(dir, file),
    )
    writeFileSync(join(dir, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas>')
    const project = { name: 'Proxy Test', size: { w: 1080, h: 1920 }, fps: 30 as const, scenes: ['scene-1.html'], audio: [] }
    writeFileSync(join(dir, 'project.json'), JSON.stringify(project))
    return { dir, file, project }
  }

  it('generates 540p h264 proxy mp4 and contact-sheet sprite jpg + json probed by ffprobe', async () => {
    const { dir, file, project } = setupProjectWithVideo({ w: 1080, h: 1920, duration: 3 })
    const manifest = await inspectProject(project, dir)
    const st = statSync(join(dir, file))
    const expectedKey = proxyCacheKey(file, st.size, st.mtimeMs)

    const prepared = await prepareProjectMedia(dir, manifest)
    expect(prepared).toHaveLength(1)
    const item = prepared[0]
    expect(item).toMatchObject({
      file,
      key: expectedKey,
      proxyPath: join(dir, '.dome-cache', 'proxies', `${expectedKey}.mp4`),
      spriteImagePath: join(dir, '.dome-cache', 'sprites', `${expectedKey}.jpg`),
      spriteMetaPath: join(dir, '.dome-cache', 'sprites', `${expectedKey}.json`),
      cached: false,
    })

    // Proxy mp4 probed as h264, 540px short side, even dimensions, no audio
    const proxyStreams = ffprobeStreams(item.proxyPath)
    expect(proxyStreams).toHaveLength(1)
    expect(proxyStreams[0]).toMatchObject({
      codec_type: 'video',
      codec_name: 'h264',
      pix_fmt: 'yuv420p',
      width: 540,
      height: 960,
    })
    expect((proxyStreams[0].width as number) % 2).toBe(0)
    expect((proxyStreams[0].height as number) % 2).toBe(0)

    // Sprite jpg probed at cols * thumbW x rows * thumbH
    const spriteStreams = ffprobeStreams(item.spriteImagePath)
    expect(spriteStreams).toHaveLength(1)
    const { cols, rows, thumbW, thumbH, timestamps } = item.sprite
    expect(cols).toBe(3)
    expect(rows).toBe(1)
    expect(thumbW).toBe(180)
    expect(thumbH).toBe(320)
    expect(timestamps).toHaveLength(3)
    expect(spriteStreams[0]).toMatchObject({
      codec_type: 'video',
      width: cols * thumbW,
      height: rows * thumbH,
    })

    // Sprite json matches returned metadata
    const metaOnDisk = JSON.parse(readFileSync(item.spriteMetaPath, 'utf8'))
    expect(metaOnDisk).toEqual(item.sprite)
    expect(metaOnDisk).toMatchObject({ file, key: expectedKey, cols, rows, thumbW, thumbH, timestamps })
  }, 60_000)

  it('reuses cached proxy/sprite without invoking runFfmpeg, and invalidates when file mtime or bytes change', async () => {
    const { dir, file, project } = setupProjectWithVideo({ w: 720, h: 1280, duration: 1 })
    const manifest = await inspectProject(project, dir)

    const first = await prepareProjectMedia(dir, manifest)
    expect(first[0].cached).toBe(false)

    const spy = vi.fn(async () => {
      throw new Error('should not run ffmpeg on cache hit')
    })
    const second = await prepareProjectMedia(dir, manifest, { runFfmpeg: spy })
    expect(spy).not.toHaveBeenCalled()
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({
      file,
      key: first[0].key,
      cached: true,
      sprite: first[0].sprite,
    })

    // Change mtime by +10s -> cache miss with a new key
    const srcPath = join(dir, file)
    const st = statSync(srcPath)
    utimesSync(srcPath, st.atime, new Date(st.mtimeMs + 10_000))
    const third = await prepareProjectMedia(dir, manifest)
    expect(third[0].cached).toBe(false)
    expect(third[0].key).not.toBe(first[0].key)

    // Re-encode with different dimensions/bytes -> new size & key, cache miss
    makeVideo(
      ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'],
      srcPath,
    )
    const updatedManifest = await inspectProject(project, dir)
    const fourth = await prepareProjectMedia(dir, updatedManifest)
    expect(fourth[0].cached).toBe(false)
    expect(fourth[0].key).not.toBe(third[0].key)
    expect(fourth[0].sprite.cols).toBe(4)
    expect(fourth[0].sprite.rows).toBe(2)
    expect(fourth[0].sprite.thumbW).toBe(320)
    expect(fourth[0].sprite.thumbH).toBe(180)
    const spriteStreams = ffprobeStreams(fourth[0].spriteImagePath)
    expect(spriteStreams[0]).toMatchObject({ width: 4 * 320, height: 2 * 180 })
  }, 60_000)

  it('skips audio and image entries and returns an empty list when no videos are present', async () => {
    const dir = makeTempDir()
    const spy = vi.fn(async () => {})
    const manifest: AssetsManifest = {
      version: 1,
      project: { size: { w: 1080, h: 1920 }, fps: 30 },
      media: [
        {
          file: 'vo.mp3',
          kind: 'audio',
          role: 'voiceover',
          referencedBy: [],
          duration: 1,
          sampleRate: 48000,
          channels: 1,
          codec: 'mp3',
          loudnessLufs: -16,
          loudnessRange: 2,
        },
        {
          file: 'still.png',
          kind: 'image',
          role: 'footage',
          referencedBy: [],
          duration: null,
          width: 1080,
          height: 1920,
          codec: 'png',
        },
      ],
      missing: [],
      tools: { ffmpeg: '7.0', ffprobe: '7.0' },
    }
    await expect(prepareProjectMedia(dir, manifest, { runFfmpeg: spy })).resolves.toEqual([])
    expect(spy).not.toHaveBeenCalled()
  })

  it('throws naming entry.file on corrupt video and leaves zero .tmp files under .dome-cache', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'corrupt.mp4'), Buffer.from('not a real mp4 file'))
    const manifest: AssetsManifest = {
      version: 1,
      project: { size: { w: 1080, h: 1920 }, fps: 30 },
      media: [
        {
          file: 'corrupt.mp4',
          kind: 'video',
          role: 'unwired',
          referencedBy: [],
          duration: 2,
          width: 1080,
          height: 1920,
          fps: 30,
          frameRateMode: 'cfr',
          codec: 'h264',
          pixFmt: 'yuv420p',
          color: { space: null, transfer: null, primaries: null },
          dv: false,
          hdr: false,
        },
      ],
      missing: [],
      tools: { ffmpeg: '7.0', ffprobe: '7.0' },
    }

    await expect(prepareProjectMedia(dir, manifest)).rejects.toThrow(/corrupt\.mp4/)
    const cacheFiles = walkFiles(join(dir, '.dome-cache'))
    expect(cacheFiles.filter((f) => f.endsWith('.tmp'))).toEqual([])

    // Also verify cleanup when ffmpeg fails after writing a .tmp file
    await expect(
      prepareProjectMedia(dir, manifest, {
        runFfmpeg: async (args) => {
          const outTmp = args[args.length - 1]
          writeFileSync(outTmp, 'partial-bytes')
          throw new Error('simulated failure')
        },
      }),
    ).rejects.toThrow(/corrupt\.mp4/)
    expect(walkFiles(join(dir, '.dome-cache')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  }, 60_000)

  it('does not leak .dome-cache artifacts into listFiles or subsequent ingestProject inventories', async () => {
    const { dir } = setupProjectWithVideo({ w: 720, h: 1280, duration: 1 })

    const m1 = await ingestProject(dir)
    expect(m1.media.map((e) => e.file)).toEqual(['speaker.mp4'])
    expect(walkFiles(join(dir, '.dome-cache')).some((f) => f.endsWith('.mp4'))).toBe(true)

    const listed = await listFiles(dir)
    expect(listed).toEqual(['scene-1.html', 'speaker.mp4'])
    expect(listed.some((f) => isDomeCachePath(f))).toBe(false)

    const m2 = await ingestProject(dir)
    expect(m2.media.map((e) => e.file)).toEqual(['speaker.mp4'])
  }, 60_000)

  it('rejects a symlinked outside-Project video and writes zero output', async () => {
    const outside = setupProjectWithVideo({ w: 320, h: 240, duration: 1, file: 'secret.mp4' })
    const dir = makeTempDir()
    symlinkSync(join(outside.dir, 'secret.mp4'), join(dir, 'linked.mp4'))
    const manifest: AssetsManifest = {
      version: 1,
      project: { size: { w: 320, h: 240 }, fps: 30 },
      media: [
        {
          file: 'linked.mp4',
          kind: 'video',
          role: 'footage',
          referencedBy: [],
          duration: 1,
          width: 320,
          height: 240,
          fps: 30,
          frameRateMode: 'cfr',
          codec: 'h264',
          pixFmt: 'yuv420p',
          color: { space: null, transfer: null, primaries: null },
          dv: false,
          hdr: false,
        },
      ],
      missing: [],
      tools: { ffmpeg: '7.0', ffprobe: '7.0' },
    }
    const spy = vi.fn(async () => {})
    await expect(prepareProjectMedia(dir, manifest, { runFfmpeg: spy })).rejects.toThrow(/must stay inside the Project folder/)
    expect(spy).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual(['linked.mp4'])
  }, 60_000)

  it('rejects a symlinked .dome-cache pointing outside the Project and writes nothing outside root', async () => {
    const { dir, project } = setupProjectWithVideo({ w: 320, h: 240, duration: 1 })
    const manifest = await inspectProject(project, dir)
    const outside = makeTempDir('dome-proxies-outside-cache-')
    symlinkSync(outside, join(dir, '.dome-cache'), 'junction')
    const spy = vi.fn(async () => {})

    await expect(prepareProjectMedia(dir, manifest, { runFfmpeg: spy })).rejects.toThrow(/must stay inside the Project folder/)
    expect(spy).not.toHaveBeenCalled()
    expect(readdirSync(outside)).toEqual([])
  }, 60_000)

  it('rejects a traversal video path in manifest.media', async () => {
    const { dir } = setupProjectWithVideo({ w: 320, h: 240, duration: 1 })
    const outside = setupProjectWithVideo({ w: 320, h: 240, duration: 1, file: 'escape.mp4' })
    const manifest: AssetsManifest = {
      version: 1,
      project: { size: { w: 320, h: 240 }, fps: 30 },
      media: [
        {
          file: `../${basename(outside.dir)}/escape.mp4`,
          kind: 'video',
          role: 'footage',
          referencedBy: [],
          duration: 1,
          width: 320,
          height: 240,
          fps: 30,
          frameRateMode: 'cfr',
          codec: 'h264',
          pixFmt: 'yuv420p',
          color: { space: null, transfer: null, primaries: null },
          dv: false,
          hdr: false,
        },
      ],
      missing: [],
      tools: { ffmpeg: '7.0', ffprobe: '7.0' },
    }
    const spy = vi.fn(async () => {})
    await expect(prepareProjectMedia(dir, manifest, { runFfmpeg: spy })).rejects.toThrow(/must stay inside the Project folder/)
    expect(spy).not.toHaveBeenCalled()
  }, 60_000)

  it('ignores unrealistic 90kHz fps in manifest entries and falls back to manifest.project.fps', async () => {
    const { dir, file } = setupProjectWithVideo({ w: 1080, h: 1920, duration: 1 })
    const manifest: AssetsManifest = {
      version: 1,
      project: { size: { w: 1080, h: 1920 }, fps: 30 },
      media: [
        {
          file,
          kind: 'video',
          role: 'footage',
          referencedBy: [],
          duration: 1,
          width: 1080,
          height: 1920,
          fps: 90000,
          frameRateMode: 'vfr',
          codec: 'h264',
          pixFmt: 'yuv420p',
          color: { space: null, transfer: null, primaries: null },
          dv: false,
          hdr: false,
        },
      ],
      missing: [],
      tools: { ffmpeg: '7.0', ffprobe: '7.0' },
    }
    const calls: string[][] = []
    await prepareProjectMedia(dir, manifest, {
      runFfmpeg: async (args) => {
        calls.push(args)
        writeFileSync(args[args.length - 1], 'stub-bytes')
      },
    })
    expect(calls.length).toBe(2)
    const vfIdx = calls[0].indexOf('-vf')
    expect(calls[0][vfIdx + 1]).toContain('fps=30,')
    expect(calls[0][vfIdx + 1]).not.toContain('fps=90000')
  }, 60_000)
})

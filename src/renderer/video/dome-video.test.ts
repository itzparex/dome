import { execFileSync } from 'node:child_process'
import { createReadStream, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CustomVideoDecoder, registerDecoder, VideoSample, type EncodedPacket, type VideoCodec } from 'mediabunny'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getVideoSourcePoolStats, openVideo } from './dome-video'

class FakeAvcDecoder extends CustomVideoDecoder {
  static supports(codec: VideoCodec): boolean {
    return codec === 'avc'
  }

  init(): void {}

  decode(packet: EncodedPacket): void {
    const rgba = new Uint8Array(64 * 64 * 4)
    rgba[0] = 200
    rgba[3] = 255
    const sample = new VideoSample(rgba, {
      format: 'RGBA',
      codedWidth: 64,
      codedHeight: 64,
      timestamp: packet.timestamp,
      duration: packet.duration,
    })
    this.onSample(sample)
  }

  flush(): void {}

  close(): void {}
}

class FakeCanvasRenderingContext2D {
  canvas: { width: number; height: number }
  imageSmoothingQuality = 'low'
  globalCompositeOperation = 'source-over'
  constructor(canvas: { width: number; height: number }) {
    this.canvas = canvas
  }
  save(): void {}
  restore(): void {}
  translate(): void {}
  scale(): void {}
  rotate(): void {}
  drawImage(): void {}
}

class FakeVideoFrame {
  codedWidth: number
  codedHeight: number
  timestamp: number
  duration: number | undefined
  constructor(
    _source: unknown,
    init?: { codedWidth?: number; codedHeight?: number; timestamp?: number; duration?: number },
  ) {
    this.codedWidth = init?.codedWidth ?? 64
    this.codedHeight = init?.codedHeight ?? 64
    this.timestamp = init?.timestamp ?? 0
    this.duration = init?.duration
  }
  close(): void {}
}

let decoderRegistered = false

describe('openVideo bounded ranged streaming pool', () => {
  let tmpDir = ''
  let videoPath = ''
  let fileSize = 0
  let server: Server
  let origin = ''
  let bytesServed = 0
  let rangeRequests = 0
  let full200Requests = 0
  const savedGlobals: Record<string, unknown> = {}

  beforeAll(async () => {
    if (!decoderRegistered) {
      registerDecoder(FakeAvcDecoder)
      decoderRegistered = true
    }

    savedGlobals.location = globalThis.location
    savedGlobals.document = globalThis.document
    savedGlobals.CanvasRenderingContext2D = globalThis.CanvasRenderingContext2D
    savedGlobals.VideoFrame = globalThis.VideoFrame

    globalThis.CanvasRenderingContext2D = FakeCanvasRenderingContext2D as unknown as typeof CanvasRenderingContext2D
    globalThis.VideoFrame = FakeVideoFrame as unknown as typeof VideoFrame
    globalThis.document = {
      createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error(`Unexpected element ${tag}`)
        const canvas = {
          width: 0,
          height: 0,
          ctx: undefined as FakeCanvasRenderingContext2D | undefined,
          getContext: (id: string) => {
            if (id !== '2d') return null
            canvas.ctx ??= new FakeCanvasRenderingContext2D(canvas)
            return canvas.ctx
          },
        }
        return canvas
      },
    } as unknown as Document

    tmpDir = mkdtempSync(join(tmpdir(), 'dome-video-range-test-'))
    videoPath = join(tmpDir, 'long-64mib.mp4')
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=s=320x240:r=30:d=220',
        '-vf',
        'noise=alls=35:allf=t',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-b:v',
        '2500k',
        '-maxrate',
        '2800k',
        '-bufsize',
        '1500k',
        '-g',
        '30',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        videoPath,
      ],
      { timeout: 60_000 },
    )
    fileSize = statSync(videoPath).size
    expect(fileSize).toBeGreaterThanOrEqual(64 * 1024 * 1024)

    server = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (reqUrl.pathname !== '/project/long-64mib.mp4') {
        res.statusCode = 404
        res.end('Not found')
        return
      }
      const rangeHeader = req.headers.range
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader)
        if (!m) {
          res.statusCode = 416
          res.setHeader('Content-Range', `bytes */${fileSize}`)
          res.end()
          return
        }
        const start = Number(m[1])
        const requestedEnd = m[2] ? Number(m[2]) : fileSize - 1
        if (start >= fileSize) {
          res.statusCode = 416
          res.setHeader('Content-Range', `bytes */${fileSize}`)
          res.end()
          return
        }
        const end = Math.min(requestedEnd, fileSize - 1)
        rangeRequests += 1
        res.statusCode = 206
        res.setHeader('Accept-Ranges', 'bytes')
        res.setHeader('Content-Type', 'video/mp4')
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`)
        res.setHeader('Content-Length', String(end - start + 1))
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        const stream = createReadStream(videoPath, { start, end, highWaterMark: 16 * 1024 })
        res.on('close', () => stream.destroy())
        stream.on('data', (chunk) => {
          bytesServed += chunk.length
        })
        stream.pipe(res)
        return
      }

      full200Requests += 1
      res.statusCode = 200
      res.setHeader('Accept-Ranges', 'bytes')
      res.setHeader('Content-Type', 'video/mp4')
      res.setHeader('Content-Length', String(fileSize))
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      const stream = createReadStream(videoPath, { highWaterMark: 16 * 1024 })
      res.on('close', () => stream.destroy())
      stream.on('data', (chunk) => {
        bytesServed += chunk.length
      })
      stream.pipe(res)
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
    origin = `http://127.0.0.1:${addr.port}`
    globalThis.location = { protocol: 'http:', origin } as unknown as Location
  }, 60_000)

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()))
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    globalThis.location = savedGlobals.location as Location
    globalThis.document = savedGlobals.document as Document
    globalThis.CanvasRenderingContext2D = savedGlobals.CanvasRenderingContext2D as typeof CanvasRenderingContext2D
    globalThis.VideoFrame = savedGlobals.VideoFrame as typeof VideoFrame
  })

  it('shares one bounded-cache UrlSource across 10 concurrent handles at staggered timestamps and releases refs on close()', async () => {
    bytesServed = 0
    rangeRequests = 0
    full200Requests = 0

    const url = `${origin}/project/long-64mib.mp4`
    const timestamps = [5, 25, 45, 65, 85, 105, 125, 145, 165, 185]
    const handles = timestamps.map(() => openVideo(url))

    try {
      await Promise.all(handles.map((v) => v.ready))
      for (const h of handles) {
        expect(h.width).toBe(320)
        expect(h.height).toBe(240)
        expect(h.duration).toBeGreaterThan(215)
      }

      const poolWhileOpen = getVideoSourcePoolStats()
      expect(poolWhileOpen).toEqual({ urls: 1, totalRefs: 10 })

      // Render one staggered timestamp per handle concurrently
      await Promise.all(handles.map((h, i) => h.frameAt(timestamps[i]!)))

      expect(rangeRequests).toBeGreaterThan(0)
      expect(full200Requests).toBe(0)
      // Must be vastly smaller than fetching even one full 64+ MiB file (and under 16 MiB total!)
      expect(bytesServed).toBeLessThan(16 * 1024 * 1024)
    } finally {
      for (const h of handles) h.close()
    }

    await vi.waitFor(() => {
      expect(getVideoSourcePoolStats()).toEqual({ urls: 0, totalRefs: 0 })
    })
  }, 60_000)
})

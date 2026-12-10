import { describe, expect, it, vi } from 'vitest'
import type { Transition } from '../viewer/project'
import {
  captureOverlay,
  detectVideoFramePremultipliedAlpha,
  probeCanvasPixelFormat,
  unpremultiplyAlphaInPlace,
  type VideoFrameLike,
} from './capture-overlay'

type FakeFrameOpts = {
  format?: string | null
  codedWidth?: number
  codedHeight?: number
  allocBytes?: number
  copyTo?: (dest: Uint8Array) => Promise<Array<{ offset: number; stride: number }> | void>
  onClose?: () => void
}

function makeFakeFrame(opts: FakeFrameOpts = {}): VideoFrameLike & { close: ReturnType<typeof vi.fn> } {
  const codedWidth = opts.codedWidth ?? 4
  const codedHeight = opts.codedHeight ?? 2
  const allocBytes = opts.allocBytes ?? codedWidth * codedHeight * 4
  const close = vi.fn(() => opts.onClose?.())
  return {
    format: opts.format === undefined ? 'BGRA' : opts.format,
    codedWidth,
    codedHeight,
    allocationSize: () => allocBytes,
    copyTo: opts.copyTo ?? (async () => [{ offset: 0, stride: codedWidth * 4 }]),
    close,
  }
}

const dummyCanvas = {} as CanvasImageSource

describe('probeCanvasPixelFormat', () => {
  it('accepts BGRA and RGBA, returning rawFormat and mapped pixFmt while always closing the frame', () => {
    const bgraFrame = makeFakeFrame({ format: 'BGRA', codedWidth: 1080, codedHeight: 1920 })
    expect(probeCanvasPixelFormat(dummyCanvas, 1080, 1920, () => bgraFrame)).toEqual({
      rawFormat: 'BGRA',
      pixFmt: 'bgra',
    })
    expect(bgraFrame.close).toHaveBeenCalledTimes(1)

    const rgbaFrame = makeFakeFrame({ format: 'RGBA', codedWidth: 540, codedHeight: 960 })
    expect(probeCanvasPixelFormat(dummyCanvas, 540, 960, () => rgbaFrame)).toEqual({
      rawFormat: 'RGBA',
      pixFmt: 'rgba',
    })
    expect(rgbaFrame.close).toHaveBeenCalledTimes(1)
  })

  it('fails closed on unsupported or missing pixel formats and still closes the frame', () => {
    for (const bad of ['BGRX', 'RGBX', 'I420', 'NV12', 'bgra', '', null]) {
      const frame = makeFakeFrame({ format: bad, codedWidth: 4, codedHeight: 2 })
      expect(() => probeCanvasPixelFormat(dummyCanvas, 4, 2, () => frame), String(bad)).toThrow(
        `Unsupported VideoFrame format ${JSON.stringify(bad)} (expected BGRA or RGBA with alpha)`,
      )
      expect(frame.close).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects dimension mismatch and insufficient allocationSize while still closing the frame', () => {
    const wrongSize = makeFakeFrame({ format: 'BGRA', codedWidth: 1080, codedHeight: 1920 })
    expect(() => probeCanvasPixelFormat(dummyCanvas, 540, 960, () => wrongSize)).toThrow(/1080x1920.*540x960/)
    expect(wrongSize.close).toHaveBeenCalledTimes(1)

    const tooSmall = makeFakeFrame({ format: 'RGBA', codedWidth: 4, codedHeight: 2, allocBytes: 4 * 2 * 4 - 1 })
    expect(() => probeCanvasPixelFormat(dummyCanvas, 4, 2, () => tooSmall)).toThrow(/allocationSize/)
    expect(tooSmall.close).toHaveBeenCalledTimes(1)
  })
})

describe('captureOverlay', () => {
  it('captures BGRA and RGBA streams across multiple scenes and closes every frame', async () => {
    for (const [rawFormat, expectedPixFmt] of [
      ['BGRA', 'bgra'],
      ['RGBA', 'rgba'],
    ] as const) {
      const [width, height] = [4, 2]
      const frames: Array<ReturnType<typeof makeFakeFrame>> = []
      const written: Uint8Array[] = []
      const progress: number[] = []
      const renderTimes: number[] = []
      let frameIdx = 0

      const scenes = [
        {
          total: 2 / 30,
          canvas: dummyCanvas,
          renderAt: async (t: number) => void renderTimes.push(t),
        },
        {
          total: 1 / 30,
          canvas: dummyCanvas,
          renderAt: async (t: number) => void renderTimes.push(t),
        },
      ]

      await captureOverlay({
        scenes,
        fps: 30,
        width,
        height,
        expectedPixFmt,
        sink: {
          writeFrame: async (chunk) => {
            written.push(chunk.slice())
          },
        },
        signal: new AbortController().signal,
        onProgress: (p) => progress.push(p),
        createFrame: () => {
          const id = ++frameIdx
          const frame = makeFakeFrame({
            format: rawFormat,
            codedWidth: width,
            codedHeight: height,
            copyTo: async (dest) => {
              dest.subarray(0, width * height * 4).fill(id)
              return [{ offset: 0, stride: width * 4 }]
            },
          })
          frames.push(frame)
          return frame
        },
      })

      expect(renderTimes).toEqual([0, 1 / 30, 0])
      expect(progress).toEqual([1 / 3, 2 / 3, 1])
      expect(written).toHaveLength(3)
      expect(written.map((c) => [c.byteLength, c[0], c[c.byteLength - 1]])).toEqual([
        [32, 1, 1],
        [32, 2, 2],
        [32, 3, 3],
      ])
      expect(frames).toHaveLength(3)
      for (const f of frames) expect(f.close).toHaveBeenCalledTimes(1)
    }
  })

  it('reuses a single raw buffer (and single tight buffer when padded) across multiple frames', async () => {
    const [width, height] = [4, 2]
    const copyToBuffers: ArrayBufferLike[] = []
    const sinkChunkBuffers: ArrayBufferLike[] = []

    await captureOverlay({
      scenes: [{ total: 3 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
      fps: 30,
      width,
      height,
      expectedPixFmt: 'bgra',
      sink: {
        writeFrame: async (chunk) => {
          sinkChunkBuffers.push(chunk.buffer)
        },
      },
      signal: new AbortController().signal,
      onProgress: () => {},
      createFrame: () =>
        makeFakeFrame({
          format: 'BGRA',
          codedWidth: width,
          codedHeight: height,
          copyTo: async (dest) => {
            copyToBuffers.push(dest.buffer)
            return [{ offset: 0, stride: width * 4 }]
          },
        }),
    })

    expect(copyToBuffers).toHaveLength(3)
    expect(new Set(copyToBuffers).size).toBe(1)
    expect(sinkChunkBuffers).toHaveLength(3)
    expect(new Set(sinkChunkBuffers).size).toBe(1)

    const paddedCopyBuffers: ArrayBufferLike[] = []
    const paddedSinkChunks: Uint8Array[] = []
    const stride = width * 4 + 64
    const allocBytes = stride * height

    await captureOverlay({
      scenes: [{ total: 3 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
      fps: 30,
      width,
      height,
      expectedPixFmt: 'bgra',
      sink: {
        writeFrame: async (chunk) => {
          paddedSinkChunks.push(chunk)
        },
      },
      signal: new AbortController().signal,
      onProgress: () => {},
      createFrame: () =>
        makeFakeFrame({
          format: 'BGRA',
          codedWidth: width,
          codedHeight: height,
          allocBytes,
          copyTo: async (dest) => {
            paddedCopyBuffers.push(dest.buffer)
            return [{ offset: 0, stride }]
          },
        }),
    })

    expect(paddedCopyBuffers).toHaveLength(3)
    expect(new Set(paddedCopyBuffers).size).toBe(1)
    expect(paddedSinkChunks).toHaveLength(3)
    expect(paddedSinkChunks[0]).toBe(paddedSinkChunks[1])
    expect(paddedSinkChunks[1]).toBe(paddedSinkChunks[2])
  })

  it('strips GPU row-stride padding cleanly at 540x960 (stride = width * 4 + 64, non-zero padding bytes)', async () => {
    const width = 540
    const height = 960
    const rowBytes = width * 4
    const stride = rowBytes + 64
    const offset = 32
    const allocBytes = offset + (height - 1) * stride + rowBytes + 64
    const frameBytes = rowBytes * height
    let capturedChunk: Uint8Array | undefined

    await captureOverlay({
      scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
      fps: 30,
      width,
      height,
      expectedPixFmt: 'bgra',
      sink: {
        writeFrame: async (chunk) => {
          capturedChunk = chunk.slice()
        },
      },
      signal: new AbortController().signal,
      onProgress: () => {},
      createFrame: () =>
        makeFakeFrame({
          format: 'BGRA',
          codedWidth: width,
          codedHeight: height,
          allocBytes,
          copyTo: async (dest) => {
            // Poison the full buffer with 0xaa so leading offset or trailing stride padding would stand out immediately.
            dest.fill(0xaa)
            for (let y = 0; y < height; y++) {
              const rowStart = offset + y * stride
              for (let x = 0; x < width; x++) {
                const px = rowStart + x * 4
                dest[px] = (x + y) & 0xff
                dest[px + 1] = (y * 3) & 0xff
                dest[px + 2] = (x * 5) & 0xff
                dest[px + 3] = 200
              }
            }
            return [{ offset, stride }]
          },
        }),
    })

    expect(capturedChunk).toBeDefined()
    expect(capturedChunk!.byteLength).toBe(frameBytes)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4
        if (
          capturedChunk![i] !== ((x + y) & 0xff) ||
          capturedChunk![i + 1] !== ((y * 3) & 0xff) ||
          capturedChunk![i + 2] !== ((x * 5) & 0xff) ||
          capturedChunk![i + 3] !== 200
        ) {
          throw new Error(`Pixel mismatch at (${x}, ${y})`)
        }
      }
    }
  })

  it('fails closed on unsupported formats, mid-stream format drift, dimension mismatch, and invalid stride layout, closing the frame', async () => {
    for (const bad of ['BGRX', 'I420', null] as const) {
      const frame = makeFakeFrame({ format: bad, codedWidth: 4, codedHeight: 2 })
      await expect(
        captureOverlay({
          scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
          fps: 30,
          width: 4,
          height: 2,
          expectedPixFmt: 'bgra',
          sink: { writeFrame: async () => {} },
          signal: new AbortController().signal,
          onProgress: () => {},
          createFrame: () => frame,
        }),
      ).rejects.toThrow(`Unsupported VideoFrame format ${JSON.stringify(bad)}`)
      expect(frame.close).toHaveBeenCalledTimes(1)
    }

    // Mid-stream format drift: frame 0 is BGRA, frame 1 switches to RGBA.
    let call = 0
    const driftFrames: Array<ReturnType<typeof makeFakeFrame>> = []
    await expect(
      captureOverlay({
        scenes: [{ total: 2 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'bgra',
        sink: { writeFrame: async () => {} },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () => {
          const frame = makeFakeFrame({ format: call++ === 0 ? 'BGRA' : 'RGBA', codedWidth: 4, codedHeight: 2 })
          driftFrames.push(frame)
          return frame
        },
      }),
    ).rejects.toThrow(/expected bgra.*got rgba/i)
    expect(driftFrames).toHaveLength(2)
    expect(driftFrames[0].close).toHaveBeenCalledTimes(1)
    expect(driftFrames[1].close).toHaveBeenCalledTimes(1)

    // Dimension mismatch mid-stream.
    const dimFrame = makeFakeFrame({ format: 'BGRA', codedWidth: 8, codedHeight: 2 })
    await expect(
      captureOverlay({
        scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'bgra',
        sink: { writeFrame: async () => {} },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () => dimFrame,
      }),
    ).rejects.toThrow(/8x2.*4x2/)
    expect(dimFrame.close).toHaveBeenCalledTimes(1)

    // Stride layout out of bounds or narrower than rowBytes.
    const badLayoutFrame = makeFakeFrame({
      format: 'BGRA',
      codedWidth: 4,
      codedHeight: 2,
      copyTo: async () => [{ offset: 0, stride: 8 }],
    })
    await expect(
      captureOverlay({
        scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'bgra',
        sink: { writeFrame: async () => {} },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () => badLayoutFrame,
      }),
    ).rejects.toThrow(/layout/i)
    expect(badLayoutFrame.close).toHaveBeenCalledTimes(1)
  })

  it('aborts cleanly on AbortSignal and always closes VideoFrame when copyTo or sink.writeFrame throws', async () => {
    const ctl = new AbortController()
    const writeSpy = vi.fn(async () => {})
    const abortedFrames: Array<ReturnType<typeof makeFakeFrame>> = []

    await expect(
      captureOverlay({
        scenes: [{ total: 3 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'bgra',
        sink: { writeFrame: writeSpy },
        signal: ctl.signal,
        onProgress: () => ctl.abort(),
        createFrame: () => {
          const f = makeFakeFrame({ format: 'BGRA', codedWidth: 4, codedHeight: 2 })
          abortedFrames.push(f)
          return f
        },
      }),
    ).rejects.toThrow()
    expect(writeSpy).toHaveBeenCalledTimes(1)
    expect(abortedFrames).toHaveLength(1)
    expect(abortedFrames[0].close).toHaveBeenCalledTimes(1)

    // copyTo rejection still closes frame.
    const copyFailFrame = makeFakeFrame({
      format: 'BGRA',
      codedWidth: 4,
      codedHeight: 2,
      copyTo: async () => {
        throw new Error('copyTo failed')
      },
    })
    await expect(
      captureOverlay({
        scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'bgra',
        sink: { writeFrame: async () => {} },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () => copyFailFrame,
      }),
    ).rejects.toThrow('copyTo failed')
    expect(copyFailFrame.close).toHaveBeenCalledTimes(1)

    // sink.writeFrame rejection still closes frame.
    const sinkFailFrame = makeFakeFrame({ format: 'RGBA', codedWidth: 4, codedHeight: 2 })
    await expect(
      captureOverlay({
        scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'rgba',
        sink: {
          writeFrame: async () => {
            throw new Error('broken pipe')
          },
        },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () => sinkFailFrame,
      }),
    ).rejects.toThrow('broken pipe')
    expect(sinkFailFrame.close).toHaveBeenCalledTimes(1)
  })

  it('handles undefined transitions or empty [] on 1 scene via drawEachFrame identically', async () => {
    const writtenNoTrans: Uint8Array[] = []
    await captureOverlay({
      scenes: [{ total: 2 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
      fps: 30,
      width: 2,
      height: 2,
      expectedPixFmt: 'rgba',
      sink: { writeFrame: async (c) => void writtenNoTrans.push(c.slice()) },
      signal: new AbortController().signal,
      onProgress: () => {},
      createFrame: () => makeFakeFrame({ format: 'RGBA', codedWidth: 2, codedHeight: 2 }),
    })

    const writtenEmptySingle: Uint8Array[] = []
    await captureOverlay({
      scenes: [{ total: 2 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
      fps: 30,
      width: 2,
      height: 2,
      expectedPixFmt: 'rgba',
      transitions: [],
      sink: { writeFrame: async (c) => void writtenEmptySingle.push(c.slice()) },
      signal: new AbortController().signal,
      onProgress: () => {},
      createFrame: () => makeFakeFrame({ format: 'RGBA', codedWidth: 2, codedHeight: 2 }),
    })

    expect(writtenNoTrans).toHaveLength(2)
    expect(writtenEmptySingle).toHaveLength(2)
  })

  it.each(['bgra', 'rgba'] as const)(
    'crossfades two 2.0 s scenes (0.5 s overlap = 15 f -> 105 frames) with premultiplied alpha and buffer reuse (%s)',
    async (expectedPixFmt) => {
      const rawFormat = expectedPixFmt === 'bgra' ? 'BGRA' : 'RGBA'
      const [width, height] = [4, 2] // 8 pixels total -> 32 bytes/frame
      const rowBytes = width * 4
      const stride = rowBytes + 16
      const allocBytes = stride * height

      const s0Times: number[] = []
      const s1Times: number[] = []
      let currentScene: 's0' | 's1' = 's0'
      const frames: Array<ReturnType<typeof makeFakeFrame>> = []
      const copyBuffers: ArrayBufferLike[] = []
      const writtenChunks: Uint8Array[] = []
      const writtenBuffers: ArrayBufferLike[] = []
      const progress: number[] = []

      // Pixel 0: opaque red vs opaque green (in RGBA: [255,0,0,255] vs [0,255,0,255]; in BGRA: [0,0,255,255] vs [0,255,0,255])
      // Pixel 1: opaque red vs transparent green payload ([255,0,0,255] vs [0,255,0,0])
      // Pixel 2: transparent white vs transparent blue ([255,255,255,0] vs [0,0,255,0]) -> stays [0,0,0,0]
      // Pixel 3: 50% green vs 50% blue ([0,255,0,128] vs [0,0,255,128])
      const fillScenePixels = (dest: Uint8Array, scene: 's0' | 's1') => {
        dest.fill(0x55) // poison stride padding
        for (let y = 0; y < height; y++) {
          const row = y * stride
          for (let x = 0; x < width; x++) {
            const off = row + x * 4
            if (x === 0) {
              if (scene === 's0') {
                dest[off] = expectedPixFmt === 'rgba' ? 255 : 0
                dest[off + 1] = 0
                dest[off + 2] = expectedPixFmt === 'bgra' ? 255 : 0
                dest[off + 3] = 255
              } else {
                dest[off] = 0
                dest[off + 1] = 255
                dest[off + 2] = 0
                dest[off + 3] = 255
              }
            } else if (x === 1) {
              if (scene === 's0') {
                dest[off] = expectedPixFmt === 'rgba' ? 255 : 0
                dest[off + 1] = 0
                dest[off + 2] = expectedPixFmt === 'bgra' ? 255 : 0
                dest[off + 3] = 255
              } else {
                dest[off] = 0
                dest[off + 1] = 255
                dest[off + 2] = 0
                dest[off + 3] = 0
              }
            } else if (x === 2) {
              dest[off] = scene === 's0' ? 255 : 0
              dest[off + 1] = scene === 's0' ? 255 : 0
              dest[off + 2] = 255
              dest[off + 3] = 0
            } else {
              if (scene === 's0') {
                dest[off] = 0
                dest[off + 1] = 255
                dest[off + 2] = 0
                dest[off + 3] = 128
              } else {
                dest[off] = expectedPixFmt === 'bgra' ? 255 : 0
                dest[off + 1] = 0
                dest[off + 2] = expectedPixFmt === 'rgba' ? 255 : 0
                dest[off + 3] = 128
              }
            }
          }
        }
      }

      const c0 = { tag: 's0' } as unknown as CanvasImageSource
      const c1 = { tag: 's1' } as unknown as CanvasImageSource

      await captureOverlay({
        scenes: [
          {
            total: 2,
            canvas: c0,
            renderAt: async (t) => {
              currentScene = 's0'
              s0Times.push(t)
            },
          },
          {
            total: 2,
            canvas: c1,
            renderAt: async (t) => {
              currentScene = 's1'
              s1Times.push(t)
            },
          },
        ],
        fps: 30,
        width,
        height,
        expectedPixFmt,
        transitions: [{ kind: 'crossfade', duration: 0.5 }],
        sink: {
          writeFrame: async (chunk) => {
            writtenBuffers.push(chunk.buffer)
            writtenChunks.push(chunk.slice())
          },
        },
        signal: new AbortController().signal,
        onProgress: (p) => progress.push(p),
        createFrame: (canvas) => {
          const which = canvas === c0 ? 's0' : 's1'
          expect(which).toBe(currentScene)
          const f = makeFakeFrame({
            format: rawFormat,
            codedWidth: width,
            codedHeight: height,
            allocBytes,
            copyTo: async (dest) => {
              copyBuffers.push(dest.buffer)
              fillScenePixels(dest, which)
              return [{ offset: 0, stride }]
            },
          })
          frames.push(f)
          return f
        },
      })

      // 45 solo s0 + 15 overlap + 45 solo s1 = 105 emitted frames; 45 + 30 + 45 = 120 VideoFrames opened & closed.
      expect(writtenChunks).toHaveLength(105)
      expect(frames).toHaveLength(120)
      for (const f of frames) expect(f.close).toHaveBeenCalledTimes(1)

      // Zero per-frame buffer allocations across the 120 captures and 105 emissions
      expect(new Set(copyBuffers).size).toBe(1)
      expect(new Set(writtenBuffers).size).toBeLessThanOrEqual(2) // tightA (solo) + outBuf (transition)

      expect(s0Times).toHaveLength(60)
      expect(s1Times).toHaveLength(60)
      for (let i = 0; i < 60; i++) {
        expect(s0Times[i]).toBeCloseTo(i / 30, 8)
        expect(s1Times[i]).toBeCloseTo(i / 30, 8)
      }
      expect(progress).toHaveLength(105)
      expect(progress[0]).toBeCloseTo(1 / 105, 8)
      expect(progress[104]).toBe(1)

      // Frame 10 (solo s0): pixel 0 is pure red
      const f10 = writtenChunks[10]!
      expect([f10[0], f10[1], f10[2], f10[3]]).toEqual(expectedPixFmt === 'rgba' ? [255, 0, 0, 255] : [0, 0, 255, 255])

      // Frame 52 (k = 7 of 15 -> w = 7.5 / 15 = 0.5 exact):
      const f52 = writtenChunks[52]!
      // Pixel 0: 50% red + 50% green -> [128, 128, 0, 255] in rgba, [0, 128, 128, 255] in bgra
      expect([f52[0], f52[1], f52[2], f52[3]]).toEqual(expectedPixFmt === 'rgba' ? [128, 128, 0, 255] : [0, 128, 128, 255])
      // Pixel 1: opaque red + transparent -> premultiplied alpha keeps pure red [255, 0, 0, 128] / [0, 0, 255, 128]
      expect([f52[4], f52[5], f52[6], f52[7]]).toEqual(expectedPixFmt === 'rgba' ? [255, 0, 0, 128] : [0, 0, 255, 128])
      // Pixel 2: transparent + transparent -> zeroed [0, 0, 0, 0]
      expect([f52[8], f52[9], f52[10], f52[11]]).toEqual([0, 0, 0, 0])
      // Pixel 3: 50% green (a=128) + 50% blue (a=128) at w=0.5 -> aOut = 128/255 -> [0, 128, 128, 128] / [128, 128, 0, 128]
      expect([f52[12], f52[13], f52[14], f52[15]]).toEqual(expectedPixFmt === 'rgba' ? [0, 128, 128, 128] : [128, 128, 0, 128])

      // Frame 95 (solo s1): pixel 0 is pure green
      const f95 = writtenChunks[95]!
      expect([f95[0], f95[1], f95[2], f95[3]]).toEqual([0, 255, 0, 255])
    },
  )

  it('fails closed on invalid transition counts, sub-frame overlap, insufficient solo frames, or bad transition objects', async () => {
    const baseScenes = [
      { total: 2, canvas: dummyCanvas, renderAt: async () => {} },
      { total: 2, canvas: dummyCanvas, renderAt: async () => {} },
    ]
    const run = (scenes: typeof baseScenes, transitions: Transition[]) =>
      captureOverlay({
        scenes,
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'bgra',
        transitions,
        sink: { writeFrame: async () => {} },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () => makeFakeFrame({ format: 'BGRA', codedWidth: 4, codedHeight: 2 }),
      })

    await expect(run(baseScenes, [])).rejects.toThrow(/transitions/i)
    await expect(run([baseScenes[0]!], [{ kind: 'crossfade', duration: 0.5 }])).rejects.toThrow(/transitions/i)
    await expect(run(baseScenes, [{ kind: 'crossfade', duration: 0.5 }, { kind: 'crossfade', duration: 0.5 }])).rejects.toThrow(/transitions/i)
    await expect(run(baseScenes, [{ kind: 'crossfade', duration: 0.01 }])).rejects.toThrow(/frame/i)
    await expect(
      run(
        [
          { total: 0.5, canvas: dummyCanvas, renderAt: async () => {} },
          { total: 2, canvas: dummyCanvas, renderAt: async () => {} },
        ],
        [{ kind: 'crossfade', duration: 0.5 }],
      ),
    ).rejects.toThrow(/solo/i)
    await expect(
      run(
        [
          { total: 2, canvas: dummyCanvas, renderAt: async () => {} },
          { total: 1, canvas: dummyCanvas, renderAt: async () => {} },
          { total: 2, canvas: dummyCanvas, renderAt: async () => {} },
        ],
        [{ kind: 'crossfade', duration: 0.5 }, { kind: 'crossfade', duration: 0.5 }],
      ),
    ).rejects.toThrow(/solo/i)
    await expect(run(baseScenes, [{ kind: 'wipe', duration: 0.5 } as unknown as Transition])).rejects.toThrow(/crossfade/i)
  })

  it('closes captured VideoFrames when aborting or throwing mid-transition', async () => {
    const ctl = new AbortController()
    const frames: Array<ReturnType<typeof makeFakeFrame>> = []
    let writes = 0

    await expect(
      captureOverlay({
        scenes: [
          { total: 2 / 30, canvas: dummyCanvas, renderAt: async () => {} },
          { total: 2 / 30, canvas: dummyCanvas, renderAt: async () => {} },
        ],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'rgba',
        transitions: [{ kind: 'crossfade', duration: 1 / 30 }],
        sink: {
          writeFrame: async () => {
            if (++writes === 2) ctl.abort() // abort right after the overlap frame finishes writing
          },
        },
        signal: ctl.signal,
        onProgress: () => {},
        createFrame: () => {
          const f = makeFakeFrame({ format: 'RGBA', codedWidth: 4, codedHeight: 2 })
          frames.push(f)
          return f
        },
      }),
    ).rejects.toThrow()

    expect(frames).toHaveLength(3) // 1 solo + 2 overlap frames
    for (const f of frames) expect(f.close).toHaveBeenCalledTimes(1)
  })

  it('measures captureMs around renderAt + captureFrameFromCanvas + blendPremultiplied while excluding sink.writeFrame time', async () => {
    let virtualNow = 1000
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => virtualNow)
    try {
      const noTransResult = await captureOverlay({
        scenes: [
          {
            total: 3 / 30,
            canvas: dummyCanvas,
            renderAt: async () => {
              virtualNow += 3
            },
          },
        ],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'bgra',
        sink: {
          writeFrame: async () => {
            virtualNow += 100 // IPC backpressure time must NOT be included in captureMs
          },
        },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () =>
          makeFakeFrame({
            format: 'BGRA',
            codedWidth: 4,
            codedHeight: 2,
            copyTo: async () => {
              virtualNow += 2
              return [{ offset: 0, stride: 16 }]
            },
          }),
      })
      // 3 frames * (3ms renderAt + 2ms copyTo) = 15ms; 300ms of sink.writeFrame excluded.
      expect(noTransResult).toEqual({ frames: 3, captureMs: 15 })

      virtualNow = 2000
      const xfadeResult = await captureOverlay({
        scenes: [
          {
            total: 2 / 30,
            canvas: dummyCanvas,
            renderAt: async () => {
              virtualNow += 3
            },
          },
          {
            total: 2 / 30,
            canvas: dummyCanvas,
            renderAt: async () => {
              virtualNow += 3
            },
          },
        ],
        fps: 30,
        width: 4,
        height: 2,
        expectedPixFmt: 'rgba',
        transitions: [{ kind: 'crossfade', duration: 1 / 30 }],
        sink: {
          writeFrame: async () => {
            virtualNow += 120 // IPC delay excluded
          },
        },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () =>
          makeFakeFrame({
            format: 'RGBA',
            codedWidth: 4,
            codedHeight: 2,
            copyTo: async () => {
              virtualNow += 2
              return [{ offset: 0, stride: 16 }]
            },
          }),
      })
      // 1 solo s0 (5ms) + 1 crossfade frame rendering s0+s1 (10ms) + 1 solo s1 (5ms) = 20ms; 360ms sink time excluded.
      expect(xfadeResult).toEqual({ frames: 3, captureMs: 20 })
    } finally {
      nowSpy.mockRestore()
    }

    // Real wall-clock check: verify real performance.now() excludes async sink.writeFrame delay.
    const tStart = performance.now()
    const realRes = await captureOverlay({
      scenes: [
        {
          total: 2 / 30,
          canvas: dummyCanvas,
          renderAt: async () => {
            await new Promise((r) => setTimeout(r, 4))
          },
        },
      ],
      fps: 30,
      width: 4,
      height: 2,
      expectedPixFmt: 'bgra',
      sink: {
        writeFrame: async () => {
          await new Promise((r) => setTimeout(r, 45))
        },
      },
      signal: new AbortController().signal,
      onProgress: () => {},
      createFrame: () => makeFakeFrame({ format: 'BGRA', codedWidth: 4, codedHeight: 2 }),
    })
    const wallMs = performance.now() - tStart
    expect(realRes.frames).toBe(2)
    expect(realRes.captureMs).toBeGreaterThan(0)
    expect(wallMs).toBeGreaterThan(80)
    expect(realRes.captureMs).toBeLessThan(wallMs - 60)
  })

  it.each(['bgra', 'rgba'] as const)(
    'unpremultiplies premultiplied frames when premultipliedSource: true in single-scene (%s, unpadded and stride-padded)',
    async (expectedPixFmt) => {
      const rawFormat = expectedPixFmt === 'bgra' ? 'BGRA' : 'RGBA'
      // Pixel 0: premultiplied 50% green [0, 128, 0, 128] -> straight [0, 255, 0, 128]
      // Pixel 1: premultiplied 50% channel 0 [128, 0, 0, 128] -> straight [255, 0, 0, 128]
      // Pixel 2: opaque [10, 20, 30, 255] -> untouched
      // Pixel 3: transparent [7, 8, 9, 0] -> untouched
      const sourcePixels = [0, 128, 0, 128, 128, 0, 0, 128, 10, 20, 30, 255, 7, 8, 9, 0]
      const expectedStraight = [0, 255, 0, 128, 255, 0, 0, 128, 10, 20, 30, 255, 7, 8, 9, 0]

      for (const stride of [16, 32]) {
        const written: Uint8Array[] = []
        await captureOverlay({
          scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
          fps: 30,
          width: 4,
          height: 1,
          expectedPixFmt,
          premultipliedSource: true,
          sink: { writeFrame: async (c) => void written.push(c.slice()) },
          signal: new AbortController().signal,
          onProgress: () => {},
          createFrame: () =>
            makeFakeFrame({
              format: rawFormat,
              codedWidth: 4,
              codedHeight: 1,
              allocBytes: stride,
              copyTo: async (dest) => {
                dest.fill(0xaa)
                dest.set(sourcePixels, 0)
                return [{ offset: 0, stride }]
              },
            }),
        })
        expect(written).toHaveLength(1)
        expect(Array.from(written[0]!)).toEqual(expectedStraight)
      }

      // premultipliedSource: false preserves pixels untouched
      const untouched: Uint8Array[] = []
      await captureOverlay({
        scenes: [{ total: 1 / 30, canvas: dummyCanvas, renderAt: async () => {} }],
        fps: 30,
        width: 4,
        height: 1,
        expectedPixFmt,
        premultipliedSource: false,
        sink: { writeFrame: async (c) => void untouched.push(c.slice()) },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: () =>
          makeFakeFrame({
            format: rawFormat,
            codedWidth: 4,
            codedHeight: 1,
            copyTo: async (dest) => {
              dest.set(sourcePixels, 0)
              return [{ offset: 0, stride: 16 }]
            },
          }),
      })
      expect(Array.from(untouched[0]!)).toEqual(sourcePixels)
    },
  )

  it.each(['bgra', 'rgba'] as const)(
    'unpremultiplies both scenes before blendPremultiplied during crossfade when premultipliedSource: true (%s)',
    async (expectedPixFmt) => {
      const rawFormat = expectedPixFmt === 'bgra' ? 'BGRA' : 'RGBA'
      const c0 = { tag: 's0' } as unknown as CanvasImageSource
      const c1 = { tag: 's1' } as unknown as CanvasImageSource
      const written: Uint8Array[] = []

      await captureOverlay({
        scenes: [
          { total: 2, canvas: c0, renderAt: async () => {} },
          { total: 2, canvas: c1, renderAt: async () => {} },
        ],
        fps: 30,
        width: 1,
        height: 1,
        expectedPixFmt,
        premultipliedSource: true,
        transitions: [{ kind: 'crossfade', duration: 0.5 }],
        sink: { writeFrame: async (c) => void written.push(c.slice()) },
        signal: new AbortController().signal,
        onProgress: () => {},
        createFrame: (canvas) =>
          makeFakeFrame({
            format: rawFormat,
            codedWidth: 1,
            codedHeight: 1,
            copyTo: async (dest) => {
              if (canvas === c0) {
                // premultiplied 50% green -> straight [0, 255, 0, 128]
                dest.set([0, 128, 0, 128], 0)
              } else {
                // premultiplied 50% blue -> straight [0, 0, 255, 128] (RGBA) or [255, 0, 0, 128] (BGRA)
                dest.set(expectedPixFmt === 'rgba' ? [0, 0, 128, 128] : [128, 0, 0, 128], 0)
              }
              return [{ offset: 0, stride: 4 }]
            },
          }),
      })

      expect(written).toHaveLength(105)
      // Solo scene 0 frame
      expect(Array.from(written[10]!)).toEqual([0, 255, 0, 128])
      // Exact crossfade midpoint (k = 7 of 15 -> w = 0.5): straight blend of 50% green + 50% blue = [0, 128, 128, 128] / [128, 128, 0, 128]
      expect(Array.from(written[52]!)).toEqual(expectedPixFmt === 'rgba' ? [0, 128, 128, 128] : [128, 128, 0, 128])
      // Solo scene 1 frame
      expect(Array.from(written[95]!)).toEqual(expectedPixFmt === 'rgba' ? [0, 0, 255, 128] : [255, 0, 0, 128])
    },
  )
})

describe('unpremultiplyAlphaInPlace', () => {
  it('leaves a=0 and a=255 pixels untouched and unpremultiplies semi-transparent RGBA and BGRA pixels', () => {
    const buf = new Uint8Array([
      // Pixel 0 (a=0): untouched
      42, 99, 17, 0,
      // Pixel 1 (a=255): untouched
      12, 34, 56, 255,
      // Pixel 2 (premultiplied 50% green): [0, 128, 0, 128] -> [0, 255, 0, 128]
      0, 128, 0, 128,
      // Pixel 3 (RGBA red / BGRA blue 50%): [64, 32, 16, 128] -> [128, 64, 32, 128]
      64, 32, 16, 128,
      // Pixel 4 (saturated RGB > a): [200, 150, 129, 128] -> clamped to [255, 255, 255, 128]
      200, 150, 129, 128,
      // Pixel 5 (BGRA 50% red): [0, 0, 128, 128] -> [0, 0, 255, 128]
      0, 0, 128, 128,
    ])
    unpremultiplyAlphaInPlace(buf)
    expect(Array.from(buf)).toEqual([
      42, 99, 17, 0,
      12, 34, 56, 255,
      0, 255, 0, 128,
      128, 64, 32, 128,
      255, 255, 255, 128,
      0, 0, 255, 128,
    ])
  })
})

describe('detectVideoFramePremultipliedAlpha', () => {
  it('returns true for premultiplied [0, 128, 0, 128] and false for straight [0, 255, 0, 128] while closing frames', async () => {
    for (const format of ['BGRA', 'RGBA'] as const) {
      const premulFrame = makeFakeFrame({
        format,
        codedWidth: 2,
        codedHeight: 2,
        copyTo: async (dest) => {
          dest.set([0, 128, 0, 128], 0)
          return [{ offset: 0, stride: 8 }]
        },
      })
      await expect(detectVideoFramePremultipliedAlpha(() => premulFrame, () => dummyCanvas)).resolves.toBe(true)
      expect(premulFrame.close).toHaveBeenCalledTimes(1)

      const straightFrame = makeFakeFrame({
        format,
        codedWidth: 2,
        codedHeight: 2,
        copyTo: async (dest) => {
          dest.set([0, 255, 0, 128], 0)
          return [{ offset: 0, stride: 8 }]
        },
      })
      await expect(detectVideoFramePremultipliedAlpha(() => straightFrame, () => dummyCanvas)).resolves.toBe(false)
      expect(straightFrame.close).toHaveBeenCalledTimes(1)
    }
  })

  it('respects plane layout offset and always closes frame on error', async () => {
    const offsetFrame = makeFakeFrame({
      format: 'BGRA',
      codedWidth: 2,
      codedHeight: 2,
      allocBytes: 32,
      copyTo: async (dest) => {
        // Poison byte 0..15 with straight alpha so failing to honor offset: 16 would return false.
        dest.set([0, 255, 0, 128], 0)
        dest.set([0, 128, 0, 128], 16)
        return [{ offset: 16, stride: 8 }]
      },
    })
    await expect(detectVideoFramePremultipliedAlpha(() => offsetFrame, () => dummyCanvas)).resolves.toBe(true)
    expect(offsetFrame.close).toHaveBeenCalledTimes(1)

    const failFrame = makeFakeFrame({
      format: 'RGBA',
      codedWidth: 2,
      codedHeight: 2,
      copyTo: async () => {
        throw new Error('copyTo failed')
      },
    })
    await expect(detectVideoFramePremultipliedAlpha(() => failFrame, () => dummyCanvas)).rejects.toThrow('copyTo failed')
    expect(failFrame.close).toHaveBeenCalledTimes(1)
  })

  it('returns false when no probe canvas exists (Node default) and memoizes default probe calls', async () => {
    const createSpy = vi.fn(() => makeFakeFrame())
    await expect(detectVideoFramePremultipliedAlpha(createSpy, () => null)).resolves.toBe(false)
    expect(createSpy).not.toHaveBeenCalled()
    await expect(detectVideoFramePremultipliedAlpha()).resolves.toBe(false)

    // Verify default probe runs only once per module session when OffscreenCanvas + VideoFrame are present.
    await withStubbedProbeGlobals(
      () => [0, 128, 0, 128],
      async (freshMod, stats) => {
        await expect(freshMod.detectVideoFramePremultipliedAlpha()).resolves.toBe(true)
        await expect(freshMod.detectVideoFramePremultipliedAlpha()).resolves.toBe(true)
        expect(stats.constructs).toBe(1)
        expect(stats.closes).toBe(1)
      },
    )
  })

  it('clears memoized default probe on transient rejection so subsequent calls retry and cache success', async () => {
    let fail = true
    await withStubbedProbeGlobals(
      () => {
        if (fail) throw new Error('transient GPU reset')
        return [0, 128, 0, 128]
      },
      async (freshMod, stats) => {
        const p1 = freshMod.detectVideoFramePremultipliedAlpha()
        const p2 = freshMod.detectVideoFramePremultipliedAlpha()
        expect(p1).toBe(p2)
        await expect(p1).rejects.toThrow('transient GPU reset')
        expect(stats.constructs).toBe(1)
        expect(stats.closes).toBe(1)

        fail = false
        await expect(freshMod.detectVideoFramePremultipliedAlpha()).resolves.toBe(true)
        await expect(freshMod.detectVideoFramePremultipliedAlpha()).resolves.toBe(true)
        expect(stats.constructs).toBe(2)
        expect(stats.closes).toBe(2)
      },
    )
  })
})

async function withStubbedProbeGlobals(
  getPixel: () => [number, number, number, number],
  run: (mod: typeof import('./capture-overlay'), stats: { constructs: number; closes: number }) => Promise<void>,
): Promise<void> {
  vi.resetModules()
  const stats = { constructs: 0, closes: 0 }
  class FakeOffscreenCanvas {
    constructor(public width: number, public height: number) {}
    getContext() {
      return { fillStyle: '', clearRect: () => {}, fillRect: () => {} }
    }
  }
  class FakeVideoFrame {
    format = 'RGBA'
    codedWidth = 2
    codedHeight = 2
    constructor() {
      stats.constructs += 1
    }
    allocationSize() {
      return 16
    }
    async copyTo(dest: Uint8Array) {
      dest.set(getPixel(), 0)
      return [{ offset: 0, stride: 8 }]
    }
    close() {
      stats.closes += 1
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
  vi.stubGlobal('VideoFrame', FakeVideoFrame)
  try {
    const freshMod = await import('./capture-overlay')
    await run(freshMod, stats)
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
}

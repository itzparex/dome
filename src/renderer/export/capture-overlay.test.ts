import { describe, expect, it, vi } from 'vitest'
import { captureOverlay, probeCanvasPixelFormat, type VideoFrameLike } from './capture-overlay'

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
})

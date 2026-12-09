import { mapPixelFormat, type HybridPixFmt } from '../../main/hybrid/pixel-format'
import { drawEachFrame, type Scene } from './draw-each-frame'

export interface VideoFrameLike {
  format: string | null
  codedWidth: number
  codedHeight: number
  allocationSize(): number
  copyTo(destination: Uint8Array): Promise<Array<{ offset: number; stride: number }> | void>
  close(): void
}

export type VideoFrameFactory = (canvas: CanvasImageSource) => VideoFrameLike

const defaultCreateFrame: VideoFrameFactory = (canvas) =>
  new VideoFrame(canvas, { timestamp: 0 }) as unknown as VideoFrameLike

export type OverlayScene = Scene & { canvas: CanvasImageSource }

export type OverlaySink = {
  writeFrame(chunk: Uint8Array): Promise<void>
}

export type CaptureOverlayOptions = {
  scenes: OverlayScene[]
  fps: number
  width: number
  height: number
  expectedPixFmt: HybridPixFmt
  sink: OverlaySink
  signal: AbortSignal
  onProgress: (done: number) => void
  createFrame?: VideoFrameFactory
}

function assertPositiveDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid overlay dimensions ${width}x${height}: expected positive integers`)
  }
}

function validateFrame(
  frame: VideoFrameLike,
  width: number,
  height: number,
  frameBytes: number,
): { rawFormat: string; pixFmt: HybridPixFmt; allocBytes: number } {
  const pixFmt = mapPixelFormat(frame.format)
  if (frame.codedWidth !== width || frame.codedHeight !== height) {
    throw new Error(
      `VideoFrame dimensions ${frame.codedWidth}x${frame.codedHeight} do not match expected ${width}x${height}`,
    )
  }
  const allocBytes = frame.allocationSize()
  if (!Number.isFinite(allocBytes) || allocBytes < frameBytes) {
    throw new Error(
      `VideoFrame allocationSize ${allocBytes} is smaller than expected ${frameBytes} bytes (${width}x${height}x4)`,
    )
  }
  return { rawFormat: frame.format!, pixFmt, allocBytes }
}

function unpackFrame(
  rawBuf: Uint8Array,
  tightBuf: Uint8Array,
  layouts: Array<{ offset: number; stride: number }> | void,
  width: number,
  height: number,
  rowBytes: number,
  frameBytes: number,
): Uint8Array {
  const plane = layouts?.[0]
  if (!plane || (plane.stride === rowBytes && plane.offset === 0)) {
    return rawBuf.subarray(0, frameBytes)
  }
  const { offset, stride } = plane
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(stride) ||
    offset < 0 ||
    stride < rowBytes ||
    offset + (height - 1) * stride + rowBytes > rawBuf.byteLength
  ) {
    throw new Error(
      `Invalid VideoFrame plane layout {offset: ${offset}, stride: ${stride}} for ${width}x${height} (${rawBuf.byteLength} bytes available)`,
    )
  }
  for (let y = 0; y < height; y++) {
    const srcStart = offset + y * stride
    tightBuf.set(rawBuf.subarray(srcStart, srcStart + rowBytes), y * rowBytes)
  }
  return tightBuf
}

/**
 * Wraps `canvas` in a VideoFrame and validates its pixel format, coded dimensions, and byte allocation before
 * opening the main-process rawvideo pipe (ADR 0009). Always closes the VideoFrame.
 */
export function probeCanvasPixelFormat(
  canvas: CanvasImageSource,
  width: number,
  height: number,
  createFrame: VideoFrameFactory = defaultCreateFrame,
): { rawFormat: string; pixFmt: HybridPixFmt } {
  assertPositiveDimensions(width, height)
  const frame = createFrame(canvas)
  try {
    const { rawFormat, pixFmt } = validateFrame(frame, width, height, width * height * 4)
    return { rawFormat, pixFmt }
  } finally {
    frame.close()
  }
}

/**
 * Draws every overlay Scene frame in Project order and streams tight BGRA/RGBA bytes via WebCodecs VideoFrame +
 * copyTo into `sink.writeFrame`, unpadding any GPU row stride with single-buffer reuse across the stream.
 */
export async function captureOverlay({
  scenes,
  fps,
  width,
  height,
  expectedPixFmt,
  sink,
  signal,
  onProgress,
  createFrame = defaultCreateFrame,
}: CaptureOverlayOptions): Promise<void> {
  assertPositiveDimensions(width, height)
  if (expectedPixFmt !== 'bgra' && expectedPixFmt !== 'rgba') {
    throw new Error(`Unsupported expected pixel format ${JSON.stringify(expectedPixFmt)}`)
  }
  const rowBytes = width * 4
  const frameBytes = rowBytes * height
  let rawBuf = new Uint8Array(frameBytes)
  const tightBuf = new Uint8Array(frameBytes)

  await drawEachFrame({
    scenes,
    fps,
    signal,
    onProgress,
    add: async (scene) => {
      signal.throwIfAborted()
      const frame = createFrame(scene.canvas)
      let chunk: Uint8Array
      try {
        const { rawFormat, pixFmt, allocBytes } = validateFrame(frame, width, height, frameBytes)
        if (pixFmt !== expectedPixFmt) {
          throw new Error(
            `VideoFrame pixel format drifted mid-stream: expected ${expectedPixFmt}, got ${pixFmt} (${JSON.stringify(rawFormat)})`,
          )
        }
        if (allocBytes > rawBuf.byteLength) {
          rawBuf = new Uint8Array(allocBytes)
        }
        const layouts = await frame.copyTo(rawBuf)
        signal.throwIfAborted()
        chunk = unpackFrame(rawBuf, tightBuf, layouts, width, height, rowBytes, frameBytes)
      } finally {
        frame.close()
      }
      await sink.writeFrame(chunk)
    },
  })
}

import { mapPixelFormat, type HybridPixFmt } from '../../main/hybrid/pixel-format'
import { parseTransition, type Transition } from '../viewer/project'
import { frameAt, frameCount } from '../viewer/project-time'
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
  transitions?: Transition[]
  sink: OverlaySink
  signal: AbortSignal
  onProgress: (done: number) => void
  createFrame?: VideoFrameFactory
  premultipliedSource?: boolean
}

export type CaptureOverlayResult = {
  frames: number
  captureMs: number
}

type BufferState = {
  rawBuf: Uint8Array
  rowBytes: number
  frameBytes: number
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

let unpremultiplyLut: Uint8Array | null = null
let defaultPremultipliedProbe: Promise<boolean> | null = null

function getUnpremultiplyLut(): Uint8Array {
  if (unpremultiplyLut) return unpremultiplyLut
  const lut = new Uint8Array(256 * 256)
  for (let a = 1; a <= 254; a++) {
    const row = a << 8
    for (let v = 0; v < 256; v++) {
      lut[row | v] = Math.min(255, Math.round((v * 255) / a))
    }
  }
  unpremultiplyLut = lut
  return lut
}

/**
 * Normalizes premultiplied RGBA/BGRA pixels to straight alpha in place (alpha is byte offset +3 in both formats),
 * leaving fully transparent (`a = 0`) and fully opaque (`a = 255`) pixels untouched.
 */
export function unpremultiplyAlphaInPlace(buf: Uint8Array): void {
  const lut = getUnpremultiplyLut()
  for (let p = 0; p + 3 < buf.byteLength; p += 4) {
    const a = buf[p + 3]!
    if (a > 0 && a < 255) {
      const row = a << 8
      buf[p] = lut[row | buf[p]!]!
      buf[p + 1] = lut[row | buf[p + 1]!]!
      buf[p + 2] = lut[row | buf[p + 2]!]!
    }
  }
}

function drawProbeSample(canvas: OffscreenCanvas | HTMLCanvasElement): CanvasImageSource | null {
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null
  if (!ctx) return null
  ctx.clearRect(0, 0, 2, 2)
  ctx.fillStyle = 'rgba(0, 255, 0, 0.5)'
  ctx.fillRect(0, 0, 2, 2)
  return canvas
}

function createDefaultProbeCanvas(): CanvasImageSource | null {
  if (typeof OffscreenCanvas === 'function') {
    const drawn = drawProbeSample(new OffscreenCanvas(2, 2))
    if (drawn) return drawn
  }
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas')
    canvas.width = 2
    canvas.height = 2
    return drawProbeSample(canvas)
  }
  return null
}

async function probePremultipliedAlpha(
  createFrame: VideoFrameFactory,
  makeProbeCanvas?: () => CanvasImageSource | null,
): Promise<boolean> {
  if (createFrame === defaultCreateFrame && typeof VideoFrame !== 'function') {
    return false
  }
  const canvas = makeProbeCanvas ? makeProbeCanvas() : createDefaultProbeCanvas()
  if (!canvas) return false
  const frame = createFrame(canvas)
  try {
    const w = frame.codedWidth
    const h = frame.codedHeight
    assertPositiveDimensions(w, h)
    const { allocBytes } = validateFrame(frame, w, h, w * h * 4)
    const buf = new Uint8Array(allocBytes)
    const layouts = await frame.copyTo(buf)
    const off = layouts?.[0]?.offset ?? 0
    if (!Number.isInteger(off) || off < 0 || off + 3 >= buf.byteLength) {
      throw new Error(`Invalid VideoFrame probe plane offset ${off} for buffer of ${buf.byteLength} bytes`)
    }
    const g = buf[off + 1]!
    const a = buf[off + 3]!
    return a >= 96 && a <= 160 && g < 190
  } finally {
    frame.close()
  }
}

/**
 * Probes whether `new VideoFrame(canvas) + copyTo()` yields premultiplied RGB bytes (as seen on Windows software
 * rendering / `--disable-gpu`). Memoizes the default probe once per renderer session.
 */
export function detectVideoFramePremultipliedAlpha(
  createFrame: VideoFrameFactory = defaultCreateFrame,
  makeProbeCanvas?: () => CanvasImageSource | null,
): Promise<boolean> {
  if (createFrame === defaultCreateFrame && makeProbeCanvas === undefined) {
    if (!defaultPremultipliedProbe) {
      const pending = probePremultipliedAlpha(defaultCreateFrame).catch((err) => {
        if (defaultPremultipliedProbe === pending) defaultPremultipliedProbe = null
        throw err
      })
      defaultPremultipliedProbe = pending
    }
    return defaultPremultipliedProbe
  }
  return probePremultipliedAlpha(createFrame, makeProbeCanvas)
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

async function captureFrameFromCanvas(
  canvas: CanvasImageSource,
  width: number,
  height: number,
  expectedPixFmt: HybridPixFmt,
  createFrame: VideoFrameFactory,
  signal: AbortSignal,
  state: BufferState,
  tightBuf: Uint8Array,
  copyIntoTight: boolean,
  unpremultiply: boolean,
): Promise<Uint8Array> {
  signal.throwIfAborted()
  const frame = createFrame(canvas)
  try {
    const { rawFormat, pixFmt, allocBytes } = validateFrame(frame, width, height, state.frameBytes)
    if (pixFmt !== expectedPixFmt) {
      throw new Error(
        `VideoFrame pixel format drifted mid-stream: expected ${expectedPixFmt}, got ${pixFmt} (${JSON.stringify(rawFormat)})`,
      )
    }
    if (allocBytes > state.rawBuf.byteLength) {
      state.rawBuf = new Uint8Array(allocBytes)
    }
    const layouts = await frame.copyTo(state.rawBuf)
    signal.throwIfAborted()
    const chunk = unpackFrame(state.rawBuf, tightBuf, layouts, width, height, state.rowBytes, state.frameBytes)
    if (unpremultiply) {
      unpremultiplyAlphaInPlace(chunk)
    }
    if (copyIntoTight && chunk !== tightBuf) {
      tightBuf.set(chunk)
      return tightBuf
    }
    return chunk
  } finally {
    frame.close()
  }
}

function validateTransitions(
  scenes: OverlayScene[],
  transitions: Transition[] | undefined,
  fps: number,
): { counts: number[]; overlaps: number[]; totalOutputFrames: number } | null {
  if (transitions === undefined) return null
  if (!Array.isArray(transitions) || transitions.length !== scenes.length - 1) {
    throw new Error(
      `Expected ${scenes.length - 1} transitions for ${scenes.length} Scenes, got ${Array.isArray(transitions) ? transitions.length : JSON.stringify(transitions)}`,
    )
  }
  if (transitions.length === 0) return null

  const parsed = transitions.map((t, i) => parseTransition(t, `transitions[${i}]`))
  const counts = scenes.map((s) => frameCount(s.total, fps))
  const overlaps = parsed.map((t, i) => {
    const frames = frameCount(t.duration, fps)
    if (!(frameAt(t.duration, fps) >= 1) || !(frames >= 1)) {
      throw new Error(`transitions[${i}] duration ${t.duration}s is shorter than 1 frame at ${fps} fps`)
    }
    return frames
  })

  for (let i = 0; i < scenes.length; i++) {
    const inOverlap = i > 0 ? overlaps[i - 1]! : 0
    const outOverlap = i < overlaps.length ? overlaps[i]! : 0
    const solo = counts[i]! - inOverlap - outOverlap
    if (!(solo >= 1)) {
      throw new Error(
        `Scene ${i} (${counts[i]} frames) has insufficient solo frames (${solo}) after transition overlaps (${inOverlap} in, ${outOverlap} out)`,
      )
    }
  }

  const totalSceneFrames = counts.reduce((a, b) => a + b, 0)
  const totalOverlapFrames = overlaps.reduce((a, b) => a + b, 0)
  return { counts, overlaps, totalOutputFrames: totalSceneFrames - totalOverlapFrames }
}

/**
 * Premultiplied-alpha linear interpolation between two tight RGBA/BGRA frames (byte `i + 3` is alpha in both),
 * preventing dark fringes when blending opaque and transparent overlay pixels.
 */
function blendPremultiplied(tightA: Uint8Array, tightB: Uint8Array, out: Uint8Array, w: number): void {
  const invW = 1 - w
  for (let i = 0; i < out.byteLength; i += 4) {
    const aA = tightA[i + 3]! / 255
    const aB = tightB[i + 3]! / 255
    const aOut = invW * aA + w * aB
    out[i + 3] = Math.min(255, Math.round(aOut * 255))
    if (aOut <= 1e-6) {
      out[i] = out[i + 1] = out[i + 2] = 0
    } else {
      const wA = invW * aA
      const wB = w * aB
      out[i] = Math.min(255, Math.round((wA * tightA[i]! + wB * tightB[i]!) / aOut))
      out[i + 1] = Math.min(255, Math.round((wA * tightA[i + 1]! + wB * tightB[i + 1]!) / aOut))
      out[i + 2] = Math.min(255, Math.round((wA * tightA[i + 2]! + wB * tightB[i + 2]!) / aOut))
    }
  }
}

/**
 * Draws every overlay Scene frame in Project order (including symmetric crossfades when `transitions` are given)
 * and streams tight BGRA/RGBA bytes via WebCodecs VideoFrame + copyTo into `sink.writeFrame`, unpadding any GPU
 * row stride with pre-allocated buffer reuse across the stream.
 */
export async function captureOverlay({
  scenes,
  fps,
  width,
  height,
  expectedPixFmt,
  transitions,
  sink,
  signal,
  onProgress,
  createFrame = defaultCreateFrame,
  premultipliedSource,
}: CaptureOverlayOptions): Promise<CaptureOverlayResult> {
  assertPositiveDimensions(width, height)
  if (expectedPixFmt !== 'bgra' && expectedPixFmt !== 'rgba') {
    throw new Error(`Unsupported expected pixel format ${JSON.stringify(expectedPixFmt)}`)
  }
  const plan = validateTransitions(scenes, transitions, fps)
  const shouldUnpremultiply =
    premultipliedSource ?? (createFrame === defaultCreateFrame ? await detectVideoFramePremultipliedAlpha() : false)
  const rowBytes = width * 4
  const frameBytes = rowBytes * height
  const state: BufferState = { rawBuf: new Uint8Array(frameBytes), rowBytes, frameBytes }
  const tightA = new Uint8Array(frameBytes)

  const capture = (canvas: CanvasImageSource, tightBuf: Uint8Array, copyIntoTight: boolean) =>
    captureFrameFromCanvas(
      canvas,
      width,
      height,
      expectedPixFmt,
      createFrame,
      signal,
      state,
      tightBuf,
      copyIntoTight,
      shouldUnpremultiply,
    )

  let captureMs = 0

  if (!plan) {
    let frames = 0
    let frameStart = 0
    const timedScenes = scenes.map((s) => ({
      ...s,
      renderAt: (t: number) => {
        frameStart = performance.now()
        return s.renderAt(t)
      },
    }))
    await drawEachFrame({
      scenes: timedScenes,
      fps,
      signal,
      onProgress,
      add: async (scene) => {
        const chunk = await capture(scene.canvas, tightA, false)
        captureMs += performance.now() - frameStart
        frames += 1
        await sink.writeFrame(chunk)
      },
    })
    return { frames, captureMs }
  }

  const tightB = new Uint8Array(frameBytes)
  const outBuf = new Uint8Array(frameBytes)
  let emitted = 0

  const renderAndCapture = async (scene: OverlayScene, t: number, tightBuf: Uint8Array, copyIntoTight: boolean) => {
    signal.throwIfAborted()
    await scene.renderAt(t)
    return capture(scene.canvas, tightBuf, copyIntoTight)
  }

  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i]!
    const soloStart = i > 0 ? plan.overlaps[i - 1]! : 0
    const outOverlap = i < plan.overlaps.length ? plan.overlaps[i]! : 0
    const soloEnd = plan.counts[i]! - outOverlap

    for (let f = soloStart; f < soloEnd; f++) {
      const t0 = performance.now()
      const chunk = await renderAndCapture(scene, f / fps, tightA, false)
      captureMs += performance.now() - t0
      await sink.writeFrame(chunk)
      onProgress(++emitted / plan.totalOutputFrames)
    }

    if (outOverlap > 0) {
      const nextScene = scenes[i + 1]!
      for (let k = 0; k < outOverlap; k++) {
        const t0 = performance.now()
        const bufA = await renderAndCapture(scene, (soloEnd + k) / fps, tightA, true)
        const bufB = await renderAndCapture(nextScene, k / fps, tightB, false)
        blendPremultiplied(bufA, bufB, outBuf, (k + 0.5) / outOverlap)
        captureMs += performance.now() - t0
        await sink.writeFrame(outBuf)
        onProgress(++emitted / plan.totalOutputFrames)
      }
    }
  }
  return { frames: emitted, captureMs }
}

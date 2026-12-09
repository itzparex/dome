/** FFmpeg rawvideo pixel formats that preserve an 8-bit alpha channel in the overlay pipe. */
export type HybridPixFmt = 'bgra' | 'rgba'

/**
 * Map a WebCodecs VideoFrame pixel format to ffmpeg's rawvideo `-pix_fmt`.
 * Fails closed on opaque, planar, lowercase, or missing formats so R/B swaps and silent alpha loss cannot occur.
 */
export function mapPixelFormat(format: string | null | undefined): HybridPixFmt {
  if (format === 'BGRA') return 'bgra'
  if (format === 'RGBA') return 'rgba'
  throw new Error(`Unsupported VideoFrame format ${JSON.stringify(format)} (expected BGRA or RGBA with alpha)`)
}

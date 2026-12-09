import { audioFiltergraph, type AudioInput } from '../mix'
import type { HybridPixFmt } from './pixel-format'

export type HybridOverlayInput = { width: number; height: number; fps: number; pixFmt: HybridPixFmt }

export type HybridArgsOptions = {
  footage: string
  overlay: HybridOverlayInput
  targetSize: { w: number; h: number }
  crf: number
  audio: AudioInput[]
  out: string
}

const isPositiveEvenInt = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n > 0 && n % 2 === 0

const isFiniteNumber = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

function assertPositiveEvenInt(value: unknown, label: string): number {
  if (!isPositiveEvenInt(value)) {
    throw new Error(`Invalid ${label} ${JSON.stringify(value)}: expected a positive even integer`)
  }
  return value
}

/**
 * Build ffmpeg args that composite a raw RGBA/BGRA overlay stream (`pipe:0`) over `footage` in one
 * filtergraph, mix optional `audio` starting at input index 2, and encode BT.709 H.264/AAC MP4.
 */
export function buildHybridArgs(opts: HybridArgsOptions): string[] {
  const { pixFmt, fps } = opts.overlay
  if (pixFmt !== 'bgra' && pixFmt !== 'rgba') {
    throw new Error(`Invalid overlay pixFmt ${JSON.stringify(pixFmt)}: expected 'bgra' or 'rgba'`)
  }
  const ow = assertPositiveEvenInt(opts.overlay.width, 'overlay.width')
  const oh = assertPositiveEvenInt(opts.overlay.height, 'overlay.height')
  const tw = assertPositiveEvenInt(opts.targetSize.w, 'targetSize.w')
  const th = assertPositiveEvenInt(opts.targetSize.h, 'targetSize.h')
  if (!isFiniteNumber(fps) || fps <= 0) {
    throw new Error(`Invalid overlay.fps ${JSON.stringify(fps)}: expected a finite number > 0`)
  }
  if (!isFiniteNumber(opts.crf) || opts.crf < 0 || opts.crf > 51) {
    throw new Error(`Invalid crf ${JSON.stringify(opts.crf)}: expected a finite number in [0, 51]`)
  }
  for (const a of opts.audio) {
    if (!isFiniteNumber(a.start) || a.start < 0) {
      throw new Error(`Audio file ${a.file} has invalid start ${JSON.stringify(a.start)}: expected finite number >= 0`)
    }
    if (!isFiniteNumber(a.volume) || a.volume < 0 || a.volume > 1) {
      throw new Error(`Audio file ${a.file} has invalid volume ${JSON.stringify(a.volume)}: expected finite number in [0, 1]`)
    }
  }

  const head = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', opts.footage,
    '-f', 'rawvideo', '-pix_fmt', pixFmt, '-s', `${ow}x${oh}`, '-r', String(fps), '-i', 'pipe:0',
    ...opts.audio.flatMap((a) => ['-i', a.path]),
  ]

  const videoGraph = `[0:v]scale=${tw}:${th},setsar=1[base];[1:v]scale=${tw}:${th},setsar=1[ov];[base][ov]overlay=0:0:format=auto,format=yuv420p[v]`
  const filterComplex = opts.audio.length ? `${videoGraph};${audioFiltergraph(opts.audio, 2)}` : videoGraph

  const maps = opts.audio.length ? ['-map', '[v]', '-map', '[mix]'] : ['-map', '[v]']
  const videoEncode = [
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(opts.crf),
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
  ]
  const audioEncode = opts.audio.length ? ['-c:a', 'aac', '-b:a', '192k', '-shortest'] : []
  const tail = ['-movflags', '+faststart', '-f', 'mp4', opts.out]

  return [...head, '-filter_complex', filterComplex, ...maps, ...videoEncode, ...audioEncode, ...tail]
}

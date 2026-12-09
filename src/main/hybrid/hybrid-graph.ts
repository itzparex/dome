import { parseTransition, type Transition } from '../../renderer/viewer/project'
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

function hybridVideoEncodeArgs(crf: number): string[] {
  return [
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
    '-bsf:v', 'h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
  ]
}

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

  const videoGraph = `[0:v]scale=${tw}:${th},setsar=1[base];[1:v]scale=${tw}:${th},setsar=1[ov];[base][ov]overlay=0:0:format=auto:shortest=1,format=yuv420p[v]`
  const filterComplex = opts.audio.length ? `${videoGraph};${audioFiltergraph(opts.audio, 2)}` : videoGraph

  const maps = opts.audio.length ? ['-map', '[v]', '-map', '[mix]'] : ['-map', '[v]']
  const videoEncode = hybridVideoEncodeArgs(opts.crf)
  const audioEncode = opts.audio.length ? ['-c:a', 'aac', '-b:a', '192k', '-shortest'] : []
  const tail = ['-movflags', '+faststart', '-f', 'mp4', opts.out]

  return [...head, '-filter_complex', filterComplex, ...maps, ...videoEncode, ...audioEncode, ...tail]
}

export type HybridSequenceClip = { file: string; duration: number }

export type HybridSequenceOptions = {
  clips: HybridSequenceClip[]
  transitions?: Transition[]
  targetSize: { w: number; h: number }
  fps: number
  crf: number
  audio?: AudioInput[]
  out: string
}

/**
 * Build ffmpeg args that normalize encoded Scene clips (`settb=AVTB`), chain symmetric `xfade`
 * cross-fades across clip boundaries, mix optional `audio`, and encode BT.709 H.264/AAC MP4.
 */
export function buildHybridSequenceArgs(opts: HybridSequenceOptions): string[] {
  if (!Array.isArray(opts.clips) || opts.clips.length < 1) {
    throw new Error('Sequence requires at least one clip')
  }
  for (let i = 0; i < opts.clips.length; i++) {
    const clip = opts.clips[i]
    if (typeof clip?.file !== 'string' || !clip.file) {
      throw new Error(`Invalid clip ${i} file ${JSON.stringify(clip?.file)}`)
    }
    if (!isFiniteNumber(clip.duration) || clip.duration <= 0) {
      throw new Error(`Invalid clip ${i} (${clip.file}) duration ${JSON.stringify(clip.duration)}: expected finite number > 0`)
    }
  }

  if (opts.clips.length === 1) {
    if (opts.transitions !== undefined && (!Array.isArray(opts.transitions) || opts.transitions.length !== 0)) {
      throw new Error(`Single-clip sequence must omit transitions or pass [], got ${JSON.stringify(opts.transitions)}`)
    }
  } else if (!Array.isArray(opts.transitions) || opts.transitions.length !== opts.clips.length - 1) {
    throw new Error(
      `Sequence with ${opts.clips.length} clips requires ${opts.clips.length - 1} transitions, got ${Array.isArray(opts.transitions) ? opts.transitions.length : JSON.stringify(opts.transitions)}`,
    )
  }
  const transitions = (opts.transitions ?? []).map((t, i) => parseTransition(t, `transitions[${i}]`))

  for (let i = 0; i < opts.clips.length; i++) {
    const overlapIn = i > 0 ? transitions[i - 1].duration : 0
    const overlapOut = i < transitions.length ? transitions[i].duration : 0
    const clip = opts.clips[i]
    if (overlapIn >= clip.duration || overlapOut >= clip.duration || clip.duration - overlapIn - overlapOut <= 0) {
      throw new Error(
        `Clip ${i} (${clip.file}) duration ${clip.duration}s cannot accommodate transition overlaps (${overlapIn}s in, ${overlapOut}s out)`,
      )
    }
  }

  const tw = assertPositiveEvenInt(opts.targetSize.w, 'targetSize.w')
  const th = assertPositiveEvenInt(opts.targetSize.h, 'targetSize.h')
  if (!isFiniteNumber(opts.fps) || opts.fps <= 0) {
    throw new Error(`Invalid fps ${JSON.stringify(opts.fps)}: expected a finite number > 0`)
  }
  if (!isFiniteNumber(opts.crf) || opts.crf < 0 || opts.crf > 51) {
    throw new Error(`Invalid crf ${JSON.stringify(opts.crf)}: expected a finite number in [0, 51]`)
  }
  const audio = opts.audio ?? []
  for (const a of audio) {
    if (!isFiniteNumber(a.start) || a.start < 0) {
      throw new Error(`Audio file ${a.file} has invalid start ${JSON.stringify(a.start)}: expected finite number >= 0`)
    }
    if (!isFiniteNumber(a.volume) || a.volume < 0 || a.volume > 1) {
      throw new Error(`Audio file ${a.file} has invalid volume ${JSON.stringify(a.volume)}: expected finite number in [0, 1]`)
    }
  }

  const normalized = opts.clips.map(
    (_, i) => `[${i}:v]fps=${opts.fps},scale=${tw}:${th},setsar=1,format=yuv420p,settb=AVTB[c${i}]`,
  )
  const stages: string[] = []
  if (opts.clips.length === 1) {
    stages.push('[c0]null[v]')
  } else {
    let cumDuration = opts.clips[0].duration
    for (let i = 0; i < transitions.length; i++) {
      const d = transitions[i].duration
      const prev = i === 0 ? '[c0]' : `[x${i - 1}]`
      const next = `[c${i + 1}]`
      const outLabel = i === transitions.length - 1 ? '[v]' : `[x${i}]`
      const offset = Number((cumDuration - d).toFixed(6))
      stages.push(`${prev}${next}xfade=transition=fade:duration=${d}:offset=${offset}${outLabel}`)
      cumDuration = cumDuration + opts.clips[i + 1].duration - d
    }
  }

  const videoGraph = [...normalized, ...stages].join(';')
  const filterComplex = audio.length ? `${videoGraph};${audioFiltergraph(audio, opts.clips.length)}` : videoGraph

  const head = [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...opts.clips.flatMap((c) => ['-i', c.file]),
    ...audio.flatMap((a) => ['-i', a.path]),
  ]
  const maps = audio.length ? ['-map', '[v]', '-map', '[mix]'] : ['-map', '[v]']
  const videoEncode = hybridVideoEncodeArgs(opts.crf)
  const audioEncode = audio.length ? ['-c:a', 'aac', '-b:a', '192k', '-shortest'] : []
  const tail = ['-movflags', '+faststart', '-f', 'mp4', opts.out]

  return [...head, '-filter_complex', filterComplex, ...maps, ...videoEncode, ...audioEncode, ...tail]
}

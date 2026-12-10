import { ALL_FORMATS, Input, UrlSource, VideoSampleSink, type SourceRef, type VideoSample } from 'mediabunny'

/** What domeVideo(src) gives a Scene (ADR 0007). */
export type Video = {
  ready: Promise<void>
  duration: number
  width: number
  height: number
  /** A canvas holding the Video file's picture at t seconds, upright. DOME redraws it on the next frameAt. */
  frameAt(t: number): Promise<HTMLCanvasElement>
  close(): void
}

const NUDGE = 1e-4 // t = f / fps can land a hair before the picture stamped at that time
const JUMP = 3 // seconds: further ahead than this, start again from a keyframe rather than decode every picture between
const MAX_SOURCE_CACHE_BYTES = 8 * 1024 * 1024 // 8 MiB per pooled URL so long recordings stay bounded in memory

type PooledSource = {
  source: UrlSource
  refs: number
}

const sourcePool = new Map<string, PooledSource>()

/** Active pooled UrlSource URL count and total reference count (used by tests & diagnostics). */
export function getVideoSourcePoolStats(): { urls: number; totalRefs: number } {
  let totalRefs = 0
  for (const entry of sourcePool.values()) totalRefs += entry.refs
  return { urls: sourcePool.size, totalRefs }
}

function acquirePooledSource(href: string): { ref: SourceRef<UrlSource>; release: () => void } {
  let entry = sourcePool.get(href)
  if (!entry) {
    entry = {
      source: new UrlSource(href, {
        maxCacheSize: MAX_SOURCE_CACHE_BYTES,
        requestInit: { cache: 'no-store' },
        getRetryDelay: () => null,
      }),
      refs: 0,
    }
    sourcePool.set(href, entry)
  }
  const ref = entry.source.ref()
  entry.refs += 1
  let released = false
  return {
    ref,
    release: () => {
      if (released) return
      released = true
      entry!.refs -= 1
      if (entry!.refs <= 0 && sourcePool.get(href) === entry) {
        sourcePool.delete(href)
      }
    },
  }
}

/** Opens a Project's Video file by URL; streams byte ranges through a ref-counted bounded UrlSource pool. */
export function openVideo(url: string): Video {
  let input: Input | undefined
  let sink: VideoSampleSink
  let unusedRef: SourceRef<UrlSource> | undefined
  let releasePool: (() => void) | undefined
  let cleaned = false
  const pic = document.createElement('canvas') // the one picture this Video file hands out, so no frame is left to close
  let run: AsyncGenerator<VideoSample, void> | undefined
  let from = 0 // the run's first picture, then cur's time once it walked: any t from here on is reached by walking forward
  let cur: VideoSample | undefined // the last picture starting at or before the last t
  let next: VideoSample | undefined // the picture after it, already decoded
  let queue: Promise<unknown> = Promise.resolve()
  type Job = { t: number; frame?: Promise<HTMLCanvasElement> }
  let waiting: Job | undefined
  let closed = false

  const stop = () => {
    run?.return().catch(() => {})
    cur?.close()
    next?.close()
    run = cur = next = undefined
  }
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    stop()
    if (input) {
      input.dispose()
      input = undefined
    } else if (unusedRef) {
      unusedRef.free()
      unusedRef = undefined
    }
    releasePool?.()
    releasePool = undefined
    pic.width = pic.height = 0
  }
  const pull = async () => (await run!.next()).value || undefined

  async function draw(t: number) {
    await video.ready
    if (closed) throw new Error('domeVideo: the video was closed')
    const at = Math.max(0, t) + NUDGE
    try {
      if (!cur || at < from || (next && at > next.timestamp + JUMP)) {
        stop()
        run = sink.samples(at)
        cur = await pull()
        next = await pull()
        from = Math.min(at, cur?.timestamp ?? at)
      }
      while (next && next.timestamp <= at) {
        cur!.close()
        from = next.timestamp
        ;[cur, next] = [next, await pull()]
      }
    } catch (e) {
      stop() // a failed decode leaves no closed picture behind for the next call
      throw e
    }
    if (!cur) throw new Error(`domeVideo: ${url} has no picture at ${t}s`)
    cur.drawWithFit(pic.getContext('2d')!, { fit: 'fill' }) // applies the file's rotation, as width and height do
    return pic
  }

  const video: Video = {
    duration: 0,
    width: 0,
    height: 0,
    ready: load(),
    frameAt: (t) => {
      // Playback asks every display refresh without waiting: calls not yet started merge into the newest t, so slow
      // decoding never piles up. Export awaits each Frame, so its calls never merge.
      if (waiting) return (waiting.t = t), waiting.frame!
      const job: Job = (waiting = { t })
      // One at a time: two calls must not walk the shared decoder at once.
      job.frame = queue.then(() => ((waiting = undefined), draw(job.t)))
      queue = job.frame.catch(() => {})
      return job.frame
    },
    close: () => {
      closed = true
      // After ready too: a page that goes while load() runs still frees what load() opens.
      void queue
        .then(() => video.ready)
        .catch(() => {})
        .then(cleanup)
    },
  }
  return video

  async function load() {
    const parsed = new URL(url)
    const expectedOrigin =
      globalThis.location?.protocol === 'http:' || globalThis.location?.protocol === 'https:'
        ? globalThis.location.origin
        : 'dome://app'
    // The fetch goes through serve(), whose fileUnder keeps it in the Project folder; this keeps it a Project file.
    if (parsed.origin !== expectedOrigin || !parsed.pathname.startsWith('/project/'))
      throw new Error(`domeVideo: ${url} is not a file in the Project folder`)
    const { pathname } = parsed
    const acquired = acquirePooledSource(parsed.href)
    releasePool = acquired.release
    unusedRef = acquired.ref
    try {
      if (closed) {
        cleanup()
        return
      }
      input = new Input({ source: unusedRef, formats: ALL_FORMATS })
      unusedRef = undefined
      const track = await input.getPrimaryVideoTrack()
      if (!track) throw new Error(`domeVideo: ${pathname} has no video track`)
      if (!(await track.canDecode())) throw new Error(`domeVideo: cannot decode ${pathname} (${track.codec})`)
      sink = new VideoSampleSink(track)
      const [width, height] = [await track.getDisplayWidth(), await track.getDisplayHeight()]
      Object.assign(pic, { width, height })
      Object.assign(video, { duration: await track.computeDuration(), width, height })
    } catch (err) {
      cleanup()
      throw err
    }
  }
}

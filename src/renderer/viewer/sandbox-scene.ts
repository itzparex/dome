import { isBlockedSceneProjectPath, isTier2ModuleFile } from '../../shared/scene-sandbox-rules'
import { openVideo, type Video } from '../video/dome-video'
import { scaleSize, type Size } from './project'

const TIMEOUT_MS = 15_000

type FrameWithMirror = HTMLIFrameElement & { __domeCanvas?: HTMLCanvasElement }

export type SandboxedSceneHandle = {
  total: number
  canvas: HTMLCanvasElement
  renderAt: (t: number) => Promise<void>
  close: () => void
}

export type MountSandboxedSceneOptions = {
  frame: HTMLIFrameElement
  file: string
  sceneOrigin: string
  size: Size
  fps: number
  t: number
  scale: number
  openHostVideo?: typeof openVideo
  hostProjectOrigin?: string
  cacheBust?: number
  signal?: AbortSignal
}

const projectUrl = (file: string) => '/project/' + file.split('/').map(encodeURIComponent).join('/')

/**
 * Mounts a Tier 2 Scene (`.js`/`.mjs` module or `.html`/`.htm` page) inside a cross-origin sandboxed iframe,
 * mirrors every rendered frame into a host-owned `<canvas>` (`frame.__domeCanvas`), and bridges `domeVideo` /
 * `openVideo` requests over a private `MessageChannel`.
 */
export async function mountSandboxedScene(opts: MountSandboxedSceneOptions): Promise<SandboxedSceneHandle> {
  const targetSize = scaleSize(opts.size, opts.scale)
  const mirrorCanvas = document.createElement('canvas')
  mirrorCanvas.width = targetSize.w
  mirrorCanvas.height = targetSize.h
  const mirrorCtx = mirrorCanvas.getContext('2d')
  if (!mirrorCtx) throw new Error('Host mirror canvas has no 2D context')

  const frame = opts.frame as FrameWithMirror
  frame.__domeCanvas = mirrorCanvas
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')

  const bust = opts.cacheBust ?? Date.now()
  const srcPath = projectUrl(opts.file)
  const frameSrc = isTier2ModuleFile(opts.file)
    ? `${opts.sceneOrigin}/__dome_tier2__/runner.html?module=${encodeURIComponent(srcPath)}&w=${opts.size.w}&h=${opts.size.h}&fps=${opts.fps}&scale=${opts.scale}&v=${bust}&t=${opts.t}`
    : `${opts.sceneOrigin}${srcPath}${opts.scale !== 1 ? `?scale=${opts.scale}&v=${bust}` : `?v=${bust}`}`

  const openHostVideo = opts.openHostVideo ?? openVideo
  const hostOrigin = opts.hostProjectOrigin ?? window.location.origin
  const videos = new Map<number, Video>()
  const pending = new Map<
    number,
    {
      resolve: (msg: { total?: number; bitmap?: ImageBitmap }) => void
      reject: (err: Error) => void
      timer?: ReturnType<typeof setTimeout>
    }
  >()

  let closed = false
  let channel: MessageChannel | undefined
  let nextReqId = 1
  let lastAppliedDrawReqId = 0
  let cancelLoad: (() => void) | undefined

  const close = () => {
    if (closed) return
    closed = true
    cancelLoad?.()
    for (const entry of pending.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
      entry.reject(new Error('Scene closed'))
    }
    pending.clear()
    for (const video of videos.values()) {
      try {
        video.close()
      } catch {}
    }
    videos.clear()
    if (channel) {
      channel.port1.onmessage = null
      channel.port1.close()
      try {
        channel.port2.close()
      } catch {}
      channel = undefined
    }
    if (frame.__domeCanvas === mirrorCanvas) delete frame.__domeCanvas
  }

  const onSignalAbort = () => close()
  opts.signal?.addEventListener('abort', onSignalAbort, { once: true })

  const sendRequest = (
    port: MessagePort,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ total?: number; bitmap?: ImageBitmap }> => {
    const reqId = nextReqId++
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('Scene closed'))
      const timer = setTimeout(() => {
        pending.delete(reqId)
        reject(new Error(`Scene never became ready or never finished drawing (waited ${TIMEOUT_MS / 1000}s)`))
      }, timeoutMs)
      pending.set(reqId, { resolve, reject, timer })
      port.postMessage({ ...payload, reqId })
    })
  }

  const wirePort = (port: MessagePort) => {
    port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'dome:open-ok' || msg.type === 'dome:draw-ok') {
        const entry = pending.get(msg.reqId)
        if (!entry) {
          msg.bitmap?.close?.()
          return
        }
        pending.delete(msg.reqId)
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        if (closed) {
          msg.bitmap?.close?.()
          entry.reject(new Error('Scene closed'))
          return
        }
        entry.resolve({ total: msg.total, bitmap: msg.bitmap })
        return
      }

      if (msg.type === 'dome:open-err' || msg.type === 'dome:draw-err') {
        const entry = pending.get(msg.reqId)
        if (!entry) return
        pending.delete(msg.reqId)
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.reject(new Error(typeof msg.message === 'string' ? msg.message : 'Scene error'))
        return
      }

      if (msg.type === 'dome:video-open') {
        void (async () => {
          const { reqId, videoId, pathname } = msg as { reqId: number; videoId: unknown; pathname: unknown }
          let video: Video | undefined
          try {
            if (closed) throw new Error('Scene closed')
            if (typeof videoId !== 'number' || !Number.isInteger(videoId) || videoId < 1) {
              throw new Error('domeVideo: invalid video handle id')
            }
            if (typeof pathname !== 'string' || !pathname.startsWith('/project/')) {
              throw new Error(`domeVideo: ${String(pathname)} is not a file in the Project folder`)
            }
            if (isBlockedSceneProjectPath(pathname.slice('/project'.length))) {
              throw new Error(`domeVideo: ${pathname} is not a file in the Project folder`)
            }
            const resolvedUrl = new URL(pathname, hostOrigin).href
            const prev = videos.get(videoId)
            if (prev) {
              videos.delete(videoId)
              try {
                prev.close()
              } catch {}
            }
            video = openHostVideo(resolvedUrl)
            videos.set(videoId, video)
            await video.ready
            if (closed || videos.get(videoId) !== video) {
              try {
                video.close()
              } catch {}
              return
            }
            port.postMessage({
              type: 'dome:video-open-ok',
              reqId,
              duration: video.duration,
              width: video.width,
              height: video.height,
            })
          } catch (e) {
            if (video && typeof videoId === 'number' && videos.get(videoId) === video) {
              videos.delete(videoId)
              try {
                video.close()
              } catch {}
            }
            if (!closed) {
              port.postMessage({
                type: 'dome:video-err',
                reqId,
                message: e instanceof Error ? e.message : String(e),
              })
            }
          }
        })()
        return
      }

      if (msg.type === 'dome:video-frame') {
        void (async () => {
          const { reqId, videoId, t } = msg as { reqId: number; videoId: number; t: number }
          try {
            if (closed) throw new Error('domeVideo: the video was closed')
            const video = videos.get(videoId)
            if (!video) throw new Error('domeVideo: the video was closed')
            const canvas = await video.frameAt(t)
            if (closed || videos.get(videoId) !== video) throw new Error('domeVideo: the video was closed')
            const bitmap = await createImageBitmap(canvas)
            if (closed) {
              bitmap.close()
              return
            }
            port.postMessage({ type: 'dome:video-frame-ok', reqId, bitmap }, [bitmap])
          } catch (e) {
            if (!closed) {
              port.postMessage({
                type: 'dome:video-err',
                reqId,
                message: e instanceof Error ? e.message : String(e),
              })
            }
          }
        })()
        return
      }

      if (msg.type === 'dome:video-close') {
        const { videoId } = msg as { videoId: number }
        const video = videos.get(videoId)
        if (video) {
          videos.delete(videoId)
          try {
            video.close()
          } catch {}
        }
      }
    }
  }

  let openTimer: ReturnType<typeof setTimeout> | undefined
  try {
    if (opts.signal?.aborted) throw new Error('Export cancelled')
    const startedAt = Date.now()
    await new Promise<void>((resolve, reject) => {
      if (closed) return reject(new Error('Scene closed'))
      const onLoad = () => {
        try {
          const doc = frame.contentDocument
          if (doc && (!doc.URL || doc.URL === 'about:blank')) return
        } catch {
          // Cross-origin SecurityError confirms navigation to the sandboxed Scene origin committed.
        }
        frame.removeEventListener('load', onLoad)
        if (openTimer !== undefined) clearTimeout(openTimer)
        cancelLoad = undefined
        resolve()
      }
      cancelLoad = () => {
        if (openTimer !== undefined) clearTimeout(openTimer)
        frame.removeEventListener('load', onLoad)
        cancelLoad = undefined
        reject(new Error('Scene closed'))
      }
      openTimer = setTimeout(() => {
        frame.removeEventListener('load', onLoad)
        cancelLoad = undefined
        reject(new Error(`Scene never became ready or never finished drawing (waited ${TIMEOUT_MS / 1000}s)`))
      }, TIMEOUT_MS)
      frame.addEventListener('load', onLoad)
      frame.src = frameSrc
    })

    if (closed) throw new Error('Scene closed')
    const cw = frame.contentWindow
    if (!cw) throw new Error('Scene iframe has no window')

    channel = new MessageChannel()
    const port = channel.port1
    wirePort(port)
    cw.postMessage({ type: 'dome:init' }, opts.sceneOrigin, [channel.port2])

    const remaining = Math.max(1, TIMEOUT_MS - (Date.now() - startedAt))
    const openRes = await sendRequest(
      port,
      { type: 'dome:open', size: opts.size, t: opts.t, scale: opts.scale, fps: opts.fps },
      remaining,
    )
    if (closed) {
      openRes.bitmap?.close?.()
      throw new Error('Scene closed')
    }
    if (typeof openRes.total !== 'number' || !Number.isFinite(openRes.total) || openRes.total < 0 || !openRes.bitmap) {
      openRes.bitmap?.close?.()
      throw new Error('Scene open returned invalid response')
    }
    lastAppliedDrawReqId = nextReqId - 1
    mirrorCtx.clearRect(0, 0, mirrorCanvas.width, mirrorCanvas.height)
    mirrorCtx.drawImage(openRes.bitmap, 0, 0)
    openRes.bitmap.close()

    opts.signal?.removeEventListener('abort', onSignalAbort)
    const total = openRes.total

    const renderAt = async (t: number): Promise<void> => {
      if (closed || !channel) throw new Error('Scene closed')
      const reqId = nextReqId
      const drawRes = await sendRequest(channel.port1, { type: 'dome:draw', t }, TIMEOUT_MS)
      if (closed || !drawRes.bitmap) {
        drawRes.bitmap?.close?.()
        throw new Error('Scene closed')
      }
      if (reqId > lastAppliedDrawReqId) {
        lastAppliedDrawReqId = reqId
        mirrorCtx.clearRect(0, 0, mirrorCanvas.width, mirrorCanvas.height)
        mirrorCtx.drawImage(drawRes.bitmap, 0, 0)
      }
      drawRes.bitmap.close()
    }

    return { total, canvas: mirrorCanvas, renderAt, close }
  } catch (e) {
    if (openTimer !== undefined) clearTimeout(openTimer)
    opts.signal?.removeEventListener('abort', onSignalAbort)
    close()
    throw e
  }
}

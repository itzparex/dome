import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountSandboxedScene } from './sandbox-scene'

type Listener = (e?: unknown) => void

function makeMockCanvas(w = 0, h = 0) {
  const ops: Array<{ op: string; args: unknown[] }> = []
  const ctx = {
    clearRect: (...args: unknown[]) => ops.push({ op: 'clearRect', args }),
    drawImage: (...args: unknown[]) => ops.push({ op: 'drawImage', args }),
  }
  return {
    tagName: 'CANVAS',
    width: w,
    height: h,
    ops,
    getContext: (id: string) => (id === '2d' ? ctx : null),
  }
}

function createFakeMessageChannel() {
  class FakePort {
    onmessage: ((ev: { data: unknown }) => void) | null = null
    peer!: FakePort
    closed = false
    postMessage(data: unknown) {
      if (this.closed || this.peer.closed) return
      const target = this.peer
      queueMicrotask(() => {
        if (!target.closed) target.onmessage?.({ data })
      })
    }
    close() {
      this.closed = true
    }
  }
  return class FakeMessageChannel {
    port1: FakePort
    port2: FakePort
    constructor() {
      this.port1 = new FakePort()
      this.port2 = new FakePort()
      this.port1.peer = this.port2
      this.port2.peer = this.port1
    }
  }
}

function installDomMocks() {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevCreateImageBitmap = globalThis.createImageBitmap
  const prevMessageChannel = globalThis.MessageChannel

  const createdCanvases: ReturnType<typeof makeMockCanvas>[] = []
  ;(globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => {
      if (tag === 'canvas') {
        const c = makeMockCanvas()
        createdCanvases.push(c)
        return c
      }
      throw new Error(`Unexpected tag ${tag}`)
    },
  }
  ;(globalThis as Record<string, unknown>).window = {
    location: { origin: 'dome://app' },
  }
  ;(globalThis as Record<string, unknown>).MessageChannel = createFakeMessageChannel()
  const bitmapsClosed: unknown[] = []
  ;(globalThis as Record<string, unknown>).createImageBitmap = vi.fn(async (src: unknown) => {
    const bm = { src, close: vi.fn(() => bitmapsClosed.push(bm)) }
    return bm
  })

  return {
    createdCanvases,
    bitmapsClosed,
    restore: () => {
      globalThis.document = prevDoc
      globalThis.window = prevWin
      globalThis.createImageBitmap = prevCreateImageBitmap
      globalThis.MessageChannel = prevMessageChannel
    },
  }
}

function makeMockIframe(onInitPort: (port: MessagePort, origin: string) => void) {
  const attrs = new Map<string, string>()
  const listeners = new Map<string, Set<Listener>>()
  let srcVal = ''
  let sandboxAtSrcSet: string | undefined

  const frame: Record<string, any> = {
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    addEventListener: (ev: string, fn: Listener, opts?: { once?: boolean }) => {
      const set = listeners.get(ev) ?? new Set()
      const wrapped: Listener = (e) => {
        if (opts?.once) set.delete(wrapped)
        fn(e)
      }
      set.add(wrapped)
      listeners.set(ev, set)
    },
    removeEventListener: (ev: string, fn: Listener) => listeners.get(ev)?.delete(fn),
    contentWindow: {
      postMessage: (msg: { type?: string }, targetOrigin: string, transfer?: Transferable[]) => {
        if (msg?.type === 'dome:init' && transfer?.[0]) {
          onInitPort(transfer[0] as MessagePort, targetOrigin)
        }
      },
    },
  }

  Object.defineProperty(frame, 'src', {
    get: () => srcVal,
    set: (v: string) => {
      sandboxAtSrcSet = attrs.get('sandbox')
      srcVal = v
      queueMicrotask(() => {
        for (const fn of [...(listeners.get('load') ?? [])]) fn()
      })
    },
  })

  return {
    frame: frame as unknown as HTMLIFrameElement & { __domeCanvas?: HTMLCanvasElement },
    attrs,
    getSrc: () => srcVal,
    getSandboxAtSrcSet: () => sandboxAtSrcSet,
  }
}

describe('mountSandboxedScene', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    vi.useRealTimers()
    while (cleanups.length) cleanups.pop()!()
  })

  it('sets sandbox before src, mounts .js via runner.html, draws ImageBitmaps onto __domeCanvas, and cleans up on close()', async () => {
    const dom = installDomMocks()
    cleanups.push(dom.restore)

    const drawnTimes: number[] = []
    let scenePort!: MessagePort
    const mock = makeMockIframe((port, origin) => {
      expect(origin).toBe('dome-scene://scene')
      scenePort = port
      port.onmessage = (ev) => {
        const msg = ev.data
        if (msg.type === 'dome:open') {
          drawnTimes.push(msg.t)
          const bm = { id: 'open-bm', close: vi.fn() }
          port.postMessage({ type: 'dome:open-ok', reqId: msg.reqId, total: 3, bitmap: bm })
        } else if (msg.type === 'dome:draw') {
          drawnTimes.push(msg.t)
          const bm = { id: `draw-${msg.t}`, close: vi.fn() }
          port.postMessage({ type: 'dome:draw-ok', reqId: msg.reqId, bitmap: bm })
        }
      }
    })

    const mounted = await mountSandboxedScene({
      frame: mock.frame,
      file: 'scenes/fx.js',
      sceneOrigin: 'dome-scene://scene',
      size: { w: 1080, h: 1920 },
      fps: 30,
      t: 0.5,
      scale: 0.5,
      cacheBust: 123,
    })

    expect(mock.getSandboxAtSrcSet()).toBe('allow-scripts allow-same-origin')
    expect(mock.getSrc()).toBe(
      'dome-scene://scene/__dome_tier2__/runner.html?module=%2Fproject%2Fscenes%2Ffx.js&w=1080&h=1920&fps=30&scale=0.5&v=123&t=0.5',
    )
    expect(mounted.total).toBe(3)
    expect(mounted.canvas.width).toBe(540)
    expect(mounted.canvas.height).toBe(960)
    expect(mock.frame.__domeCanvas).toBe(mounted.canvas)
    expect(drawnTimes).toEqual([0.5])
    expect(dom.createdCanvases[0].ops).toEqual([
      { op: 'clearRect', args: [0, 0, 540, 960] },
      { op: 'drawImage', args: [expect.objectContaining({ id: 'open-bm' }), 0, 0] },
    ])

    await mounted.renderAt(1.25)
    expect(drawnTimes).toEqual([0.5, 1.25])
    expect(dom.createdCanvases[0].ops.at(-1)).toEqual({
      op: 'drawImage',
      args: [expect.objectContaining({ id: 'draw-1.25' }), 0, 0],
    })

    mounted.close()
    scenePort.close()
    expect(mock.frame.__domeCanvas).toBeUndefined()
    await expect(mounted.renderAt(2)).rejects.toThrow(/closed/i)
  })

  it('loads .html without ?scale= when scale === 1 and with ?scale= when scale !== 1', async () => {
    const dom = installDomMocks()
    cleanups.push(dom.restore)

    const mock1 = makeMockIframe((port) => {
      port.onmessage = (ev) => {
        if (ev.data.type === 'dome:open') {
          port.postMessage({ type: 'dome:open-ok', reqId: ev.data.reqId, total: 2, bitmap: { close: vi.fn() } })
        }
      }
    })
    const m1 = await mountSandboxedScene({
      frame: mock1.frame,
      file: 'one.html',
      sceneOrigin: 'dome-scene://scene',
      size: { w: 320, h: 240 },
      fps: 30,
      t: 0,
      scale: 1,
      cacheBust: 7,
    })
    expect(mock1.getSrc()).toBe('dome-scene://scene/project/one.html?v=7')
    m1.close()

    const mock2 = makeMockIframe((port) => {
      port.onmessage = (ev) => {
        if (ev.data.type === 'dome:open') {
          port.postMessage({ type: 'dome:open-ok', reqId: ev.data.reqId, total: 2, bitmap: { close: vi.fn() } })
        }
      }
    })
    const m2 = await mountSandboxedScene({
      frame: mock2.frame,
      file: 'one.html',
      sceneOrigin: 'dome-scene://scene',
      size: { w: 320, h: 240 },
      fps: 30,
      t: 0,
      scale: 0.5,
      cacheBust: 8,
    })
    expect(mock2.getSrc()).toBe('dome-scene://scene/project/one.html?scale=0.5&v=8')
    m2.close()
  })

  it('bridges dome:video-open, dome:video-frame, and dome:video-close to openHostVideo and blocks escaping paths', async () => {
    const dom = installDomMocks()
    cleanups.push(dom.restore)

    const closeSpy = vi.fn()
    const frameAtSpy = vi.fn(async (t: number) => ({ tagName: 'CANVAS', t }) as unknown as HTMLCanvasElement)
    const openHostVideo = vi.fn(() => ({
      ready: Promise.resolve(),
      duration: 4.5,
      width: 640,
      height: 360,
      frameAt: frameAtSpy,
      close: closeSpy,
    }))

    const replies: any[] = []
    const mock = makeMockIframe((port) => {
      port.onmessage = async (ev) => {
        const msg = ev.data
        if (msg.type === 'dome:open') {
          // Request a valid video open, a frame, and an escaping .dome open before finishing open
          port.postMessage({ type: 'dome:video-open', reqId: 101, videoId: 1, pathname: '/project/clip.mp4' })
          port.postMessage({ type: 'dome:video-open', reqId: 102, videoId: 2, pathname: '/project/.dome/agent.json' })
        } else {
          replies.push(msg)
          if (msg.type === 'dome:video-open-ok' && msg.reqId === 101) {
            port.postMessage({ type: 'dome:video-frame', reqId: 103, videoId: 1, t: 1.5 })
          } else if (msg.type === 'dome:video-frame-ok' && msg.reqId === 103) {
            port.postMessage({ type: 'dome:open-ok', reqId: 1, total: 4.5, bitmap: { close: vi.fn() } })
          }
        }
      }
    })

    const mounted = await mountSandboxedScene({
      frame: mock.frame,
      file: 'fx.js',
      sceneOrigin: 'http://127.0.0.1:4999',
      hostProjectOrigin: 'http://localhost:4173',
      size: { w: 640, h: 360 },
      fps: 30,
      t: 0,
      scale: 1,
      openHostVideo,
    })

    expect(openHostVideo).toHaveBeenCalledTimes(1)
    expect(openHostVideo).toHaveBeenCalledWith('http://localhost:4173/project/clip.mp4')
    expect(frameAtSpy).toHaveBeenCalledWith(1.5)
    expect(replies).toContainEqual({ type: 'dome:video-open-ok', reqId: 101, duration: 4.5, width: 640, height: 360 })
    expect(replies).toContainEqual(expect.objectContaining({ type: 'dome:video-err', reqId: 102 }))
    expect(replies).toContainEqual(expect.objectContaining({ type: 'dome:video-frame-ok', reqId: 103 }))

    mounted.close()
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('times out after 15s when the Scene never finishes opening', async () => {
    vi.useFakeTimers()
    const dom = installDomMocks()
    cleanups.push(dom.restore)

    const mock = makeMockIframe(() => {
      // Never reply to dome:open
    })

    const promise = mountSandboxedScene({
      frame: mock.frame,
      file: 'hang.html',
      sceneOrigin: 'dome-scene://scene',
      size: { w: 320, h: 240 },
      fps: 30,
      t: 0,
      scale: 1,
    })

    const assertion = expect(promise).rejects.toThrow('Scene never became ready or never finished drawing (waited 15s)')
    await vi.advanceTimersByTimeAsync(15_000)
    await assertion
    expect(mock.frame.__domeCanvas).toBeUndefined()
  })

  it('ignores an initial about:blank load event and posts dome:init only after cross-origin navigation commits', async () => {
    const dom = installDomMocks()
    cleanups.push(dom.restore)

    const listeners = new Set<Listener>()
    let docState: { URL: string } | null = { URL: 'about:blank' }
    const initDeliveries: string[] = []
    let boundPort: MessagePort | undefined

    const frame: Record<string, any> = {
      setAttribute: vi.fn(),
      addEventListener: (ev: string, fn: Listener) => {
        if (ev === 'load') listeners.add(fn)
      },
      removeEventListener: (ev: string, fn: Listener) => {
        if (ev === 'load') listeners.delete(fn)
      },
      get contentDocument() {
        if (docState === null) throw new DOMException('Blocked cross-origin access', 'SecurityError')
        return docState
      },
      contentWindow: {
        postMessage: (msg: { type?: string }, targetOrigin: string, transfer?: Transferable[]) => {
          if (msg?.type === 'dome:init' && transfer?.[0]) {
            initDeliveries.push(docState ? docState.URL : 'cross-origin')
            if (docState === null) {
              boundPort = transfer[0] as MessagePort
              boundPort.onmessage = (ev) => {
                if (ev.data.type === 'dome:open') {
                  boundPort!.postMessage({ type: 'dome:open-ok', reqId: ev.data.reqId, total: 2, bitmap: { close: vi.fn() } })
                }
              }
            }
          }
        },
      },
    }
    let srcVal = ''
    Object.defineProperty(frame, 'src', {
      get: () => srcVal,
      set: (v: string) => {
        srcVal = v
        queueMicrotask(() => {
          // Simulate spurious queued about:blank load before cross-origin commit
          docState = { URL: 'about:blank' }
          for (const fn of [...listeners]) fn()
          // Now simulate real cross-origin document load
          queueMicrotask(() => {
            docState = null
            for (const fn of [...listeners]) fn()
          })
        })
      },
    })

    const mounted = await mountSandboxedScene({
      frame: frame as unknown as HTMLIFrameElement,
      file: 'fx.js',
      sceneOrigin: 'dome-scene://scene',
      size: { w: 320, h: 240 },
      fps: 30,
      t: 0,
      scale: 1,
    })

    expect(initDeliveries).toEqual(['cross-origin'])
    expect(mounted.total).toBe(2)
    mounted.close()
  })

  it('rejects non-finite or negative openRes.total values and closes openRes.bitmap', async () => {
    const dom = installDomMocks()
    cleanups.push(dom.restore)

    for (const badTotal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      const bmClose = vi.fn()
      const mock = makeMockIframe((port) => {
        port.onmessage = (ev) => {
          if (ev.data.type === 'dome:open') {
            port.postMessage({ type: 'dome:open-ok', reqId: ev.data.reqId, total: badTotal, bitmap: { close: bmClose } })
          }
        }
      })
      await expect(
        mountSandboxedScene({
          frame: mock.frame,
          file: 'bad-total.html',
          sceneOrigin: 'dome-scene://scene',
          size: { w: 320, h: 240 },
          fps: 30,
          t: 0,
          scale: 1,
        }),
      ).rejects.toThrow('Scene open returned invalid response')
      expect(bmClose).toHaveBeenCalledTimes(1)
    }
  })

  it('validates videoId >= 1 and closes overwritten Video handle on duplicate videoId before storing/awaiting new handle', async () => {
    const dom = installDomMocks()
    cleanups.push(dom.restore)

    const events: string[] = []
    const firstClose = vi.fn(() => events.push('first.close'))
    const secondClose = vi.fn(() => events.push('second.close'))
    let resolveSecondReady!: () => void
    const secondReady = new Promise<void>((r) => {
      resolveSecondReady = () => {
        events.push('second.ready')
        r()
      }
    })

    let openCall = 0
    const openHostVideo = vi.fn(() => {
      openCall++
      if (openCall === 1) {
        return {
          ready: Promise.resolve().then(() => {
            events.push('first.ready')
          }),
          duration: 2,
          width: 320,
          height: 240,
          frameAt: vi.fn(),
          close: firstClose,
        }
      }
      events.push('second.open')
      return {
        ready: secondReady,
        duration: 3,
        width: 640,
        height: 480,
        frameAt: vi.fn(),
        close: secondClose,
      }
    })

    let closeCallsBeforeSecondReady = -1
    const replies: any[] = []
    const mock = makeMockIframe((port) => {
      port.onmessage = (ev) => {
        const msg = ev.data
        if (msg.type === 'dome:open') {
          port.postMessage({ type: 'dome:video-open', reqId: 10, videoId: 0, pathname: '/project/clip.mp4' })
          port.postMessage({ type: 'dome:video-open', reqId: 11, videoId: 1.5, pathname: '/project/clip.mp4' })
          port.postMessage({ type: 'dome:video-open', reqId: 12, videoId: 1, pathname: '/project/clip.mp4' })
        } else {
          replies.push(msg)
          if (msg.type === 'dome:video-open-ok' && msg.reqId === 12) {
            // Send duplicate videoId: 1 — firstVideo.close() must fire BEFORE awaiting secondReady
            port.postMessage({ type: 'dome:video-open', reqId: 13, videoId: 1, pathname: '/project/clip2.mp4' })
            setTimeout(() => {
              closeCallsBeforeSecondReady = firstClose.mock.calls.length
              resolveSecondReady()
            }, 0)
          } else if (msg.type === 'dome:video-open-ok' && msg.reqId === 13) {
            port.postMessage({ type: 'dome:open-ok', reqId: 1, total: 3, bitmap: { close: vi.fn() } })
          }
        }
      }
    })

    const mounted = await mountSandboxedScene({
      frame: mock.frame,
      file: 'fx.js',
      sceneOrigin: 'dome-scene://scene',
      size: { w: 320, h: 240 },
      fps: 30,
      t: 0,
      scale: 1,
      openHostVideo,
    })

    expect(closeCallsBeforeSecondReady).toBe(1)
    expect(firstClose).toHaveBeenCalledTimes(1)
    expect(events.indexOf('first.close')).toBeGreaterThan(-1)
    expect(events.indexOf('first.close')).toBeLessThan(events.indexOf('second.ready'))
    expect(replies).toContainEqual(expect.objectContaining({ type: 'dome:video-err', reqId: 10 }))
    expect(replies).toContainEqual(expect.objectContaining({ type: 'dome:video-err', reqId: 11 }))
    expect(replies).toContainEqual({ type: 'dome:video-open-ok', reqId: 13, duration: 3, width: 640, height: 480 })
    mounted.close()
    expect(secondClose).toHaveBeenCalledTimes(1)
  })
})

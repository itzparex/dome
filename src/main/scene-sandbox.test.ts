import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import {
  MAX_TIER2_SCENES,
  SCENE_HOST,
  SCENE_ORIGIN,
  SCENE_SCHEME,
  findTier2LimitViolation,
  hasRenderFrameSource,
  injectSceneBootstrap,
  isBlockedSceneProjectPath,
  isResolvedSceneFileBlocked,
  isTier1SceneFile,
  isTier2ModuleFile,
  renderSandboxBootstrapJs,
  renderTier2RunnerHtml,
} from './scene-sandbox'

describe('scene-sandbox constants and classifiers', () => {
  it('exports the cross-origin scheme, host, origin, and Tier 2 cap', () => {
    expect(SCENE_SCHEME).toBe('dome-scene')
    expect(SCENE_HOST).toBe('scene')
    expect(SCENE_ORIGIN).toBe('dome-scene://scene')
    expect(MAX_TIER2_SCENES).toBe(2)
  })

  it('classifies Tier 1 .json and Tier 2 .js/.mjs files case-insensitively', () => {
    expect(isTier1SceneFile('intro.json')).toBe(true)
    expect(isTier1SceneFile('INTRO.JSON')).toBe(true)
    expect(isTier1SceneFile('fx.js')).toBe(false)

    expect(isTier2ModuleFile('fx.js')).toBe(true)
    expect(isTier2ModuleFile('fx.MJS')).toBe(true)
    expect(isTier2ModuleFile('fx.html')).toBe(false)
    expect(isTier2ModuleFile('fx.json')).toBe(false)
  })

  it('detects renderFrame definitions in HTML source', () => {
    expect(hasRenderFrameSource('<script>window.renderFrame = (ctx, s) => {}</script>')).toBe(true)
    expect(hasRenderFrameSource('<script>self.renderFrame = () => {}</script>')).toBe(true)
    expect(hasRenderFrameSource('<script>globalThis.renderFrame = () => {}</script>')).toBe(true)
    expect(hasRenderFrameSource('<script>renderFrame = () => {}</script>')).toBe(true)
    expect(hasRenderFrameSource('<script>function renderFrame(ctx, s) {}</script>')).toBe(true)
    expect(hasRenderFrameSource('<script>window.renderAt = (t) => {}</script>')).toBe(false)
  })
})

describe('findTier2LimitViolation', () => {
  it('allows up to 2 Tier 2 escape-hatch Scenes and preserves legacy renderAt-only HTML fixtures', () => {
    expect(findTier2LimitViolation(['a.json', 'b.js', 'c.mjs'])).toBeNull()
    expect(findTier2LimitViolation(['a.json', 'b.html', 'c.html'])).toBeNull()
    expect(findTier2LimitViolation(['a.js', 'b.mjs'])).toBeNull()

    // Legacy v0.0 .html-only renderAt(t) fixtures with 0 .json and 0 .js/.mjs remain valid even > 2.
    const legacyHtml = new Map([
      ['a.html', '<script>window.TOTAL=1;window.renderAt=()=>{}</script>'],
      ['b.html', '<script>window.TOTAL=1;window.renderAt=()=>{}</script>'],
      ['c.html', '<script>window.TOTAL=1;window.renderAt=()=>{}</script>'],
    ])
    expect(findTier2LimitViolation(['a.html', 'b.html', 'c.html'], legacyHtml)).toBeNull()
  })

  it('rejects 3 .js/.mjs Scenes, 1 .json + 3 .html Scenes, or 3 renderFrame .html Scenes', () => {
    expect(findTier2LimitViolation(['a.js', 'b.mjs', 'c.js'])).toEqual({
      count: 3,
      files: ['a.js', 'b.mjs', 'c.js'],
      message: 'at most 2 Tier 2 escape-hatch Scenes are allowed per video (found 3: a.js, b.mjs, c.js)',
    })

    expect(findTier2LimitViolation(['intro.json', 'a.html', 'b.html', 'c.html'])).toEqual({
      count: 3,
      files: ['a.html', 'b.html', 'c.html'],
      message: 'at most 2 Tier 2 escape-hatch Scenes are allowed per video (found 3: a.html, b.html, c.html)',
    })

    const renderFrameHtml = new Map([
      ['a.html', '<script>window.renderFrame = () => {}</script>'],
      ['b.html', '<script>function renderFrame() {}</script>'],
      ['c.html', '<script>renderFrame = () => {}</script>'],
    ])
    expect(findTier2LimitViolation(['a.html', 'b.html', 'c.html'], renderFrameHtml)).toEqual({
      count: 3,
      files: ['a.html', 'b.html', 'c.html'],
      message: 'at most 2 Tier 2 escape-hatch Scenes are allowed per video (found 3: a.html, b.html, c.html)',
    })
  })
})

describe('isBlockedSceneProjectPath', () => {
  it('blocks .dome internal metadata paths, traversal, backslashes, and malformed encoding', () => {
    for (const blocked of [
      '/.dome',
      '/.dome/',
      '/.dome/agent.json',
      '/.dome/plan.json',
      '.dome/agent.json',
      '/%2edome/agent.json',
      '/sub/.dome/secret.json',
      '/foo/../.dome/agent.json',
      '/../etc/passwd',
      '/%2e%2e/etc/passwd',
      '/bad\\path.png',
      '/%zz',
    ]) {
      expect(isBlockedSceneProjectPath(blocked), blocked).toBe(true)
    }
  })

  it('allows normal Project media, scripts, fonts, and cache proxies', () => {
    for (const allowed of [
      '/speaker.mp4',
      '/scenes/fx.js',
      '/assets/logo.png',
      '/fonts/Geist.woff2',
      '/.dome-cache/proxies/clip.mp4',
    ]) {
      expect(isBlockedSceneProjectPath(allowed), allowed).toBe(false)
    }
  })
})

describe('injectSceneBootstrap', () => {
  it('injects bootstrap right after <head> (case-insensitive) or <!doctype> or at start, only once', () => {
    const tag = '<script src="/__dome_tier2__/bootstrap.js"></script>'
    expect(injectSceneBootstrap('<!doctype html><html><HEAD data-x="1"><title>S</title></HEAD></html>')).toBe(
      `<!doctype html><html><HEAD data-x="1">${tag}<title>S</title></HEAD></html>`,
    )
    expect(injectSceneBootstrap('<!DOCTYPE html><canvas id="c"></canvas>')).toBe(`<!DOCTYPE html>${tag}<canvas id="c"></canvas>`)
    expect(injectSceneBootstrap('<canvas id="c"></canvas>')).toBe(`${tag}<canvas id="c"></canvas>`)

    const once = injectSceneBootstrap('<head><title>x</title></head>')
    expect(injectSceneBootstrap(once)).toBe(once)
  })

  it('ignores <head> and bootstrap script tags inside HTML comments', () => {
    const tag = '<script src="/__dome_tier2__/bootstrap.js"></script>'
    expect(injectSceneBootstrap('<!-- <head> --><!doctype html><html><head><title>S</title></head></html>')).toBe(
      `<!-- <head> --><!doctype html><html><head>${tag}<title>S</title></head></html>`,
    )
    expect(
      injectSceneBootstrap('<!-- <script src="/__dome_tier2__/bootstrap.js"></script> --><head><title>S</title></head>'),
    ).toBe(`<!-- <script src="/__dome_tier2__/bootstrap.js"></script> --><head>${tag}<title>S</title></head>`)
    expect(injectSceneBootstrap('<!doctype html><!-- <head> --><canvas id="c"></canvas>')).toBe(
      `<!doctype html>${tag}<!-- <head> --><canvas id="c"></canvas>`,
    )
    expect(injectSceneBootstrap('<!-- <head> unclosed')).toBe(`${tag}<!-- <head> unclosed`)
  })
})

describe('isResolvedSceneFileBlocked', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('blocks symlinks targeting .dome/ or escaping the project folder while allowing normal assets and .dome-cache', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dome-scene-symlink-'))
    const proj = join(root, 'proj')
    const outside = join(root, 'outside')
    dirs.push(root)
    mkdirSync(join(proj, '.dome'), { recursive: true })
    mkdirSync(join(proj, '.dome-cache', 'proxies'), { recursive: true })
    mkdirSync(outside, { recursive: true })

    writeFileSync(join(proj, '.dome', 'review.json'), '{"secret":true}')
    writeFileSync(join(proj, '.dome-cache', 'proxies', 'clip.mp4'), 'ok')
    writeFileSync(join(proj, 'scene.html'), '<html></html>')
    writeFileSync(join(outside, 'secret.txt'), 'secret')

    symlinkSync(join(proj, '.dome', 'review.json'), join(proj, 'leak.json'))
    symlinkSync(join(proj, '.dome'), join(proj, 'dome-dir'), 'junction')
    symlinkSync(join(outside, 'secret.txt'), join(proj, 'escape.txt'))

    expect(await isResolvedSceneFileBlocked(proj, join(proj, 'leak.json'))).toBe(true)
    expect(await isResolvedSceneFileBlocked(proj, join(proj, 'dome-dir', 'review.json'))).toBe(true)
    expect(await isResolvedSceneFileBlocked(proj, join(proj, '.dome', 'review.json'))).toBe(true)
    expect(await isResolvedSceneFileBlocked(proj, join(proj, 'escape.txt'))).toBe(true)
    expect(await isResolvedSceneFileBlocked(proj, join(proj, 'missing.json'))).toBe(true)

    expect(await isResolvedSceneFileBlocked(proj, join(proj, 'scene.html'))).toBe(false)
    expect(await isResolvedSceneFileBlocked(proj, join(proj, '.dome-cache', 'proxies', 'clip.mp4'))).toBe(false)
  })
})

describe('renderSandboxBootstrapJs & renderTier2RunnerHtml', () => {
  it('bootstrap initializes over MessageChannel, blocks untrusted origins, and exposes non-configurable __domeVideoBridge', async () => {
    const js = renderSandboxBootstrapJs()
    expect(js).toContain('html,body{margin:0!important;overflow:hidden!important}#c{display:block}')
    expect(js).toContain('createImageBitmap')

    const runnerHtml = renderTier2RunnerHtml()
    expect(runnerHtml).toContain('<script src="/__dome_tier2__/bootstrap.js"></script>')
    expect(runnerHtml).toContain('<canvas id="c"></canvas>')
    expect(runnerHtml).toContain('Tier 2 Scene must export duration (or TOTAL) in seconds')
    expect(runnerHtml).toContain('Tier 2 Scene must export renderFrame(ctx, state)')

    // Smoke-execute bootstrap.js in a VM realm to verify __domeVideoBridge is non-configurable and validates origins
    const headEls: unknown[] = []
    const listeners = new Map<string, Set<(e: any) => void>>()
    const canvasCtx = { clearRect: () => {}, drawImage: () => {} }
    const doc = {
      head: { appendChild: (el: unknown) => headEls.push(el) },
      documentElement: null,
      fonts: { ready: Promise.resolve() },
      createElement: (tag: string) =>
        tag === 'style'
          ? { textContent: '' }
          : { width: 0, height: 0, getContext: () => canvasCtx },
      getElementById: () => null,
      addEventListener: () => {},
    }
    const SceneURL = class extends URL {
      override get origin(): string {
        return this.protocol === 'dome-scene:' ? `${this.protocol}//${this.host}` : super.origin
      }
    }
    const win: Record<string, any> = {
      location: { protocol: 'dome-scene:', origin: 'dome-scene://scene', href: 'dome-scene://scene/project/a.html' },
      parent: {},
      document: doc,
      HTMLCanvasElement: { prototype: { getContext: () => canvasCtx } },
      CanvasRenderingContext2D: {
        prototype: {
          clearRect: () => {},
          drawImage: () => {},
          setTransform: () => {},
          save: () => {},
          restore: () => {},
        },
      },
      ImageBitmap: { prototype: { close: () => {} } },
      addEventListener: (type: string, fn: (e: any) => void) => {
        const set = listeners.get(type) ?? new Set()
        set.add(fn)
        listeners.set(type, set)
      },
      removeEventListener: (type: string, fn: (e: any) => void) => listeners.get(type)?.delete(fn),
      createImageBitmap: async () => ({ close: () => {} }),
      MessagePort,
      URL: SceneURL,
      Promise,
      setTimeout,
      clearTimeout,
      Object,
    }
    win.window = win
    win.self = win
    win.globalThis = win

    vm.runInNewContext(js, win)

    const desc = Object.getOwnPropertyDescriptor(win, '__domeVideoBridge')
    expect(desc?.configurable).toBe(false)
    expect(desc?.writable).toBe(false)
    expect(desc?.enumerable).toBe(false)
    expect(headEls.length).toBe(1)

    expect(() => win.__domeVideoBridge('dome://app/project/clip.mp4')).toThrow(/not a file in the Project folder/)
    expect(() => win.__domeVideoBridge('dome-scene://scene/index.html')).toThrow(/not a file in the Project folder/)
    const v = win.__domeVideoBridge('dome-scene://scene/project/clip.mp4')
    expect(v).toMatchObject({ duration: 0, width: 0, height: 0 })
    expect(typeof v.frameAt).toBe('function')
    expect(typeof v.close).toBe('function')
  })
})

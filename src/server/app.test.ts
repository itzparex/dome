import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { appCsp, sceneCsp } from '../main/csp'
import type { Checks } from '../main/setup-checks'
import { DEFAULT_WHISPER_MODEL, getWhisperPaths } from '../main/whisper/whisper-setup'
import { startDomeServer, type DomeServerHandle } from './app'

const PASSING_CHECKS: Checks = {
  agent: 'agy',
  agents: ['agy'],
  ffmpeg: true,
  ffmpegVersion: '7.0',
  ffprobe: true,
  skill: 'current',
  browser: true,
  brew: true,
  whisper: { ready: false, binary: false, model: false, modelBytes: DEFAULT_WHISPER_MODEL.bytes },
}

describe('localhost server', () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!()
  })

  async function boot(overrides: Partial<Parameters<typeof startDomeServer>[0]> = {}): Promise<{
    srv: DomeServerHandle
    root: string
    project: string
    dataDir: string
  }> {
    const root = mkdtempSync(join(tmpdir(), 'dome-web-test-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const rendererDir = join(root, 'renderer')
    const skillFrom = join(root, 'skill')
    const logoDir = join(root, 'logo')
    const dataDir = join(root, 'data')
    const project = join(root, 'my-project')
    for (const d of [rendererDir, skillFrom, logoDir, dataDir, project]) mkdirSync(d, { recursive: true })
    writeFileSync(join(rendererDir, 'index.html'), '<!doctype html><html><head><title>DOME</title></head><body>hi</body></html>')
    writeFileSync(join(rendererDir, 'dome-video.js'), 'window.domeVideo = () => {}')
    writeFileSync(join(skillFrom, 'SKILL.md'), '# DOME skill\n')
    writeFileSync(join(logoDir, 'dome-32.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(project, 'project.json'), JSON.stringify({ name: 'Demo', size: { w: 1280, h: 720 }, fps: 30, scenes: ['a.html'] }))
    writeFileSync(join(project, 'a.html'), '<!doctype html><html><body><canvas id="c" width="1280" height="720"></canvas></body></html>')
    writeFileSync(join(root, 'secret.txt'), 'do-not-leak')

    const srv = await startDomeServer(
      {
        rendererDir,
        skillFrom,
        logoDir,
        dataDir,
        version: '0.0.5',
        checkTools: async () => PASSING_CHECKS,
        copyClipboard: () => {},
        pickFolder: async () => ({ path: project, supported: true }),
        pickFiles: async () => ({ paths: [], supported: true }),
        pickSave: async () => ({ path: null, supported: true }),
        trash: async () => {},
        handoff: async ({ target }) => ({ launched: true, copied: true, agent: target === 'auto' ? 'agy' : target === 'clipboard' ? 'clipboard' : 'agy' }),
        ...overrides,
      },
      0,
      true,
    )
    cleanups.push(() => srv.close())
    return { srv, root, project, dataDir }
  }

  test('injects boot bridge into index.html and blocks unauthenticated /api calls', async () => {
    const { srv } = await boot()
    const page = await fetch(`${srv.url}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-store')
    const csp1 = page.headers.get('content-security-policy') ?? ''
    const html = await page.text()
    const nonceMatch = /<script nonce="([^"]+)">/.exec(html)
    expect(nonceMatch).not.toBeNull()
    const nonce1 = nonceMatch![1]
    expect(srv.sceneOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(csp1).toBe(appCsp({ scriptNonce: nonce1, sceneOrigin: srv.sceneOrigin }))
    expect(html).toContain(`document.documentElement.dataset.platform = 'web'`)
    expect(html).toContain('window')
    expect(html).toContain('/favicon.png')

    const page2 = await fetch(`${srv.url}/`)
    const csp2 = page2.headers.get('content-security-policy') ?? ''
    const html2 = await page2.text()
    const nonce2 = /<script nonce="([^"]+)">/.exec(html2)?.[1]
    expect(nonce2).toBeTruthy()
    expect(nonce2).not.toBe(nonce1)
    expect(csp2).toBe(appCsp({ scriptNonce: nonce2!, sceneOrigin: srv.sceneOrigin }))

    const icon = await fetch(`${srv.url}/favicon.png`)
    expect(icon.status).toBe(200)
    expect(icon.headers.get('content-security-policy')).toBe(appCsp({ sceneOrigin: srv.sceneOrigin }))

    const unauth = await fetch(`${srv.url}/api/project/state`)
    expect(unauth.status).toBe(403)
    const wrong = await fetch(`${srv.url}/api/project/state`, { headers: { 'x-dome-token': 'wrong' } })
    expect(wrong.status).toBe(403)
  })

  test('opens a project, serves /project files with Range support, and blocks path traversal', async () => {
    const { srv, project } = await boot()
    const auth = { 'x-dome-token': srv.token }

    // Wait for setup checks to pass.
    const tools = await fetch(`${srv.url}/api/tools`, { headers: auth })
    expect(tools.status).toBe(200)
    expect((await tools.json()).agents).toEqual(['agy'])

    const choose = await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: auth })
    expect(await choose.json()).toEqual({ reloaded: true })

    const state = await (await fetch(`${srv.url}/api/project/state`, { headers: auth })).json()
    expect(state.current).toBe(project)
    expect(state.recent).toContain(project)

    const projFile = await fetch(`${srv.url}/project/project.json`)
    expect(projFile.status).toBe(200)
    expect(projFile.headers.get('cache-control')).toBe('no-store')
    expect(projFile.headers.get('content-security-policy')).toBe(sceneCsp())
    expect((await projFile.json()).name).toBe('Demo')

    const partial = await fetch(`${srv.url}/project/a.html`, { headers: { range: 'bytes=0-8' } })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toMatch(/^bytes 0-8\//)
    expect(partial.headers.get('content-security-policy')).toBe(sceneCsp())
    expect(await partial.text()).toBe('<!doctype')

    const escape = await fetch(`${srv.url}/project/%2e%2e/secret.txt`)
    expect(escape.status).toBe(404)
    await expect.poll(() => existsSync(join(project, 'assets.json')), { timeout: 5000 }).toBe(true)
  })

  test('persists theme and handoff agent, handles file uploads, notes, and AI handoff', async () => {
    const { srv, project } = await boot()
    const auth = { 'x-dome-token': srv.token, 'content-type': 'application/json' }

    await fetch(`${srv.url}/api/tools`, { headers: { 'x-dome-token': srv.token } })
    await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: { 'x-dome-token': srv.token } })
    await expect.poll(() => existsSync(join(project, 'assets.json')), { timeout: 5000 }).toBe(true)

    const themeRes = await fetch(`${srv.url}/api/settings/theme`, { method: 'POST', headers: auth, body: JSON.stringify({ theme: 'coffee' }) })
    expect(await themeRes.json()).toEqual({ theme: 'coffee' })

    const agentRes = await fetch(`${srv.url}/api/settings/handoff-agent`, { method: 'POST', headers: auth, body: JSON.stringify({ target: 'agy' }) })
    expect(await agentRes.json()).toEqual({ handoffAgent: 'agy' })

    const html = await (await fetch(`${srv.url}/`)).text()
    expect(html).toContain('let theme = "coffee"')

    const handoffRes = await fetch(`${srv.url}/api/agent/handoff`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ target: 'agy', prompt: 'Make scene 1 brighter' }),
    })
    expect(await handoffRes.json()).toEqual({ launched: true, copied: true, agent: 'agy' })

    // Upload two files with the same name -> second gets -2 suffix without overwriting.
    const up1 = await fetch(`${srv.url}/api/files/upload`, {
      method: 'POST',
      headers: { 'x-dome-token': srv.token, 'x-dome-filename': encodeURIComponent('clip.txt') },
      body: Buffer.from('first'),
    })
    expect(await up1.json()).toEqual({ name: 'clip.txt', copied: true })

    const up2 = await fetch(`${srv.url}/api/files/upload`, {
      method: 'POST',
      headers: { 'x-dome-token': srv.token, 'x-dome-filename': encodeURIComponent('clip.txt') },
      body: Buffer.from('second'),
    })
    expect(await up2.json()).toEqual({ name: 'clip-2.txt', copied: true })
    expect(readFileSync(join(project, 'clip.txt'), 'utf8')).toBe('first')
    expect(readFileSync(join(project, 'clip-2.txt'), 'utf8')).toBe('second')

    // Notes write and PNG image save/delete.
    const validNotes = JSON.stringify({
      version: 1,
      next: 2,
      notes: [{ n: 1, text: 'Fix contrast', done: false, scene: 'a.html', sceneTime: 0, time: 0, frame: 0, point: { x: 10, y: 20 }, created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z' }],
    })
    const noteRes = await fetch(`${srv.url}/api/notes/write`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ json: validNotes }),
    })
    expect(noteRes.status).toBe(200)
    expect(readFileSync(join(project, 'notes.json'), 'utf8')).toContain('Fix contrast')

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    const putImg = await fetch(`${srv.url}/api/notes/image?n=1`, {
      method: 'PUT',
      headers: { 'x-dome-token': srv.token, 'content-type': 'image/png' },
      body: pngHeader,
    })
    expect(putImg.status).toBe(200)
    expect(readFileSync(join(project, 'notes', 'note-1.png'))).toEqual(pngHeader)

    const delImg = await fetch(`${srv.url}/api/notes/image?n=1`, {
      method: 'DELETE',
      headers: { 'x-dome-token': srv.token },
    })
    expect(delImg.status).toBe(200)
    await expect.poll(() => existsSync(join(project, 'assets.json')), { timeout: 5000 }).toBe(true)
  })

  test('streams authenticated SSE events', async () => {
    const { srv } = await boot()
    const ctrl = new AbortController()
    const res = await fetch(`${srv.url}/api/events`, { headers: { 'x-dome-token': srv.token }, signal: ctrl.signal })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const reader = res.body!.getReader()
    const chunk = await reader.read()
    expect(new TextDecoder().decode(chunk.value)).toContain(': connected')
    ctrl.abort()
  })

  test('mirrors whisper status/install/cancel endpoints, SSE whisper progress, and web bridge whisper API', async () => {
    const modelBytes = Buffer.from('web-whisper-model-bytes')
    const modelSha = createHash('sha256').update(modelBytes).digest('hex')
    const prevUrl = process.env.DOME_WHISPER_TEST_MODEL_URL
    const prevSha = process.env.DOME_WHISPER_TEST_MODEL_SHA256
    const prevBytes = process.env.DOME_WHISPER_TEST_MODEL_BYTES

    const modelSrv = createServer((req, res) => {
      if (req.url === '/slow') {
        res.writeHead(200, { 'content-length': '20000' })
        res.write(Buffer.alloc(1024, 0x11))
        return
      }
      res.writeHead(200, { 'content-length': String(modelBytes.length) })
      res.end(modelBytes)
    })
    await new Promise<void>((resolve) => modelSrv.listen(0, '127.0.0.1', resolve))
    const modelPort = (modelSrv.address() as { port: number }).port
    cleanups.push(() => new Promise<void>((resolve) => modelSrv.close(() => resolve())))

    try {
      const { srv, dataDir } = await boot()
      const auth = { 'x-dome-token': srv.token }
      const html = await (await fetch(`${srv.url}/`)).text()
      expect(html).toContain('/api/whisper/status')
      expect(html).toContain('/api/whisper/install')
      expect(html).toContain('/api/whisper/cancel')

      const paths = getWhisperPaths({ dataDir })
      mkdirSync(paths.binDir, { recursive: true })
      writeFileSync(paths.managedBinaryPath, process.platform === 'win32' ? 'mz' : '#!/bin/sh\n', { mode: 0o755 })
      if (process.platform !== 'win32') chmodSync(paths.managedBinaryPath, 0o755)

      const initialStatus = await (await fetch(`${srv.url}/api/whisper/status`, { headers: auth })).json()
      expect(initialStatus).toEqual({ state: 'idle' })

      // Subscribe to SSE to observe `event: whisper` updates
      const ctrl = new AbortController()
      const sseRes = await fetch(`${srv.url}/api/events`, { headers: auth, signal: ctrl.signal })
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseText = ''
      const pump = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            sseText += decoder.decode(value, { stream: true })
          }
        } catch {}
      })()

      // Cancel mid-stream test
      process.env.DOME_WHISPER_TEST_MODEL_URL = `http://127.0.0.1:${modelPort}/slow`
      process.env.DOME_WHISPER_TEST_MODEL_SHA256 = 'a'.repeat(64)
      process.env.DOME_WHISPER_TEST_MODEL_BYTES = '20000'
      const installSlowPromise = fetch(`${srv.url}/api/whisper/install`, { method: 'POST', headers: auth })
      await expect.poll(() => sseText.includes('event: whisper')).toBe(true)

      const cancelRes = await fetch(`${srv.url}/api/whisper/cancel`, { method: 'POST', headers: auth })
      expect(cancelRes.status).toBe(200)
      const slowRes = await installSlowPromise
      expect(slowRes.status).toBe(400)
      expect((await slowRes.json()).error).toContain('cancelled')

      // Valid install
      process.env.DOME_WHISPER_TEST_MODEL_URL = `http://127.0.0.1:${modelPort}/valid`
      process.env.DOME_WHISPER_TEST_MODEL_SHA256 = modelSha
      process.env.DOME_WHISPER_TEST_MODEL_BYTES = String(modelBytes.length)
      const installRes = await fetch(`${srv.url}/api/whisper/install`, { method: 'POST', headers: auth })
      expect(installRes.status).toBe(200)
      expect(readFileSync(paths.managedModelPath)).toEqual(modelBytes)
      expect(await (await fetch(`${srv.url}/api/whisper/status`, { headers: auth })).json()).toEqual({ state: 'done' })
      expect(sseText).toContain('"state":"done"')

      ctrl.abort()
      await pump
    } finally {
      if (prevUrl === undefined) delete process.env.DOME_WHISPER_TEST_MODEL_URL
      else process.env.DOME_WHISPER_TEST_MODEL_URL = prevUrl
      if (prevSha === undefined) delete process.env.DOME_WHISPER_TEST_MODEL_SHA256
      else process.env.DOME_WHISPER_TEST_MODEL_SHA256 = prevSha
      if (prevBytes === undefined) delete process.env.DOME_WHISPER_TEST_MODEL_BYTES
      else process.env.DOME_WHISPER_TEST_MODEL_BYTES = prevBytes
    }
  })

  test('passes dataDir into runChecks and ignores assets.json + .dome-cache writes on SSE', async () => {
    const preDataDir = mkdtempSync(join(tmpdir(), 'dome-web-data-'))
    cleanups.push(() => rmSync(preDataDir, { recursive: true, force: true }))
    const paths = getWhisperPaths({ dataDir: preDataDir })
    mkdirSync(paths.binDir, { recursive: true })
    mkdirSync(paths.modelsDir, { recursive: true })
    writeFileSync(paths.managedBinaryPath, process.platform === 'win32' ? 'mz' : '#!/bin/sh\n', { mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(paths.managedBinaryPath, 0o755)
    writeFileSync(paths.managedModelPath, 'model-bytes')

    const { srv, project } = await boot({ dataDir: preDataDir, checkTools: undefined })
    const auth = { 'x-dome-token': srv.token }

    const toolsRes = await fetch(`${srv.url}/api/tools`, { headers: auth })
    expect(toolsRes.status).toBe(200)
    const tools = (await toolsRes.json()) as Checks
    expect(tools.whisper).toEqual({
      ready: true,
      binary: true,
      model: true,
      modelBytes: DEFAULT_WHISPER_MODEL.bytes,
    })

    // Also verify SSE ignores .dome-cache/* and ownWrite assets.json while forwarding normal scene changes
    const ctrl = new AbortController()
    const sseRes = await fetch(`${srv.url}/api/events`, { headers: auth, signal: ctrl.signal })
    const reader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    let sseText = ''
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          sseText += dec.decode(value, { stream: true })
        }
      } catch {}
    })()

    if (tools.ffmpeg && tools.ffprobe && tools.agent && tools.browser) {
      await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: auth })
      await expect
        .poll(
          () => {
            try {
              return JSON.parse(readFileSync(join(project, 'assets.json'), 'utf8')).version
            } catch {
              return null
            }
          },
          { timeout: 5000 },
        )
        .toBe(1)
      mkdirSync(join(project, '.dome-cache', 'whisper'), { recursive: true })
      writeFileSync(join(project, '.dome-cache', 'whisper', 'cached.json'), '{}')
      writeFileSync(join(project, 'b.html'), '<!doctype html><html><body>B</body></html>')
      await expect.poll(() => sseText.includes('"b.html"'), { timeout: 5000 }).toBe(true)
      expect(sseText).not.toContain('assets.json')
      expect(sseText).not.toContain('.dome-cache')
    }

    ctrl.abort()
    await pump
  }, 20_000)

  test('exposes GET /api/project/manifest and enforces target on POST /api/export/check', async () => {
    const { srv, project } = await boot()
    const auth = { 'x-dome-token': srv.token, 'content-type': 'application/json' }

    const unauth = await fetch(`${srv.url}/api/project/manifest`)
    expect(unauth.status).toBe(403)

    const beforeOpen = await fetch(`${srv.url}/api/project/manifest`, { headers: { 'x-dome-token': srv.token } })
    expect(beforeOpen.status).toBe(400)
    expect((await beforeOpen.json()).error).toContain('No Project open')

    await fetch(`${srv.url}/api/tools`, { headers: { 'x-dome-token': srv.token } })
    await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: { 'x-dome-token': srv.token } })
    await expect.poll(() => existsSync(join(project, 'assets.json')), { timeout: 5000 }).toBe(true)

    const manifestRes = await fetch(`${srv.url}/api/project/manifest`, { headers: { 'x-dome-token': srv.token } })
    expect(manifestRes.status).toBe(200)
    const manifest = await manifestRes.json()
    expect(manifest.version).toBe(1)
    expect(manifest.project.size).toEqual({ w: 1280, h: 720 })
    expect(existsSync(join(project, 'assets.json'))).toBe(true)

    const okCheck = await fetch(`${srv.url}/api/export/check`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ audio: [], target: { w: 1280, h: 720 } }),
    })
    expect(okCheck.status).toBe(200)

    const badCheck = await fetch(`${srv.url}/api/export/check`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ audio: [], target: { w: 1920, h: 1080 } }),
    })
    expect(badCheck.status).toBe(400)
    expect((await badCheck.json()).error).toContain('one output resolution per plan')

    const html = await (await fetch(`${srv.url}/`)).text()
    expect(html).toContain('/api/project/manifest')
  })

  test('serves cross-origin sceneServer with bootstrap injection, runner.html, dome-video.js, and .dome blocking', async () => {
    const { srv, project } = await boot()
    const auth = { 'x-dome-token': srv.token }

    await fetch(`${srv.url}/api/tools`, { headers: auth })
    await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: auth })
    await expect.poll(() => existsSync(join(project, 'assets.json')), { timeout: 5000 }).toBe(true)
    mkdirSync(join(project, '.dome'), { recursive: true })
    writeFileSync(join(project, '.dome', 'agent.json'), '{"secret":true}')
    writeFileSync(join(project, '.dome', 'review.json'), '{"locked":true}')
    symlinkSync(join(project, '.dome', 'review.json'), join(project, 'leak.json'))

    const state = await (await fetch(`${srv.url}/api/project/state`, { headers: auth })).json()
    expect(state.sceneOrigin).toBe(srv.sceneOrigin)
    expect(new URL(srv.sceneOrigin).origin).not.toBe(new URL(srv.url).origin)

    const bootRes = await fetch(`${srv.sceneOrigin}/__dome_tier2__/bootstrap.js`)
    expect(bootRes.status).toBe(200)
    expect(bootRes.headers.get('content-security-policy')).toBe(sceneCsp())
    expect(await bootRes.text()).toContain('__domeVideoBridge')

    const runnerRes = await fetch(`${srv.sceneOrigin}/__dome_tier2__/runner.html`)
    expect(runnerRes.status).toBe(200)
    expect(runnerRes.headers.get('content-security-policy')).toBe(sceneCsp())
    expect(await runnerRes.text()).toContain('/__dome_tier2__/bootstrap.js')

    const dvRes = await fetch(`${srv.sceneOrigin}/dome-video.js`)
    expect(dvRes.status).toBe(200)
    expect(dvRes.headers.get('content-security-policy')).toBe(sceneCsp())

    const htmlRes = await fetch(`${srv.sceneOrigin}/project/a.html`)
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-security-policy')).toBe(sceneCsp())
    expect(await htmlRes.text()).toContain('<script src="/__dome_tier2__/bootstrap.js"></script>')

    expect((await fetch(`${srv.sceneOrigin}/project/a.html`)).status).toBe(200)
    expect((await fetch(`${srv.sceneOrigin}/project/.dome/agent.json`)).status).toBe(404)
    expect((await fetch(`${srv.sceneOrigin}/project/leak.json`)).status).toBe(404)
    expect((await fetch(`${srv.url}/project/.dome/review.json`)).status).toBe(200)
    expect((await fetch(`${srv.sceneOrigin}/index.html`)).status).toBe(404)
    expect((await fetch(`${srv.sceneOrigin}/api/project/state`)).status).toBe(404)
    expect((await fetch(`${srv.sceneOrigin}/project/a.html`, { method: 'POST' })).status).toBe(405)
  })

  test('exposes POST /api/review/inspect and POST /api/review/save with token auth, project checks, and SSE ignore', async () => {
    const { srv, project } = await boot()
    const auth = { 'x-dome-token': srv.token, 'content-type': 'application/json' }

    expect((await fetch(`${srv.url}/api/review/inspect`, { method: 'POST' })).status).toBe(403)
    expect((await fetch(`${srv.url}/api/review/save`, { method: 'POST' })).status).toBe(403)

    const beforeOpen = await fetch(`${srv.url}/api/review/inspect`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({}),
    })
    expect(beforeOpen.status).toBe(400)
    expect((await beforeOpen.json()).error).toContain('No Project open')

    const beforeSave = await fetch(`${srv.url}/api/review/save`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({}),
    })
    expect(beforeSave.status).toBe(400)
    expect((await beforeSave.json()).error).toContain('No Project open')

    await fetch(`${srv.url}/api/tools`, { headers: { 'x-dome-token': srv.token } })
    await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: { 'x-dome-token': srv.token } })
    await expect.poll(() => existsSync(join(project, 'assets.json')), { timeout: 5000 }).toBe(true)

    const ctrl = new AbortController()
    const sseRes = await fetch(`${srv.url}/api/events`, { headers: { 'x-dome-token': srv.token }, signal: ctrl.signal })
    const reader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    let sseText = ''
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          sseText += dec.decode(value, { stream: true })
        }
      } catch {}
    })()

    const inspectRes = await fetch(`${srv.url}/api/review/inspect`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ knobs: { captionY: 66 } }),
    })
    expect(inspectRes.status).toBe(200)
    const inspection = await inspectRes.json()
    expect(inspection.knobs.captionY).toBe(66)
    expect(inspection.variants.map((v: { id: string }) => v.id)).toEqual(['snappy', 'balanced', 'editorial'])

    const saveRes = await fetch(`${srv.url}/api/review/save`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        selectedVariant: 'editorial',
        knobs: inspection.knobs,
        locked: true,
      }),
    })
    expect(saveRes.status).toBe(200)
    const saved = await saveRes.json()
    expect(saved.locked).toBe(true)
    expect(saved.selectedVariant).toBe('editorial')
    expect(existsSync(join(project, '.dome', 'review.json'))).toBe(true)

    // Trigger a visible file save so SSE flushes after review save and verify .dome/review.json was ignored
    writeFileSync(join(project, 'ping.txt'), 'ok')
    await expect.poll(() => sseText.includes('"ping.txt"'), { timeout: 5000 }).toBe(true)
    expect(sseText).not.toContain('review.json')

    const html = await (await fetch(`${srv.url}/`)).text()
    expect(html).toContain('/api/review/inspect')
    expect(html).toContain('/api/review/save')

    ctrl.abort()
    await pump
  })

  test('exposes GET /api/project/health, SSE health events, and upload blocker guidance', async () => {
    const { srv, project } = await boot()
    const auth = { 'x-dome-token': srv.token }

    expect((await fetch(`${srv.url}/api/project/health`)).status).toBe(403)
    const beforeOpen = await fetch(`${srv.url}/api/project/health`, { headers: auth })
    expect(beforeOpen.status).toBe(400)
    expect((await beforeOpen.json()).error).toContain('No Project open')

    await fetch(`${srv.url}/api/tools`, { headers: auth })
    await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: auth })
    await expect.poll(() => existsSync(join(project, 'assets.json')), { timeout: 5000 }).toBe(true)

    const healthy = await (await fetch(`${srv.url}/api/project/health`, { headers: auth })).json()
    expect(healthy.ok).toBe(true)
    expect(healthy.blockers).toEqual([])

    const ctrl = new AbortController()
    const sseRes = await fetch(`${srv.url}/api/events`, { headers: auth, signal: ctrl.signal })
    const reader = sseRes.body!.getReader()
    const dec = new TextDecoder()
    let sseText = ''
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          sseText += dec.decode(value, { stream: true })
        }
      } catch {}
    })()

    // Upload a corrupt mp4 -> returns blocker guidance and emits SSE event: health
    const badUp = await fetch(`${srv.url}/api/files/upload`, {
      method: 'POST',
      headers: { 'x-dome-token': srv.token, 'x-dome-filename': encodeURIComponent('bad-upload.mp4') },
      body: Buffer.from('not-an-mp4'),
    })
    expect(badUp.status).toBe(200)
    const upJson = await badUp.json()
    expect(upJson.name).toBe('bad-upload.mp4')
    expect(upJson.blocker).toContain('bad-upload.mp4 cannot be read')
    await expect.poll(() => sseText.includes('event: health') && sseText.includes('bad-upload.mp4')).toBe(true)

    const sick = await (await fetch(`${srv.url}/api/project/health`, { headers: auth })).json()
    expect(sick.ok).toBe(false)
    expect(sick.blockers.some((b: { file: string }) => b.file === 'bad-upload.mp4')).toBe(true)

    // Removing the corrupt file refreshes health to ok: true
    sseText = ''
    rmSync(join(project, 'bad-upload.mp4'))
    await expect.poll(() => sseText.includes('event: health') && sseText.includes('"ok":true'), { timeout: 5000 }).toBe(true)

    const html = await (await fetch(`${srv.url}/`)).text()
    expect(html).toContain('/api/project/health')
    expect(html).toContain('onHealthChange')

    ctrl.abort()
    await pump
  })

  test('exposes POST /api/project/open-sample and web bridge openSample() with reset and template isolation', async () => {
    const template = mkdtempSync(join(tmpdir(), 'dome-web-sample-src-'))
    cleanups.push(() => rmSync(template, { recursive: true, force: true }))
    writeFileSync(
      join(template, 'project.json'),
      JSON.stringify({ name: 'DOME Sample Promo', size: { w: 1920, h: 1080 }, fps: 30, scenes: ['s1.html'] }),
    )
    writeFileSync(join(template, 's1.html'), '<!doctype html><html><body><canvas id="c" width="1920" height="1080"></canvas></body></html>')
    writeFileSync(join(template, 'brief.md'), 'Sample brief\n')

    const failSrv = await boot({
      sampleFrom: template,
      checkTools: async () => ({ ...PASSING_CHECKS, ffmpeg: false }),
    })
    const beforeSetup = await (
      await fetch(`${failSrv.srv.url}/api/project/open-sample`, {
        method: 'POST',
        headers: { 'x-dome-token': failSrv.srv.token },
      })
    ).json()
    expect(beforeSetup.error).toContain('Install what the Setup window lists first')

    const { srv, dataDir } = await boot({ sampleFrom: template })
    const auth = { 'x-dome-token': srv.token }

    expect((await fetch(`${srv.url}/api/project/open-sample`, { method: 'POST' })).status).toBe(403)

    await fetch(`${srv.url}/api/tools`, { headers: auth })

    const opened = await (await fetch(`${srv.url}/api/project/open-sample`, { method: 'POST', headers: auth })).json()
    expect(opened).toEqual({ reloaded: true })

    const sampleDir = join(dataDir, 'DOME Sample')
    const state = await (await fetch(`${srv.url}/api/project/state`, { headers: auth })).json()
    expect(state.current).toBe(sampleDir)
    expect(state.recent[0]).toBe(sampleDir)

    const projRes = await fetch(`${srv.url}/project/project.json`)
    expect(projRes.status).toBe(200)
    expect((await projRes.json()).name).toBe('DOME Sample Promo')
    await expect.poll(() => existsSync(join(sampleDir, 'assets.json')), { timeout: 5000 }).toBe(true)

    // Source template stayed clean of generated artifacts.
    expect(existsSync(join(template, 'assets.json'))).toBe(false)
    expect(existsSync(join(template, '.dome'))).toBe(false)
    expect(existsSync(join(template, 'notes.json'))).toBe(false)

    // Re-opening resets user edits inside <dataDir>/DOME Sample.
    writeFileSync(join(sampleDir, 'brief.md'), 'USER EDIT\n')
    writeFileSync(join(sampleDir, 'notes.json'), '{"version":1,"next":1,"notes":[]}')
    const reopened = await (await fetch(`${srv.url}/api/project/open-sample`, { method: 'POST', headers: auth })).json()
    expect(reopened).toEqual({ reloaded: true })
    expect(readFileSync(join(sampleDir, 'brief.md'), 'utf8')).toBe('Sample brief\n')
    expect(existsSync(join(sampleDir, 'notes.json'))).toBe(false)

    const html = await (await fetch(`${srv.url}/`)).text()
    expect(html).toContain('/api/project/open-sample')
    expect(html.match(/\bopenSample:/g)).toHaveLength(1)
  })
})

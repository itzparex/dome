import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { appCsp, sceneCsp } from '../main/csp'
import type { Checks } from '../main/setup-checks'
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
    writeFileSync(join(skillFrom, 'SKILL.md'), '# DOME skill\n')
    writeFileSync(join(logoDir, 'dome-32.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(join(project, 'project.json'), JSON.stringify({ name: 'Demo', width: 1280, height: 720, fps: 30, scenes: ['a.html'] }))
    writeFileSync(join(project, 'a.html'), '<!doctype html><html><body>Scene A</body></html>')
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
    expect(csp1).toBe(appCsp({ scriptNonce: nonce1 }))
    expect(html).toContain(`document.documentElement.dataset.platform = 'web'`)
    expect(html).toContain('window')
    expect(html).toContain('/favicon.png')

    const page2 = await fetch(`${srv.url}/`)
    const csp2 = page2.headers.get('content-security-policy') ?? ''
    const html2 = await page2.text()
    const nonce2 = /<script nonce="([^"]+)">/.exec(html2)?.[1]
    expect(nonce2).toBeTruthy()
    expect(nonce2).not.toBe(nonce1)
    expect(csp2).toBe(appCsp({ scriptNonce: nonce2! }))

    const icon = await fetch(`${srv.url}/favicon.png`)
    expect(icon.status).toBe(200)
    expect(icon.headers.get('content-security-policy')).toBe(appCsp())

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
  })

  test('persists theme and handoff agent, handles file uploads, notes, and AI handoff', async () => {
    const { srv, project } = await boot()
    const auth = { 'x-dome-token': srv.token, 'content-type': 'application/json' }

    await fetch(`${srv.url}/api/tools`, { headers: { 'x-dome-token': srv.token } })
    await fetch(`${srv.url}/api/project/choose`, { method: 'POST', headers: { 'x-dome-token': srv.token } })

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
})

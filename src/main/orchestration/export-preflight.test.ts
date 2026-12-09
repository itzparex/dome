// A4 (Slice 3 live wiring): the wired export path, exercised end-to-end through validateProjectExport —
// real readTier1Scenes reading real Project folders, real validateScene, real ingestProject producer. These are
// not the seam module's injected-adapter tests: this proves the call site itself fails closed. Red-first: the
// deliberately broken Scene must refuse the wired path, and a missing manifest must never fall back to { media: [] }.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownWrite } from '../owned-writes'
import { ensureProjectManifest, validateProjectExport } from './export-preflight'

const DESIGN = { w: 1080, h: 1920 }
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dome-preflight-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const write = (name: string, text: string) => writeFileSync(join(dir, name), text)
const projectJson = (scenes: string[]) => write('project.json', JSON.stringify({ size: DESIGN, fps: 30, scenes, audio: [] }))
// The schema suite's valid v0 Scene, copied so a broken fixture differs from valid by exactly one pinned key.
const textPrim = () => ({ id: 'title', kind: 'text', from: 0, to: 4, props: { text: 'Hello', x: 100, y: 100, size: 72, color: '#ffffff' } })
const validScene = (over: Record<string, unknown> = {}) => ({ version: 1, id: 'intro', duration: 4, size: DESIGN, primitives: [textPrim()], ...over })

describe('validateProjectExport — the wired export path fails closed', () => {
  it('refuses an Export whose Tier 1 .json Scene is broken, naming the pinned error code', async () => {
    projectJson(['broken.json'])
    write('broken.json', JSON.stringify(validScene({ version: 2 }))) // bad_version, and nothing else broken
    await expect(validateProjectExport(dir)).rejects.toThrow(/bad_version/)
  })

  it('never falls back to an empty manifest — a missing manifest is a refusal, not a silent pass', async () => {
    await expect(validateProjectExport(dir, async () => null)).rejects.toThrow(/manifest is missing/i)
  })

  it('propagates the producer named error when project.json is malformed', async () => {
    write('project.json', JSON.stringify({ size: { w: 1081, h: 1920 }, fps: 30, scenes: ['a.html'], audio: [] })) // odd size
    await expect(validateProjectExport(dir)).rejects.toThrow(/project\.json/)
  })

  it('passes Tier 2 .html Scenes through untouched — an .html-only Project validates zero Scenes', async () => {
    projectJson(['one.html'])
    write('one.html', '<canvas id="c"></canvas>')
    await expect(validateProjectExport(dir)).resolves.toEqual({ validated: 0 })
  })

  it('fails closed on invalid JSON inside a .json Scene rather than skipping it', async () => {
    projectJson(['bad.json'])
    write('bad.json', '{ this is not valid JSON')
    await expect(validateProjectExport(dir)).rejects.toThrow(/invalid JSON/i)
  })

  it('lets a valid Tier 1 .json Scene through', async () => {
    projectJson(['good.json'])
    write('good.json', JSON.stringify(validScene()))
    await expect(validateProjectExport(dir)).resolves.toEqual({ validated: 1 })
  })

  it('refuses a Tier 1 .json Scene whose size conflicts with the Plan size (size_mismatch)', async () => {
    projectJson(['mismatch.json'])
    write('mismatch.json', JSON.stringify(validScene({ size: { w: 1920, h: 1080 } })))
    await expect(validateProjectExport(dir)).rejects.toThrow(/size_mismatch/)
  })

  it('refuses > 2 Tier 2 escape-hatch Scenes (3 .js, 1 .json + 3 .html, or 3 renderFrame .html) while allowing 2 .js and >=3 legacy renderAt .html', async () => {
    write('a.js', 'export const duration = 3; export function renderFrame() {}')
    write('b.mjs', 'export const duration = 3; export function renderFrame() {}')
    write('c.js', 'export const duration = 3; export function renderFrame() {}')
    projectJson(['a.js', 'b.mjs'])
    await expect(validateProjectExport(dir)).resolves.toEqual({ validated: 0 })

    projectJson(['a.js', 'b.mjs', 'c.js'])
    await expect(validateProjectExport(dir)).rejects.toThrow(/at most 2 Tier 2 escape-hatch Scenes/)

    write('intro.json', JSON.stringify(validScene()))
    write('h1.html', '<canvas id="c" width="1080" height="1920"></canvas><script>window.TOTAL=3;window.renderAt=()=>{}</script>')
    write('h2.html', '<canvas id="c" width="1080" height="1920"></canvas><script>window.TOTAL=3;window.renderAt=()=>{}</script>')
    write('h3.html', '<canvas id="c" width="1080" height="1920"></canvas><script>window.TOTAL=3;window.renderAt=()=>{}</script>')
    projectJson(['intro.json', 'h1.html', 'h2.html', 'h3.html'])
    await expect(validateProjectExport(dir)).rejects.toThrow(/at most 2 Tier 2 escape-hatch Scenes/)

    // Legacy renderAt-only HTML > 2 passes
    projectJson(['h1.html', 'h2.html', 'h3.html'])
    await expect(validateProjectExport(dir)).resolves.toEqual({ validated: 0 })

    // 3 renderFrame HTML scenes fail closed even without any .json or .js
    write('rf1.html', '<canvas id="c"></canvas><script>window.TOTAL=3;window.renderFrame=()=>{}</script>')
    write('rf2.html', '<canvas id="c"></canvas><script>window.TOTAL=3;function renderFrame(){}</script>')
    write('rf3.html', '<canvas id="c"></canvas><script>window.TOTAL=3;renderFrame=()=>{}</script>')
    projectJson(['rf1.html', 'rf2.html', 'rf3.html'])
    await expect(validateProjectExport(dir)).rejects.toThrow(/at most 2 Tier 2 escape-hatch Scenes/)
  })
})

describe('validateProjectExport — A11 one output resolution per plan', () => {
  it('allows exact plan target and proxy target (when allowProxy is true) on an .html-only Project', async () => {
    projectJson(['one.html'])
    write('one.html', '<canvas id="c"></canvas>')
    await expect(validateProjectExport(dir, undefined, { target: { w: 1080, h: 1920 } })).resolves.toEqual({ validated: 0 })
    await expect(validateProjectExport(dir, undefined, { target: { w: 540, h: 960 }, allowProxy: true })).resolves.toEqual({
      validated: 0,
    })
  })

  it('rejects mismatched export targets (1920x1080, 720x1280, or proxy without allowProxy) on an .html-only Project', async () => {
    projectJson(['one.html'])
    write('one.html', '<canvas id="c"></canvas>')
    await expect(validateProjectExport(dir, undefined, { target: { w: 1920, h: 1080 } })).rejects.toThrow(
      'plan: one output resolution per plan — expected 1080x1920, got 1920x1080',
    )
    await expect(validateProjectExport(dir, undefined, { target: { w: 720, h: 1280 } })).rejects.toThrow(
      'plan: one output resolution per plan — expected 1080x1920, got 720x1280',
    )
    await expect(validateProjectExport(dir, undefined, { target: { w: 540, h: 960 } })).rejects.toThrow(
      'plan: one output resolution per plan — expected 1080x1920, got 540x960',
    )
  })

  it('rejects project.json containing multi-output keys (resolutions, outputs, targets, outputSize)', async () => {
    write('one.html', '<canvas id="c"></canvas>')
    for (const [key, value] of [
      ['resolutions', ['720p', '1080p']],
      ['outputs', [{ w: 720, h: 1280 }]],
      ['targets', [{ w: 1920, h: 1080 }]],
      ['outputSize', { w: 720, h: 1280 }],
    ] as const) {
      write('project.json', JSON.stringify({ size: DESIGN, fps: 30, scenes: ['one.html'], audio: [], [key]: value }))
      await expect(validateProjectExport(dir)).rejects.toThrow(
        'plan: one output resolution per plan — expected 1080x1920, got multiple/extra output resolutions in project.json',
      )
    }
  })

  it('still reports manifest-missing first when dir has no project.json even if target opts are passed', async () => {
    await expect(validateProjectExport(dir, async () => null, { target: { w: 720, h: 1280 } })).rejects.toThrow(
      /manifest is missing/i,
    )
  })
})

describe('ensureProjectManifest — fresh on-demand manifest producer', () => {
  it('reads project.json, runs inspectProject, writes assets.json via writeOwned, and returns the manifest', async () => {
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    writeFileSync(join(dir, 'hero.png'), png1x1)
    projectJson(['one.json'])
    write('one.json', JSON.stringify(validScene()))

    const manifest = await ensureProjectManifest(dir)
    expect(manifest.version).toBe(1)
    expect(manifest.project.size).toEqual(DESIGN)
    expect(manifest.media).toEqual([
      expect.objectContaining({ file: 'hero.png', kind: 'image', duration: null, width: 1, height: 1 }),
    ])
    expect(existsSync(join(dir, 'assets.json'))).toBe(true)
    expect(ownWrite(join(dir, 'assets.json'))).toBe(true)
  })

  it('fails closed on missing or invalid project.json and missing scene files without empty fallback', async () => {
    await expect(ensureProjectManifest(dir)).rejects.toThrow(/project\.json/)

    write('project.json', '{not json')
    await expect(ensureProjectManifest(dir)).rejects.toThrow(/project\.json/)

    projectJson(['missing.json'])
    await expect(ensureProjectManifest(dir)).rejects.toThrow(/missing\.json/)
  })
})
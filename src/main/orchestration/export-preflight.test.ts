// A4 (Slice 3 live wiring): the wired export path, exercised end-to-end through validateProjectExport —
// real readTier1Scenes reading real Project folders, real validateScene, real ingestProject producer. These are
// not the seam module's injected-adapter tests: this proves the call site itself fails closed. Red-first: the
// deliberately broken Scene must refuse the wired path, and a missing manifest must never fall back to { media: [] }.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

describe('validateProjectExport — A10 source-gated styles fail closed', () => {
  const ffmpeg = (args: string[], out: string) =>
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], {
      stdio: 'pipe',
      timeout: 30_000,
    })

  it('enforces screen-share-promo video gate across Tier 1/Tier 2 Scenes', async () => {
    write('hook.json', JSON.stringify(validScene()))
    write('project.json', JSON.stringify({ size: DESIGN, fps: 30, style: 'screen-share-promo', scenes: ['hook.json'], audio: [] }))
    await expect(validateProjectExport(dir)).rejects.toThrow(/Cannot export:[\s\S]*\[style_source_gate\]:[\s\S]*video/i)

    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x224466:s=160x90:r=30:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'demo.mp4'))
    write(
      'walk.mjs',
      `export const duration = 3
export async function setup(init) { const v = init.openVideo('demo.mp4'); await v.ready; return { v } }
export async function renderFrame(ctx, s) { ctx.drawImage(await s.data.v.frameAt(s.t), 0, 0, s.width, s.height) }`,
    )
    write('project.json', JSON.stringify({ size: DESIGN, fps: 30, style: 'screen-share-promo', scenes: ['hook.json', 'walk.mjs'], audio: [] }))
    await expect(validateProjectExport(dir)).resolves.toEqual({ validated: 1 })
  }, 60_000)

  it('enforces kinetic-typography audio/text requirement and forbids video footage', async () => {
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=3', '-c:a', 'pcm_s16le'], join(dir, 'music.wav'))
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x12100e:s=160x90:r=30:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'clip.mp4'))
    write('beat.json', JSON.stringify(validScene()))

    // Missing audio
    write('project.json', JSON.stringify({ size: DESIGN, fps: 30, style: 'kinetic-typography', scenes: ['beat.json'], audio: [] }))
    await expect(validateProjectExport(dir)).rejects.toThrow(/Cannot export:[\s\S]*\[style_source_gate\]:[\s\S]*audio/i)

    // Disallowed footage
    write(
      'project.json',
      JSON.stringify({
        size: DESIGN,
        fps: 30,
        style: 'kinetic-typography',
        footage: 'clip.mp4',
        scenes: ['beat.json'],
        audio: [{ file: 'music.wav', start: 0, volume: 1 }],
      }),
    )
    await expect(validateProjectExport(dir)).rejects.toThrow(/Cannot export:[\s\S]*\[style_source_gate\]:[\s\S]*footage/i)

    // Valid audio + typography without video
    write(
      'project.json',
      JSON.stringify({
        size: DESIGN,
        fps: 30,
        style: 'kinetic-typography',
        scenes: ['beat.json'],
        audio: [{ file: 'music.wav', start: 0, volume: 1 }],
      }),
    )
    await expect(validateProjectExport(dir)).resolves.toEqual({ validated: 1 })
  }, 60_000)

  it('enforces aroll-broll-captions voiceover + A-roll + distinct B-roll + captions gates', async () => {
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=3', '-c:a', 'pcm_s16le'], join(dir, 'vo-host.wav'))
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x112233:s=160x90:r=30:d=3.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'aroll.mp4'))
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0xf0a726:s=160x90:r=30:d=3.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'broll.mp4'))

    write(
      'aroll.json',
      JSON.stringify(
        validScene({
          duration: 3,
          primitives: [{ id: 'cap-a', kind: 'text', from: 0, to: 3, props: { text: 'Hello', x: 100, y: 1200, size: 52, color: '#ffffff' } }],
        }),
      ),
    )
    write(
      'project.json',
      JSON.stringify({
        size: DESIGN,
        fps: 30,
        style: 'aroll-broll-captions',
        footage: 'aroll.mp4',
        scenes: ['aroll.json'],
        audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
      }),
    )
    await expect(validateProjectExport(dir)).rejects.toThrow(/Cannot export:[\s\S]*\[style_source_gate\]:[\s\S]*(?:b-roll|distinct)/i)

    write(
      'broll.json',
      JSON.stringify(
        validScene({
          id: 'broll',
          duration: 3,
          primitives: [
            { id: 'vid', kind: 'image', from: 0, to: 3, props: { src: 'broll.mp4', x: 0, y: 0, w: DESIGN.w, h: DESIGN.h } },
            { id: 'cap', kind: 'text', from: 0, to: 3, props: { text: 'Cutaway', x: 90, y: 1200, size: 52, color: '#fff' } },
          ],
        }),
      ),
    )
    write(
      'project.json',
      JSON.stringify({
        size: DESIGN,
        fps: 30,
        style: 'aroll-broll-captions',
        footage: 'aroll.mp4',
        scenes: ['aroll.json', 'broll.json'],
        audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
      }),
    )
    await expect(validateProjectExport(dir)).resolves.toEqual({ validated: 2 })
  }, 60_000)
})

describe('validateProjectExport — ADR 0010 .dome/plan.json runtime pinning', () => {
  const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
  const makePlaybook = (id: string, version: string, lane = 'standard', body = '# Playbook\n\nRule\n') => {
    const contentSha = sha256(Buffer.from(body, 'utf8'))
    const raw = `---\nid: ${id}\nversion: ${version}\ncontent_sha256: ${contentSha}\nlane: ${lane}\ndependencies: ["tier1-json"]\n---\n${body}`
    return { raw, fileSha256: sha256(Buffer.from(raw, 'utf8')) }
  }

  let domeHome: string
  beforeEach(() => {
    domeHome = mkdtempSync(join(tmpdir(), 'dome-preflight-home-'))
  })
  afterEach(() => {
    rmSync(domeHome, { recursive: true, force: true })
  })

  it('allows export with valid pinned .dome/plan.json and rejects missing, tampered, symlinked, or unapproved deep-rnd pins', async () => {
    projectJson(['good.json'])
    write('good.json', JSON.stringify(validScene()))
    const pb = makePlaybook('kinetic-typography', '1.0.0')
    mkdirSync(join(domeHome, 'playbooks'), { recursive: true })
    writeFileSync(join(domeHome, 'playbooks', 'kinetic-typography@1.0.0.md'), pb.raw, 'utf8')

    mkdirSync(join(dir, '.dome'), { recursive: true })
    writeFileSync(
      join(dir, '.dome', 'plan.json'),
      JSON.stringify({
        version: 1,
        lane: 'standard',
        playbooks: [{ id: 'kinetic-typography', version: '1.0.0', sha256: pb.fileSha256 }],
      }),
    )
    await expect(validateProjectExport(dir, undefined, { domeHome })).resolves.toEqual({ validated: 1 })

    // 1-byte tampered playbook -> playbook_pin_mismatch
    writeFileSync(join(domeHome, 'playbooks', 'kinetic-typography@1.0.0.md'), `${pb.raw}!`, 'utf8')
    await expect(validateProjectExport(dir, undefined, { domeHome })).rejects.toThrow(
      /Cannot export:.*\.dome\/plan\.json \[playbook_pin_mismatch\]:/,
    )

    // Missing playbook -> playbook_pin_mismatch
    rmSync(join(domeHome, 'playbooks', 'kinetic-typography@1.0.0.md'))
    await expect(validateProjectExport(dir, undefined, { domeHome })).rejects.toThrow(
      /Cannot export:.*\.dome\/plan\.json \[playbook_pin_mismatch\]:/,
    )

    // Unapproved deep-rnd -> plan_invalid
    writeFileSync(
      join(dir, '.dome', 'plan.json'),
      JSON.stringify({ version: 1, lane: 'deep-rnd', playbooks: [] }),
    )
    await expect(validateProjectExport(dir, undefined, { domeHome })).rejects.toThrow(
      /Cannot export:.*\.dome\/plan\.json \[plan_invalid\]:/,
    )

    // Symlinked .dome/plan.json -> plan_invalid
    writeFileSync(join(domeHome, 'outside-plan.json'), JSON.stringify({ version: 1, playbooks: [] }))
    rmSync(join(dir, '.dome', 'plan.json'))
    symlinkSync(join(domeHome, 'outside-plan.json'), join(dir, '.dome', 'plan.json'))
    await expect(validateProjectExport(dir, undefined, { domeHome })).rejects.toThrow(
      /Cannot export:.*\.dome\/plan\.json \[plan_invalid\]:/,
    )
  })
})
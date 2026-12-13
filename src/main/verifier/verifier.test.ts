import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyProject } from './verifier'

const DESIGN = { w: 1080, h: 1920 }
const HELLO_HTML = resolve('examples/hello/hello.html')
const tempDirs: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const ffmpeg = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], {
    stdio: 'pipe',
    timeout: 30_000,
  })

const writeProject = (dir: string, overrides: Record<string, unknown> = {}) => {
  writeFileSync(
    join(dir, 'project.json'),
    JSON.stringify({ name: 'Verifier Fixture', size: DESIGN, fps: 30, scenes: ['scene-1.html'], audio: [], ...overrides }),
  )
}

const htmlScene = (body: string, head = '') =>
  `<!doctype html><html><body><canvas id="c" width="1080" height="1920"></canvas>${head}<script>${body}</script></body></html>`

const jsonScene = (overrides: Record<string, unknown> = {}) => ({
  version: 1,
  id: 'intro',
  duration: 3,
  size: DESIGN,
  primitives: [
    { id: 'bg', kind: 'rect', from: 0, to: 3, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } },
    { id: 'title', kind: 'text', from: 0, to: 3, props: { text: 'Hello', x: 100, y: 200, size: 72, color: '#ffffff' } },
  ],
  ...overrides,
})

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('verifyProject — passing controls', () => {
  it('passes a valid .html Project including solid non-black video drawing and valid wired audio', async () => {
    const dir = tempDir('dome-verify-pass-html-')
    cpSync(HELLO_HTML, join(dir, 'hello.html'))
    ffmpeg(
      ['-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'],
      join(dir, 'speaker.mp4'),
    )
    writeFileSync(
      join(dir, 'video.html'),
      htmlScene(
        "const g = document.getElementById('c').getContext('2d'); const s = domeVideo('speaker.mp4'); window.TOTAL = 3; window.ready = s.ready; window.renderAt = async (t) => g.drawImage(await s.frameAt(t), 0, 0, 1080, 1920)",
        '<script src="/dome-video.js"></script>',
      ),
    )
    mkdirSync(join(dir, 'vo'))
    ffmpeg(
      ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'libmp3lame', '-q:a', '4'],
      join(dir, 'vo', 'narration.mp3'),
    )
    writeProject(dir, {
      scenes: ['hello.html', 'video.html'],
      audio: [{ file: 'vo/narration.mp3', start: 0, volume: 1 }],
    })

    const report = await verifyProject(dir)

    expect(report.ok).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.manifest).not.toBeNull()
  }, 60_000)

  it('passes a valid Tier 1 .json Project with image primitive and valid audio', async () => {
    const dir = tempDir('dome-verify-pass-json-')
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=540x960', '-frames:v', '1'], join(dir, 'poster.png'))
    ffmpeg(
      ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'libmp3lame', '-q:a', '4'],
      join(dir, 'music.mp3'),
    )
    writeFileSync(
      join(dir, 'scene-1.json'),
      JSON.stringify(
        jsonScene({
          primitives: [
            {
              id: 'grp',
              kind: 'group',
              from: 0,
              to: 3,
              props: {
                children: [
                  { id: 'img', kind: 'image', props: { src: 'poster.png', x: 0, y: 0, w: 540, h: 960 } },
                  { id: 'cap', kind: 'text', props: { text: 'Poster', x: 40, y: 1200, size: 64, color: '#f6f2ea' } },
                ],
              },
            },
          ],
        }),
      ),
    )
    writeProject(dir, {
      scenes: ['scene-1.json'],
      audio: [{ file: 'music.mp3', start: 0, volume: 0.5 }],
    })

    const report = await verifyProject(dir)
    expect(report.ok).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.manifest).not.toBeNull()
  }, 60_000)
})

describe('verifyProject — plan, manifest, and asset failures', () => {
  it('never throws on missing or malformed project.json and emits project_invalid', async () => {
    const missingDir = tempDir('dome-verify-no-proj-')
    const r1 = await verifyProject(missingDir)
    expect(r1).toMatchObject({ ok: false, manifest: null })
    expect(r1.issues).toContainEqual(expect.objectContaining({ code: 'project_invalid', target: 'project.json' }))

    const badJsonDir = tempDir('dome-verify-bad-json-')
    writeFileSync(join(badJsonDir, 'project.json'), '{not json')
    const r2 = await verifyProject(badJsonDir)
    expect(r2).toMatchObject({ ok: false, manifest: null })
    expect(r2.issues).toContainEqual(expect.objectContaining({ code: 'project_invalid', target: 'project.json' }))
  })

  it('flags multi_resolution_plan for forbidden multi-output keys in project.json', async () => {
    for (const [key, value] of [
      ['resolutions', ['720p', '1080p']],
      ['outputs', [{ w: 720, h: 1280 }]],
      ['targets', [{ w: 1920, h: 1080 }]],
      ['outputSize', { w: 720, h: 1280 }],
    ] as const) {
      const dir = tempDir('dome-verify-multires-')
      writeFileSync(join(dir, 'scene-1.json'), JSON.stringify(jsonScene()))
      writeProject(dir, { scenes: ['scene-1.json'], [key]: value })

      const report = await verifyProject(dir)
      expect(report.ok).toBe(false)
      expect(report.issues).toContainEqual(
        expect.objectContaining({ code: 'multi_resolution_plan', target: 'project.json', path: key }),
      )
    }
  }, 60_000)

  it('emits manifest_error without throwing when produceManifest throws or returns null', async () => {
    const dir = tempDir('dome-verify-manifest-err-')
    writeFileSync(join(dir, 'scene-1.json'), JSON.stringify(jsonScene()))
    writeProject(dir, { scenes: ['scene-1.json'] })

    const rNull = await verifyProject(dir, { produceManifest: async () => null })
    expect(rNull).toMatchObject({ ok: false, manifest: null })
    expect(rNull.issues).toContainEqual(expect.objectContaining({ code: 'manifest_error' }))

    const rThrow = await verifyProject(dir, {
      produceManifest: async () => {
        throw new Error('corrupt.mp4: ffprobe failed')
      },
    })
    expect(rThrow).toMatchObject({ ok: false, manifest: null })
    expect(rThrow.issues).toContainEqual(
      expect.objectContaining({ code: 'manifest_error', message: expect.stringMatching(/corrupt\.mp4/) }),
    )
  })

  it('flags missing_asset naming referencedBy when speaker.mp4 referenced by domeVideo is missing', async () => {
    const dir = tempDir('dome-verify-missing-asset-')
    writeFileSync(
      join(dir, 'scene-1.html'),
      htmlScene(
        "const g = document.getElementById('c').getContext('2d'); const s = domeVideo('speaker.mp4'); window.TOTAL = 3; window.ready = s.ready; window.renderAt = async (t) => g.drawImage(await s.frameAt(t), 0, 0, 1080, 1920)",
        '<script src="/dome-video.js"></script>',
      ),
    )
    writeProject(dir, { scenes: ['scene-1.html'] })

    const report = await verifyProject(dir)
    expect(report.ok).toBe(false)
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: 'missing_asset',
        target: 'speaker.mp4',
        message: expect.stringContaining('scene:scene-1.html:domeVideo'),
      }),
    )
  }, 60_000)
})

describe('verifyProject — audio wiring and non-silence', () => {
  it('flags unwired_voiceover when a vo-named audio file is present on disk but absent from project.json.audio', async () => {
    const dir = tempDir('dome-verify-unwired-vo-')
    mkdirSync(join(dir, 'vo'))
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame', '-q:a', '4'], join(dir, 'vo', 'snapflow-vo.mp3'))
    writeFileSync(join(dir, 'scene-1.json'), JSON.stringify(jsonScene()))
    writeProject(dir, { scenes: ['scene-1.json'], audio: [] })

    const report = await verifyProject(dir)
    expect(report.ok).toBe(false)
    expect(report.issues).toContainEqual(
      expect.objectContaining({ code: 'unwired_voiceover', target: 'vo/snapflow-vo.mp3' }),
    )
  }, 60_000)

  it('flags silent_audio for digital silence (anullsrc) and ultra-quiet audio, yet passes a valid 0.2s 440 Hz SFX stinger', async () => {
    const dir = tempDir('dome-verify-audio-silence-')
    mkdirSync(join(dir, 'sfx'))
    // Valid ultra-short 0.2 s 440 Hz SFX stinger (loudnorm yields null due to < 0.4 s length, volumedetect must pass it!)
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.2', '-c:a', 'pcm_s16le'], join(dir, 'sfx', 'ping.wav'))
    writeFileSync(join(dir, 'scene-1.json'), JSON.stringify(jsonScene()))

    // Case 1: 0.2 s SFX stinger alone MUST PASS
    writeProject(dir, {
      scenes: ['scene-1.json'],
      audio: [{ file: 'sfx/ping.wav', start: 0, volume: 1 }],
    })
    const stingerReport = await verifyProject(dir)
    expect(stingerReport.ok).toBe(true)
    expect(stingerReport.issues).toEqual([])
    const pingEntry = stingerReport.manifest?.media.find((m) => m.file === 'sfx/ping.wav')
    expect(pingEntry).toMatchObject({ kind: 'audio', loudnessLufs: null })

    // Case 2: wired anullsrc VO MUST FAIL with silent_audio (and quiet -75 dB audio too)
    mkdirSync(join(dir, 'vo'))
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', '-c:a', 'libmp3lame', '-q:a', '4'], join(dir, 'vo', 'silent-vo.mp3'))
    ffmpeg(
      ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-af', 'volume=-75dB', '-c:a', 'pcm_s16le'],
      join(dir, 'sfx', 'whisper-quiet.wav'),
    )
    writeProject(dir, {
      scenes: ['scene-1.json'],
      audio: [
        { file: 'vo/silent-vo.mp3', start: 0, volume: 1 },
        { file: 'sfx/ping.wav', start: 0.5, volume: 1 },
        { file: 'sfx/whisper-quiet.wav', start: 1, volume: 1 },
      ],
    })
    const silentReport = await verifyProject(dir)
    expect(silentReport.ok).toBe(false)
    expect(silentReport.issues).toContainEqual(expect.objectContaining({ code: 'silent_audio', target: 'vo/silent-vo.mp3' }))
    expect(silentReport.issues).toContainEqual(expect.objectContaining({ code: 'silent_audio', target: 'sfx/whisper-quiet.wav' }))
    expect(silentReport.issues.some((i) => i.target === 'sfx/ping.wav')).toBe(false)
  }, 60_000)
})

describe('verifyProject — Tier 1 .json Scene validation, transitions, and blank checks', () => {
  it('catches tier1_invalid_json, tier1_schema, scene_length, and solo_scene_length', async () => {
    const dir = tempDir('dome-verify-tier1-')
    writeFileSync(join(dir, 'bad-json.json'), '{ broken json')
    writeFileSync(join(dir, 'bad-schema.json'), JSON.stringify(jsonScene({ version: 2, size: { w: 720, h: 1280 } })))
    writeFileSync(join(dir, 'too-short.json'), JSON.stringify(jsonScene({ duration: 1.5, primitives: [{ id: 't', kind: 'text', from: 0, to: 1.5, props: { text: 'Hi', x: 10, y: 10, size: 40, color: '#fff' } }] })))
    writeFileSync(join(dir, 'cramped-mid.json'), JSON.stringify(jsonScene({ duration: 2.5, primitives: [{ id: 't', kind: 'text', from: 0, to: 2.5, props: { text: 'Hi', x: 10, y: 10, size: 40, color: '#fff' } }] })))
    writeFileSync(join(dir, 'good-end.json'), JSON.stringify(jsonScene({ duration: 3.5, primitives: [{ id: 't', kind: 'text', from: 0, to: 3.5, props: { text: 'Hi', x: 10, y: 10, size: 40, color: '#fff' } }] })))

    writeProject(dir, {
      scenes: ['bad-json.json', 'bad-schema.json', 'too-short.json', 'cramped-mid.json', 'good-end.json'],
      transitions: [
        { kind: 'crossfade', duration: 0.5 },
        { kind: 'crossfade', duration: 0.5 },
        { kind: 'crossfade', duration: 0.5 },
        { kind: 'crossfade', duration: 0.5 },
      ],
    })

    const report = await verifyProject(dir)
    expect(report.ok).toBe(false)
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'tier1_invalid_json', target: 'bad-json.json' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'tier1_schema', target: 'bad-schema.json', path: 'version' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'tier1_schema', target: 'bad-schema.json', path: 'size' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'scene_length', target: 'too-short.json' }))
    // cramped-mid.json is 2.5 s (75 F) with 0.5 s in + 0.5 s out -> 1.5 s (45 F) solo < 60 F
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'solo_scene_length', target: 'cramped-mid.json' }))
    expect(report.issues.some((i) => i.target === 'good-end.json')).toBe(false)
  }, 60_000)

  it('flags blank_frame on all-black / transparent Tier 1 .json Scenes', async () => {
    const dir = tempDir('dome-verify-tier1-blank-')
    writeFileSync(
      join(dir, 'all-black.json'),
      JSON.stringify(
        jsonScene({
          primitives: [
            { id: 'bg', kind: 'rect', from: 0, to: 3, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#000000' } },
            { id: 't1', kind: 'text', from: 0, to: 1.5, props: { text: 'Invisible', x: 50, y: 50, size: 48, color: 'rgb(0, 0, 0)' } },
            { id: 't2', kind: 'text', from: 1.5, to: 3, props: { text: 'Clear', x: 50, y: 50, size: 48, color: 'rgba(255, 255, 255, 0)' } },
          ],
        }),
      ),
    )
    writeProject(dir, { scenes: ['all-black.json'] })

    const report = await verifyProject(dir)
    expect(report.ok).toBe(false)
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'all-black.json', path: 'start' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'all-black.json', path: 'middle' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'all-black.json', path: 'end' }))

    // Visible at start/middle [0, 2], black only at end [2, 3]: only end sample is blank.
    writeFileSync(
      join(dir, 'end-black.json'),
      JSON.stringify(
        jsonScene({
          primitives: [
            { id: 't1', kind: 'text', from: 0, to: 2, props: { text: 'Visible', x: 50, y: 50, size: 48, color: '#ffffff' } },
            { id: 'r2', kind: 'rect', from: 2, to: 3, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#000' } },
          ],
        }),
      ),
    )
    writeProject(dir, { scenes: ['end-black.json'] })
    const partial = await verifyProject(dir)
    expect(partial.ok).toBe(false)
    expect(partial.issues.filter((i) => i.code === 'blank_frame').map((i) => i.path)).toEqual(['end'])
  }, 60_000)
})

describe('verifyProject — Tier 2 .html subprocess and pixel blank-frame checks', () => {
  it('flags blank_frame for an empty renderAt = () => {} .html Scene and a solid #000000 .html Scene', async () => {
    const dir = tempDir('dome-verify-html-blank-')
    writeFileSync(join(dir, 'empty.html'), htmlScene('window.TOTAL = 3; window.renderAt = () => {}'))
    writeFileSync(
      join(dir, 'black.html'),
      htmlScene(
        "const g = document.getElementById('c').getContext('2d'); window.TOTAL = 3; window.renderAt = () => { g.fillStyle = '#000000'; g.fillRect(0, 0, 1080, 1920) }",
      ),
    )
    writeProject(dir, { scenes: ['empty.html', 'black.html'] })

    const report = await verifyProject(dir)
    expect(report.ok).toBe(false)
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'empty.html', path: 'start' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'empty.html', path: 'middle' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'empty.html', path: 'end' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'black.html', path: 'start' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'black.html', path: 'middle' }))
    expect(report.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'black.html', path: 'end' }))
  }, 60_000)

  it('catches solo_scene_length violation in .html Scenes via check-scenes.mjs', async () => {
    const dir = tempDir('dome-verify-html-solo-')
    cpSync(HELLO_HTML, join(dir, 'hello-1.html'))
    writeFileSync(
      join(dir, 'cramped.html'),
      htmlScene(
        "const g = document.getElementById('c').getContext('2d'); window.TOTAL = 2.5; window.renderAt = () => { g.fillStyle = '#f0a726'; g.fillRect(0, 0, 1080, 1920) }",
      ),
    )
    cpSync(HELLO_HTML, join(dir, 'hello-3.html'))
    writeProject(dir, {
      scenes: ['hello-1.html', 'cramped.html', 'hello-3.html'],
      transitions: [
        { kind: 'crossfade', duration: 0.5 },
        { kind: 'crossfade', duration: 0.5 },
      ],
    })

    const report = await verifyProject(dir)
    expect(report.ok).toBe(false)
    expect(report.issues).toContainEqual(
      expect.objectContaining({
        code: 'scene_check_failed',
        target: 'cramped.html',
        message: expect.stringMatching(/45.*solo|solo.*45/i),
      }),
    )
    expect(report.issues.some((i) => i.target === 'hello-1.html' || i.target === 'hello-3.html')).toBe(false)

    // Out-of-band 63.5 s Scene with transitions still reports the exact Frame-band string first.
    writeFileSync(
      join(dir, 'long.html'),
      htmlScene(
        "const g = document.getElementById('c').getContext('2d'); window.TOTAL = 63.5; window.renderAt = () => { g.fillStyle = '#f0a726'; g.fillRect(0, 0, 1080, 1920) }",
      ),
    )
    writeProject(dir, {
      scenes: ['hello-1.html', 'long.html'],
      transitions: [{ kind: 'crossfade', duration: 0.5 }],
    })
    const longReport = await verifyProject(dir)
    expect(longReport.ok).toBe(false)
    expect(longReport.issues).toContainEqual(
      expect.objectContaining({
        code: 'scene_check_failed',
        target: 'long.html',
        message: '63.5 s is 1905 Frames; Scenes run 2–6 s (60–180 F)',
      }),
    )
  }, 60_000)

  it('emits checker_unavailable when checkerPath is missing or exits with code 2', async () => {
    const dir = tempDir('dome-verify-no-checker-')
    cpSync(HELLO_HTML, join(dir, 'hello.html'))
    writeProject(dir, { scenes: ['hello.html'] })

    const rMissing = await verifyProject(dir, { checkerPath: join(dir, 'missing-checker.mjs') })
    expect(rMissing.ok).toBe(false)
    expect(rMissing.issues).toContainEqual(expect.objectContaining({ code: 'checker_unavailable' }))

    const exit2Checker = join(dir, 'exit2.mjs')
    const recordedPathFile = join(dir, 'stills-dir.txt')
    writeFileSync(
      exit2Checker,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(recordedPathFile)}, process.argv[3]); console.error("no browser available"); process.exit(2)\n`,
    )
    const rExit2 = await verifyProject(dir, { checkerPath: exit2Checker })
    expect(rExit2.ok).toBe(false)
    expect(rExit2.issues).toContainEqual(
      expect.objectContaining({
        code: 'checker_unavailable',
        message: expect.stringMatching(/no browser available/),
      }),
    )
    const createdStillsDir = readFileSync(recordedPathFile, 'utf8')
    expect(createdStillsDir).toContain('dome-verify-stills-')
    expect(existsSync(createdStillsDir)).toBe(false)
  }, 60_000)

  it('enforces tier2_limit_exceeded for 3 .js/.mjs scenes, 1 .json + 3 .html scenes, and 3 renderFrame .html scenes', async () => {
    const dirJs = tempDir('dome-verify-tier2-js-')
    for (const f of ['a.js', 'b.mjs', 'c.js']) {
      writeFileSync(join(dirJs, f), 'export const duration = 3; export function renderFrame(ctx) { ctx.fillStyle = "#f0a726"; ctx.fillRect(0,0,1080,1920) }')
    }
    writeProject(dirJs, { scenes: ['a.js', 'b.mjs', 'c.js'] })
    const rJs = await verifyProject(dirJs)
    expect(rJs.ok).toBe(false)
    expect(rJs.issues).toContainEqual(expect.objectContaining({ code: 'tier2_limit_exceeded', target: 'project.json' }))

    const dirMixed = tempDir('dome-verify-tier2-mix-')
    writeFileSync(join(dirMixed, 'intro.json'), JSON.stringify(jsonScene()))
    for (const f of ['a.html', 'b.html', 'c.html']) cpSync(HELLO_HTML, join(dirMixed, f))
    writeProject(dirMixed, { scenes: ['intro.json', 'a.html', 'b.html', 'c.html'] })
    const rMixed = await verifyProject(dirMixed)
    expect(rMixed.ok).toBe(false)
    expect(rMixed.issues).toContainEqual(expect.objectContaining({ code: 'tier2_limit_exceeded', target: 'project.json' }))

    const dirRf = tempDir('dome-verify-tier2-rf-')
    for (const f of ['a.html', 'b.html', 'c.html']) {
      writeFileSync(join(dirRf, f), '<canvas id="c"></canvas><script>window.TOTAL = 3; window.renderFrame = () => {}</script>')
    }
    writeProject(dirRf, { scenes: ['a.html', 'b.html', 'c.html'] })
    const rRf = await verifyProject(dirRf)
    expect(rRf.ok).toBe(false)
    expect(rRf.issues).toContainEqual(expect.objectContaining({ code: 'tier2_limit_exceeded', target: 'project.json' }))
  }, 60_000)

  it('verifies .js/.mjs renderFrame Scenes through check-scenes.mjs and catches blank_frame and render errors', async () => {
    const dirPass = tempDir('dome-verify-tier2-pass-')
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=64x64', '-frames:v', '1'], join(dirPass, 'badge.png'))
    writeFileSync(
      join(dirPass, 'fx.mjs'),
      `export const duration = 3
export async function setup({ loadImage }) {
  const img = await loadImage('badge.png')
  return { img }
}
export function renderFrame(ctx, state) {
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(0, 0, state.width, state.height)
  ctx.drawImage(state.data.img, 40, 40, 120, 120)
}
`,
    )
    writeProject(dirPass, { scenes: ['fx.mjs'] })
    const passReport = await verifyProject(dirPass)
    expect(passReport.ok).toBe(true)
    expect(passReport.issues).toEqual([])

    const dirBlank = tempDir('dome-verify-tier2-blank-')
    writeFileSync(join(dirBlank, 'empty.js'), 'export const duration = 3; export function renderFrame() {}')
    writeFileSync(
      join(dirBlank, 'broken.js'),
      'export const duration = 3; export function renderFrame() { throw new Error("tier2 render crash") }',
    )
    writeProject(dirBlank, { scenes: ['empty.js', 'broken.js'] })
    const failReport = await verifyProject(dirBlank)
    expect(failReport.ok).toBe(false)
    expect(failReport.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 'empty.js', path: 'start' }))
    expect(failReport.issues).toContainEqual(
      expect.objectContaining({ code: 'scene_check_failed', target: 'broken.js', message: expect.stringContaining('tier2 render crash') }),
    )
  }, 60_000)

  it('passes a valid .html Scene even when HOME and USERPROFILE are temporarily overridden to a temp directory', async () => {
    const dir = tempDir('dome-verify-temp-home-')
    cpSync(HELLO_HTML, join(dir, 'hello.html'))
    writeProject(dir, { scenes: ['hello.html'] })

    const probeEnvChecker = join(dir, 'probe-env.mjs')
    const recordedEnvFile = join(dir, 'env.json')
    writeFileSync(
      probeEnvChecker,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(recordedEnvFile)}, JSON.stringify({ home: process.env.HOME, userProfile: process.env.USERPROFILE })); console.log('PASS hello.html\\nAll 1 Scenes pass'); process.exit(0)\n`,
    )

    const fakeHome = tempDir('dome-verify-fake-home-')
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    try {
      process.env.HOME = fakeHome
      process.env.USERPROFILE = fakeHome

      const probeReport = await verifyProject(dir, { checkerPath: probeEnvChecker })
      expect(probeReport.ok).toBe(true)
      const childEnv = JSON.parse(readFileSync(recordedEnvFile, 'utf8')) as { home?: string; userProfile?: string }
      const realHome = userInfo().homedir
      expect(childEnv.home).toBe(realHome)
      if (process.platform === 'win32') {
        expect(childEnv.userProfile).toBe(realHome)
      }

      const realReport = await verifyProject(dir)
      expect(realReport.ok).toBe(true)
      expect(realReport.issues).toEqual([])
    } finally {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = prevUserProfile
    }
  }, 60_000)
})

describe('verifyProject — A10 source-gated styles', () => {
  it('flags style_source_gate on screen-share-promo without video and passes when video is wired in Tier 2 .mjs', async () => {
    const dir = tempDir('dome-verify-style-promo-')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=3', '-c:a', 'pcm_s16le'], join(dir, 'vo-promo.wav'))
    writeFileSync(join(dir, 'hook.json'), JSON.stringify(jsonScene()))
    writeProject(dir, {
      style: 'screen-share-promo',
      scenes: ['hook.json'],
      audio: [{ file: 'vo-promo.wav', start: 0, volume: 1 }],
    })
    const failReport = await verifyProject(dir)
    expect(failReport.ok).toBe(false)
    expect(failReport.issues).toContainEqual(
      expect.objectContaining({ code: 'style_source_gate', target: 'project.json', message: expect.stringMatching(/video/i) }),
    )

    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x2266aa:s=160x90:r=30:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'demo.mp4'))
    writeFileSync(
      join(dir, 'walk.mjs'),
      `export const duration = 3
export async function setup(init) { const v = init.openVideo('demo.mp4'); await v.ready; return { v } }
export async function renderFrame(ctx, s) { ctx.drawImage(await s.data.v.frameAt(s.t), 0, 0, s.width, s.height) }`,
    )
    writeProject(dir, {
      style: 'screen-share-promo',
      scenes: ['hook.json', 'walk.mjs'],
      audio: [{ file: 'vo-promo.wav', start: 0, volume: 1 }],
    })
    const passReport = await verifyProject(dir)
    expect(passReport.ok).toBe(true)
    expect(passReport.issues).toEqual([])
  }, 60_000)

  it('flags style_source_gate on kinetic-typography when video is present or audio/text is missing, without duplicating scene_check_failed', async () => {
    const dir = tempDir('dome-verify-style-kinetic-')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=3', '-c:a', 'pcm_s16le'], join(dir, 'music.wav'))
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x44aa88:s=160x90:r=30:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'clip.mp4'))
    writeFileSync(
      join(dir, 'kinetic.mjs'),
      `export const duration = 3
export function renderFrame(ctx, s) {
  ctx.fillStyle = '#12100e'; ctx.fillRect(0, 0, s.width, s.height)
  ctx.fillStyle = '#f0a726'; ctx.font = '700 84px sans-serif'; ctx.fillText('KINETIC', 120, 500)
}`,
    )
    writeProject(dir, {
      style: 'kinetic-typography',
      footage: 'clip.mp4',
      scenes: ['kinetic.mjs'],
      audio: [{ file: 'music.wav', start: 0, volume: 1 }],
    })
    const failReport = await verifyProject(dir)
    expect(failReport.ok).toBe(false)
    expect(failReport.issues.filter((i) => i.code === 'style_source_gate')).toHaveLength(1)
    expect(failReport.issues.some((i) => i.code === 'scene_check_failed' && i.target === 'project.json')).toBe(false)

    writeProject(dir, {
      style: 'kinetic-typography',
      scenes: ['kinetic.mjs'],
      audio: [{ file: 'music.wav', start: 0, volume: 1 }],
    })
    const passReport = await verifyProject(dir)
    expect(passReport.ok).toBe(true)
    expect(passReport.issues).toEqual([])
  }, 60_000)

  it('flags style_source_gate on aroll-broll-captions missing B-roll or voiceover and passes when complete', async () => {
    const dir = tempDir('dome-verify-style-aroll-')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=3', '-c:a', 'pcm_s16le'], join(dir, 'vo-host.wav'))
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x114488:s=160x90:r=30:d=3.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'aroll.mp4'))
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=0xf0a726:s=160x90:r=30:d=3.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dir, 'broll.mp4'))

    writeFileSync(
      join(dir, 's1.json'),
      JSON.stringify(
        jsonScene({
          primitives: [{ id: 'cap', kind: 'text', from: 0, to: 3, props: { text: 'Host speaking', x: 90, y: 1200, size: 54, color: '#f4efe6' } }],
        }),
      ),
    )
    writeProject(dir, {
      style: 'aroll-broll-captions',
      footage: 'aroll.mp4',
      scenes: ['s1.json'],
      audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
    })
    const noBroll = await verifyProject(dir)
    expect(noBroll.ok).toBe(false)
    expect(noBroll.issues).toContainEqual(
      expect.objectContaining({ code: 'style_source_gate', target: 'project.json', message: expect.stringMatching(/b-roll|distinct/i) }),
    )

    writeFileSync(
      join(dir, 's2.json'),
      JSON.stringify(
        jsonScene({
          id: 'broll',
          primitives: [
            { id: 'vid', kind: 'image', from: 0, to: 3, props: { src: 'broll.mp4', x: 0, y: 0, w: DESIGN.w, h: DESIGN.h } },
            { id: 'cap2', kind: 'text', from: 0, to: 3, props: { text: 'B-roll line', x: 90, y: 1200, size: 54, color: '#f4efe6' } },
          ],
        }),
      ),
    )
    writeProject(dir, {
      style: 'aroll-broll-captions',
      footage: 'aroll.mp4',
      scenes: ['s1.json', 's2.json'],
      audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
    })
    const passReport = await verifyProject(dir)
    expect(passReport.ok).toBe(true)
    expect(passReport.issues).toEqual([])
  }, 60_000)

  it('passes visible Tier 1 caption/callout primitives, catches blank black/transparent ones, and rejects project-wide mixed_caption_presets', async () => {
    const dir = tempDir('dome-verify-tier1-presets-')
    const capScene = (id: string, preset: string, color = '#f4efe6', accent = '#f0a726', bg = '#1c1814') =>
      jsonScene({
        id,
        primitives: [
          {
            id: `${id}-cap`,
            kind: 'caption',
            from: 0,
            to: 3,
            props: {
              preset,
              words: [{ word: 'Clean', start: 0, end: 1.5 }, { word: 'frames', start: 1.5, end: 3 }],
              x: 90,
              y: 1200,
              w: 800,
              size: 48,
              color,
              accent,
              bg,
            },
          },
        ],
      })

    writeFileSync(join(dir, 's1.json'), JSON.stringify(capScene('s1', 'pop')))
    writeFileSync(
      join(dir, 's2.json'),
      JSON.stringify(
        jsonScene({
          id: 's2',
          primitives: [
            { id: 'c', kind: 'callout', from: 0, to: 3, props: { title: 'Note', x: 90, y: 300, w: 600, color: '#f4efe6', accent: '#f0a726', bg: '#1c1814' } },
          ],
        }),
      ),
    )
    writeProject(dir, { scenes: ['s1.json', 's2.json'] })
    const passReport = await verifyProject(dir)
    expect(passReport.ok).toBe(true)
    expect(passReport.issues).toEqual([])

    // Mixing 'pop' in s1 and 'karaoke' in s2 must fail with mixed_caption_presets
    writeFileSync(join(dir, 's2.json'), JSON.stringify(capScene('s2', 'karaoke')))
    const mixedReport = await verifyProject(dir)
    expect(mixedReport.ok).toBe(false)
    expect(mixedReport.issues).toContainEqual(
      expect.objectContaining({ code: 'mixed_caption_presets' }),
    )

    // Invisible black-on-black caption must emit blank_frame
    writeFileSync(join(dir, 's1.json'), JSON.stringify(capScene('s1', 'pop', '#000000', '#000000', 'transparent')))
    writeProject(dir, { scenes: ['s1.json'] })
    const blankReport = await verifyProject(dir)
    expect(blankReport.ok).toBe(false)
    expect(blankReport.issues).toContainEqual(expect.objectContaining({ code: 'blank_frame', target: 's1.json' }))
  }, 60_000)
})

describe('verifyProject — ADR 0010 .dome/plan.json pinning and DOME_HOME forwarding', () => {
  const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
  const makePlaybook = (id: string, version: string, lane = 'standard', body = '# Verifier PB\n\nBody\n') => {
    const contentSha = sha256(Buffer.from(body, 'utf8'))
    const raw = `---\nid: ${id}\nversion: ${version}\ncontent_sha256: ${contentSha}\nlane: ${lane}\ndependencies: ["tier1-json"]\n---\n${body}`
    return { raw, fileSha256: sha256(Buffer.from(raw, 'utf8')) }
  }

  it('verifies valid pins with domeHome, flags plan_invalid and playbook_pin_mismatch, and forwards DOME_HOME while deduplicating checker .dome/plan.json fails', async () => {
    const dir = tempDir('dome-verify-plan-proj-')
    const domeHome = tempDir('dome-verify-plan-home-')
    const pb = makePlaybook('screen-share-promo', '1.0.0')
    mkdirSync(join(domeHome, 'playbooks'), { recursive: true })
    writeFileSync(join(domeHome, 'playbooks', 'screen-share-promo@1.0.0.md'), pb.raw, 'utf8')

    writeFileSync(join(dir, 'scene-1.json'), JSON.stringify(jsonScene()))
    writeProject(dir, { scenes: ['scene-1.json'] })

    mkdirSync(join(dir, '.dome'), { recursive: true })
    writeFileSync(
      join(dir, '.dome', 'plan.json'),
      JSON.stringify({
        version: 1,
        lane: 'standard',
        playbooks: [{ id: 'screen-share-promo', version: '1.0.0', sha256: pb.fileSha256 }],
      }),
    )

    const validReport = await verifyProject(dir, { domeHome })
    expect(validReport.ok).toBe(true)
    expect(validReport.issues).toEqual([])

    // 1-byte tamper -> playbook_pin_mismatch
    writeFileSync(join(domeHome, 'playbooks', 'screen-share-promo@1.0.0.md'), `${pb.raw}\n`, 'utf8')
    const tamperReport = await verifyProject(dir, { domeHome })
    expect(tamperReport.ok).toBe(false)
    expect(tamperReport.issues).toContainEqual(
      expect.objectContaining({ code: 'playbook_pin_mismatch', target: '.dome/plan.json' }),
    )

    // Forward DOME_HOME into checker subprocess and deduplicate FAIL .dome/plan.json from Step 5
    cpSync(HELLO_HTML, join(dir, 'hello.html'))
    writeProject(dir, { scenes: ['hello.html'] })
    const envOutputFile = join(dir, 'checker-env.json')
    const stubChecker = join(dir, 'stub-checker.mjs')
    writeFileSync(
      stubChecker,
      `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(envOutputFile)}, JSON.stringify({ domeHome: process.env.DOME_HOME }))
console.log('FAIL .dome/plan.json')
console.log('  duplicate checker failure')
console.log('1 failed')
process.exit(1)
`,
    )
    const dedupReport = await verifyProject(dir, { domeHome, checkerPath: stubChecker })
    expect(dedupReport.ok).toBe(false)
    expect(JSON.parse(readFileSync(envOutputFile, 'utf8'))).toEqual({ domeHome })
    expect(dedupReport.issues.filter((i) => i.target === '.dome/plan.json')).toHaveLength(1)
    expect(dedupReport.issues.some((i) => i.code === 'scene_check_failed' && i.target === '.dome/plan.json')).toBe(false)

    // Symlinked .dome/plan.json -> plan_invalid
    const outsidePlan = join(domeHome, 'outside-plan.json')
    writeFileSync(outsidePlan, JSON.stringify({ version: 1, playbooks: [] }))
    rmSync(join(dir, '.dome', 'plan.json'))
    symlinkSync(outsidePlan, join(dir, '.dome', 'plan.json'))
    writeProject(dir, { scenes: ['scene-1.json'] })
    const symReport = await verifyProject(dir, { domeHome })
    expect(symReport.ok).toBe(false)
    expect(symReport.issues).toContainEqual(expect.objectContaining({ code: 'plan_invalid', target: '.dome/plan.json' }))
  })
})

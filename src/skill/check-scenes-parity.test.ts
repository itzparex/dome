import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SKILL_SRC = resolve('skills/dome')
const REAL_HOME = userInfo().homedir
const NO_GLOBAL = mkdtempSync(join(tmpdir(), 'dome-parity-noglobal-'))

const temps: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function setupStandaloneChecker() {
  const root = makeTemp('dome-parity-skill-')
  cpSync(SKILL_SRC, join(root, 'dome'), { recursive: true })
  return { root, script: join(root, 'dome', 'check-scenes.mjs') }
}

function runChecker(script: string, projectDir: string, cwd: string, extraArgs: string[] = []) {
  const res = spawnSync('node', [script, projectDir, ...extraArgs], {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      HOME: REAL_HOME,
      USERPROFILE: REAL_HOME,
      npm_config_prefix: NO_GLOBAL,
      NODE_PATH: '',
    },
  })
  return { code: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` }
}

const DESIGN = { w: 1080, h: 1920 }

const makeJsonScene = (over: Record<string, unknown> = {}) => ({
  version: 1,
  id: 'scene-1',
  duration: 3,
  size: DESIGN,
  primitives: [
    { id: 'bg', kind: 'rect', from: 0, to: 3, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } },
    { id: 'title', kind: 'text', from: 0, to: 3, props: { text: 'Hello', x: 100, y: 200, size: 72, color: '#f4efe6' } },
  ],
  ...over,
})

function writeProject(dir: string, scenes: Record<string, unknown>, projectOver: Record<string, unknown> = {}) {
  for (const [name, data] of Object.entries(scenes)) {
    writeFileSync(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2))
  }
  writeFileSync(
    join(dir, 'project.json'),
    JSON.stringify({ size: DESIGN, fps: 30, scenes: Object.keys(scenes), ...projectOver }, null, 2),
  )
}

const ffmpeg = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], {
    stdio: 'pipe',
    timeout: 30_000,
  })

describe('check-scenes.mjs — Tier 1 Verifier parity (100% browserless for .json-only projects)', () => {
  it('enforces full closed schema parity: unknown_key, unknown_prop, missing_prop, duplicate_id, bad_range, time_out_of_range, inherited_range, temporal_gap', () => {
    const { root, script } = setupStandaloneChecker()
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['unknown-top.json', makeJsonScene({ extraKey: true }), /unknown_key/],
      [
        'unknown-prim-key.json',
        makeJsonScene({
          primitives: [
            { id: 'bg', kind: 'rect', from: 0, to: 3, opacity: 0.5, props: { x: 0, y: 0, w: 100, h: 100, fill: '#12100e' } },
          ],
        }),
        /unknown_key/,
      ],
      [
        'unknown-prop.json',
        makeJsonScene({
          primitives: [{ id: 't', kind: 'text', from: 0, to: 3, props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff', fill: '#000' } }],
        }),
        /unknown_prop/,
      ],
      [
        'missing-prop.json',
        makeJsonScene({
          primitives: [{ id: 't', kind: 'text', from: 0, to: 3, props: { text: 'Hi', x: 0, y: 0, size: 40 } }],
        }),
        /missing_prop/,
      ],
      [
        'dup-id.json',
        makeJsonScene({
          primitives: [
            { id: 'bg', kind: 'rect', from: 0, to: 3, props: { x: 0, y: 0, w: 100, h: 100, fill: '#12100e' } },
            {
              id: 'grp',
              kind: 'group',
              from: 0,
              to: 3,
              props: { children: [{ id: 'bg', kind: 'text', props: { text: 'Hi', x: 10, y: 10, size: 40, color: '#fff' } }] },
            },
          ],
        }),
        /duplicate_id/,
      ],
      [
        'bad-range.json',
        makeJsonScene({
          primitives: [{ id: 't', kind: 'text', from: 2, to: 1, props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } }],
        }),
        /bad_range/,
      ],
      [
        'out-of-range.json',
        makeJsonScene({
          primitives: [{ id: 't', kind: 'text', from: 0, to: 4, props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } }],
        }),
        /time_out_of_range/,
      ],
      [
        'inherited-range.json',
        makeJsonScene({
          primitives: [
            {
              id: 'grp',
              kind: 'group',
              from: 0,
              to: 3,
              props: {
                children: [{ id: 't', kind: 'text', from: 0, to: 2, props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } }],
              },
            },
          ],
        }),
        /inherited_range/,
      ],
      [
        'temporal-gap.json',
        makeJsonScene({
          primitives: [
            { id: 't1', kind: 'text', from: 0, to: 1, props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } },
            { id: 't2', kind: 'text', from: 2, to: 3, props: { text: 'Bye', x: 0, y: 100, size: 40, color: '#fff' } },
          ],
        }),
        /temporal_gap/,
      ],
    ]

    for (const [name, sceneData, pattern] of cases) {
      const dir = makeTemp('dome-parity-schema-')
      writeProject(dir, { [name]: sceneData })
      const res = runChecker(script, dir, root)
      expect(res.out).not.toContain('Playwright is not installed')
      expect(res.out).not.toContain('Stills (')
      expect(res.code, `${name}:\n${res.out}`).toBe(1)
      expect(res.out, `${name}:\n${res.out}`).toMatch(pattern)
    }
  })

  it('enforces motion, punch-in bounds, parseColor + WCAG < 3.0 low_contrast, bad_words, bad_trim_start, asset_too_short (assets.json & ffprobe), and blank_frame', () => {
    const { root, script } = setupStandaloneChecker()

    // Motion & punch-in & low_contrast & bad_words
    const dirA = makeTemp('dome-parity-presets-')
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=64x64', '-frames:v', '1'], join(dirA, 'still.png'))
    ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=30:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'], join(dirA, 'short.mp4'))

    writeProject(dirA, {
      'clutter.json': makeJsonScene({
        primitives: [
          { id: 't1', kind: 'text', from: 0, to: 3, motion: { preset: 'slide-snap', direction: 'up' }, props: { text: 'A', x: 10, y: 10, size: 40, color: '#fff' } },
          { id: 't2', kind: 'text', from: 0, to: 3, motion: { preset: 'spring-scale' }, props: { text: 'B', x: 10, y: 100, size: 40, color: '#fff' } },
        ],
      }),
      'bad-target.json': makeJsonScene({
        primitives: [{ id: 't', kind: 'text', from: 0, to: 3, motion: { preset: 'punch-in', zoom: 1.2 }, props: { text: 'A', x: 10, y: 10, size: 40, color: '#fff' } }],
      }),
      'bad-punch.json': makeJsonScene({
        primitives: [{ id: 'i', kind: 'image', from: 0, to: 3, motion: { preset: 'punch-in', zoom: 1.8, focusX: 1.2 }, props: { src: 'still.png', x: 0, y: 0, w: 500, h: 500 } }],
      }),
      'low-contrast.json': makeJsonScene({
        primitives: [
          {
            id: 'c',
            kind: 'callout',
            from: 0,
            to: 3,
            props: { title: 'Dim', x: 90, y: 300, w: 600, color: '#1b1815', accent: '#f0a726', bg: 'rgb(18, 16, 14)' },
          },
        ],
      }),
      'bad-words.json': makeJsonScene({
        primitives: [
          {
            id: 'cap',
            kind: 'caption',
            from: 0,
            to: 3,
            props: {
              preset: 'pop',
              words: [
                { word: 'Second', start: 2.0, end: 3.5 },
                { word: 'First', start: 1.0, end: 1.5 },
              ],
              x: 90,
              y: 1200,
              w: 800,
              size: 48,
              color: '#f4efe6',
              accent: '#f0a726',
              bg: '#15120f',
            },
          },
        ],
      }),
      'bad-trim.json': makeJsonScene({
        primitives: [{ id: 'i', kind: 'image', from: 0, to: 3, props: { src: 'still.png', x: 0, y: 0, w: 500, h: 500, trimStart: 0.4 } }],
      }),
      'short-ffprobe.json': makeJsonScene({
        primitives: [{ id: 'v', kind: 'image', from: 0, to: 3, props: { src: 'short.mp4', x: 0, y: 0, w: 500, h: 500 } }],
      }),
      'blank.json': makeJsonScene({
        primitives: [
          { id: 'bg', kind: 'rect', from: 0, to: 3, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#000000' } },
          { id: 'inv', kind: 'text', from: 0, to: 3, props: { text: 'Hidden', x: 50, y: 50, size: 48, color: 'rgba(255,255,255,0)' } },
        ],
      }),
    })

    const resA = runChecker(script, dirA, root)
    expect(resA.code).toBe(1)
    expect(resA.out).toMatch(/excess_motion_clutter/)
    expect(resA.out).toMatch(/bad_motion_target/)
    expect(resA.out).toMatch(/FAIL bad-punch\.json[\s\S]*1\.5/)
    expect(resA.out).toMatch(/low_contrast/)
    expect(resA.out).toMatch(/bad_words/)
    expect(resA.out).toMatch(/bad_trim_start/)
    expect(resA.out).toMatch(/asset_too_short/)
    expect(resA.out).toMatch(/blank_frame/)

    // asset_too_short via assets.json (even with trimStart)
    const dirManifest = makeTemp('dome-parity-manifest-')
    writeFileSync(join(dirManifest, 'clip.mp4'), 'placeholder-bytes')
    writeFileSync(
      join(dirManifest, 'assets.json'),
      JSON.stringify({
        version: 1,
        media: [{ file: 'clip.mp4', kind: 'video', role: 'footage', duration: 3.0 }],
        missing: [],
      }),
    )
    writeProject(dirManifest, {
      's1.json': makeJsonScene({
        duration: 3,
        primitives: [{ id: 'v', kind: 'image', from: 0, to: 3, props: { src: 'clip.mp4', x: 0, y: 0, w: 1080, h: 1920, trimStart: 0.5 } }],
      }),
    })
    const resManifest = runChecker(script, dirManifest, root)
    expect(resManifest.code).toBe(1)
    expect(resManifest.out).toMatch(/asset_too_short/)
  })

  it('catches unwired_voiceover and silent_audio (assets.json loudnessLufs <= -60) under FAIL project.json', () => {
    const { root, script } = setupStandaloneChecker()

    const dir = makeTemp('dome-parity-audio-')
    mkdirSync(join(dir, 'vo'), { recursive: true })
    ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1', '-c:a', 'libmp3lame', '-q:a', '4'], join(dir, 'vo', 'silent-music.mp3'))
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame', '-q:a', '4'], join(dir, 'vo', 'unwired-vo.mp3'))
    writeFileSync(
      join(dir, 'assets.json'),
      JSON.stringify({
        version: 1,
        media: [
          { file: 'vo/silent-music.mp3', kind: 'audio', role: 'music', duration: 1.0, loudnessLufs: -72.5 },
          { file: 'vo/unwired-vo.mp3', kind: 'audio', role: 'voiceover', duration: 1.0, loudnessLufs: -18.0 },
        ],
        missing: [],
      }),
    )
    writeProject(dir, { 's1.json': makeJsonScene() }, { audio: [{ file: 'vo/silent-music.mp3', start: 0, volume: 1 }] })

    const res = runChecker(script, dir, root)
    expect(res.code).toBe(1)
    expect(res.out).toMatch(/FAIL project\.json/)
    expect(res.out).toMatch(/unwired_voiceover/)
    expect(res.out).toMatch(/silent_audio/)
  })

  it('catches escaping audio symlink even without project.style and fails closed when volumedetect cannot read wired audio', () => {
    const { root, script } = setupStandaloneChecker()
    const dir = makeTemp('dome-parity-audio-hygiene-')
    const outside = makeTemp('dome-parity-audio-outside-')
    const outsideWav = join(outside, 'secret.wav')
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le'], outsideWav)

    // Escaping symlink in project.audio without project.style
    execFileSync('ln', ['-s', outsideWav, join(dir, 'escape.wav')])
    // Corrupt/unreadable .wav wired in project.audio without assets.json (volumedetect fails)
    writeFileSync(join(dir, 'corrupt.wav'), 'not a real wav file')
    writeProject(
      dir,
      { 's1.json': makeJsonScene() },
      {
        audio: [
          { file: 'escape.wav', start: 0, volume: 1 },
          { file: 'corrupt.wav', start: 0, volume: 1 },
        ],
      },
    )

    const res = runChecker(script, dir, root)
    expect(res.code).toBe(1)
    expect(res.out).toMatch(/FAIL audio escape\.wav\r?\n {2}.*inside the Project folder/)
    expect(res.out).toMatch(/FAIL project\.json[\s\S]*silent_audio.*corrupt\.wav/)
  })
})

describe('check-scenes.mjs — 7 Anti-Slop Craft Warnings & --strict-craft', () => {
  it('emits WARN [craft:<code>] with exit 0 by default and exit 1 with --strict-craft for all 7 craft warnings', () => {
    const { root, script } = setupStandaloneChecker()

    const makeCraftScene = (id: string, duration: number, words: Array<{ word: string; start: number; end: number }>, capFrom = 0, capTo = duration, extraPrims: unknown[] = []) => ({
      version: 1,
      id,
      duration,
      size: DESIGN,
      primitives: [
        { id: `${id}-bg`, kind: 'rect', from: 0, to: duration, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#0f172a' } },
        {
          id: `${id}-call`,
          kind: 'callout',
          from: 0,
          to: duration,
          props: { title: 'Product Walkthrough Headline', x: 90, y: 300, w: 800, h: 160, color: '#f8fafc', accent: '#38bdf8', bg: '#1e293b' },
        },
        {
          id: `${id}-cap`,
          kind: 'caption',
          from: capFrom,
          to: capTo,
          props: {
            preset: 'pop',
            words,
            x: 90,
            y: 1100,
            w: 800,
            size: 48,
            color: '#f8fafc',
            accent: '#38bdf8',
            bg: '#020617',
          },
        },
        ...extraPrims,
      ],
    })

    // Triggers ALL 7 warnings across 3 metronomic 3.0s scenes with 0.5s crossfades:
    // - clone_layout (s1 & s2 identical layout geometry)
    // - double_text (s1 text overlaps callout / duplicates headline)
    // - frozen_caption (s2 1-word caption sitting 3.0s)
    // - clamped_word (s1 word duration 0.04s < 0.10s)
    // - high_cps (s3 > 17 CPS)
    // - metronome_pacing (3.0, 3.0, 3.0)
    // - crossfade_ghost (s1 & s2 captions 0..3.0 across 0.5s crossfade)
    const dir = makeTemp('dome-parity-craft-')
    writeProject(
      dir,
      {
        's1.json': makeCraftScene(
          's1',
          3.0,
          [
            { word: 'Tiny', start: 0.02, end: 0.06 },
            { word: 'Product', start: 0.10, end: 0.90 },
            { word: 'Walkthrough', start: 0.95, end: 1.90 },
            { word: 'Headline', start: 1.95, end: 2.95 },
          ],
          0,
          3.0,
          [{ id: 's1-dup', kind: 'text', from: 0, to: 3.0, props: { text: 'Product Walkthrough Headline', x: 90, y: 320, size: 52, color: '#f8fafc' } }],
        ),
        's2.json': makeCraftScene(
          's2',
          3.0,
          [{ word: 'FrozenWord', start: 0.10, end: 1.00 }],
          0,
          3.0,
          [{ id: 's2-dup', kind: 'text', from: 0, to: 3.0, props: { text: 'Another headline', x: 90, y: 320, size: 52, color: '#f8fafc' } }],
        ),
        's3.json': makeCraftScene(
          's3',
          3.0,
          [
            { word: 'Supercalifragilisticexpialidocious', start: 0.60, end: 1.20 },
            { word: 'antidisestablishmentarianism', start: 1.25, end: 2.10 },
          ],
          0.55,
          2.30,
        ),
      },
      {
        transitions: [
          { kind: 'crossfade', duration: 0.5 },
          { kind: 'crossfade', duration: 0.5 },
        ],
      },
    )

    const warnRun = runChecker(script, dir, root)
    expect(warnRun.code, warnRun.out).toBe(0)
    for (const code of [
      'clone_layout',
      'double_text',
      'frozen_caption',
      'clamped_word',
      'high_cps',
      'metronome_pacing',
      'crossfade_ghost',
    ]) {
      expect(warnRun.out, `missing ${code} in:\n${warnRun.out}`).toContain(`WARN [craft:${code}]`)
    }

    const strictRun = runChecker(script, dir, root, ['--strict-craft'])
    expect(strictRun.code).toBe(1)
  })

  it('passes hard checks (exit 0) for standalone copied skills/dome against all 4 bundled example projects', () => {
    const { root, script } = setupStandaloneChecker()
    for (const rel of [
      'examples/screen-share-promo',
      'examples/kinetic-typography',
      'examples/aroll-broll-captions',
      'resources/sample-project',
    ]) {
      const res = runChecker(script, resolve(rel), root)
      expect(res.code, `${rel} failed:\n${res.out}`).toBe(0)
    }
  }, 180_000)
})

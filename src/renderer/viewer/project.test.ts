import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseProject, PROJECT_STYLES, type ProjectStyle } from './project'

describe('parseProject', () => {
  it('reads Design size, fps and Scenes', () => {
    expect(parseProject({ size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'] })).toEqual({
      size: { w: 1080, h: 1920 },
      fps: 30,
      scenes: ['scene-1.html'],
      audio: [],
    })
  })

  it('defaults fps to 30', () => {
    expect(parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'] }).fps).toBe(30)
  })

  it('rejects an odd Design size', () => {
    expect(() => parseProject({ size: { w: 1081, h: 1920 }, scenes: ['a.html'] })).toThrow(/even/)
  })

  it('rejects fps other than 30 or 60', () => {
    expect(() => parseProject({ size: { w: 1080, h: 1920 }, fps: 24, scenes: ['a.html'] })).toThrow(/fps/)
  })

  it('rejects Scenes that are not file names', () => {
    expect(() => parseProject({ size: { w: 1080, h: 1920 }, scenes: [{ file: 'a.html' }] })).toThrow(/Scene/)
    expect(() => parseProject({ size: { w: 1080, h: 1920 }, scenes: [''] })).toThrow(/Scene/)
  })

  it('rejects Scenes outside the Project folder', () => {
    for (const bad of ['../index.html', '/index.html', 'a/../../x.html', 'a\\b.html'])
      expect(() => parseProject({ size: { w: 1080, h: 1920 }, scenes: [bad] }), bad).toThrow(/inside the Project/)
    expect(parseProject({ size: { w: 1080, h: 1920 }, scenes: ['scenes/intro.html'] }).scenes).toEqual(['scenes/intro.html'])
  })

  it('reads an optional name', () => {
    expect(parseProject({ name: 'Launch reel', size: { w: 1080, h: 1920 }, scenes: ['a.html'] }).name).toBe('Launch reel')
    expect(parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'] }).name).toBeUndefined()
    expect(() => parseProject({ name: 7, size: { w: 1080, h: 1920 }, scenes: ['a.html'] })).toThrow(/name/)
  })

  it('rejects a Project with no Scenes', () => {
    expect(() => parseProject({ size: { w: 1080, h: 1920 }, scenes: [] })).toThrow(/Scene/)
  })

  it('reads an optional audio list, start in Project time, volume defaulting to 1', () => {
    const audio = [{ file: 'music.mp3', start: 0 }, { file: 'sfx/hit.wav', start: 2.5, volume: 0.4 }]
    expect(parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'], audio }).audio).toEqual([
      { file: 'music.mp3', start: 0, volume: 1 },
      { file: 'sfx/hit.wav', start: 2.5, volume: 0.4 },
    ])
    expect(parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'] }).audio).toEqual([])
  })

  it('rejects invalid audio, naming the key', () => {
    const bad: [unknown, RegExp][] = [
      [{ file: 'a.mp3' }, /audio\[0\]\.start/],
      [{ file: 'a.mp3', start: -1 }, /audio\[0\]\.start/],
      [{ file: 'a.mp3', start: '1' }, /audio\[0\]\.start/],
      [{ file: 'a.mp3', start: 0, volume: 1.5 }, /audio\[0\]\.volume/],
      [{ file: 'a.mp3', start: 0, volume: -0.1 }, /audio\[0\]\.volume/],
      [{ file: 'a.mp3', start: 0, volume: Number.NaN }, /audio\[0\]\.volume/],
      [{ start: 0 }, /audio\[0\]\.file/],
      [{ file: '../a.mp3', start: 0 }, /audio\[0\]\.file.*inside the Project/],
      [{ file: 'C:\\a.mp3', start: 0 }, /audio\[0\]\.file.*inside the Project/],
      ['a.mp3', /audio\[0\]/],
    ]
    for (const [item, msg] of bad)
      expect(() => parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'], audio: [item] }), JSON.stringify(item)).toThrow(msg)
    expect(() => parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'], audio: 'a.mp3' })).toThrow(/"audio"/)
  })

  it('still accepts examples/hello unchanged', () => {
    const json = JSON.parse(readFileSync(resolve(__dirname, '../../../examples/hello/project.json'), 'utf8'))
    expect(parseProject(json)).toEqual({ size: { w: 1080, h: 1920 }, fps: 30, scenes: ['hello.html'], audio: [] })
  })

  it('omits transitions when absent and accepts symmetric crossfades matching scene boundaries', () => {
    const without = parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html', 'b.html'] })
    expect('transitions' in without).toBe(false)

    const oneScene = parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'], transitions: [] })
    expect(oneScene.transitions).toEqual([])

    const valid = parseProject({
      size: { w: 1080, h: 1920 },
      scenes: ['a.html', 'b.html', 'c.html'],
      transitions: [
        { kind: 'crossfade', duration: 0.5 },
        { kind: 'crossfade', duration: 0.75 },
      ],
    })
    expect(valid.transitions).toEqual([
      { kind: 'crossfade', duration: 0.5 },
      { kind: 'crossfade', duration: 0.75 },
    ])
  })

  it('rejects non-array, wrong-length, unsupported, non-positive, or asymmetric transitions', () => {
    const base = { size: { w: 1080, h: 1920 }, scenes: ['a.html', 'b.html', 'c.html'] }
    expect(() => parseProject({ ...base, transitions: 'crossfade' })).toThrow(/transitions/)
    expect(() => parseProject({ ...base, transitions: null })).toThrow(/transitions/)
    expect(() => parseProject({ ...base, transitions: [{ kind: 'crossfade', duration: 0.5 }] })).toThrow(/transitions/)
    expect(() =>
      parseProject({
        ...base,
        transitions: [
          { kind: 'crossfade', duration: 0.5 },
          { kind: 'crossfade', duration: 0.5 },
          { kind: 'crossfade', duration: 0.5 },
        ],
      }),
    ).toThrow(/transitions/)

    const badItems: [unknown, RegExp][] = [
      [null, /transitions\[0\]/],
      [['crossfade', 0.5], /transitions\[0\]/],
      [{ kind: 'wipe', duration: 0.5 }, /transitions\[0\]\.kind/],
      [{ kind: 'slide', duration: 0.5 }, /transitions\[0\]\.kind/],
      [{ kind: 'crossfade', duration: 0 }, /transitions\[0\]\.duration/],
      [{ kind: 'crossfade', duration: -0.5 }, /transitions\[0\]\.duration/],
      [{ kind: 'crossfade', duration: Number.NaN }, /transitions\[0\]\.duration/],
      [{ kind: 'crossfade', duration: Number.POSITIVE_INFINITY }, /transitions\[0\]\.duration/],
      [{ kind: 'crossfade', duration: '0.5' }, /transitions\[0\]\.duration/],
      [{ kind: 'crossfade', duration: 0.5, inDuration: 0.2 }, /transitions\[0\]/],
      [{ kind: 'crossfade', duration: 0.5, outDuration: 0.3 }, /transitions\[0\]/],
      [{ kind: 'crossfade', duration: 0.5, direction: 'left' }, /transitions\[0\]/],
      [{ kind: 'crossfade', duration: 0.5, easing: 'ease-in' }, /transitions\[0\]/],
    ]
    for (const [bad, msg] of badItems) {
      expect(
        () => parseProject({ ...base, transitions: [bad, { kind: 'crossfade', duration: 0.5 }] }),
        JSON.stringify(bad),
      ).toThrow(msg)
    }
  })

  it('omits footage when absent and accepts a relative footage path inside the Project folder', () => {
    const without = parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'] })
    expect('footage' in without).toBe(false)

    expect(parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'], footage: 'speaker.mp4' }).footage).toBe('speaker.mp4')
    expect(parseProject({ size: { w: 1080, h: 1920 }, scenes: ['a.html'], footage: 'clips/speaker.mp4' }).footage).toBe(
      'clips/speaker.mp4',
    )
  })

  it('rejects invalid or escaping footage values', () => {
    const base = { size: { w: 1080, h: 1920 }, scenes: ['a.html'] }
    for (const bad of ['', '   ', null, 42, { file: 'a.mp4' }, ['a.mp4']]) {
      expect(() => parseProject({ ...base, footage: bad }), JSON.stringify(bad)).toThrow(
        'project.json: "footage" must name a video file',
      )
    }
    for (const bad of ['../clip.mp4', '/clip.mp4', 'a/../../x.mp4', 'a\\b.mp4', 'C:\\clip.mp4']) {
      expect(() => parseProject({ ...base, footage: bad }), bad).toThrow(
        `project.json: footage "${bad}" must be a file inside the Project folder`,
      )
    }
  })

  it('enforces at most 2 Tier 2 escape-hatch Scenes while keeping legacy HTML-only projects valid', () => {
    const base = { size: { w: 1080, h: 1920 }, fps: 30 }
    expect(parseProject({ ...base, scenes: ['intro.json', 'fx1.js', 'fx2.mjs'] }).scenes).toEqual([
      'intro.json',
      'fx1.js',
      'fx2.mjs',
    ])
    expect(parseProject({ ...base, scenes: ['a.html', 'b.html', 'c.html', 'd.html'] }).scenes).toEqual([
      'a.html',
      'b.html',
      'c.html',
      'd.html',
    ])

    expect(() => parseProject({ ...base, scenes: ['a.js', 'b.mjs', 'c.js'] })).toThrow(
      'project.json: at most 2 Tier 2 escape-hatch Scenes are allowed per video (found 3: a.js, b.mjs, c.js)',
    )
    expect(() => parseProject({ ...base, scenes: ['intro.json', 'a.html', 'b.html', 'c.html'] })).toThrow(
      'project.json: at most 2 Tier 2 escape-hatch Scenes are allowed per video (found 3: a.html, b.html, c.html)',
    )
  })

  it('omits style when absent and accepts the three closed ProjectStyle slugs', () => {
    expect(PROJECT_STYLES).toEqual(['screen-share-promo', 'kinetic-typography', 'aroll-broll-captions'])
    const base = { size: { w: 1080, h: 1920 }, scenes: ['a.json'] }
    const without = parseProject(base)
    expect('style' in without).toBe(false)

    for (const style of PROJECT_STYLES) {
      const parsed = parseProject({ ...base, style })
      const typed: ProjectStyle | undefined = parsed.style
      expect(typed).toBe(style)
    }
  })

  it('rejects unknown or non-string style values fail-closed', () => {
    const base = { size: { w: 1080, h: 1920 }, scenes: ['a.json'] }
    for (const bad of ['', '3d-cgi', 'anime', 'watercolor', null, 42, ['kinetic-typography']]) {
      expect(() => parseProject({ ...base, style: bad }), JSON.stringify(bad)).toThrow(
        `project.json: "style" must be one of ${PROJECT_STYLES.join(', ')}, got ${JSON.stringify(bad)}`,
      )
    }
  })
})

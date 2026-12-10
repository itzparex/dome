// #64: fail-closed Tier 1 scene schema. Pure and hermetic — no DOM, no ffmpeg, no network;
// the manifest is data, carried here as a minimal fixture so the suite is not blocked on #63's wiring.
import { describe, expect, it } from 'vitest'
import type { MediaEntry } from '../../main/doctor/doctor'
import { validateScene } from './scene-schema'

const DESIGN = { w: 1080, h: 1920 }
// Fixtures are real MediaEntry values — the producer's landed union — so the suite type-checks against the
// same #63 contract the runtime caller does. validateScene reads only file/kind/duration; the remaining
// union fields are neutral defaults. Stills: duration null, present not omitted (@whatsapp2's pin).
const still = (file: string): MediaEntry => ({
  file, kind: 'image', role: 'footage', referencedBy: [], duration: null, width: null, height: null, codec: null,
})
const clip = (file: string, duration: number | null): MediaEntry => ({
  file, kind: 'video', role: 'footage', referencedBy: [], duration, width: null, height: null, fps: null,
  frameRateMode: 'cfr', codec: null, pixFmt: null, color: { space: null, transfer: null, primaries: null }, dv: false, hdr: false,
})
const manifest: { media: MediaEntry[] } = {
  media: [still('shot.png'), clip('clip.mp4', 10), clip('four.mp4', 4), clip('short.mp4', 2)],
}
const ctx = { size: DESIGN, manifest }

const textPrim = (over: Record<string, unknown> = {}) => ({
  id: 'title',
  kind: 'text',
  from: 0,
  to: 4,
  props: { text: 'Hello', x: 100, y: 100, size: 72, color: '#ffffff' },
  ...over,
})
const scene = (over: Record<string, unknown> = {}) => ({
  version: 1,
  id: 'intro',
  duration: 4,
  size: DESIGN,
  primitives: [textPrim()],
  ...over,
})
const codes = (r: ReturnType<typeof validateScene>) => (r.ok ? [] : r.errors.map((e) => e.code))
const paths = (r: ReturnType<typeof validateScene>) => (r.ok ? [] : r.errors.map((e) => e.path))

describe('validateScene — the happy path', () => {
  it('passes a valid v0 Scene and returns it as value', () => {
    const s = scene()
    const r = validateScene(s, ctx)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toEqual(s)
  })

  it('passes a group whose children inherit the group range', () => {
    const s = scene({
      primitives: [
        {
          id: 'wrap',
          kind: 'group',
          from: 0,
          to: 4,
          props: {
            children: [
              { id: 't', kind: 'text', props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } },
              { id: 'r', kind: 'rect', props: { x: 0, y: 0, w: 100, h: 50, fill: '#000' } },
            ],
          },
        },
      ],
    })
    expect(validateScene(s, ctx).ok).toBe(true)
  })

  it('passes an image primitive whose asset is a still or a covering video', () => {
    for (const src of ['shot.png', 'clip.mp4']) {
      const s = scene({
        primitives: [{ id: 'img', kind: 'image', from: 0, to: 4, props: { src, x: 0, y: 0, w: 1080, h: 1920 } }],
      })
      expect(validateScene(s, ctx).ok, src).toBe(true)
    }
  })

  it('judges video coverage by the primitive length, not its absolute end', () => {
    // [2,5] is a 3 s primitive; the 4 s clip covers it even though 4 < 5 (fix 1, #64 review).
    const s = scene({
      duration: 5,
      primitives: [
        textPrim({ to: 5 }),
        { id: 'img', kind: 'image', from: 2, to: 5, props: { src: 'four.mp4', x: 0, y: 0, w: 10, h: 10 } },
      ],
    })
    expect(validateScene(s, ctx).ok).toBe(true)
  })
})

describe('validateScene — the ticket #64 failure cases, each with a path', () => {
  it('rejects an unknown kind', () => {
    const r = validateScene(scene({ primitives: [textPrim({ kind: 'video' })] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].kind', code: 'unknown_kind' }))
    }
  })

  it('rejects an unknown props key (fail-closed, text with rect fill)', () => {
    const p = textPrim({ props: { text: 'Hello', x: 1, y: 1, size: 2, color: '#fff', fill: '#000' } })
    const r = validateScene(scene({ primitives: [p] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(paths(r)).toContain('primitives[0].props.fill')
  })

  it('rejects a missing required prop', () => {
    const p = textPrim({ props: { text: 'Hello', x: 1, y: 1, size: 2 } })
    const r = validateScene(scene({ primitives: [p] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].props.color', code: 'missing_prop' }))
  })

  it('rejects from >= to', () => {
    const r = validateScene(scene({ primitives: [textPrim({ from: 3, to: 3 })] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(codes(r)).toContain('bad_range')
  })

  it('rejects time beyond duration', () => {
    const r = validateScene(scene({ primitives: [textPrim({ to: 5 })] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].to', code: 'time_out_of_range' }))
  })

  it('rejects a size mismatch vs the Project Design size', () => {
    const r = validateScene(scene({ size: { w: 720, h: 1280 } }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ path: 'size', code: 'size_mismatch' }))
  })

  it('rejects a missing image.src', () => {
    const p = { id: 'img', kind: 'image', from: 0, to: 4, props: { x: 0, y: 0, w: 10, h: 10 } }
    const r = validateScene(scene({ primitives: [p] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].props.src', code: 'missing_prop' }))
  })

  it('rejects an asset whose duration is shorter than the primitive', () => {
    const p = { id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'short.mp4', x: 0, y: 0, w: 10, h: 10 } }
    const r = validateScene(scene({ primitives: [p] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].props.src', code: 'asset_too_short' }))
  })

  it('names the primitive length in the too-short message', () => {
    const s = scene({
      duration: 5,
      primitives: [
        textPrim({ to: 5 }),
        { id: 'img', kind: 'image', from: 2, to: 5, props: { src: 'short.mp4', x: 0, y: 0, w: 10, h: 10 } },
      ],
    })
    const r = validateScene(s, ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.find((e) => e.code === 'asset_too_short')!.message).toMatch(/3 s/)
  })

  it('rejects a temporal gap with the gap range named', () => {
    const a = textPrim({ to: 2 })
    const b = textPrim({ id: 'second', from: 3 })
    const r = validateScene(scene({ primitives: [a, b] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      const gap = r.errors.find((e) => e.code === 'temporal_gap')
      expect(gap).toBeDefined()
      expect(gap!.message).toMatch(/2/)
      expect(gap!.message).toMatch(/3/)
    }
  })

  it('rejects an empty group', () => {
    const p = { id: 'wrap', kind: 'group', from: 0, to: 4, props: { children: [] } }
    const r = validateScene(scene({ primitives: [p] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].props.children', code: 'empty_group' }))
  })
})

describe('validateScene — fail-closed edges beyond the listed cases', () => {
  it('rejects a group child that declares its own range (children inherit)', () => {
    const p = {
      id: 'wrap',
      kind: 'group',
      from: 0,
      to: 4,
      props: { children: [{ id: 't', kind: 'text', from: 1, to: 2, props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } }] },
    }
    const r = validateScene(scene({ primitives: [p] }), ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(codes(r)).toContain('inherited_range')
  })

  it('rejects unknown keys on the primitive object itself, nested included', () => {
    const r1 = validateScene(scene({ primitives: [textPrim({ opacity: 0.5 })] }), ctx)
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].opacity', code: 'unknown_key' }))
    const p = {
      id: 'wrap',
      kind: 'group',
      from: 0,
      to: 4,
      props: { children: [{ id: 't', kind: 'text', opacity: 1, props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } }] },
    }
    const r2 = validateScene(scene({ primitives: [p] }), ctx)
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(paths(r2)).toContain('primitives[0].props.children[0].opacity')
  })

  it('rejects an image src outside the Project folder and one unwired in the manifest', () => {
    for (const [src, code] of [['../x.png', 'bad_src'], ['/abs.png', 'bad_src'], ['ghost.png', 'missing_asset']] as const) {
      const p = { id: 'img', kind: 'image', from: 0, to: 4, props: { src, x: 0, y: 0, w: 10, h: 10 } }
      const r = validateScene(scene({ primitives: [p] }), ctx)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors).toContainEqual(expect.objectContaining({ path: 'primitives[0].props.src', code }))
    }
  })

  it('rejects duplicate primitive ids, nested included', () => {
    const s = scene({
      primitives: [
        textPrim(),
        {
          id: 'wrap',
          kind: 'group',
          from: 0,
          to: 4,
          props: { children: [{ id: 'title', kind: 'text', props: { text: 'Hi', x: 0, y: 0, size: 40, color: '#fff' } }] },
        },
      ],
    })
    const r = validateScene(s, ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(codes(r)).toContain('duplicate_id')
  })

  it('rejects unknown top-level keys and a wrong version', () => {
    const r1 = validateScene(scene({ palette: 'amber' }), ctx)
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.errors).toContainEqual(expect.objectContaining({ path: 'palette', code: 'unknown_key' }))
    const r2 = validateScene(scene({ version: 2 }), ctx)
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(codes(r2)).toContain('bad_version')
  })

  it('rejects a scene that is not an object, without short-circuiting shape errors', () => {
    for (const bad of [null, [], 'scene', 7]) {
      const r = validateScene(bad, ctx)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(codes(r)).toEqual(['not_object'])
    }
  })

  it('collects every error, sorted by path, no first-error short-circuit', () => {
    const s = scene({
      duration: 4,
      primitives: [
        textPrim({ kind: 'spin', to: 9 }), // unknown kind + time beyond duration
        textPrim({ id: 'other', props: { x: 1 } }), // missing text/size/color + unknown... (props missing)
      ],
    })
    const r = validateScene(s, ctx)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.length).toBeGreaterThan(2)
      const sorted = [...r.errors].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      expect(r.errors).toEqual(sorted)
      for (const e of r.errors) {
        expect(typeof e.path).toBe('string')
        expect(typeof e.code).toBe('string')
        expect(typeof e.message).toBe('string')
      }
    }
  })
})

describe('validateScene — Wave 8 Tier 1 presets (motion, trimStart, caption, callout, anti-clutter)', () => {
  const words = [
    { word: 'Build', start: 0.1, end: 0.8 },
    { word: 'faster', start: 0.9, end: 1.6, emphasis: true },
    { word: 'today.', start: 1.7, end: 2.8 },
  ]

  const captionPrim = (over: Record<string, unknown> = {}, propsOver: Record<string, unknown> = {}) => ({
    id: 'cap-1',
    kind: 'caption',
    from: 0,
    to: 4,
    props: {
      preset: 'pop',
      words,
      x: 90,
      y: 1200,
      w: 800,
      size: 48,
      color: '#f4efe6',
      accent: '#f0a726',
      bg: 'rgba(21, 18, 15, 0.94)',
      align: 'center',
      ...propsOver,
    },
    ...over,
  })

  const calloutPrim = (over: Record<string, unknown> = {}, propsOver: Record<string, unknown> = {}) => ({
    id: 'call-1',
    kind: 'callout',
    from: 0,
    to: 4,
    props: {
      title: 'SHIP FASTER',
      subtitle: 'Single-resolution lock',
      badge: 'NEW',
      x: 90,
      y: 300,
      w: 760,
      h: 140,
      color: '#f4efe6',
      accent: '#f0a726',
      bg: '#1c1814',
      ...propsOver,
    },
    ...over,
  })

  it('passes valid caption, callout, motion (including group children), and video trimStart', () => {
    for (const preset of ['pop', 'highlight', 'karaoke', 'kinetic-stack', 'keyword-emphasis', 'editorial'] as const) {
      const s = scene({
        duration: 4,
        primitives: [
          {
            id: 'vid',
            kind: 'image',
            from: 0,
            to: 4,
            props: { src: 'clip.mp4', x: 0, y: 0, w: 1080, h: 1920, trimStart: 2.5 },
            motion: { preset: 'punch-in', zoom: 1.25, focusX: 0.5, focusY: 0.4 },
          },
          calloutPrim({ motion: { preset: 'slide-snap', direction: 'left' } }),
          {
            id: 'grp',
            kind: 'group',
            from: 0,
            to: 4,
            motion: { preset: 'pop' },
            props: {
              children: [
                {
                  id: 'child-cap',
                  kind: 'caption',
                  props: { preset, words, x: 90, y: 1200, w: 800, size: 44, color: '#ffffff', accent: '#f0a726' },
                },
              ],
            },
          },
        ],
      })
      expect(validateScene(s, ctx).ok, preset).toBe(true)
    }

    // Allows zero trimStart on still images and omitted optional props on callout/caption/motion
    const minimal = scene({
      primitives: [
        { id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'shot.png', x: 0, y: 0, w: 400, h: 400, trimStart: 0 }, motion: { preset: 'spring-scale' } },
        { id: 'call', kind: 'callout', from: 0, to: 4, props: { title: 'Hi', x: 90, y: 300, w: 500, color: '#fff', accent: '#f0a726', bg: '#12100e' } },
        { id: 'cap', kind: 'caption', from: 0, to: 4, props: { preset: 'editorial', words: [{ word: 'One', start: 0, end: 2 }], x: 90, y: 1100, w: 800, size: 40, color: '#fff', accent: '#f0a726' } },
      ],
    })
    expect(validateScene(minimal, ctx).ok).toBe(true)
  })

  it('rejects motion validation errors: unknown_preset, bad_direction, bad_motion_target, zoom/focus bounds, and unknown_prop', () => {
    const badPreset = validateScene(scene({ primitives: [textPrim({ motion: { preset: 'wobble' } })] }), ctx)
    expect(codes(badPreset)).toContain('unknown_preset')

    const badDir = validateScene(scene({ primitives: [textPrim({ motion: { preset: 'slide-snap', direction: 'diagonal' } })] }), ctx)
    expect(codes(badDir)).toContain('bad_direction')

    const badTarget = validateScene(scene({ primitives: [textPrim({ motion: { preset: 'punch-in', zoom: 1.2 } })] }), ctx)
    expect(codes(badTarget)).toContain('bad_motion_target')

    const extraPop = validateScene(scene({ primitives: [textPrim({ motion: { preset: 'pop', direction: 'up' } })] }), ctx)
    expect(codes(extraPop)).toContain('unknown_prop')

    const extraSpring = validateScene(scene({ primitives: [textPrim({ motion: { preset: 'spring-scale', zoom: 1.1 } })] }), ctx)
    expect(codes(extraSpring)).toContain('unknown_prop')

    const badZoomLow = validateScene(
      scene({
        primitives: [{ id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'shot.png', x: 0, y: 0, w: 100, h: 100 }, motion: { preset: 'punch-in', zoom: 1.0 } }],
      }),
      ctx,
    )
    expect(badZoomLow.ok).toBe(false)

    const badZoomHigh = validateScene(
      scene({
        primitives: [{ id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'shot.png', x: 0, y: 0, w: 100, h: 100 }, motion: { preset: 'punch-in', zoom: 1.6 } }],
      }),
      ctx,
    )
    expect(badZoomHigh.ok).toBe(false)

    const badFocus = validateScene(
      scene({
        primitives: [{ id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'shot.png', x: 0, y: 0, w: 100, h: 100 }, motion: { preset: 'punch-in', focusX: 1.2 } }],
      }),
      ctx,
    )
    expect(badFocus.ok).toBe(false)
  })

  it('rejects bad_trim_start on stills or negative values and enforces trimStart + length on video assets', () => {
    const stillTrim = validateScene(
      scene({ primitives: [{ id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'shot.png', x: 0, y: 0, w: 100, h: 100, trimStart: 0.5 } }] }),
      ctx,
    )
    expect(codes(stillTrim)).toContain('bad_trim_start')

    const negTrim = validateScene(
      scene({ primitives: [{ id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'clip.mp4', x: 0, y: 0, w: 100, h: 100, trimStart: -1 } }] }),
      ctx,
    )
    expect(codes(negTrim)).toContain('bad_trim_start')

    // four.mp4 is 4s; trimStart 1.5 + length 3 = 4.5s > 4s -> asset_too_short
    const tooShortWithTrim = validateScene(
      scene({
        duration: 3,
        primitives: [{ id: 'img', kind: 'image', from: 0, to: 3, props: { src: 'four.mp4', x: 0, y: 0, w: 100, h: 100, trimStart: 1.5 } }],
      }),
      ctx,
    )
    expect(codes(tooShortWithTrim)).toContain('asset_too_short')
  })

  it('rejects invalid caption words (even inside a group!), unknown_preset, unknown_prop, and low_contrast', () => {
    const badWordsOrder = validateScene(
      scene({
        primitives: [
          captionPrim({}, {
            words: [
              { word: 'Second', start: 2, end: 3 },
              { word: 'First', start: 1, end: 2 },
            ],
          }),
        ],
      }),
      ctx,
    )
    expect(codes(badWordsOrder)).toContain('bad_words')

    // Group child MUST still validate word.end <= scene.duration via walk.duration
    const groupWordPastDuration = validateScene(
      scene({
        duration: 4,
        primitives: [
          {
            id: 'grp',
            kind: 'group',
            from: 0,
            to: 4,
            props: {
              children: [
                {
                  id: 'cap',
                  kind: 'caption',
                  props: {
                    preset: 'pop',
                    words: [{ word: 'Late', start: 2, end: 4.5 }],
                    x: 90,
                    y: 1200,
                    w: 800,
                    size: 48,
                    color: '#ffffff',
                    accent: '#f0a726',
                  },
                },
              ],
            },
          },
        ],
      }),
      ctx,
    )
    expect(codes(groupWordPastDuration)).toContain('bad_words')

    const extraWordKey = validateScene(
      scene({
        primitives: [captionPrim({}, { words: [{ word: 'Hi', start: 0, end: 1, bogus: true }] })],
      }),
      ctx,
    )
    expect(codes(extraWordKey)).toContain('bad_words')

    const badCapPreset = validateScene(scene({ primitives: [captionPrim({}, { preset: 'bounce' })] }), ctx)
    expect(codes(badCapPreset)).toContain('unknown_preset')

    const lowContrastCap = validateScene(
      scene({
        primitives: [captionPrim({}, { color: '#1b1815', bg: '#12100e' })],
      }),
      ctx,
    )
    expect(codes(lowContrastCap)).toContain('low_contrast')

    // Translucent caption bg (alpha < 0.5) does not trigger low_contrast
    const lowAlphaCap = validateScene(
      scene({
        primitives: [captionPrim({}, { color: '#1b1815', bg: 'rgba(18, 16, 14, 0.3)' })],
      }),
      ctx,
    )
    expect(codes(lowAlphaCap)).not.toContain('low_contrast')

    const lowContrastCallout = validateScene(
      scene({
        primitives: [calloutPrim({}, { color: '#1d1915', bg: 'rgb(18, 16, 14)' })],
      }),
      ctx,
    )
    expect(codes(lowContrastCallout)).toContain('low_contrast')

    const unknownCalloutProp = validateScene(
      scene({
        primitives: [calloutPrim({}, { extra: 1 })],
      }),
      ctx,
    )
    expect(codes(unknownCalloutProp)).toContain('unknown_prop')
  })

  it('enforces Scene anti-clutter: mixed_caption_presets and excess_motion_clutter (allowing pop alongside 1 other entrance)', () => {
    const mixedCaptions = validateScene(
      scene({
        primitives: [
          captionPrim({ id: 'c1', from: 0, to: 2 }, { preset: 'pop', words: [{ word: 'One', start: 0, end: 1.5 }] }),
          captionPrim({ id: 'c2', from: 2, to: 4 }, { preset: 'karaoke', words: [{ word: 'Two', start: 2.1, end: 3.5 }] }),
        ],
      }),
      ctx,
    )
    expect(codes(mixedCaptions)).toContain('mixed_caption_presets')

    const clutterMotion = validateScene(
      scene({
        primitives: [
          textPrim({ id: 't1', from: 0, to: 4, motion: { preset: 'slide-snap', direction: 'up' } }),
          calloutPrim({ id: 'c1', from: 0, to: 4, motion: { preset: 'spring-scale' } }),
        ],
      }),
      ctx,
    )
    expect(codes(clutterMotion)).toContain('excess_motion_clutter')

    // Allowed: pop alongside 1 non-pop entrance + punch-in on image
    const allowedMotion = validateScene(
      scene({
        primitives: [
          { id: 'img', kind: 'image', from: 0, to: 4, props: { src: 'shot.png', x: 0, y: 0, w: 1080, h: 1920 }, motion: { preset: 'punch-in', zoom: 1.2 } },
          textPrim({ id: 't1', from: 0, to: 4, motion: { preset: 'pop' } }),
          calloutPrim({ id: 'c1', from: 0, to: 4, motion: { preset: 'slide-snap', direction: 'up' } }),
        ],
      }),
      ctx,
    )
    expect(allowedMotion.ok).toBe(true)
  })
})
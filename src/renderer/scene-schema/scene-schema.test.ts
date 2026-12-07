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
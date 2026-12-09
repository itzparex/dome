import { describe, expect, it } from 'vitest'
import { frameCount as appFrameCount } from '../renderer/viewer/project-time'

// skills/ ships standalone (package.json bundles it without src/), so the rule is loaded by path, not
// statically: no .d.ts for it, and the surface is spelled out here instead.
type Rule = {
  frameCount: (total: number, fps: number) => number
  sceneLength: (total: number, fps: number) => { frames: number; min: number; max: number; ok: boolean }
  soloSceneLength: (
    total: number,
    overlapIn: number | undefined,
    overlapOut: number | undefined,
    fps: number,
  ) => { frames: number; solo: number; soloFrames: number; min: number; max: number; ok: boolean }
  band: (fps: number) => { min: number; max: number }
}
const RULE = new URL('../../skills/dome/scene-frames.mjs', import.meta.url)
const { frameCount, sceneLength, soloSceneLength, band } = (await import(RULE.href)) as Rule

// The rule check-scenes.mjs applies to every Scene: rendered Frames against the 2–6 s band, so the bounds
// are 60–180 F at 30 fps and 120–360 F at 60. The rule module is the rule source; the app's frameCount is
// the rounding it must match, or the guard and Export disagree by a Frame.

const lengths = () => [0, 0.1, 0.3, 1.97, 1.99, 2, 2.01, 5.99, 6, 6.01, 63.5]

describe('scene-frames: the 2–6 s band', () => {
  it('accepts 60–180 F and rejects one Frame outside at 30 fps', () => {
    expect(band(30)).toEqual({ min: 60, max: 180 })
    expect(sceneLength(2, 30).ok).toBe(true) // 60 F, the low bound, inclusive
    expect(sceneLength(6, 30).ok).toBe(true) // 180 F, the high bound, inclusive
    expect(sceneLength(59 / 30, 30).ok).toBe(false) // 59 F
    expect(sceneLength(181 / 30, 30).ok).toBe(false) // 181 F
    // the 63.5 s Scene that started this: rejected by Frame count, not by a seconds comparison
    expect(sceneLength(63.5, 30)).toMatchObject({ frames: 1905, min: 60, max: 180, ok: false })
  })

  it('mirrors the same band at 60 fps rather than hardcoding 30 fps numbers', () => {
    expect(band(60)).toEqual({ min: 120, max: 360 })
    expect(sceneLength(2, 60).ok).toBe(true)
    expect(sceneLength(6, 60).ok).toBe(true)
    expect(sceneLength(119 / 60, 60).ok).toBe(false)
    expect(sceneLength(361 / 60, 60).ok).toBe(false)
  })

  it('judges the Frames a Scene ships, so a length that rounds into the band is not flagged', () => {
    // 1.97 s is 59.1 Frames and renders 60, i.e. 2.0 s: the video ships clean, so it passes.
    expect(frameCount(1.97, 30)).toBe(60)
    expect(sceneLength(1.97, 30).ok).toBe(true)
    expect(sceneLength(1.99, 30).ok).toBe(true)
  })

  it('does not let float error invent a Frame at a boundary', () => {
    expect(frameCount(0.1 * 3, 30)).toBe(9) // 0.1*3 is 0.30000000000000004
    expect(frameCount(0.1, 30)).toBe(3)
    expect(sceneLength(0.1, 30).ok).toBe(false) // three Frames, not a near-miss at 2 s
  })

  it('agrees frame-for-frame with the app frameCount the viewer and Export use', () => {
    for (const fps of [30, 60]) for (const total of lengths()) expect(frameCount(total, fps)).toBe(appFrameCount(total, fps))
  })

  it('rejects the same Scene every reader would see as long', () => {
    expect(lengths().filter((t) => !sceneLength(t, 30).ok)).toEqual([0, 0.1, 0.3, 6.01, 63.5])
  })
})

describe('scene-frames: soloSceneLength with transition overlaps', () => {
  it('enforces the solo floor at 30 fps while still enforcing the 2–6 s total band', () => {
    expect(soloSceneLength(3, 0.5, 0.5, 30)).toEqual({
      frames: 90,
      solo: 2,
      soloFrames: 60,
      min: 60,
      max: 180,
      ok: true,
    })
    expect(soloSceneLength(2.9, 0.5, 0.5, 30)).toMatchObject({ frames: 87, solo: 1.9, soloFrames: 57, ok: false })
    expect(soloSceneLength(2.5, 0.5, 0.5, 30)).toMatchObject({ frames: 75, solo: 1.5, soloFrames: 45, ok: false })
    expect(soloSceneLength(6, 0.5, 0.5, 30)).toMatchObject({ frames: 180, solo: 5, soloFrames: 150, ok: true })
    expect(soloSceneLength(6.5, 0.5, 0.5, 30)).toMatchObject({ frames: 195, solo: 5.5, soloFrames: 165, ok: false })
  })

  it('scales solo frame bounds at 60 fps and defaults missing overlaps to 0', () => {
    expect(soloSceneLength(3, 0.5, 0.5, 60)).toEqual({
      frames: 180,
      solo: 2,
      soloFrames: 120,
      min: 120,
      max: 360,
      ok: true,
    })
    expect(soloSceneLength(2.95, 0.5, 0.5, 60)).toMatchObject({ soloFrames: 117, min: 120, ok: false })
    expect(soloSceneLength(2, undefined, undefined, 60)).toEqual({
      frames: 120,
      solo: 2,
      soloFrames: 120,
      min: 120,
      max: 360,
      ok: true,
    })
  })

  it('rejects negative, non-finite, or oversized overlaps', () => {
    expect(soloSceneLength(3, -0.5, 0, 30).ok).toBe(false)
    expect(soloSceneLength(3, 0, -0.5, 30).ok).toBe(false)
    expect(soloSceneLength(3, Number.NaN, 0, 30).ok).toBe(false)
    expect(soloSceneLength(3, 0, Number.POSITIVE_INFINITY, 30).ok).toBe(false)
    expect(soloSceneLength(3, 3, 0, 30).ok).toBe(false)
    expect(soloSceneLength(3, 0, 3, 30).ok).toBe(false)
    expect(soloSceneLength(3, 2, 1, 30)).toMatchObject({ solo: 0, soloFrames: 0, ok: false })
    expect(soloSceneLength(3, 2, 1.5, 30)).toMatchObject({ solo: -0.5, soloFrames: 0, ok: false })
  })
})
// The one length rule check-scenes.mjs enforces: a Scene's rendered Frame count against the 2–6 s band.
// The rounding is viewer/project-time.ts's rule (EPS 1e-6), not a second one, so a Scene is judged by the
// Frames it actually ships: 1.99 s at 30 fps is 60 Frames, which is 2 s, and passes.
// frameCount must stay identical to the app's — a pin test compares the two — or a one-frame disagreement
// between this check and Export is exactly the drift the skill's contract exists to prevent.
const EPS = 1e-6

/** Frames in `total` seconds: Frame f is at f / fps, so a fractional length rounds up. Same rule as the app. */
export const frameCount = (total, fps) => Math.max(0, Math.ceil(total * fps - EPS))

/** The Scene band in Frames: 2 s to 6 s inclusive, so both bounds land on whole Frames at 30 and 60 fps. */
export const band = (fps) => ({ min: Math.round(2 * fps), max: Math.round(6 * fps) })

/** { frames, min, max, ok } for a Scene of `total` seconds at `fps`. */
export const sceneLength = (total, fps) => {
  const { min, max } = band(fps)
  const frames = frameCount(total, fps)
  return { frames, min, max, ok: frames >= min && frames <= max }
}

/** { frames, solo, soloFrames, min, max, ok } for a Scene of `total` seconds minus crossfade overlaps at `fps`. */
export const soloSceneLength = (total, overlapIn = 0, overlapOut = 0, fps) => {
  const { min, max } = band(fps)
  const frames = frameCount(total, fps)
  const solo = total - overlapIn - overlapOut
  const soloFrames = solo > 0 ? frameCount(solo, fps) : 0
  const overlapsValid =
    Number.isFinite(overlapIn) &&
    overlapIn >= 0 &&
    Number.isFinite(overlapOut) &&
    overlapOut >= 0 &&
    overlapIn < total &&
    overlapOut < total
  const ok = overlapsValid && frames >= min && frames <= max && solo > 0 && soloFrames >= min
  return { frames, solo, soloFrames, min, max, ok }
}
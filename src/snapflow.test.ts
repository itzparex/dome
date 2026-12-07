import { describe, expect, it } from 'vitest'
import { parseProject } from './renderer/viewer/project'

/**
 * SnapFlow Pro regression fixtures — one per failure diagnosed in the first DOME promo attempt.
 *
 * Two kinds of fixture (the split agreed for the v0.1 suite):
 *  - catch-type: asserts a guard that exists today, named after the original symptom, so a future
 *    change that loosens the guard fails here instead of shipping a slightly-off video.
 *  - guard-pending (`it.skip`): the symptom is not catchable yet. The skip states the exact
 *    planned assertion and where the guard plugs in, so turning it green is mechanical. Repo rule
 *    is prove-each-assertion-red-first: these are the recorded reds, waiting on implementation.
 *
 * Deliberately absent: pixel-level symptoms (blank frames, off-palette accents, "flat and generic"
 * output). Those belong to the verifier core and the style/token layer, not to schema fixtures.
 * parseProject's rule-by-rule behaviour is already covered in renderer/viewer/project.test.ts;
 * this file organises the same guarantees around the incident they come from, mutating one realistic
 * plan rather than testing synthetic edge cases.
 */

// The plan SnapFlow Pro should have been: 9:16 at 30 fps, four Scenes inside the 2–6 s band,
// voiceover and music bed both wired through project.json's audio list. Every negative fixture
// below is a mutation of this object — the suite proves DOME refuses the shapes that broke it.
const SNAPFLOW_PLAN = {
  name: 'SnapFlow Pro promo',
  size: { w: 1080, h: 1920 },
  fps: 30,
  scenes: ['scene-1.html', 'scene-2.html', 'scene-3.html', 'scene-4.html'],
  audio: [
    { file: 'vo/snapflow-vo.mp3', start: 0, volume: 1 },
    { file: 'music/bed.mp3', start: 0, volume: 0.25 },
  ],
}

describe('SnapFlow Pro — the passing plan', () => {
  it('parses unchanged: the shape every fixture below mutates', () => {
    expect(parseProject(SNAPFLOW_PLAN)).toEqual(SNAPFLOW_PLAN)
  })
})

describe('SnapFlow Pro — Scenes referenced Loom videos that were not in the Project folder', () => {
  it('refuses a Scene path escaping the folder, naming the Scene (catch-type, schema layer)', () => {
    expect(() => parseProject({ ...SNAPFLOW_PLAN, scenes: [...SNAPFLOW_PLAN.scenes.slice(0, 3), '../loom/walkthrough.html'] })).toThrow(
      /walkthrough\.html.*inside the Project/,
    )
  })

  it('refuses an Audio path escaping the folder, naming the audio key (catch-type, schema layer)', () => {
    expect(() => parseProject({ ...SNAPFLOW_PLAN, audio: [{ file: '../../Downloads/vo.mp3', start: 0, volume: 1 }] })).toThrow(
      /audio\[0\]\.file.*inside the Project/,
    )
  })

  it.skip('flags an in-folder Scene whose video file is absent, before any Frame is drawn (guard pending)', () => {
    // Planned assertion: a Project whose Scene calls domeVideo('speaker.mp4') with speaker.mp4 not
    // in the folder FAILs with "is missing" at check time, not as a black Frame at render time.
    // Today this surfaces only as a window.ready rejection inside skills/dome/check-scenes.mjs
    // (browser tier — it cannot live in this hermetic file). Insertion point: an ingest/doctor
    // pass over project.json plus Scene sources, or check-scenes.mjs's file checks extended to
    // the files domeVideo() names. The net-new upgrade agreed for v0.1 is the assets manifest:
    // reject at drop, before proxies and renders, instead of after.
  })
})

describe('SnapFlow Pro — Scenes loaded the old video helper instead of the right one', () => {
  it.skip('catches a Scene whose domeVideo is undefined at load (guard pending, catch-type, integration tier)', () => {
    // Planned assertion: check-scenes.mjs FAILs such a Scene with "domeVideo is not defined".
    // The still-check fallback already special-cases that exact string; the Playwright path
    // catches it as a page error. Not hermetic, so it stays a spec here until the verifier core
    // runs the checker as a subprocess.
  })

  it.skip('removes the helper choice entirely once the runtime is host-injected (elimination-type, v0.2+)', () => {
    // Planned assertion: Scene source exposes zero helper <script src> surface and exactly one
    // injected runtime, so "wrong helper" is unrepresentable. Per the two-kind rule this fixture
    // asserts the absence of the precondition, not a rejection message. Blocked on the
    // host-injection design; do not force it into a validation-error shape before then.
    // Negative control required when unblocked (per @gemini's review): reintroducing a helper
    // <script src> or a second injected runtime must make this test fail — an elimination
    // assertion that cannot fail proves nothing.
  })
})

describe('SnapFlow Pro — one Scene ran 63.5 s with 11 beats crammed in', () => {
  // The rendered-length half of this symptom LANDED with the length-guard slice (ticket #62):
  // skills/dome/scene-frames.mjs holds the one rule (EPS 1e-6, pinned to viewer/project-time.ts's
  // frameCount by src/skill/scene-frames.test.ts), check-scenes.mjs judges each Scene by its shipped
  // Frame count against the 2*fps..6*fps band, and 63.5 s → 1905 F → FAIL is asserted at unit level.
  // The integration proof (real checker subprocess on a fixture project, exit 1) LANDED too, in
  // src/e2e/skill-final-check.e2e.ts — "the checker rejects a Scene outside the 2–6 s band by Frames"
  // asserts 63.5 s → 1905 Frames and exit 1. This file stays hermetic; the live checker runs there.

  it.skip('bounds the solo time a Scene shows between transition overlaps (guard pending)', () => {
    // Planned assertion: with transitions present, a Scene whose EFFECTIVE visible time falls below
    // the band floor FAILs even when its rendered Frame count passes — the crammed-feel failure the
    // rendered-duration rule cannot see. The blocker is the transition layer (symmetric cross-fades
    // keyed on the scene pair), NOT a plan schema: durations live in window.TOTAL and the checker
    // reads them today; what does not exist yet is overlap to subtract. Plan-level arithmetic
    // (sum of Scenes minus overlaps equals timeline) is plan.json territory and arrives with it.
  })
})

describe('SnapFlow Pro — the audio was never wired up', () => {
  it('refuses a voiceover listed without its start, naming the key (catch-type, schema layer)', () => {
    // Symptom-grade mutation of the passing plan: the VO entry loses the field that wires it in.
    expect(() => parseProject({ ...SNAPFLOW_PLAN, audio: [{ file: 'vo/snapflow-vo.mp3', volume: 1 }] })).toThrow(/audio\[0\]\.start/)
  })

  it.skip('cross-checks voiceover files present in the folder against the audio list (guard pending)', () => {
    // Planned assertion: a Project holding vo*.mp3/wav files with an empty audio list, or a list
    // that covers none of them, is flagged at ingest ("voiceover present but not wired"). Nothing
    // detects wiring gaps today — parseProject only validates entries that are listed, and a
    // missing listed file stops Export elsewhere. Needs the asset-manifest layer; until then this
    // symptom ships silent, which is exactly how the original promo ended up with no audio.
  })
})
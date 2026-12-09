import { describe, expect, it } from 'vitest'
import { parseProject, type Project } from './renderer/viewer/project'
import { inspectProject } from './main/doctor/doctor'
import { verifyProject } from './main/verifier/verifier'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type SceneFramesRule = {
  sceneLength: (total: number, fps: number) => { frames: number; min: number; max: number; ok: boolean }
  soloSceneLength: (
    total: number,
    overlapIn: number | undefined,
    overlapOut: number | undefined,
    fps: number,
  ) => { frames: number; solo: number; soloFrames: number; min: number; max: number; ok: boolean }
}
const { sceneLength, soloSceneLength } = (await import(
  new URL('../skills/dome/scene-frames.mjs', import.meta.url).href
)) as SceneFramesRule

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

// Doctor-layer guard helpers (#63 landed): real media via ffmpeg and temp Project folders, the same
// pattern doctor.test.ts uses, so these fixtures prove the ingest path on real containers, not stubs.
const make = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], { stdio: 'pipe', timeout: 30_000 })

const SCENE_ABSENT_VIDEO = `<!doctype html>
<html><body><canvas id="c"></canvas>
<script src="/dome-video.js"></script>
<script>
  const talker = domeVideo('speaker.mp4')
  window.TOTAL = 3
</script>
</body></html>
`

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

  it('flags an in-folder Scene whose video file is absent at drop, before any Frame is drawn', async () => {
    // #63's doctor makes this catchable at ingest: inspectProject scans Scene sources for domeVideo()
    // targets and reports files not on disk in `missing`, so the symptom is rejected at drop instead
    // of shipping as a black Frame at render time.
    const root = mkdtempSync(join(tmpdir(), 'dome-snapflow-missing-'))
    try {
      writeFileSync(join(root, 'scene-1.html'), SCENE_ABSENT_VIDEO)
      const proj: Project = { name: 'SnapFlow Pro', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'], audio: [] }
      writeFileSync(join(root, 'project.json'), JSON.stringify(proj))
      const m = await inspectProject(proj, root)
      expect(m.missing).toContainEqual({ file: 'speaker.mp4', referencedBy: ['scene:scene-1.html:domeVideo'] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000) // runs inspectProject/ffprobe inside; the 5 s default flakes on a cold CI runner (@hermes ruling, 2026-12-08)
})

describe('SnapFlow Pro — Scenes loaded the old video helper instead of the right one', () => {
  it('catches a Scene whose domeVideo is undefined at load (catch-type, integration tier)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dome-snapflow-helper-'))
    try {
      make(
        ['-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'],
        join(root, 'speaker.mp4'),
      )
      writeFileSync(
        join(root, 'scene-1.html'),
        `<!doctype html><html><body><canvas id="c" width="1080" height="1920"></canvas>
<script src="/kapecut-video.js"></script>
<script>
  const g = document.getElementById('c').getContext('2d')
  const talker = domeVideo('speaker.mp4')
  window.TOTAL = 3
  window.ready = talker.ready
  window.renderAt = async (t) => { g.drawImage(await talker.frameAt(t), 0, 0, 1080, 1920) }
</script></body></html>`,
      )
      writeFileSync(
        join(root, 'project.json'),
        JSON.stringify({ name: 'SnapFlow Pro', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'], audio: [] }),
      )
      const report = await verifyProject(root)
      expect(report.ok).toBe(false)
      expect(report.issues).toContainEqual(
        expect.objectContaining({
          target: 'scene-1.html',
          message: expect.stringMatching(/domeVideo is not defined/),
        }),
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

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

  it('bounds the solo time a Scene shows between transition overlaps', () => {
    const withTransitions = parseProject({
      ...SNAPFLOW_PLAN,
      transitions: [
        { kind: 'crossfade', duration: 0.5 },
        { kind: 'crossfade', duration: 0.5 },
        { kind: 'crossfade', duration: 0.5 },
      ],
    })
    expect(withTransitions.transitions).toHaveLength(3)

    expect(() =>
      parseProject({
        ...SNAPFLOW_PLAN,
        transitions: [
          { kind: 'crossfade', duration: 0.5, inDuration: 0.25 },
          { kind: 'crossfade', duration: 0.5 },
          { kind: 'crossfade', duration: 0.5 },
        ],
      }),
    ).toThrow(/transitions\[0\]/)
    expect(() =>
      parseProject({
        ...SNAPFLOW_PLAN,
        transitions: [
          { kind: 'wipe', duration: 0.5 },
          { kind: 'crossfade', duration: 0.5 },
          { kind: 'crossfade', duration: 0.5 },
        ],
      }),
    ).toThrow(/transitions\[0\]\.kind/)

    // A 2.5 s middle Scene passes rendered length (75 F) yet fails solo time between two 0.5 s crossfades (45 F < 60 F).
    expect(sceneLength(2.5, 30)).toMatchObject({ frames: 75, ok: true })
    expect(soloSceneLength(2.5, 0.5, 0.5, 30)).toMatchObject({ solo: 1.5, soloFrames: 45, min: 60, max: 180, ok: false })

    // A 3.5 s middle Scene leaves 2.5 s (75 F >= 60 F) of solo screen time and passes.
    expect(soloSceneLength(3.5, 0.5, 0.5, 30)).toMatchObject({ solo: 2.5, soloFrames: 75, min: 60, max: 180, ok: true })
  })
})

describe('SnapFlow Pro — the audio was never wired up', () => {
  it('refuses a voiceover listed without its start, naming the key (catch-type, schema layer)', () => {
    // Symptom-grade mutation of the passing plan: the VO entry loses the field that wires it in.
    expect(() => parseProject({ ...SNAPFLOW_PLAN, audio: [{ file: 'vo/snapflow-vo.mp3', volume: 1 }] })).toThrow(/audio\[0\]\.start/)
  })

  it('flags voiceover files present in the folder but absent from the audio list', async () => {
    // #63's manifest layer makes this catchable: a vo-named audio file is classified role:'voiceover'
    // by name, and referencedBy stays empty when the audio list never wires it — the "voiceover
    // present but not wired" signal, detected at ingest instead of shipping silent.
    const root = mkdtempSync(join(tmpdir(), 'dome-snapflow-unwired-'))
    try {
      mkdirSync(join(root, 'vo'))
      make(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame', '-q:a', '4'], join(root, 'vo', 'snapflow-vo.mp3'))
      const proj: Project = { name: 'SnapFlow Pro', size: { w: 1080, h: 1920 }, fps: 30, scenes: [], audio: [] }
      writeFileSync(join(root, 'project.json'), JSON.stringify(proj))
      const m = await inspectProject(proj, root)
      const vo = m.media.find((e) => e.file === 'vo/snapflow-vo.mp3')
      expect(vo).toMatchObject({ role: 'voiceover', referencedBy: [] })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000) // generates a real mp3 and runs inspectProject/ffprobe; the 5 s default flakes on a cold CI runner (@hermes ruling, 2026-12-08)
})
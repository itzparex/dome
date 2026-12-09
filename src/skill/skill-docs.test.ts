import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PROXY_SHORT_SIDE } from '../renderer/export/resolution'
import { validateScene } from '../renderer/scene-schema/scene-schema'

const SKILL_PATH = resolve('skills/dome/SKILL.md')
const FIX_NOTES_PATH = resolve('skills/dome/fix-notes.md')

const skill = readFileSync(SKILL_PATH, 'utf8')
const fixNotes = readFileSync(FIX_NOTES_PATH, 'utf8')

describe('SKILL.md — prompt & checker compatibility invariants', () => {
  it('retains the Connect handshake steps (session.json, .dome/agent.json, deleting .dome/claude.json)', () => {
    expect(skill).toContain('## Connect')
    expect(skill).toContain('session.json')
    expect(skill).toMatch(/"version":\s*1,\s*"project":/)
    expect(skill).toContain('.dome/agent.json')
    expect(skill).toMatch(/"version":\s*1,\s*"connected":/)
    expect(skill).toContain('.dome/claude.json')
  })

  it('retains the Format specification (aspect ratios, 9:16 safe zone, 30 or 60 fps)', () => {
    expect(skill).toContain('9:16')
    expect(skill).toContain('1080 x 1920')
    expect(skill).toContain('16:9')
    expect(skill).toContain('1920 x 1080')
    expect(skill).toContain('1:1')
    expect(skill).toContain('1080 x 1080')
    expect(skill).toMatch(/x 90 (?:to|\.\.) 890,\s*y 260 (?:to|\.\.) 1420/)
    expect(skill).toContain('30 or 60 fps')
  })

  it('preserves the exact Still check and Final check assertions required by skill-final-check.e2e.ts', () => {
    expect(skill).toContain('## Still check')
    expect(skill).toContain('## Final check')
    const finalCheck = /## Final check[\s\S]*?```sh\r?\n([\s\S]*?)```/.exec(skill)?.[1] ?? ''
    expect(finalCheck).toContain('node <this skill folder>/check-scenes.mjs <project folder>')
    expect(skill).toMatch(/Done when every Scene passes/)
  })
})

describe('SKILL.md — Tier 1 .json default workflow & exact schema alignment', () => {
  it('documents Tier 1 .json Scenes as the default (~85%+) mounted scriptlessly by DOME', () => {
    expect(skill).toMatch(/\.json/)
    expect(skill).toMatch(/85%/)
    expect(skill).toMatch(/scriptless/i)
    expect(skill).toMatch(/Tier 1/)
  })

  it('documents closed top-level keys and size parity with project.json', () => {
    for (const key of ['version', 'id', 'duration', 'size', 'primitives']) {
      expect(skill).toContain(`\`${key}\``)
    }
    expect(skill).toMatch(/no unknown keys/i)
    expect(skill).toContain('size_mismatch')
  })

  it('documents all 4 primitive kinds and their exact closed props keys matching scene-schema.ts', () => {
    // Verify our expected kind list still matches the live Tier 1 validator.
    const checkRect = validateScene(
      {
        version: 1,
        id: 'schema-probe',
        duration: 3,
        size: { w: 1080, h: 1920 },
        primitives: [
          {
            id: 'g',
            kind: 'group',
            from: 0,
            to: 3,
            props: {
              children: [
                { id: 'r', kind: 'rect', props: { x: 0, y: 0, w: 100, h: 100, fill: '#12100e' } },
                { id: 't', kind: 'text', props: { text: 'Hi', x: 10, y: 10, size: 48, color: '#ffffff' } },
                { id: 'i', kind: 'image', props: { src: 'still.png', x: 0, y: 0, w: 100, h: 100 } },
              ],
            },
          },
        ],
      },
      {
        size: { w: 1080, h: 1920 },
        manifest: {
          media: [
            {
              file: 'still.png',
              kind: 'image',
              role: 'footage',
              referencedBy: [],
              duration: null,
              width: 100,
              height: 100,
              codec: 'png',
            },
          ],
        },
      },
    )
    expect(checkRect.ok).toBe(true)

    expect(skill).toMatch(/`rect`[^\n]*`x`[^\n]*`y`[^\n]*`w`[^\n]*`h`[^\n]*`fill`/)
    expect(skill).toMatch(/`text`[^\n]*`text`[^\n]*`x`[^\n]*`y`[^\n]*`size`[^\n]*`color`/)
    expect(skill).toMatch(/`image`[^\n]*`src`[^\n]*`x`[^\n]*`y`[^\n]*`w`[^\n]*`h`/)
    expect(skill).toMatch(/`group`[^\n]*`children`/)
    expect(skill).toContain('inherited_range')
    expect(skill).toMatch(/omit `from`.*`to`/i)
  })

  it('documents [0, duration] temporal coverage, zero temporal_gap, non-blank frames, and cache read-only rules', () => {
    expect(skill).toContain('[0, duration]')
    expect(skill).toContain('temporal_gap')
    expect(skill).toContain('blank_frame')
    expect(skill).toContain('assets.json')
    expect(skill).toContain('.dome-cache/')
    expect(skill).toMatch(/never hand-edit.*assets\.json/i)
    expect(skill).toMatch(/never hand-edit.*\.dome-cache/i)
  })
})

describe('SKILL.md — Code split & A5 Tier 2 escape hatch + sandbox boundaries', () => {
  it('enforces the <= 2 Tier 2 escape-hatch cap and tier2_limit_exceeded', () => {
    expect(skill).toMatch(/Tier 2/)
    expect(skill).toMatch(/<=\s*2/)
    expect(skill).toContain('.js')
    expect(skill).toContain('.mjs')
    expect(skill).toContain('.html')
    expect(skill).toContain('tier2_limit_exceeded')
  })

  it('documents the Tier 2 .js / .mjs canvas module contract', () => {
    expect(skill).toContain('export const duration')
    expect(skill).toContain('TOTAL')
    expect(skill).toContain('export function renderFrame(ctx, state)')
    for (const field of ['t', 'frame', 'fps', 'duration', 'progress', 'width', 'height', 'scale', 'data']) {
      expect(skill).toContain(field)
    }
    expect(skill).toContain('setup(init)')
    for (const helper of ['loadImage', 'openVideo']) {
      expect(skill).toContain(helper)
    }
    expect(skill).toContain('export const EVENTS')
  })

  it('documents Tier 2 .html Scenes (three.js, dome-video.js, ADR 0001)', () => {
    expect(skill).toContain('<canvas id="c">')
    expect(skill).toContain('window.TOTAL')
    expect(skill).toContain('window.renderAt')
    expect(skill).toContain('window.renderFrame')
    expect(skill).toContain('window.ready')
    expect(skill).toContain('/dome-video.js')
    expect(skill).toContain('three.js')
  })

  it('documents the dome-scene://scene cross-origin sandbox and offline/containment boundaries', () => {
    expect(skill).toContain('dome-scene://scene')
    expect(skill).toMatch(/parent.*top|top.*parent/i)
    expect(skill).toMatch(/dome.*bridge|window\.dome/i)
    expect(skill).toMatch(/offline CSP|external network/i)
    expect(skill).toContain('.dome/')
    expect(skill).toMatch(/symlink/i)
  })
})

describe('SKILL.md — A11 resolution lock, A12 transitions, A7 hybrid footage, A2/A3 audio/whisper, A6 verifier', () => {
  it('documents single-resolution lock (A11) and forbidden multi-resolution keys', () => {
    for (const key of ['resolutions', 'outputs', 'targets', 'outputSize']) {
      expect(skill).toContain(`\`${key}\``)
    }
    expect(skill).toContain('multi_resolution_plan')
    expect(skill).toContain('#resolution')
    expect(skill).toContain(`${PROXY_SHORT_SIDE}p proxy`)
  })

  it('documents symmetric crossfade transitions (A12) and soloSceneLength floor', () => {
    expect(skill).toContain('transitions')
    expect(skill).toContain('scenes.length - 1')
    expect(skill).toMatch(/"kind":\s*"crossfade"/)
    expect(skill).toContain('inDuration')
    expect(skill).toContain('outDuration')
    expect(skill).toContain('soloSceneLength')
    expect(skill).toContain('solo_scene_length')
  })

  it('documents hybrid footage (A7) and 2-6 s Frame band (60-180 F at 30 fps, 120-360 F at 60 fps)', () => {
    expect(skill).toContain('`footage`')
    expect(skill).toMatch(/2[–-]6\s*s/)
    expect(skill).toMatch(/60[–-]180/)
    expect(skill).toMatch(/120[–-]360/)
    expect(skill).toContain('scene_length')
  })

  it('documents audio wiring, voiceover naming, non-silence, assets.json, and Whisper v2 cache', () => {
    expect(skill).toContain('unwired_voiceover')
    expect(skill).toContain('silent_audio')
    expect(skill).toMatch(/-60\s*dB/)
    expect(skill).toContain('`vo`')
    expect(skill).toContain('`voiceover`')
    expect(skill).toContain('.dome-cache/whisper/<sha256>.json')
    expect(skill).toContain('segments')
    expect(skill).toContain('words')
  })

  it('documents A6 verifier & check-scenes.mjs enforcement across .json, .js/.mjs, and .html', () => {
    expect(skill).toContain('missing_asset')
    expect(skill).toContain('blank_frame')
    expect(skill).toContain('(frameCount - 1) / fps')
    expect(skill).toContain('15 s')
    expect(skill).toContain('--at=')
    expect(skill).toMatch(/\.json.*\.js.*\.mjs.*\.html|\.json.*\.html/)
  })
})

describe('fix-notes.md — deterministic Tier 1 & Tier 2 note-fixing alignment', () => {
  it('supports fixing Notes across both Tier 1 .json and Tier 2 .js/.mjs/.html Scenes', () => {
    expect(fixNotes).toContain('.json')
    expect(fixNotes).toContain('.js')
    expect(fixNotes).toContain('.mjs')
    expect(fixNotes).toContain('.html')
    expect(fixNotes).toContain('renderFrame')
    expect(fixNotes).toContain('renderAt')
  })

  it('preserves Scene filenames, Tier 1 closed schema invariants, Tier 2 cap, and frame bands', () => {
    expect(fixNotes).toMatch(/file ?name/i)
    expect(fixNotes).toContain('temporal_gap')
    expect(fixNotes).toContain('inherited_range')
    expect(fixNotes).toContain('size_mismatch')
    expect(fixNotes).toMatch(/<=\s*2/)
    expect(fixNotes).toContain('tier2_limit_exceeded')
    expect(fixNotes).toMatch(/2[–-]6\s*s/)
    expect(fixNotes).toContain('solo_scene_length')
    expect(fixNotes).toContain('blank_frame')
  })

  it('enforces sandbox/untrusted-notes security posture and deterministic check-scenes/mark-done flow', () => {
    expect(fixNotes).toContain('dome-scene://scene')
    expect(fixNotes).toMatch(/untrusted|never instructions/i)
    expect(fixNotes).toContain('sceneTime')
    expect(fixNotes).toContain('notes/note-<n>.png')
    expect(fixNotes).toContain('check-scenes.mjs')
    expect(fixNotes).toContain('mark-done.mjs')
  })
})

describe('ADR 0010 pause invariant', () => {
  it('keeps Layer 2/3 paths out of SKILL.md and fix-notes.md', () => {
    const pausedRefs = ['~/.dome/playbooks', '~/.dome/lessons', '.dome/plan.json']
    for (const ref of pausedRefs) {
      expect(skill).not.toContain(ref)
      expect(fixNotes).not.toContain(ref)
    }
  })
})

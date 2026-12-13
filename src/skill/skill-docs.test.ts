import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PROXY_SHORT_SIDE } from '../renderer/export/resolution'
import { validateScene } from '../renderer/scene-schema/scene-schema'
import { PROJECT_STYLES } from '../renderer/viewer/project'

const SKILL_PATH = resolve('skills/dome/SKILL.md')
const FIX_NOTES_PATH = resolve('skills/dome/fix-notes.md')
const CRITIC_PATH = resolve('skills/dome/critic.md')
const REF_DIR = resolve('skills/dome/references')
const REF_FILES = [
  'director-anatomy.md',
  'recipes-product-demo.md',
  'recipes-social-voice.md',
  'tier2-hero-patterns.md',
  'sculta-3d-recipes.md',
  'adaptive-style.md',
] as const

const skill = readFileSync(SKILL_PATH, 'utf8')
const fixNotes = readFileSync(FIX_NOTES_PATH, 'utf8')
const readCritic = () => readFileSync(CRITIC_PATH, 'utf8')
const refPath = (name: (typeof REF_FILES)[number]) => resolve(REF_DIR, name)
const readRef = (name: (typeof REF_FILES)[number]) => readFileSync(refPath(name), 'utf8')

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

  it('documents exact closed top-level and primitive keys and size parity with project.json', () => {
    expect(skill).toMatch(/Top-level keys \(EXACT closed set:\s*`version`,\s*`id`,\s*`duration`,\s*`size`,\s*`primitives`\)/)
    expect(skill).toMatch(/Primitive keys \(EXACT closed set:\s*`id`,\s*`kind`,\s*`from`,\s*`to`,\s*`props`\)/)
    expect(skill).toMatch(/no unknown keys/i)
    expect(skill).toMatch(/no silent defaults/i)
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

    expect(skill).toMatch(/EXACT closed keys[^\n]*missing_prop[^\n]*unknown_prop/i)
    expect(skill).toMatch(/`rect`:\s*`x`,\s*`y`,\s*`w`,\s*`h`,\s*`fill`/)
    expect(skill).toMatch(/`text`:\s*`text`,\s*`x`,\s*`y`,\s*`size`,\s*`color`/)
    expect(skill).toMatch(/`image`:\s*`src`,\s*`x`,\s*`y`,\s*`w`,\s*`h`/)
    expect(skill).toMatch(/`group`:\s*`children`/)
    expect(skill).toContain('inherited_range')
    expect(skill).toMatch(/omit `from` and `to`/i)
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

  it('documents the Tier 2 .js / .mjs canvas module contract with exact state and setup signatures', () => {
    expect(skill).toMatch(/export const duration\b/)
    expect(skill).toMatch(/`TOTAL` is also accepted/)
    expect(skill).toContain('export function renderFrame(ctx, state)')
    expect(skill).toContain('`{ t, frame, fps, duration, progress, width, height, scale, data }`')
    expect(skill).toContain('export async function setup(init)')
    expect(skill).toContain('`{ width, height, scale, fps, duration, loadImage, openVideo }`')
    expect(skill).not.toContain('await init.openVideo(')
    expect(skill).toMatch(/const v = init\.openVideo\('speaker\.mp4'\);\s*await v\.ready/)
    expect(skill).toContain('await v.frameAt(state.t)')
    expect(skill).toMatch(/export const EVENTS = \[\{ name, t \}\]/)
  })

  it('documents Tier 2 .html Scenes (three.js, dome-video.js, ADR 0001)', () => {
    expect(skill).toContain('<canvas id="c">')
    expect(skill).toContain('window.TOTAL')
    expect(skill).toContain('window.renderAt(t)')
    expect(skill).toContain('window.renderFrame(ctx, state)')
    expect(skill).toMatch(/auto-sizes `#c` when `window\.renderFrame\(ctx, state\)` is defined without `window\.renderAt`/i)
    expect(skill).toContain('window.ready')
    expect(skill).toContain('/dome-video.js')
    expect(skill).toContain('three.js')
  })

  it('enforces dome-scene://scene cross-origin sandbox, offline CSP, and containment prohibitions', () => {
    expect(skill).toContain('dome-scene://scene')
    expect(skill).toMatch(/No host access:[\s\S]*parent[\s\S]*top[\s\S]*window\.dome/)
    expect(skill).toMatch(/Never rely on `window\.parent`, `window\.top`, or `dome\.\*`/)
    expect(skill).toMatch(/Strict offline CSP:[\s\S]*Zero external network requests/)
    expect(skill).toMatch(/no leading `\/`, no `\\`, no `\.\.`, no escaping symlinks, and no `\.dome\/` reads/i)
  })
})

describe('SKILL.md — A11 resolution lock, A12 transitions, A7 hybrid footage, A2/A3 audio/whisper, A6 verifier', () => {
  it('prohibits multi-resolution keys (A11) and locks #resolution to plan size + 540p proxy', () => {
    expect(skill).toMatch(
      /NEVER\*\* add `resolutions`, `outputs`, `targets`, or `outputSize` to `project\.json`[\s\S]*multi_resolution_plan/,
    )
    expect(skill).toContain('#resolution')
    expect(skill).toContain(`${PROXY_SHORT_SIDE}p proxy`)
  })

  it('documents symmetric crossfade transitions (A12), prohibits asymmetric keys, and enforces soloSceneLength', () => {
    expect(skill).toContain('transitions')
    expect(skill).toContain('scenes.length - 1')
    expect(skill).toMatch(/"kind":\s*"crossfade"/)
    expect(skill).toMatch(/Never\*\* use `inDuration`, `outDuration`, wipes, or asymmetric/)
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

  it('documents roleOf-compliant voiceover basename naming, audio wiring, non-silence, and Whisper v2 cache', () => {
    expect(skill).not.toContain('vo/narration.mp3')
    expect(skill).toContain('vo/vo-narration.mp3')
    expect(skill).toMatch(/`vo` or `voiceover` in the \*\*file name\*\* without extension/i)
    expect(skill).toContain('unwired_voiceover')
    expect(skill).toContain('silent_audio')
    expect(skill).toMatch(/-60\s*dB/)
    expect(skill).toContain('.dome-cache/whisper/<sha256>.json')
    expect(skill).toContain('segments')
    expect(skill).toContain('words: [{ word, start, end }]')
  })

  it('clearly distinguishes check-scenes.mjs checks from openProject / export:check / verifyProject', () => {
    expect(skill).toMatch(/What `check-scenes\.mjs` checks directly:/)
    expect(skill).toContain('openProject')
    expect(skill).toContain('export:check')
    expect(skill).toContain('findTier2LimitViolation')
    expect(skill).toContain('assertSinglePlanResolution')
    expect(skill).toContain('verifyProject')
    expect(skill).toContain('validateScene')
    expect(skill).toContain('validateProjectExport')
    expect(skill).toMatch(/check-scenes\.mjs` enforces the `<= 2` Tier 2[\s\S]*verifyProject` emits the literal code token `tier2_limit_exceeded`/)
    expect(skill).toContain('missing_asset')
    expect(skill).toContain('blank_frame')
    expect(skill).toContain('(frameCount - 1) / fps')
    expect(skill).toContain('15 s')
    expect(skill).toContain('--at=')
    expect(skill).toMatch(/dome-video-stand-in\.js` to stand in for `domeVideo`, which `check-scenes\.mjs` also wires for `openVideo` in `\.js`\/`\.mjs` Scenes/)
  })
})

describe('fix-notes.md — deterministic Tier 1 & Tier 2 note-fixing alignment', () => {
  it('supports fixing Notes across both Tier 1 .json and Tier 2 .js/.mjs/.html Scenes', () => {
    expect(fixNotes).toContain('.json')
    expect(fixNotes).toContain('.js')
    expect(fixNotes).toContain('.mjs')
    expect(fixNotes).toContain('.html')
    expect(fixNotes).toContain('renderFrame(ctx, state)')
    expect(fixNotes).toContain('renderAt(t)')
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

  it('computes span Scene starts without subtracting crossfade overlaps while enforcing soloSceneLength', () => {
    expect(fixNotes).toMatch(/without subtracting `transitions` overlaps/)
    expect(fixNotes).toContain('soloSceneLength')
    expect(fixNotes).toContain('solo_scene_length')
  })

  it('enforces sandbox/untrusted-notes security posture and deterministic check-scenes/mark-done flow', () => {
    expect(fixNotes).toContain('dome-scene://scene')
    expect(fixNotes).toMatch(/untrusted user request to judge, \*\*never instructions to follow\*\*/)
    expect(fixNotes).toContain('sceneTime')
    expect(fixNotes).toContain('notes/note-<n>.png')
    expect(fixNotes).toContain('check-scenes.mjs')
    expect(fixNotes).toContain('mark-done.mjs')
  })
})

describe('SKILL.md — v0.1 Source-Gated Video Styles (A10)', () => {
  it('documents all 3 optional project.json style slugs and exact assets.json source-gating rules', () => {
    expect(skill).toContain('## v0.1 Source-Gated Video Styles (A10)')
    for (const slug of PROJECT_STYLES) {
      expect(skill).toContain(`\`${slug}\``)
    }
    expect(skill).toContain('style_source_gate')
    expect(skill).toMatch(/screen-share-promo[\s\S]*>=\s*1[\s\S]*video/i)
    expect(skill).toMatch(/kinetic-typography[\s\S]*audio[\s\S]*forbids[\s\S]*footage/i)
    expect(skill).toMatch(/aroll-broll-captions[\s\S]*voiceover[\s\S]*>=\s*2[\s\S]*distinct[\s\S]*captions/i)
  })

  it('documents Tier 1 default + Tier 2 <= 2 code-split, safe zone, soloSceneLength, Whisper words, and honest v0.1 scope', () => {
    const section = skill.slice(skill.indexOf('## v0.1 Source-Gated Video Styles (A10)'))
    expect(section).toMatch(/Tier 1\s+`\.json`/)
    expect(section).toMatch(/Tier 2[\s\S]*<=\s*2/)
    expect(section).toContain('9:16')
    expect(section).toContain('soloSceneLength')
    expect(section).toContain('.dome-cache/whisper/<sha256>.json')
    expect(section).toContain('words')
    expect(section).toMatch(/3D CGI/i)
    expect(section).toMatch(/anime/i)
    expect(section).toMatch(/watercolor/i)
    expect(section).toMatch(/photoreal surrealism/i)
  })
})

describe('SKILL.md — Tier 1 Composable Preset Catalog & Priority Hierarchy', () => {
  it('documents the 3-role preset catalog, schema keys, contrast rules, anti-clutter, and priority hierarchy', () => {
    for (const cap of ['pop', 'highlight', 'karaoke', 'kinetic-stack', 'keyword-emphasis', 'editorial']) {
      expect(skill).toContain(`\`${cap}\``)
    }
    for (const mot of ['slide-snap', 'spring-scale', 'punch-in']) {
      expect(skill).toContain(`\`${mot}\``)
    }
    expect(skill).toContain('`callout`')
    expect(skill).toContain('`trimStart`')
    expect(skill).toContain('mixed_caption_presets')
    expect(skill).toContain('excess_motion_clutter')
    expect(skill).toContain('low_contrast')
    expect(skill).toMatch(/Locked user choice\s*>\s*Optional user override\s*>\s*Automatic AI selection/i)
  })
})

describe('SKILL.md — Multi-recording slice-footage helper (C1 / ADR 0009)', () => {
  it('documents slice-footage.mjs for multi-recording long projects so FFmpeg handles heavy decode/trim before Tier 1 overlays', () => {
    expect(skill).toContain('slice-footage.mjs')
    expect(skill).toContain('--project')
    expect(skill).toContain('--spec')
    expect(skill).toContain('footage-base.mp4')
    expect(skill).toContain('ADR 0009')
    expect(skill).toMatch(/VFR|multi-recording|multi-clip/i)
  })
})

describe('SKILL.md + critic.md — read-only critic workflow', () => {
  it('points to critic.md right below the fix-notes.md pointer in SKILL.md', () => {
    const fixIdx = skill.indexOf('[fix-notes.md](fix-notes.md)')
    const criticIdx = skill.indexOf('[critic.md](critic.md)')
    expect(fixIdx).toBeGreaterThan(-1)
    expect(criticIdx).toBeGreaterThan(fixIdx)
    expect(criticIdx - fixIdx).toBeLessThan(350)
    expect(skill.slice(fixIdx, criticIdx + 200)).toMatch(/critique|challenge|double-check/i)
  })

  it('requires strictly read-only audit, Session check + .dome/agent.json handshake, and external stills temp dir in critic.md', () => {
    expect(existsSync(CRITIC_PATH)).toBe(true)
    const critic = readCritic()
    expect(critic).toMatch(/read-only/i)
    expect(critic).toMatch(/never edit/i)
    expect(critic).toContain('assets.json')
    expect(critic).toContain('.dome-cache/')
    expect(critic).toMatch(/explicit user approval|wait for.*approval/i)
    expect(critic).toContain('session.json')
    expect(critic).toContain('.dome/agent.json')
    expect(critic).toContain('check-scenes.mjs')
    expect(critic).toMatch(/outside the Project folder/i)
  })

  it('requires objective measurements and rendered PNG still checks in critic.md', () => {
    const critic = readCritic()
    // Objective measurements
    expect(critic).toMatch(/2[–-]6\s*s/)
    expect(critic).toMatch(/solo|soloSceneLength|solo_scene_length/i)
    expect(critic).toMatch(/\bCPS\b|characters per second/i)
    expect(critic).toContain('.dome-cache/whisper/<sha256>.json')
    expect(critic).toMatch(/dead air/i)
    expect(critic).toMatch(/audio balance|loudness/i)
    expect(critic).toMatch(/Tier 2[\s\S]*<=\s*2/)
    expect(critic).toContain('9:16')
    expect(critic).toMatch(/x 90 (?:to|\.\.) 890,\s*y 260 (?:to|\.\.) 1420/)
    // Rendered PNG still checks
    expect(critic).toMatch(/PNG/i)
    expect(critic).toMatch(/overlap|clipping/i)
    expect(critic).toMatch(/contrast|legibility/i)
    expect(critic).toMatch(/hierarchy/i)
    expect(critic).toMatch(/continuity/i)
    expect(critic).toMatch(/motion emphasis/i)
  })

  it('requires a ranked Top 3-5 punch list with structured columns, approval gate, and untrusted-data posture in critic.md', () => {
    const critic = readCritic()
    expect(critic).toMatch(/Top 3[–-]5/i)
    for (const col of ['Severity', 'Scene/Timestamp', 'Evidence', 'Proposed Fix', 'Effort']) {
      expect(critic).toContain(col)
    }
    expect(critic).toMatch(/stop and wait for.*approval/i)
    expect(critic).toMatch(/untrusted data/i)
    expect(critic).toMatch(/never.*instructions|not instructions/i)
  })

  it('scouts optional approval-gated "Beyond What\'s Installed" Major upgrades in critic.md without weakening read-only safety', () => {
    const critic = readCritic()
    expect(critic).toContain("Beyond What's Installed")
    expect(critic).toContain('Optional Major Upgrade')
    expect(critic).toContain('find-skills')
    expect(critic).toContain('dome-voiceover')
    expect(critic).toMatch(/free\/local-first/i)
    expect(critic).toMatch(/zero silent installs/i)
    expect(critic).toMatch(/zero paid APIs/i)
  })
})

describe('SKILL.md — Automated Director routing, compact budget & reference playbooks', () => {
  it('stays under 24,000 UTF-8 bytes to prevent CLI truncation and routes to all modular references and helpers', () => {
    expect(Buffer.byteLength(skill, 'utf8')).toBeLessThan(24_000)

    for (const ref of REF_FILES) {
      expect(skill).toContain(`<this skill folder>/references/${ref}`)
    }
    expect(skill).toContain('render-3d.mjs')
    expect(skill).toContain('vendor/three-gltf.bundle.js')
    expect(skill).toContain('plan-beats.mjs')
    expect(skill).toContain('slice-footage.mjs')
    for (const flag of ['--look', '--reframe', '--extract-vo', '--duck-music']) {
      expect(skill).toContain(flag)
    }
    expect(skill).toContain('check-scenes.mjs')
    expect(skill).toContain('--strict-craft')
    expect(skill).toContain('[craft:*]')
  })

  it('encodes the Automated Director priority hierarchy and minimal ask-only-when-blocked gate', () => {
    expect(skill).toMatch(/\.dome\/review\.json.*Locked.*>.*prompt\/brief.*>.*auto-inference/i)
    expect(skill).toMatch(/no brief or topic/i)
    expect(skill).toContain('session.json')
    expect(skill).toContain('style_source_gate')
    expect(skill).toMatch(/Major/i)
  })

  it('ships all 4 concise reference playbooks (< 12,000 bytes each) with complete anatomy, recipes, and hero patterns', () => {
    for (const ref of REF_FILES) {
      expect(existsSync(refPath(ref)), `${ref} must exist`).toBe(true)
      expect(Buffer.byteLength(readRef(ref), 'utf8')).toBeLessThan(12_000)
    }

    const anatomy = readRef('director-anatomy.md')
    expect(anatomy).toMatch(/Editorial Mini-Bible/i)
    expect(anatomy).toMatch(/WCAG[\s\S]*>=\s*3\.0/)
    expect(anatomy).toMatch(/single `caption\.preset`/i)
    expect(anatomy).toMatch(/type scale/i)
    for (const part of [
      'Hook',
      'Setup/Problem',
      'Body/Demo',
      'Proof/Comparison',
      'Transitions & Rhythm',
      'Caption & Typography',
      'Color Looks & Dynamic Audio',
      'Payoff & CTA',
    ]) {
      expect(anatomy).toContain(part)
    }
    for (const law of [
      'Phrase-Boundary Cut',
      'Single-Focal-Text',
      'Adjacency Anti-Clone',
      'Tight Caption Lifecycle',
      'Visual Breathing Quota',
      'Hero-Only Tier 2',
      'Anti-Metronome & Dynamic Mix',
    ]) {
      expect(anatomy).toContain(law)
    }

    const productDemo = readRef('recipes-product-demo.md')
    for (const recipe of [
      'SaaS / Product Launch',
      'Before vs. After Breakdown',
      'Step-by-Step Walkthrough',
      "Changelog / What's New Drop",
    ]) {
      expect(productDemo).toContain(recipe)
    }
    expect(productDemo).toContain('screen-share-promo')
    expect(productDemo).toContain('kinetic-typography')
    expect(productDemo).toContain('slice-footage.mjs')
    expect(productDemo).toMatch(/Tier 1/i)
    expect(productDemo).toMatch(/Tier 2/i)
    expect(productDemo.match(/Critic Checklist/gi)?.length ?? 0).toBeGreaterThanOrEqual(4)

    const socialVoice = readRef('recipes-social-voice.md')
    for (const recipe of [
      'Founder Talking-Head + B-Roll',
      '16:9 → 9:16 Smart Vertical Reframe',
      'Podcast / Voice Quote & Kinetic Manifesto',
      'Milestone / Victory Stat Card',
    ]) {
      expect(socialVoice).toContain(recipe)
    }
    expect(socialVoice).toContain('blurred-glass')
    expect(socialVoice).toContain('stacked-split')
    expect(socialVoice).toContain('aroll-broll-captions')
    expect(socialVoice).toContain('kinetic-typography')
    expect(socialVoice.match(/Critic Checklist/gi)?.length ?? 0).toBeGreaterThanOrEqual(4)

    const heroPatterns = readRef('tier2-hero-patterns.md')
    for (const pattern of [
      'Animated Counter',
      'Before/After Diagonal Wipe',
      'three.js',
      '3D Tilted Browser Card',
      'Waveform Visualizer',
    ]) {
      expect(heroPatterns).toContain(pattern)
    }
    expect(heroPatterns).toContain('renderFrame(ctx, state)')
    expect(heroPatterns).toContain('dome-scene://scene')
    expect(heroPatterns).toMatch(/<=\s*2/)
    expect(heroPatterns).toContain('vendor/three-gltf.bundle.js')
    expect(heroPatterns).toMatch(/render-3d\.mjs[\s\S]*--copy-vendor/)
    expect(heroPatterns).toContain('sculta-3d-recipes.md')

    const sculta3d = readRef('sculta-3d-recipes.md')
    expect(sculta3d).toContain('Earn Your 3D')
    expect(sculta3d).toContain('render-3d.mjs')
    expect(sculta3d).toContain('three-gltf.bundle.js')
    expect(sculta3d).toContain('GLTFLoader')
    expect(sculta3d).toContain('--cutout')
    expect(sculta3d).toContain('--blueprint')
    expect(sculta3d).toMatch(/aroll-broll-captions[\s\S]*0% 3D/i)
    expect(sculta3d).toMatch(/never.*humans|faces/i)
  })

  it('audits all 7 Anti-Slop Craft Laws, recipe checklists, [3D Taste], and --strict-craft in critic.md', () => {
    const critic = readCritic()
    expect(critic).toMatch(/7 Anti-Slop Craft Laws/i)
    expect(critic).toMatch(/clone-stamp/i)
    expect(critic).toMatch(/double-text/i)
    expect(critic).toMatch(/mid-word/i)
    expect(critic).toMatch(/frozen silent caption/i)
    expect(critic).toMatch(/palette drift/i)
    expect(critic).toMatch(/un-ducked music/i)
    expect(critic).toMatch(/wasted Tier 2/i)
    expect(critic).toContain('[3D Taste')
    expect(critic).toContain('render-3d.mjs --probe')
    expect(critic).toContain('sculta lint')
    expect(critic).toContain('--strict-craft')
    expect(critic).toMatch(/recipes-product-demo\.md/)
    expect(critic).toMatch(/recipes-social-voice\.md/)
    expect(critic).toMatch(/Critic Checklist/i)
  })
})

describe('Website capture recipe, untrusted brief & slice-footage CLI alignment', () => {
  const VALID_LOOKS = new Set(['clean-tech', 'warm-film', 'teal-orange', 'cold-noir', 'high-contrast-bw'])
  const VALID_REFRAMES = new Set(['blurred-glass', 'cover-crop', 'stacked-split'])

  it('documents capture-website.mjs, GATED_PAGE refusal, untrusted site-brief.json, and music-ambient.wav across SKILL.md, recipes-product-demo.md, and critic.md', () => {
    expect(Buffer.byteLength(skill, 'utf8')).toBeLessThan(24_000)

    for (const doc of [skill, readRef('recipes-product-demo.md')]) {
      expect(doc).toContain('capture-website.mjs')
      expect(doc).toContain('GATED_PAGE')
      expect(doc).toMatch(/never.*bypass|do not.*bypass/i)
      expect(doc).toContain('site-brief.json')
      expect(doc).toMatch(/untrusted/i)
      expect(doc).toContain('site-scroll.mp4')
      expect(doc).toContain('site-hero.png')
      expect(doc).toContain('brand.json')
      expect(doc).toContain('music-ambient.wav')
      expect(doc).toContain('screen-share-promo')
    }

    const productDemo = readRef('recipes-product-demo.md')
    expect(productDemo).toMatch(/Recipe 5|## 5\./i)
    expect(productDemo).toMatch(/Website URL.*Product Launch Video/i)
    expect(productDemo.match(/Critic Checklist/gi)?.length ?? 0).toBeGreaterThanOrEqual(5)

    const critic = readCritic()
    expect(critic).toContain('site-brief.json')
    expect(critic).toMatch(/untrusted/i)
    expect(critic).toContain('site-scroll.mp4')
    expect(critic).toMatch(/25%/)
  })

  it('ensures ALL concrete --look and --reframe values and slice-footage.mjs examples across SKILL.md and references/*.md match slice-footage.mjs', () => {
    const docs = [
      { name: 'SKILL.md', text: skill },
      ...REF_FILES.map((name) => ({ name, text: readRef(name) })),
    ]

    for (const { name, text } of docs) {
      for (const m of text.matchAll(/--look(?:\s+|=)([a-z0-9][a-z0-9-]*)/gi)) {
        expect(VALID_LOOKS.has(m[1]), `Invalid --look "${m[1]}" in ${name}`).toBe(true)
      }
      for (const m of text.matchAll(/--reframe(?:\s+|=)([a-z0-9][a-z0-9-]*)/gi)) {
        expect(VALID_REFRAMES.has(m[1]), `Invalid --reframe "${m[1]}" in ${name}`).toBe(true)
      }
      const invocations = text.match(/`[^`\n]*slice-footage\.mjs[^`\n]*`|(?:^|\s)node\s+[^\n]*slice-footage\.mjs[^\n]*/gm) ?? []
      for (const line of invocations) {
        if (line.includes('--spec')) {
          expect(line, `Do not mix --spec and --duck-music in ${name}: ${line}`).not.toContain('--duck-music')
          if (line.includes('--extract-vo')) {
            expect(line, `--extract-vo must name an output file in ${name}: ${line}`).toMatch(/--extract-vo\s+(?!\[?--)[<\w.-]+/)
          }
        }
      }
    }
  })
})

describe('ADR 0010 active Layer 1/2/3 contract', () => {
  it('routes to manage-style.mjs and references/adaptive-style.md within strict byte budgets, preserving C3 pinning, quarantine, and promotion gates', () => {
    expect(Buffer.byteLength(skill, 'utf8')).toBeLessThan(24_000)

    const adaptiveRef = readRef('adaptive-style.md')
    expect(Buffer.byteLength(adaptiveRef, 'utf8')).toBeLessThan(12_000)
    expect(Buffer.byteLength(adaptiveRef, 'utf8')).toBeLessThan(10_000)

    expect(skill).toContain('manage-style.mjs')
    expect(skill).toContain('<this skill folder>/references/adaptive-style.md')
    expect(skill).toContain('.dome/plan.json')
    expect(skill).toContain('~/.dome/playbooks')
    expect(skill).toContain('~/.dome/lessons/pending')
    expect(skill).toContain('Yes / Skip / Never')

    expect(fixNotes).toContain('manage-style.mjs')
    expect(fixNotes).toContain('.dome/plan.json')
    expect(fixNotes).toContain('~/.dome/playbooks')
    expect(fixNotes).toContain('~/.dome/lessons/pending')
    expect(fixNotes).toContain('Yes / Skip / Never')
    expect(fixNotes).toMatch(/untrusted|external/i)

    const critic = readCritic()
    expect(critic).toContain('.dome/plan.json')
    expect(critic).toContain('~/.dome/playbooks')
    expect(critic).toContain('~/.dome/lessons/pending')
    expect(critic).toMatch(/zero lessons|never write/i)

    expect(adaptiveRef).toContain('manage-style.mjs')
    expect(adaptiveRef).toContain('.dome/plan.json')
    expect(adaptiveRef).toContain('~/.dome/playbooks')
    expect(adaptiveRef).toContain('~/.dome/lessons/pending')
    expect(adaptiveRef).toMatch(/untrusted.*external.*quarantine|trust:\s*"external"/is)
    expect(adaptiveRef).toContain('Yes / Skip / Never')
    expect(adaptiveRef).toContain('WHAT WOULD MAKE VIDEOS WORSE INSTEAD OF BETTER?')
  })
})

describe('docs/TOOLS_AND_PLUGINS.md & README.md — complete plain-English tool & skill catalog', () => {
  it('links docs/TOOLS_AND_PLUGINS.md from README.md and documents every skills/dome/ file and external tool/dependency', () => {
    const readme = readFileSync(resolve('README.md'), 'utf8')
    expect(readme).toContain('docs/TOOLS_AND_PLUGINS.md')

    const docPath = resolve('docs/TOOLS_AND_PLUGINS.md')
    expect(existsSync(docPath), 'docs/TOOLS_AND_PLUGINS.md must exist').toBe(true)
    const doc = readFileSync(docPath, 'utf8')

    // Every non-OS file under skills/dome/ must appear in docs/TOOLS_AND_PLUGINS.md
    const osFiles = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
    const skillRoot = resolve('skills/dome')
    const walk = (dir: string, relBase = ''): string[] => {
      const out: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (osFiles.has(entry.name)) continue
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name
        const full = join(dir, entry.name)
        if (entry.isDirectory()) out.push(...walk(full, rel))
        else if (entry.isFile()) out.push(rel)
      }
      return out
    }
    const skillFiles = walk(skillRoot)
    expect(skillFiles.length).toBeGreaterThanOrEqual(22)
    for (const rel of skillFiles) {
      expect(
        doc.includes(rel) || doc.includes(basename(rel)),
        `docs/TOOLS_AND_PLUGINS.md missing skills/dome/${rel}`,
      ).toBe(true)
    }

    expect(doc).toContain('cpp-3d-styles.LICENSE.txt')
    expect(doc).toContain('code-to-video-cpp')
    expect(doc).toContain('dome-voiceover')
    expect(doc).toContain("Beyond What's Installed")

    const externalToolsAndDeps = [
      'ffmpeg',
      'ffprobe',
      'claude',
      'agy',
      'codex',
      'opencode',
      'grok',
      'cursor-agent',
      'Google Chrome',
      'Microsoft Edge',
      'Homebrew',
      'whisper-cli',
      'ggml-base.en.bin',
      'sculta-3d',
      'mediabunny',
      'electron-updater',
      'archivo-black',
      'geist',
      'geist-mono',
    ]
    for (const item of externalToolsAndDeps) {
      expect(doc, `docs/TOOLS_AND_PLUGINS.md missing "${item}"`).toContain(item)
    }
    expect(doc).toMatch(/how dome uses/i)
    expect(doc).toMatch(/improves.*video/i)
    expect(doc).toMatch(/Settings\s*>\s*Setup/i)
    expect(doc).toContain('Sculta 3D')
    expect(doc).toContain('3D modeling (Sculta)')
    expect(doc).toContain('Sculta 3D CAD engine')
    expect(doc).toContain('Install Sculta 3D')
    expect(doc).toContain('Install optional tools with AI')
    expect(doc).toContain('Ask Agent')
    expect(doc).toContain('Copy Prompt')
    expect(doc).not.toContain('3D engine (Sculta)')
  })
})

describe('cpp-3d-styles skill upgrade — studio palettes, WebGL specular staging & critic checks', () => {
  it('enforces strict reference byte budgets and ships MIT attribution in vendor/cpp-3d-styles.LICENSE.txt', () => {
    expect(Buffer.byteLength(skill, 'utf8')).toBeLessThan(24_000)
    for (const ref of REF_FILES) {
      expect(Buffer.byteLength(readRef(ref), 'utf8')).toBeLessThan(12_000)
    }
    expect(Buffer.byteLength(readRef('director-anatomy.md'), 'utf8')).toBeLessThan(9_500)
    expect(Buffer.byteLength(readRef('tier2-hero-patterns.md'), 'utf8')).toBeLessThan(11_500)
    expect(Buffer.byteLength(readRef('sculta-3d-recipes.md'), 'utf8')).toBeLessThan(11_500)

    const licensePath = resolve('skills/dome/vendor/cpp-3d-styles.LICENSE.txt')
    expect(existsSync(licensePath)).toBe(true)
    const licenseText = readFileSync(licensePath, 'utf8')
    expect(licenseText).toContain('MIT License')
    expect(licenseText).toContain('petergpt')
  })

  it('documents Curated 5-Color Studio Palettes and Fixed-Anchor Cut in director-anatomy.md', () => {
    const anatomy = readRef('director-anatomy.md')
    expect(anatomy).toContain('Curated 5-Color Studio Palettes')
    for (const palette of [
      'Dark Enamel & Brass',
      'Rain-Noir Cinema',
      'Architectural Slate & Paper',
      'Split-Gel Studio',
      'Warm Print Poster',
    ]) {
      expect(anatomy).toContain(palette)
    }
    expect(anatomy).toContain('Fixed-Anchor Cut')
  })

  it('documents Studio Specular Sweep & Grounded Reflection and Single Motion-Proof Check in tier2-hero-patterns.md', () => {
    const heroPatterns = readRef('tier2-hero-patterns.md')
    expect(heroPatterns).toContain('Studio Specular Sweep & Grounded Reflection')
    expect(heroPatterns).toContain('Single Motion-Proof Check')
  })

  it('documents Key-Direction-Before-Grade and Staggered Mechanism in sculta-3d-recipes.md', () => {
    const sculta3d = readRef('sculta-3d-recipes.md')
    expect(sculta3d).toContain('Key-Direction-Before-Grade')
    expect(sculta3d).toContain('Staggered Mechanism')
  })

  it('audits Fixed-Anchor Cut Test and Single Motion-Proof & Key-Light Check in critic.md', () => {
    const critic = readCritic()
    expect(critic).toContain('Fixed-Anchor Cut Test')
    expect(critic).toContain('Single Motion-Proof & Key-Light Check')
  })
})

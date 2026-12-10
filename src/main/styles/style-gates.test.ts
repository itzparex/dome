import { describe, expect, it } from 'vitest'
import type { AssetsManifest, AudioMedia, ImageMedia, MediaEntry, VideoMedia } from '../doctor/doctor'
import type { Project } from '../../renderer/viewer/project'
import { validateStyleSources, type StyleGateIssue } from './style-gates'

const SIZE = { w: 1080, h: 1920 }

const videoEntry = (file: string, over: Partial<VideoMedia> = {}): VideoMedia => ({
  file,
  kind: 'video',
  role: 'footage',
  referencedBy: [],
  duration: 3.5,
  width: 1280,
  height: 720,
  fps: 30,
  frameRateMode: 'cfr',
  codec: 'h264',
  pixFmt: 'yuv420p',
  color: { space: 'bt709', transfer: 'bt709', primaries: 'bt709' },
  dv: false,
  hdr: false,
  ...over,
})

const imageEntry = (file: string, over: Partial<ImageMedia> = {}): ImageMedia => ({
  file,
  kind: 'image',
  role: 'footage',
  referencedBy: [],
  duration: null,
  width: 800,
  height: 600,
  codec: 'png',
  ...over,
})

const audioEntry = (file: string, role: AudioMedia['role'], over: Partial<AudioMedia> = {}): AudioMedia => ({
  file,
  kind: 'audio',
  role,
  referencedBy: ['project.json:audio[0]'],
  duration: 4,
  sampleRate: 48000,
  channels: 1,
  codec: 'pcm_s16le',
  loudnessLufs: -18,
  loudnessRange: 2,
  ...over,
})

const manifestOf = (media: MediaEntry[], missing: AssetsManifest['missing'] = []): AssetsManifest => ({
  version: 1,
  project: { size: SIZE, fps: 30 },
  media,
  missing,
  tools: { ffmpeg: '7.0', ffprobe: '7.0' },
})

const baseProject = (over: Partial<Project> = {}): Project => ({
  size: SIZE,
  fps: 30,
  scenes: ['scene-1.json'],
  audio: [],
  ...over,
})

const jsonScene = (primitives: unknown[]) => ({
  version: 1,
  id: 'scene-1',
  duration: 3,
  size: SIZE,
  primitives,
})

describe('validateStyleSources', () => {
  it('returns [] when project.style is omitted', () => {
    const issues = validateStyleSources({
      project: baseProject(),
      manifest: manifestOf([]),
    })
    expect(issues).toEqual([])
  })

  describe('screen-share-promo', () => {
    it('passes when >= 1 wired video with positive duration exists via openVideo, domeVideo, Tier 1 image.src, or project.footage', () => {
      const m = manifestOf([videoEntry('screen-demo.mp4'), imageEntry('card.png')])

      expect(
        validateStyleSources({
          project: baseProject({ style: 'screen-share-promo', scenes: ['s1.mjs'] }),
          manifest: m,
          tier2Sources: new Map([
            ['s1.mjs', "export const duration = 3; export async function setup(i){ const v = i.openVideo('screen-demo.mp4'); await v.ready }"],
          ]),
        }),
      ).toEqual([])

      expect(
        validateStyleSources({
          project: baseProject({ style: 'screen-share-promo', scenes: ['s1.html'] }),
          manifest: m,
          tier2Sources: new Map([['s1.html', '<script>const v = domeVideo("./screen-demo.mp4")</script>']]),
        }),
      ).toEqual([])

      expect(
        validateStyleSources({
          project: baseProject({ style: 'screen-share-promo', scenes: ['s1.json'] }),
          manifest: m,
          tier1Scenes: new Map([
            [
              's1.json',
              jsonScene([
                {
                  id: 'grp',
                  kind: 'group',
                  from: 0,
                  to: 3,
                  props: { children: [{ id: 'vid', kind: 'image', props: { src: 'screen-demo.mp4', x: 0, y: 0, w: 800, h: 450 } }] },
                },
              ]),
            ],
          ]),
        }),
      ).toEqual([])

      expect(
        validateStyleSources({
          project: baseProject({ style: 'screen-share-promo', footage: 'screen-demo.mp4', scenes: ['s1.json'] }),
          manifest: m,
          tier1Scenes: new Map([['s1.json', jsonScene([{ id: 't', kind: 'text', from: 0, to: 3, props: { text: 'Hi', x: 100, y: 100, size: 48, color: '#fff' } }])] ]),
        }),
      ).toEqual([])
    })

    it('fails with style_source_gate when only images exist or video is unwired/missing/zero-duration', () => {
      const onlyStill: StyleGateIssue[] = validateStyleSources({
        project: baseProject({ style: 'screen-share-promo', scenes: ['s1.json'] }),
        manifest: manifestOf([imageEntry('card.png'), videoEntry('unwired-demo.mp4')]),
        tier1Scenes: new Map([
          ['s1.json', jsonScene([{ id: 'img', kind: 'image', from: 0, to: 3, props: { src: 'card.png', x: 0, y: 0, w: 500, h: 500 } }])],
        ]),
      })
      expect(onlyStill).toEqual([
        expect.objectContaining({
          style: 'screen-share-promo',
          code: 'style_source_gate',
          target: 'project.json',
          message: expect.stringMatching(/video/i),
        }),
      ])

      const zeroDur = validateStyleSources({
        project: baseProject({ style: 'screen-share-promo', scenes: ['s1.mjs'] }),
        manifest: manifestOf([videoEntry('empty.mp4', { duration: 0 })]),
        tier2Sources: new Map([['s1.mjs', "const v = openVideo('empty.mp4')"]]),
      })
      expect(zeroDur).toHaveLength(1)
      expect(zeroDur[0].code).toBe('style_source_gate')

      const missingVid = validateStyleSources({
        project: baseProject({ style: 'screen-share-promo', scenes: ['s1.mjs'] }),
        manifest: manifestOf([], [{ file: 'missing-demo.mp4', referencedBy: ['scene:s1.mjs:openVideo'] }]),
        tier2Sources: new Map([['s1.mjs', "const v = openVideo('missing-demo.mp4')"]]),
      })
      expect(missingVid).toHaveLength(1)
      expect(missingVid[0].code).toBe('style_source_gate')
    })
  })

  describe('kinetic-typography', () => {
    it('passes with wired audio (>0s) and text/captions across Tier 1 or Tier 2, and zero video footage', () => {
      const issuesTier1 = validateStyleSources({
        project: baseProject({
          style: 'kinetic-typography',
          scenes: ['s1.json'],
          audio: [{ file: 'music-kinetic.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('music-kinetic.wav', 'music')]),
        tier1Scenes: new Map([
          [
            's1.json',
            jsonScene([
              {
                id: 'grp',
                kind: 'group',
                from: 0,
                to: 3,
                props: { children: [{ id: 'word', kind: 'text', props: { text: 'SHIP FAST', x: 100, y: 400, size: 96, color: '#f0a726' } }] },
              },
            ]),
          ],
        ]),
      })
      expect(issuesTier1).toEqual([])

      const issuesTier2 = validateStyleSources({
        project: baseProject({
          style: 'kinetic-typography',
          scenes: ['s1.mjs'],
          audio: [{ file: 'music-kinetic.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('music-kinetic.wav', 'music')]),
        tier2Sources: new Map([['s1.mjs', 'export function renderFrame(ctx){ ctx.fillText("BEAT", 200, 400) }']]),
      })
      expect(issuesTier2).toEqual([])
    })

    it('fails naming missing audio, missing typography/text, or disallowed video footage', () => {
      const noAudio = validateStyleSources({
        project: baseProject({ style: 'kinetic-typography', scenes: ['s1.json'], audio: [] }),
        manifest: manifestOf([audioEntry('music-kinetic.wav', 'music', { referencedBy: [] })]),
        tier1Scenes: new Map([['s1.json', jsonScene([{ id: 't', kind: 'text', from: 0, to: 3, props: { text: 'Word', x: 90, y: 400, size: 64, color: '#fff' } }])] ]),
      })
      expect(noAudio).toEqual([
        expect.objectContaining({ style: 'kinetic-typography', code: 'style_source_gate', message: expect.stringMatching(/audio/i) }),
      ])

      const noText = validateStyleSources({
        project: baseProject({
          style: 'kinetic-typography',
          scenes: ['s1.json'],
          audio: [{ file: 'music-kinetic.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('music-kinetic.wav', 'music')]),
        tier1Scenes: new Map([['s1.json', jsonScene([{ id: 'r', kind: 'rect', from: 0, to: 3, props: { x: 0, y: 0, w: 1080, h: 1920, fill: '#12100e' } }])] ]),
      })
      expect(noText).toEqual([
        expect.objectContaining({ style: 'kinetic-typography', code: 'style_source_gate', message: expect.stringMatching(/text|typography/i) }),
      ])

      const withFootage = validateStyleSources({
        project: baseProject({
          style: 'kinetic-typography',
          footage: 'clip.mp4',
          scenes: ['s1.mjs'],
          audio: [{ file: 'music-kinetic.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('music-kinetic.wav', 'music'), videoEntry('clip.mp4')]),
        tier2Sources: new Map([['s1.mjs', 'export function renderFrame(ctx){ ctx.strokeText("NOPE", 100, 400) }']]),
      })
      expect(withFootage).toEqual([
        expect.objectContaining({ style: 'kinetic-typography', code: 'style_source_gate', message: expect.stringMatching(/video|footage/i) }),
      ])

      const withSceneVideo = validateStyleSources({
        project: baseProject({
          style: 'kinetic-typography',
          scenes: ['s1.mjs'],
          audio: [{ file: 'music-kinetic.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('music-kinetic.wav', 'music'), videoEntry('broll.mp4')]),
        tier2Sources: new Map([['s1.mjs', "const v = openVideo('broll.mp4'); ctx.fillText('HI', 100, 400)"]]),
      })
      expect(withSceneVideo).toEqual([
        expect.objectContaining({ style: 'kinetic-typography', code: 'style_source_gate', message: expect.stringMatching(/broll\.mp4/i) }),
      ])
    })
  })

  describe('aroll-broll-captions', () => {
    it('passes when voiceover, A-roll video, >= 2 distinct visual assets (A-roll + B-roll), and captions are all wired', () => {
      const issues = validateStyleSources({
        project: baseProject({
          style: 'aroll-broll-captions',
          footage: 'aroll.mp4',
          scenes: ['s1.json', 's2.json', 's3.mjs'],
          audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([
          audioEntry('vo-host.wav', 'voiceover'),
          videoEntry('aroll.mp4', { duration: 9.5 }),
          videoEntry('broll-cutaway.mp4', { duration: 3.5 }),
        ]),
        tier1Scenes: new Map([
          ['s1.json', jsonScene([{ id: 'cap1', kind: 'text', from: 0, to: 3, props: { text: 'Hook line', x: 100, y: 1200, size: 52, color: '#fff' } }])],
          ['s2.json', jsonScene([{ id: 'broll', kind: 'image', from: 0, to: 3, props: { src: 'broll-cutaway.mp4', x: 0, y: 0, w: 1080, h: 1920 } }])],
        ]),
        tier2Sources: new Map([['s3.mjs', 'export function renderFrame(ctx){ ctx.fillText("CTA", 100, 1250) }']]),
      })
      expect(issues).toEqual([])
    })

    it('passes when B-roll insert is a wired still image alongside A-roll video', () => {
      const issues = validateStyleSources({
        project: baseProject({
          style: 'aroll-broll-captions',
          footage: 'aroll.mp4',
          scenes: ['s1.json'],
          audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('vo-host.wav', 'voiceover'), videoEntry('aroll.mp4'), imageEntry('insert.png')]),
        tier1Scenes: new Map([
          [
            's1.json',
            jsonScene([
              { id: 'ins', kind: 'image', from: 0, to: 3, props: { src: 'insert.png', x: 100, y: 300, w: 800, h: 500 } },
              { id: 'cap', kind: 'text', from: 0, to: 3, props: { text: 'Caption', x: 100, y: 1200, size: 48, color: '#fff' } },
            ]),
          ],
        ]),
      })
      expect(issues).toEqual([])
    })

    it('fails naming missing voiceover, missing A-roll video, duplicate-only single visual (missing B-roll), or missing captions', () => {
      // Missing voiceover (music only)
      const noVo = validateStyleSources({
        project: baseProject({
          style: 'aroll-broll-captions',
          footage: 'aroll.mp4',
          scenes: ['s1.json'],
          audio: [{ file: 'music.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([
          audioEntry('music.wav', 'music'),
          videoEntry('aroll.mp4'),
          videoEntry('broll.mp4'),
        ]),
        tier1Scenes: new Map([
          [
            's1.json',
            jsonScene([
              { id: 'b', kind: 'image', from: 0, to: 3, props: { src: 'broll.mp4', x: 0, y: 0, w: 1080, h: 1920 } },
              { id: 'c', kind: 'text', from: 0, to: 3, props: { text: 'Captions', x: 100, y: 1200, size: 48, color: '#fff' } },
            ]),
          ],
        ]),
      })
      expect(noVo).toEqual([
        expect.objectContaining({ style: 'aroll-broll-captions', code: 'style_source_gate', message: expect.stringMatching(/voiceover/i) }),
      ])

      // Only 1 distinct visual (aroll.mp4 duplicated in footage + scene) -> missing B-roll
      const noBroll = validateStyleSources({
        project: baseProject({
          style: 'aroll-broll-captions',
          footage: 'aroll.mp4',
          scenes: ['s1.json'],
          audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('vo-host.wav', 'voiceover'), videoEntry('aroll.mp4')]),
        tier1Scenes: new Map([
          [
            's1.json',
            jsonScene([
              { id: 'a', kind: 'image', from: 0, to: 3, props: { src: 'aroll.mp4', x: 0, y: 0, w: 1080, h: 1920 } },
              { id: 'c', kind: 'text', from: 0, to: 3, props: { text: 'Captions', x: 100, y: 1200, size: 48, color: '#fff' } },
            ]),
          ],
        ]),
      })
      expect(noBroll).toEqual([
        expect.objectContaining({ style: 'aroll-broll-captions', code: 'style_source_gate', message: expect.stringMatching(/b-roll|distinct/i) }),
      ])

      // Missing captions
      const noCaptions = validateStyleSources({
        project: baseProject({
          style: 'aroll-broll-captions',
          footage: 'aroll.mp4',
          scenes: ['s1.json'],
          audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('vo-host.wav', 'voiceover'), videoEntry('aroll.mp4'), videoEntry('broll.mp4')]),
        tier1Scenes: new Map([
          ['s1.json', jsonScene([{ id: 'b', kind: 'image', from: 0, to: 3, props: { src: 'broll.mp4', x: 0, y: 0, w: 1080, h: 1920 } }])],
        ]),
      })
      expect(noCaptions).toEqual([
        expect.objectContaining({ style: 'aroll-broll-captions', code: 'style_source_gate', message: expect.stringMatching(/caption|text/i) }),
      ])

      // Only images (0 videos) -> missing A-roll video
      const noAroll = validateStyleSources({
        project: baseProject({
          style: 'aroll-broll-captions',
          scenes: ['s1.json'],
          audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
        }),
        manifest: manifestOf([audioEntry('vo-host.wav', 'voiceover'), imageEntry('a.png'), imageEntry('b.png')]),
        tier1Scenes: new Map([
          [
            's1.json',
            jsonScene([
              { id: 'a', kind: 'image', from: 0, to: 3, props: { src: 'a.png', x: 0, y: 0, w: 500, h: 500 } },
              { id: 'b', kind: 'image', from: 0, to: 3, props: { src: 'b.png', x: 0, y: 500, w: 500, h: 500 } },
              { id: 'c', kind: 'text', from: 0, to: 3, props: { text: 'Hi', x: 100, y: 1200, size: 48, color: '#fff' } },
            ]),
          ],
        ]),
      })
      expect(noAroll).toEqual([
        expect.objectContaining({ style: 'aroll-broll-captions', code: 'style_source_gate', message: expect.stringMatching(/a-roll|video/i) }),
      ])
    })
  })

  it('recognizes Tier 1 caption and callout primitives as captions for kinetic-typography and aroll-broll-captions', () => {
    const kineticWithCaption = validateStyleSources({
      project: baseProject({
        style: 'kinetic-typography',
        scenes: ['s1.json'],
        audio: [{ file: 'vo-kinetic.wav', start: 0, volume: 1 }],
      }),
      manifest: manifestOf([audioEntry('vo-kinetic.wav', 'voiceover')]),
      tier1Scenes: new Map([
        [
          's1.json',
          jsonScene([
            {
              id: 'cap',
              kind: 'caption',
              from: 0,
              to: 3,
              props: {
                preset: 'kinetic-stack',
                words: [{ word: 'SHIP', start: 0, end: 1.5 }],
                x: 90,
                y: 600,
                w: 800,
                size: 64,
                color: '#f4efe6',
                accent: '#f0a726',
              },
            },
          ]),
        ],
      ]),
    })
    expect(kineticWithCaption).toEqual([])

    const arollWithCallout = validateStyleSources({
      project: baseProject({
        style: 'aroll-broll-captions',
        footage: 'aroll.mp4',
        scenes: ['s1.json'],
        audio: [{ file: 'vo-host.wav', start: 0, volume: 1 }],
      }),
      manifest: manifestOf([audioEntry('vo-host.wav', 'voiceover'), videoEntry('aroll.mp4'), imageEntry('insert.png')]),
      tier1Scenes: new Map([
        [
          's1.json',
          jsonScene([
            { id: 'ins', kind: 'image', from: 0, to: 3, props: { src: 'insert.png', x: 90, y: 300, w: 600, h: 400 } },
            { id: 'call', kind: 'callout', from: 0, to: 3, props: { title: 'TAKEAWAY', x: 90, y: 1200, w: 800, color: '#fff', accent: '#f0a726', bg: '#12100e' } },
          ]),
        ],
      ]),
    })
    expect(arollWithCallout).toEqual([])
  })
})

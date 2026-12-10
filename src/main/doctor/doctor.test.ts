import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Project } from '../../renderer/viewer/project'
import { inspectProject, MAX_REALISTIC_VIDEO_FPS, resolveProbedFrameRate } from './doctor'
import { lastOwnWrite, ownWrite } from '../owned-writes'

// Issue #63 fixtures: real media generated with ffmpeg, so the probe path is proven on real containers, not stubs.
const SCENE = `<!doctype html>
<html><body><canvas id="c"></canvas>
<script src="/dome-video.js"></script>
<script>
  const talker = domeVideo('speaker.mp4')
  const ghost = domeVideo("missing.mp4")
  window.TOTAL = 3
</script>
</body></html>
`

const make = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], { stdio: 'pipe' })

describe('doctor: full media manifest at drop', () => {
  let root: string
  let project: Project

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dome-doctor-'))
    // 1 s 1080x1920 30 fps CFR footage with a tone, tagged bt709.
    make(
      [
        '-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
        '-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709',
        '-c:a', 'aac', '-shortest',
      ],
      join(root, 'speaker.mp4'),
    )
    // 1 s voice-over mp3 at 48 kHz, in the folder the contract example names.
    mkdirSync(join(root, 'vo'))
    make(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'libmp3lame', '-q:a', '4'], join(root, 'vo', 'snapflow-vo.mp3'))
    // 1 s loose wav: media, referenced by nothing.
    make(['-f', 'lavfi', '-i', 'sine=frequency=660:duration=1', '-c:a', 'pcm_s16le'], join(root, 'loose.wav'))
    // A still for the contract's image kind: probed for width/height/codec, duration null.
    make(['-f', 'lavfi', '-i', 'testsrc2=size=540x960', '-frames:v', '1'], join(root, 'poster.png'))
    writeFileSync(join(root, 'intro.html'), SCENE)
    writeFileSync(
      join(root, 'project.json'),
      JSON.stringify({ name: 'SnapFlow Pro', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['intro.html'], audio: [{ file: 'vo/snapflow-vo.mp3', start: 0, volume: 1 }] }, null, 2),
    )
    project = { name: 'SnapFlow Pro', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['intro.html'], audio: [{ file: 'vo/snapflow-vo.mp3', start: 0, volume: 1 }] }
  }, 120_000)

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const p = (over: Partial<Project> = {}): Project => ({ ...project, scenes: [], audio: [], ...over })

  it('lists every media file exactly once, sorted, with role, references and probed fields', async () => {
    const m = await inspectProject(project, root)
    expect(m.version).toBe(1)
    expect(m.project).toEqual({ name: 'SnapFlow Pro', size: { w: 1080, h: 1920 }, fps: 30 })
    expect(m.tools.ffmpeg).toMatch(/\d/)
    expect(m.tools.ffprobe).toMatch(/\d/)
    expect(m.media.map((e) => e.file)).toEqual(['loose.wav', 'poster.png', 'speaker.mp4', 'vo/snapflow-vo.mp3'])

    const wav = m.media[0]
    expect(wav.kind).toBe('audio')
    expect(wav).toMatchObject({ file: 'loose.wav', role: 'unwired', referencedBy: [], codec: 'pcm_s16le' })
    expect(wav.duration).toBeGreaterThan(0.8)
    expect(wav.duration).toBeLessThan(1.5)

    const img = m.media[1]
    expect(img.kind).toBe('image')
    // @whatsapp2's pin: duration null present-not-omitted, and no video-only fields ride along.
    expect(img).toMatchObject({ file: 'poster.png', role: 'footage', referencedBy: [], duration: null, width: 540, height: 960, codec: 'png' })
    expect(Object.keys(img).sort()).toEqual(['codec', 'duration', 'file', 'height', 'kind', 'referencedBy', 'role', 'width'])

    const vid = m.media[2]
    if (vid.kind !== 'video') throw new Error(`expected video, got ${vid.kind}`)
    expect(vid).toMatchObject({
      file: 'speaker.mp4', role: 'footage', referencedBy: ['scene:intro.html:domeVideo'],
      width: 1080, height: 1920, fps: 30, frameRateMode: 'cfr', codec: 'h264', pixFmt: 'yuv420p',
      color: { space: 'bt709', transfer: 'bt709', primaries: 'bt709' }, dv: false, hdr: false,
    })
    expect(vid.duration).toBeGreaterThan(0.8)
    expect(vid.duration).toBeLessThan(1.5)

    const vo = m.media[3]
    if (vo.kind !== 'audio') throw new Error(`expected audio, got ${vo.kind}`)
    expect(vo).toMatchObject({ file: 'vo/snapflow-vo.mp3', role: 'voiceover', referencedBy: ['project.json:audio[0]'], codec: 'mp3', sampleRate: 48000 })
    expect(typeof vo.channels).toBe('number')
    expect(vo.duration).toBeGreaterThan(0.8)
    expect(vo.duration).toBeLessThan(1.5)
    // loudnorm runs on every real audio file here; a null would mean the measurement silently gave up.
    expect(Number.isFinite(vo.loudnessLufs ?? NaN)).toBe(true)
    expect(vo.loudnessRange === null || Number.isFinite(vo.loudnessRange)).toBe(true)
  }, 60_000)

  it('gates voiceover/music roles on audio: a video named vo-clip is footage, a music-named audio is music', async () => {
    // @gemini's ruling on the verified bug: roleOf checked VO/MUSIC words before the kind branch, so
    // vo-clip.mp4 was classified voiceover. Name roles apply to audio only; the 4-role enum stays.
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-gate-'))
    try {
      make(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=0.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], join(dir, 'vo-clip.mp4'))
      make(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-c:a', 'libmp3lame'], join(dir, 'bg-loop.mp3'))
      const m = await inspectProject(p(), dir)
      expect(m.media.map((e) => e.file)).toEqual(['bg-loop.mp3', 'vo-clip.mp4'])
      const bed = m.media[0]
      expect(bed.kind).toBe('audio')
      expect(bed).toMatchObject({ role: 'music' }) // the gate keeps audio name roles working
      const clip = m.media[1]
      expect(clip.kind).toBe('video')
      expect(clip).toMatchObject({ role: 'footage' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('missing carries every reference that is not on disk, from both sources', async () => {
    const m = await inspectProject(project, root)
    expect(m.missing).toEqual([{ file: 'missing.mp4', referencedBy: ['scene:intro.html:domeVideo'] }])
    const gone = { ...project, audio: [{ file: 'vo/gone.mp3', start: 0, volume: 1 }] }
    const m2 = await inspectProject(gone, root)
    expect(m2.missing).toEqual([
      { file: 'missing.mp4', referencedBy: ['scene:intro.html:domeVideo'] },
      { file: 'vo/gone.mp3', referencedBy: ['project.json:audio[0]'] },
    ])
  }, 60_000)

  it('throws naming the corrupt media file, never skipping it silently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-corrupt-'))
    try {
      writeFileSync(join(dir, 'corrupt.mp4'), Buffer.from('not a media file, just bytes'))
      await expect(inspectProject(p(), dir)).rejects.toThrow(/corrupt\.mp4/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('excludes node_modules, dot-directories and the output folder; ignores non-media files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-excl-'))
    try {
      mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
      mkdirSync(join(dir, '.hidden'), { recursive: true })
      mkdirSync(join(dir, 'output'), { recursive: true })
      writeFileSync(join(dir, 'node_modules', 'pkg', 'x.mp4'), 'x')
      writeFileSync(join(dir, '.hidden', 'y.mp4'), 'y')
      writeFileSync(join(dir, 'output', 'z.mp4'), 'z')
      writeFileSync(join(dir, 'notes.txt'), 'plain text, not media')
      const m = await inspectProject(p(), dir)
      expect(m.media).toEqual([])
      expect(m.missing).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('follows a symlinked media file once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-link-'))
    try {
      copyFileSync(join(root, 'speaker.mp4'), join(dir, 'clip.mp4'))
      mkdirSync(join(dir, 'sub'))
      symlinkSync(join(dir, 'clip.mp4'), join(dir, 'sub', 'speaker.mp4'))
      const m = await inspectProject(p(), dir)
      expect(m.media.map((e) => e.file)).toEqual(['clip.mp4', 'sub/speaker.mp4'])
      expect(m.media.every((e) => e.kind === 'video')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects a symlinked media file that points outside the Project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-outside-file-'))
    try {
      symlinkSync(join(root, 'speaker.mp4'), join(dir, 'escape.mp4'))
      await expect(inspectProject(p(), dir)).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects a symlinked folder that points outside the Project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-outside-dir-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-outside-target-'))
    try {
      copyFileSync(join(root, 'speaker.mp4'), join(outside, 'secret.mp4'))
      symlinkSync(outside, join(dir, 'escape-dir'), 'junction')
      await expect(inspectProject(p(), dir)).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects a Scene HTML file that symlinks outside the Project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-outside-scene-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-outside-scene-target-'))
    try {
      writeFileSync(join(outside, 'secret.html'), '<!doctype html><script>domeVideo("speaker.mp4")</script>')
      symlinkSync(join(outside, 'secret.html'), join(dir, 'intro.html'))
      await expect(inspectProject(p({ scenes: ['intro.html'] }), dir)).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects an excluded reference symlink that points outside the Project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-outside-ref-'))
    try {
      mkdirSync(join(dir, 'output'))
      symlinkSync(join(root, 'loose.wav'), join(dir, 'output', 'escaped.wav'))
      await expect(
        inspectProject(p({ audio: [{ file: 'output/escaped.wav', start: 0, volume: 1 }] }), dir),
      ).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  it('ignores an unreferenced non-media symlink that points outside the Project and omits it from assets.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-unreferenced-nonmedia-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-unreferenced-secret-'))
    try {
      copyFileSync(join(root, 'loose.wav'), join(dir, 'loose.wav'))
      writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET_OUTSIDE_TOKEN', 'utf8')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'script.txt'))

      const m = await inspectProject(p(), dir)
      expect(m.media.map((e) => e.file)).toEqual(['loose.wav'])
      expect(m.missing).toEqual([])
      const assetsRaw = readFileSync(join(dir, 'assets.json'), 'utf8')
      expect(assetsRaw).not.toContain('script.txt')
      expect(assetsRaw).not.toContain('TOPSECRET_OUTSIDE_TOKEN')
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects an escaping non-media symlink referenced in project.audio', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-audio-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-audio-secret-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET_OUTSIDE_TOKEN', 'utf8')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'script.txt'))
      await expect(
        inspectProject(p({ audio: [{ file: 'script.txt', start: 0, volume: 1 }] }), dir),
      ).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects an escaping non-media symlink referenced by domeVideo in a Scene HTML', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-html-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-html-secret-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET_OUTSIDE_TOKEN', 'utf8')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'script.txt'))
      writeFileSync(join(dir, 'intro.html'), '<!doctype html><script>domeVideo("script.txt")</script>')
      await expect(
        inspectProject(p({ scenes: ['intro.html'] }), dir),
      ).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects an escaping non-media symlink referenced in project.footage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-footage-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-footage-secret-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET_OUTSIDE_TOKEN', 'utf8')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'notes.dat'))
      await expect(
        inspectProject({ ...p(), footage: 'notes.dat' } as Project & { footage: string }, dir),
      ).rejects.toThrow(/must stay inside the Project folder/)

      // Also verify containment when the escaping symlink sits in an excluded directory
      rmSync(join(dir, 'notes.dat'))
      mkdirSync(join(dir, 'output'))
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'output', 'hidden-notes.dat'))
      await expect(
        inspectProject({ ...p(), footage: 'output/hidden-notes.dat' } as Project & { footage: string }, dir),
      ).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('rejects an escaping non-media symlink referenced in a Tier 1 .json Scene props.src', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-json-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-ref-json-secret-'))
    try {
      writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET_OUTSIDE_TOKEN', 'utf8')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'script.txt'))
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'notes.dat'))
      writeFileSync(
        join(dir, 'top.json'),
        JSON.stringify({
          version: 1,
          id: 'top',
          duration: 2,
          size: { w: 1080, h: 1920 },
          primitives: [{ id: 'bg', kind: 'image', from: 0, to: 2, props: { src: 'script.txt', x: 0, y: 0, w: 1080, h: 1920 } }],
        }),
      )
      await expect(
        inspectProject(p({ scenes: ['top.json'] }), dir),
      ).rejects.toThrow(/must stay inside the Project folder/)

      writeFileSync(
        join(dir, 'nested.json'),
        JSON.stringify({
          version: 1,
          id: 'nested',
          duration: 2,
          size: { w: 1080, h: 1920 },
          primitives: [
            {
              id: 'wrap',
              kind: 'group',
              from: 0,
              to: 2,
              props: {
                children: [{ id: 'bg', kind: 'image', props: { src: 'notes.dat', x: 0, y: 0, w: 1080, h: 1920 } }],
              },
            },
          ],
        }),
      )
      await expect(
        inspectProject(p({ scenes: ['nested.json'] }), dir),
      ).rejects.toThrow(/must stay inside the Project folder/)

      rmSync(join(dir, 'script.txt'))
      rmSync(join(dir, 'notes.dat'))
      mkdirSync(join(dir, 'output'))
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'output', 'excluded-ref.txt'))
      writeFileSync(
        join(dir, 'excluded-ref.json'),
        JSON.stringify({
          version: 1,
          id: 'excluded-ref',
          duration: 2,
          size: { w: 1080, h: 1920 },
          primitives: [{ id: 'bg', kind: 'image', from: 0, to: 2, props: { src: 'output/excluded-ref.txt', x: 0, y: 0, w: 1080, h: 1920 } }],
        }),
      )
      await expect(
        inspectProject(p({ scenes: ['excluded-ref.json'] }), dir),
      ).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('does not loop when a folder links back to the Project', async () => {
    const link = join(root, 'loop')
    symlinkSync(root, link)
    try {
      const m = await inspectProject(project, root)
      expect(m.media.map((e) => e.file)).toEqual(['loose.wav', 'poster.png', 'speaker.mp4', 'vo/snapflow-vo.mp3'])
    } finally {
      rmSync(link, { force: true })
    }
  }, 60_000)

  it('rejects when the Project folder does not exist', async () => {
    await expect(inspectProject(project, join(root, 'no-such-folder'))).rejects.toThrow(/no-such-folder/)
  }, 60_000)

  it('throws when a Scene named in project.json is not on disk', async () => {
    await expect(inspectProject({ ...project, scenes: ['ghost.html'] }, root)).rejects.toThrow(/ghost\.html/)
  }, 60_000)

  it('writes assets.json and is deterministic across runs', async () => {
    const m = await inspectProject(project, root)
    const onDisk = readFileSync(join(root, 'assets.json'), 'utf8')
    expect(onDisk).toBe(JSON.stringify(m, null, 2) + '\n')
    expect(JSON.parse(onDisk)).toEqual(m)
    const again = await inspectProject(project, root)
    expect(JSON.stringify(again, null, 2) + '\n').toBe(onDisk)
  }, 60_000)

  it("marks assets.json as the app's own write, so the watcher tells it from someone else's save", async () => {
    const m = await inspectProject(project, root)
    const text = JSON.stringify(m, null, 2) + '\n'
    expect(lastOwnWrite(join(root, 'assets.json'))).toBe(text)
    expect(ownWrite(join(root, 'assets.json'))).toBe(true)
  }, 60_000)

  it('scans Tier 2 .js/.mjs scenes for openVideo and loadImage references without matching bare setup identifiers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-doctor-tier2-'))
    const outside = mkdtempSync(join(tmpdir(), 'dome-doctor-tier2-secret-'))
    try {
      copyFileSync(join(root, 'speaker.mp4'), join(dir, 'speaker.mp4'))
      copyFileSync(join(root, 'poster.png'), join(dir, 'poster.png'))
      writeFileSync(
        join(dir, 'fx.js'),
        `export const duration = 3
export async function setup({ loadImage, openVideo }) {
  const img = await loadImage('poster.png')
  const missImg = await loadImage("missing-still.png")
  const vid = openVideo('speaker.mp4')
  const missVid = openVideo("missing-clip.mp4")
  // bare call without string literal should not crash or pollute refs
  const dyn = (x) => loadImage(x)
  return { img, missImg, vid, missVid, dyn }
}
export function renderFrame() {}
`,
      )
      const m = await inspectProject(p({ scenes: ['fx.js'] }), dir)
      expect(m.media.find((e) => e.file === 'poster.png')?.referencedBy).toEqual(['scene:fx.js:loadImage'])
      expect(m.media.find((e) => e.file === 'speaker.mp4')?.referencedBy).toEqual(['scene:fx.js:openVideo'])
      expect(m.missing).toEqual([
        { file: 'missing-clip.mp4', referencedBy: ['scene:fx.js:openVideo'] },
        { file: 'missing-still.png', referencedBy: ['scene:fx.js:loadImage'] },
      ])

      writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET')
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'leak.txt'))
      writeFileSync(join(dir, 'fx.js'), 'export const duration = 3\nexport async function setup({ loadImage }) { return loadImage("leak.txt") }\nexport function renderFrame() {}')
      await expect(inspectProject(p({ scenes: ['fx.js'] }), dir)).rejects.toThrow(/must stay inside the Project folder/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 60_000)

  it('resolveProbedFrameRate rejects 90kHz container clocks and selects avg_frame_rate for Loom VFR recordings', () => {
    expect(MAX_REALISTIC_VIDEO_FPS).toBe(240)
    expect(resolveProbedFrameRate('30/1', '30/1')).toEqual({ fps: 30, frameRateMode: 'cfr' })
    expect(resolveProbedFrameRate('90000/1', '750420000/27065611')).toEqual({ fps: 27.726, frameRateMode: 'vfr' })
    expect(resolveProbedFrameRate('90000/1', '0/0')).toEqual({ fps: null, frameRateMode: 'vfr' })
    expect(resolveProbedFrameRate('120/1', '120/1')).toEqual({ fps: 120, frameRateMode: 'cfr' })
  })
})
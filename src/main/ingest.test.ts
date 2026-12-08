import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ingestProject } from './ingest'

// Slice 1 (runtime enforcement, producer side): ingestProject is the step that runs first at open —
// it reads/parses project.json and delegates to the landed doctor (#63). Real media via ffmpeg so the
// proof runs on real containers, the same pattern doctor.test.ts uses.
const make = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], { stdio: 'pipe' })

describe('ingestProject — the producer step that runs first when a Project opens', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dome-ingest-'))
    make(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'], join(root, 'clip.mp4'))
    make(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame'], join(root, 'vo.mp3'))
    writeFileSync(join(root, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas><script>window.TOTAL=3;window.renderAt=()=>{};window.ready=Promise.resolve();</script>')
    writeFileSync(
      join(root, 'project.json'),
      JSON.stringify({ name: 'Ingest Test', size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'], audio: [{ file: 'vo.mp3', start: 0, volume: 1 }] }),
    )
  }, 120_000)

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('yields a complete manifest and writes assets.json at the Project root', async () => {
    const m = await ingestProject(root)
    expect(m.version).toBe(1)
    expect(m.project).toMatchObject({ name: 'Ingest Test', size: { w: 1080, h: 1920 }, fps: 30 })
    // Every media file inventoried, sorted; the VO wired through project.json's audio list.
    expect(m.media.map((e) => e.file)).toEqual(['clip.mp4', 'vo.mp3'])
    const vo = m.media.find((e) => e.file === 'vo.mp3')
    expect(vo).toMatchObject({ kind: 'audio', role: 'voiceover', referencedBy: ['project.json:audio[0]'] })
    // The manifest lands on disk, atomically, identical to what was returned.
    expect(JSON.parse(readFileSync(join(root, 'assets.json'), 'utf8'))).toEqual(m)
  }, 60_000)

  it('a producer throw surfaces as the producer’s named error, never a generic failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dome-ingest-bad-'))
    try {
      writeFileSync(join(dir, 'scene-1.html'), '<!doctype html><canvas id="c"></canvas>')
      writeFileSync(join(dir, 'project.json'), JSON.stringify({ size: { w: 1080, h: 1920 }, fps: 30, scenes: ['scene-1.html'], audio: [] }))
      writeFileSync(join(dir, 'corrupt.mp4'), Buffer.from('not a media file, just bytes'))
      // The doctor names the file it could not probe — that error propagates intact through the seam.
      await expect(ingestProject(dir)).rejects.toThrow(/corrupt\.mp4/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
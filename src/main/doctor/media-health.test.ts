import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { inspectFolderHealth } from './media-health'

const makeMedia = (args: string[], out: string) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args, out], {
    stdio: 'pipe',
    timeout: 30_000,
  })

function assertPlainEnglish(text: string) {
  expect(text).not.toMatch(/\bffprobe\b/i)
  expect(text).not.toMatch(/\bENOENT\b|\bEACCES\b|\bSyntaxError\b/)
  expect(text).not.toMatch(/moov atom|Invalid data found/i)
  expect(text).not.toMatch(/\bat\s+\S+\s+\(.*:\d+:\d+\)/)
}

describe('inspectFolderHealth', () => {
  let fixturesDir: string
  const tempDirs: string[] = []

  const makeTemp = (prefix = 'dome-health-') => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  beforeAll(() => {
    fixturesDir = mkdtempSync(join(tmpdir(), 'dome-health-fixtures-'))
    makeMedia(
      ['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'],
      join(fixturesDir, 'good.mp4'),
    )
    makeMedia(
      ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame', '-q:a', '4'],
      join(fixturesDir, 'good.mp3'),
    )
    makeMedia(['-f', 'lavfi', '-i', 'color=c=#336699:size=320x240', '-frames:v', '1'], join(fixturesDir, 'good.png'))
  }, 60_000)

  afterEach(() => {
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  afterAll(() => {
    rmSync(fixturesDir, { recursive: true, force: true })
  })

  it('returns ok: true in healthy SET_UP mode (no project.json) and healthy Project mode', async () => {
    const setupDir = makeTemp('dome-health-setup-')
    copyFileSync(join(fixturesDir, 'good.mp4'), join(setupDir, 'good.mp4'))
    copyFileSync(join(fixturesDir, 'good.mp3'), join(setupDir, 'vo.mp3'))
    copyFileSync(join(fixturesDir, 'good.png'), join(setupDir, 'card.png'))

    const setupHealth = await inspectFolderHealth(setupDir)
    expect(setupHealth.ok).toBe(true)
    expect(setupHealth.blockers).toEqual([])
    expect(setupHealth.warnings).toEqual([])
    expect(existsSync(join(setupDir, 'project.json'))).toBe(false)
    expect(existsSync(join(setupDir, 'assets.json'))).toBe(false)

    const projDir = makeTemp('dome-health-proj-')
    copyFileSync(join(fixturesDir, 'good.mp4'), join(projDir, 'good.mp4'))
    copyFileSync(join(fixturesDir, 'good.mp3'), join(projDir, 'vo.mp3'))
    copyFileSync(join(fixturesDir, 'good.png'), join(projDir, 'card.png'))
    writeFileSync(
      join(projDir, 'intro.html'),
      '<canvas id="c" width="320" height="240"></canvas><script src="/dome-video.js"></script><script>domeVideo("good.mp4");window.TOTAL=1;window.renderAt=()=>{}</script>',
    )
    writeFileSync(
      join(projDir, 'project.json'),
      JSON.stringify({
        name: 'Healthy',
        size: { w: 320, h: 240 },
        fps: 30,
        scenes: ['intro.html'],
        audio: [{ file: 'vo.mp3', start: 0, volume: 1 }],
      }),
    )

    const projHealth = await inspectFolderHealth(projDir)
    expect(projHealth.ok).toBe(true)
    expect(projHealth.blockers).toEqual([])
  }, 60_000)

  it('finds ALL corrupt media files in SET_UP mode with plain-English copy', async () => {
    const dir = makeTemp('dome-health-corrupt-setup-')
    copyFileSync(join(fixturesDir, 'good.mp4'), join(dir, 'good.mp4'))
    writeFileSync(join(dir, 'corrupt-clip.mp4'), Buffer.alloc(256, 0))
    writeFileSync(join(dir, 'broken-audio.mp3'), 'not an mp3')
    writeFileSync(join(dir, 'broken-still.png'), 'not a png')

    const report = await inspectFolderHealth(dir)
    expect(report.ok).toBe(false)
    expect(report.blockers.map((b) => b.file)).toEqual(['broken-audio.mp3', 'broken-still.png', 'corrupt-clip.mp4'])
    for (const b of report.blockers) {
      expect(b.code).toBe('corrupt-media')
      expect(b.summary).toBe(`${b.file} cannot be read because the file appears damaged or unsupported.`)
      expect(b.action).toBe(`Replace or remove ${b.file} in the Project folder to continue.`)
      assertPlainEnglish(b.summary)
      assertPlainEnglish(b.action)
    }
    expect(existsSync(join(dir, 'project.json'))).toBe(false)
  }, 60_000)

  it('finds ALL corrupt media and missing referenced assets together in Project mode without throwing', async () => {
    const dir = makeTemp('dome-health-corrupt-proj-')
    copyFileSync(join(fixturesDir, 'good.mp4'), join(dir, 'good.mp4'))
    writeFileSync(join(dir, 'corrupt-clip.mp4'), Buffer.from('garbage mp4 bytes'))
    writeFileSync(join(dir, 'bad-vo.mp3'), Buffer.alloc(64, 0))
    writeFileSync(
      join(dir, 'intro.html'),
      '<canvas id="c" width="320" height="240"></canvas><script>domeVideo("missing-video.mp4");window.TOTAL=1;window.renderAt=()=>{}</script>',
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'BrokenMedia',
        size: { w: 320, h: 240 },
        fps: 30,
        scenes: ['intro.html', 'missing-scene.html'],
        audio: [{ file: 'gone-audio.mp3', start: 0, volume: 1 }],
      }),
    )

    const report = await inspectFolderHealth(dir)
    expect(report.ok).toBe(false)
    const byFile = new Map(report.blockers.map((b) => [b.file, b]))

    expect(byFile.get('corrupt-clip.mp4')).toEqual({
      file: 'corrupt-clip.mp4',
      code: 'corrupt-media',
      summary: 'corrupt-clip.mp4 cannot be read because the file appears damaged or unsupported.',
      action: 'Replace or remove corrupt-clip.mp4 in the Project folder to continue.',
    })
    expect(byFile.get('bad-vo.mp3')).toEqual({
      file: 'bad-vo.mp3',
      code: 'corrupt-media',
      summary: 'bad-vo.mp3 cannot be read because the file appears damaged or unsupported.',
      action: 'Replace or remove bad-vo.mp3 in the Project folder to continue.',
    })
    expect(byFile.get('missing-video.mp4')).toEqual({
      file: 'missing-video.mp4',
      code: 'missing-asset',
      summary: 'missing-video.mp4 is referenced by your project, but the file is missing from the folder.',
      action: 'Copy missing-video.mp4 into the Project folder or remove its reference.',
    })
    expect(byFile.get('gone-audio.mp3')).toEqual({
      file: 'gone-audio.mp3',
      code: 'missing-asset',
      summary: 'gone-audio.mp3 is referenced by your project, but the file is missing from the folder.',
      action: 'Copy gone-audio.mp3 into the Project folder or remove its reference.',
    })
    expect(byFile.get('missing-scene.html')).toEqual({
      file: 'missing-scene.html',
      code: 'missing-asset',
      summary: 'missing-scene.html is referenced by your project, but the file is missing from the folder.',
      action: 'Copy missing-scene.html into the Project folder or remove its reference.',
    })
    for (const b of report.blockers) {
      assertPlainEnglish(b.summary)
      assertPlainEnglish(b.action)
    }
  }, 60_000)

  it('reports manifest.missing even when all existing files on disk are valid', async () => {
    const dir = makeTemp('dome-health-manifest-missing-')
    copyFileSync(join(fixturesDir, 'good.mp4'), join(dir, 'good.mp4'))
    writeFileSync(
      join(dir, 'intro.html'),
      '<canvas id="c" width="320" height="240"></canvas><script>domeVideo("missing-clip.mp4");window.TOTAL=1;window.renderAt=()=>{}</script>',
    )
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({ name: 'MissingRef', size: { w: 320, h: 240 }, fps: 30, scenes: ['intro.html'], audio: [] }),
    )

    const report = await inspectFolderHealth(dir)
    expect(report.ok).toBe(false)
    expect(report.blockers).toEqual([
      {
        file: 'missing-clip.mp4',
        code: 'missing-asset',
        summary: 'missing-clip.mp4 is referenced by your project, but the file is missing from the folder.',
        action: 'Copy missing-clip.mp4 into the Project folder or remove its reference.',
      },
    ])
  }, 60_000)

  it('detects escaping media/dir/reference symlinks and ignores unreferenced non-media symlinks', async () => {
    const dir = makeTemp('dome-health-symlink-')
    const outside = makeTemp('dome-health-outside-')
    copyFileSync(join(fixturesDir, 'good.mp4'), join(outside, 'secret.mp4'))
    writeFileSync(join(outside, 'secret.txt'), 'secret')

    symlinkSync(join(outside, 'secret.mp4'), join(dir, 'escape.mp4'))
    mkdirSync(join(outside, 'sub'), { recursive: true })
    symlinkSync(join(outside, 'sub'), join(dir, 'escape-dir'), 'junction')
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'unwired.txt'))

    const report = await inspectFolderHealth(dir)
    expect(report.ok).toBe(false)
    expect(report.blockers).toEqual([
      {
        file: 'escape-dir',
        code: 'escaping-symlink',
        summary: 'escape-dir points outside the Project folder and cannot be used for security reasons.',
        action: 'Copy the real escape-dir file into the Project folder instead of using an external link.',
      },
      {
        file: 'escape.mp4',
        code: 'escaping-symlink',
        summary: 'escape.mp4 points outside the Project folder and cannot be used for security reasons.',
        action: 'Copy the real escape.mp4 file into the Project folder instead of using an external link.',
      },
    ])
  }, 60_000)

  it('translates broken project.json into plain English and still scans media files', async () => {
    const dir = makeTemp('dome-health-bad-json-')
    writeFileSync(join(dir, 'project.json'), '{ invalid json')
    writeFileSync(join(dir, 'corrupt.mp4'), 'not-mp4')

    const report = await inspectFolderHealth(dir)
    expect(report.ok).toBe(false)
    const projBlocker = report.blockers.find((b) => b.file === 'project.json')
    expect(projBlocker).toBeDefined()
    expect(projBlocker!.code).toBe('invalid-project')
    expect(projBlocker!.summary).toContain('project.json')
    expect(projBlocker!.action).toContain('project.json')
    assertPlainEnglish(projBlocker!.summary)
    assertPlainEnglish(projBlocker!.action)

    expect(report.blockers.some((b) => b.file === 'corrupt.mp4' && b.code === 'corrupt-media')).toBe(true)
  }, 60_000)

  it('supports readOnly: true without writing assets.json and handles missing folder without throwing', async () => {
    const dir = makeTemp('dome-health-readonly-')
    copyFileSync(join(fixturesDir, 'good.mp4'), join(dir, 'good.mp4'))
    writeFileSync(join(dir, 'intro.html'), '<canvas id="c" width="320" height="240"></canvas><script>window.TOTAL=1;window.renderAt=()=>{}</script>')
    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({ name: 'RO', size: { w: 320, h: 240 }, fps: 30, scenes: ['intro.html'], audio: [] }),
    )

    const ro = await inspectFolderHealth(dir, { readOnly: true })
    expect(ro.ok).toBe(true)
    expect(existsSync(join(dir, 'assets.json'))).toBe(false)

    const missing = await inspectFolderHealth(join(dir, 'does-not-exist'))
    expect(missing.ok).toBe(false)
    expect(missing.blockers.length).toBeGreaterThan(0)
    assertPlainEnglish(missing.blockers[0].summary)
    assertPlainEnglish(missing.blockers[0].action)
  }, 60_000)
})

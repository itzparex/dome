import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'

// The skill's Final check is check-scenes.mjs, run by users' Agents with plain node (#25). This runs it the way
// skills/dome/SKILL.md says to, so a broken checker fails here instead of in someone's install.
const skill = readFileSync('skills/dome/SKILL.md', 'utf8')
const finalCheck = /## Final check[\s\S]*?```sh\r?\n([\s\S]*?)```/.exec(skill)?.[1] ?? ''
// ready-env's temp home breaks Edge's launch ("requires a non-default data directory"): give it the real one.
const home = userInfo().homedir
// An empty global npm folder, so a Playwright installed globally on this machine never answers for "not installed".
const noGlobal = mkdtempSync(join(tmpdir(), 'dome-npm-'))

function run(script: string, project: string, cwd = process.cwd(), extra: string[] = []) {
  const r = spawnSync('node', [script, project, ...extra], { cwd, encoding: 'utf8', timeout: 110_000, env: { ...process.env, USERPROFILE: home, HOME: home, npm_config_prefix: noGlobal, NODE_PATH: '' } })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

function project(scenes: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'dome-final-'))
  cpSync('examples/hello/hello.html', join(dir, 'hello.html'))
  for (const [name, html] of Object.entries(scenes)) writeFileSync(join(dir, name), html)
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ size: { w: 1080, h: 1920 }, fps: 30, scenes: ['hello.html', ...Object.keys(scenes)] }))
  return dir
}
const scene = (body: string, head = '') => `<!doctype html><canvas id="c" width="1080" height="1920"></canvas>${head}<script>${body}</script>`

test('SKILL.md makes the checker the Final check', () => {
  expect(finalCheck).toContain('node <this skill folder>/check-scenes.mjs <project folder>')
  expect(skill).toMatch(/Done when every Scene passes/)
})

test('the checker passes good Scenes and fails broken ones, with the error and exit 1', () => {
  test.setTimeout(300_000) // two checker runs of up to 110 s each
  const script = resolve('skills/dome/check-scenes.mjs')
  const good = project({})
  const stills = mkdtempSync(join(tmpdir(), 'dome-stills-'))
  const pass = run(script, good, process.cwd(), [stills, '--at=1.5'])
  expect(pass.out).toContain('PASS hello.html')
  expect(pass.code).toBe(0)
  expect(existsSync(join(stills, 'scene-1-end.png'))).toBe(true)
  expect(existsSync(join(stills, 'scene-1-t1.5.png'))).toBe(true)

  // A Scene that draws a Video file: DOME's /dome-video.js is missing here, the stand-in draws it, no error.
  const broken = project({
    'throws.html': scene('window.TOTAL = 3; window.renderAt = () => {}; kc.missing()'),
    'no-total.html': scene('window.renderAt = () => {}'),
    'bad-render.html': scene("window.TOTAL = 3; window.renderAt = () => { throw new Error('boom') }"),
    "video.html": scene("const g = document.getElementById('c').getContext('2d'); const s = domeVideo('speaker.mp4'); window.TOTAL = 3; window.ready = s.ready; window.renderAt = async (t) => g.drawImage(await s.frameAt(t), 0, 0, 1080, 1920)", '<script src="/dome-video.js"></script>'),
  })
  const json = JSON.parse(readFileSync(join(broken, 'project.json'), 'utf8'))
  json.scenes.push('../outside.html')
  json.audio = [{ file: 'gone.mp3', start: 0 }]
  writeFileSync(join(broken, 'project.json'), JSON.stringify(json))
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(broken, 'speaker.mp4')], { timeout: 30_000 })
  const { code, out } = run(script, broken)
  expect(out).toMatch(/FAIL throws\.html\r?\n {2}.*kc/)
  expect(out).toMatch(/FAIL no-total\.html\r?\n {2}.*TOTAL/)
  expect(out).toMatch(/FAIL bad-render\.html\r?\n {2}.*boom/)
  expect(out).toContain('PASS video.html')
  expect(out).toMatch(/FAIL \.\.\/outside\.html\r?\n {2}.*inside the Project folder/)
  expect(out).toMatch(/FAIL audio gone\.mp3\r?\n {2}.*is missing/)
  expect(out).toContain('5 failed')
  expect(code).toBe(1)
})

// The 63.5 s Scene that started this: length is judged in Frames, so the message names Frames, not seconds.
test('the checker rejects a Scene outside the 2–6 s band by Frames', () => {
  test.setTimeout(120_000)
  const script = resolve('skills/dome/check-scenes.mjs')
  const dir = project({ 'long.html': scene('window.TOTAL = 63.5; window.renderAt = () => {}') })
  const { code, out } = run(script, dir)
  expect(out).toMatch(/FAIL long\.html\r?\n {2}63\.5 s is 1905 Frames; Scenes run 2–6 s \(60–180 F\)/)
  expect(out).toContain('PASS hello.html')
  expect(code).toBe(1)
})

test('without Playwright the checker says how to install it and runs the still check', () => {
  test.setTimeout(300_000) // up to 30 s a Scene in the fallback
  // A copy of the skill outside the repo, run from outside it: no node_modules resolves Playwright.
  const root = mkdtempSync(join(tmpdir(), 'dome-skill-'))
  cpSync('skills/dome', join(root, 'dome'), { recursive: true })
  const script = join(root, 'dome', 'check-scenes.mjs')

  const pass = run(script, project({}), root)
  expect(pass.out).toContain('npm install playwright')
  expect(pass.out).toContain('PASS hello.html')
  expect(pass.code).toBe(0)

  // No Playwright here, so none of these Scenes is judged by length; 1 s would be legal only by accident.
  const broken = project({
    'throws.html': scene('window.TOTAL = 3; window.renderAt = () => {}; kc.missing()'),
    // The stand-in needs Playwright: a video Scene is never a pass here.
    'video.html': scene("domeVideo('speaker.mp4'); window.TOTAL = 3; window.renderAt = () => {}", '<script src="/dome-video.js"></script>'),
    'hangs.html': scene('window.TOTAL = 3; window.renderAt = () => {}; while (true) {}'),
  })
  const { code, out } = run(script, broken, root)
  expect(out).toMatch(/FAIL throws\.html\r?\n {2}.*kc is not defined/)
  expect(out).toMatch(/FAIL video\.html\r?\n {2}.*install Playwright/)
  expect(out).toMatch(/FAIL hangs\.html\r?\n {2}.*did not finish/)
  expect(code).toBe(1)
})

// Smoke test of the packaged app on Windows or macOS (npm run dist first): fresh home, empty PATH -> Setup shows the
// optional skill -> Install skill copies it out of the package -> PATH back, Re-check -> the editor opens examples/hello
// -> the Connect prompt points at the packaged SKILL.md -> shot in each theme. Usage: npm run smoke:packaged
// shortcut: Windows and macOS only; Linux CI would need a virtual display.
import { _electron as electron } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import readyEnv from './ready-env.mjs'

delete process.env.ELECTRON_RUN_AS_NODE
// electron-builder unpacks to win-unpacked, or mac-universal holding the .app
const exe = resolve(process.platform === 'darwin' ? 'release/mac-universal/DOME.app/Contents/MacOS/DOME' : 'release/win-unpacked/DOME.exe')
const done = readyEnv() // dummy Agent on PATH, temp home WITH the skill
const home = process.env.HOME // ready-env points HOME and USERPROFILE at the same temp home
rmSync(join(home, '.claude'), { recursive: true, force: true }) // now the skill is missing
const userData = mkdtempSync(join(tmpdir(), 'dome-pkg-'))
const ok = (cond, what) => console.log(cond ? 'PASS' : 'FAIL', what) || cond || (process.exitCode = 1)

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH' // Windows spells it Path
// An empty PATH: no Agent keeps the Setup window up (the skill alone no longer does, ADR 0008). Not ffmpeg: off Windows
// main appends Homebrew's dir, where release.yml installs it.
const app = await electron.launch({
  executablePath: exe,
  args: [`--user-data-dir=${userData}`],
  env: { ...process.env, DOME_PROJECT: resolve('examples/hello'), [pathKey]: '' },
})
try {
  // The runner is Apple silicon, so only the binary itself shows the Intel half is there (#16)
  if (process.platform === 'darwin') ok(execFileSync('lipo', ['-archs', exe], { encoding: 'utf8' }).trim().split(' ').sort().join(' ') === 'arm64 x86_64', 'the Mac app runs on Intel and Apple silicon')
  const page = await app.firstWindow()
  ok((await app.evaluate(({ app }) => app.isPackaged)), 'runs as the packaged app')
  const install = page.getByRole('button', { name: 'Install skill' })
  await install.waitFor({ timeout: 15_000 })
  ok(true, 'Setup shows Install skill on a fresh home')
  await install.click()
  await page.locator('#setup li[data-check="skill"].ok').waitFor({ timeout: 15_000 })
  ok(existsSync(join(home, '.claude', 'skills', 'dome', 'SKILL.md')), 'Install skill copied SKILL.md from the package')
  await app.evaluate((_e, path) => void (process.env.PATH = path), process.env.PATH)
  await page.getByRole('button', { name: 'Re-check' }).click()
  await page.locator('#export').waitFor({ state: 'visible', timeout: 15_000 })
  await page.locator('#export:not([disabled])').waitFor({ timeout: 15_000 })
  ok(true, 'editor opened examples/hello, Export enabled')
  await page.getByRole('button', { name: 'Connect your agent' }).click()
  await page.locator('#toast').waitFor({ timeout: 5_000 })
  const skill = join(await app.evaluate(({ app }) => app.getAppPath()), 'skills', 'dome', 'SKILL.md')
  const first = (await app.evaluate(({ clipboard }) => clipboard.readText())).split('\n')[0]
  ok(first.includes(`\`${skill}\``) && existsSync(skill), `the Connect prompt points at the packaged SKILL.md (${first})`)
  mkdirSync('.scratch', { recursive: true })
  for (const theme of ['dark', 'light', 'coffee', 'glass']) {
    // Through Settings, as a user picks it (the page's bridge is taken once, by the app)
    await page.locator('#settings').click()
    await page.locator('#settings-panel nav button[data-section="appearance"]').click()
    await page.locator(`input[name="theme"][value="${theme}"]`).click()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(800) // the panel shrinks shut
    await page.screenshot({ path: `.scratch/packaged-${process.platform}-${theme}.png` })
  }
} catch (e) {
  ok(false, String(e))
} finally {
  await app.close()
  rmSync(userData, { recursive: true, force: true })
  done()
}

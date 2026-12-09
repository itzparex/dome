import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, sep } from 'node:path'
import { launch } from './launch'

const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'

// Best effort: Electron's helper processes can hold the profile a moment past close on Windows.
const cleanUp = (root: string) => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  } catch {
    // left in temp dir for the OS to clear
  }
}

test('Hand off and Notes Send menus launch Antigravity CLI (agy -i), persist settings, and exclude Gemini CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dome-handoff-e2e-'))
  const binDir = join(root, 'bin')
  const dir = join(root, 'proj')
  const userData = join(root, 'user')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy'), '', { mode: 0o755 })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'Alpha', size: { w: 200, h: 200 }, fps: 30, scenes: ['a.html'] }))
  writeFileSync(join(dir, 'a.html'), '<canvas id="c" width="200" height="200"></canvas><script>window.TOTAL = 1; window.renderAt = () => {}</script>')
  const now = '2026-12-09T12:00:00.000Z'
  writeFileSync(
    join(dir, 'notes.json'),
    JSON.stringify({
      version: 1,
      next: 2,
      notes: [
        {
          n: 1,
          text: 'Make headline amber and bolder',
          done: false,
          scene: 'a.html',
          sceneTime: 0,
          time: 0,
          frame: 0,
          point: { x: 100, y: 100 },
          created: now,
          updated: now,
        },
      ],
    }),
  )

  let tempFile = ''
  try {
    const { app, page } = await launch({
      project: dir,
      userData,
      env: { [PATH_KEY]: `${binDir}${delimiter}${process.env[PATH_KEY] ?? ''}` },
    })
    const priorClipboard = await app.evaluate(({ clipboard }) => clipboard.readText())
    try {
      await app.evaluate(() => {
        const g = globalThis as { handoffSpawns?: [string, string[]][] }
        const { EventEmitter } = process.getBuiltinModule('node:events')
        g.handoffSpawns = []
        process.getBuiltinModule('node:child_process').spawn = ((file: string, args: string[]) => {
          g.handoffSpawns!.push([file, args])
          const child = Object.assign(new EventEmitter(), { unref: () => {}, stderr: new EventEmitter() })
          setTimeout(() => {
            child.emit('spawn')
            child.emit('close', 0)
          })
          return child
        }) as never
      })

      // Titlebar Hand off dropdown
      const handoffMenu = page.locator('#handoff-menu')
      await expect(handoffMenu).toBeVisible({ timeout: 15_000 })
      await handoffMenu.locator('summary').click()
      const topMenu = handoffMenu.locator('.menu')
      await expect(topMenu).toBeVisible()
      const topAgy = topMenu.getByRole('menuitem', { name: /Antigravity CLI/ })
      await expect(topAgy).toBeVisible()
      await expect(topAgy.locator('.agent-tag')).toHaveText('Ready')
      await expect(topAgy).not.toHaveClass(/\bmissing\b/)
      await expect(topMenu).not.toContainText(/gemini/i)
      await page.keyboard.press('Escape')
      await expect(topMenu).toBeHidden()

      // Notes footer Send dropdown
      await expect(page.locator('#note-list li')).toHaveCount(1)
      await expect(page.locator('#note-list li').first()).toContainText('Make headline amber and bolder')
      const notesHandoff = page.locator('#notes-handoff')
      await expect(notesHandoff).toBeVisible()
      await expect(notesHandoff).toHaveAttribute('data-disabled', 'false')

      await app.evaluate(({ clipboard }) => clipboard.writeText(''))
      await notesHandoff.locator('summary').click()
      const notesMenu = notesHandoff.locator('.menu')
      await expect(notesMenu).toBeVisible()
      await expect(notesMenu).not.toContainText(/gemini/i)
      await notesMenu.getByRole('menuitem', { name: /Antigravity CLI/ }).click()

      await expect(page.locator('#toast')).toBeVisible()
      await expect(page.locator('#toast')).toContainText('Handed off to Antigravity CLI')

      const settingsPath = join(userData, 'settings.json')
      await expect.poll(() => existsSync(settingsPath) && JSON.parse(readFileSync(settingsPath, 'utf8')).handoffAgent).toBe('agy')

      const prompt = await app.evaluate(({ clipboard }) => clipboard.readText())
      expect(prompt).toContain(join('skills', 'dome', 'SKILL.md'))
      expect(prompt).toContain('follow fix-notes.md')
      expect(prompt).toContain(`Project folder (open in DOME now): ${dir}`)
      expect(prompt).toContain('Fix these open Notes in notes.json: 1.')

      const spawns = await app.evaluate(() => (globalThis as { handoffSpawns?: [string, string[]][] }).handoffSpawns ?? [])
      expect(spawns).toHaveLength(1)
      const [spawnFile, spawnArgs] = spawns[0]
      if (process.platform === 'win32') {
        expect(spawnFile.toLowerCase()).toMatch(/cmd\.exe$/)
        const m = /-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(spawnArgs[0] ?? '')
        expect(m).not.toBeNull()
        const script = Buffer.from(m![1], 'base64').toString('utf16le')
        expect(script).toContain("Write-Host '> DOME handoff -> Antigravity CLI'; agy -i $p")
        const fm = /Get-Content -Raw -Encoding UTF8 -LiteralPath '([^']+dome-handoff-[^']+\.txt)'/.exec(script)
        expect(fm).not.toBeNull()
        tempFile = fm![1]
      } else if (process.platform === 'darwin') {
        expect(spawnFile).toBe('/usr/bin/osascript')
        const joined = spawnArgs.join(' ')
        const fm = /agy -i \\"\$\(cat '([^']+dome-handoff-[^']+\.txt)'\)\\"/.exec(joined)
        expect(fm).not.toBeNull()
        tempFile = fm![1]
      } else {
        expect(spawnFile).toBe('x-terminal-emulator')
        const joined = spawnArgs.join(' ')
        const fm = /agy -i "\$\(cat '([^']+dome-handoff-[^']+\.txt)'\)"/.exec(joined)
        expect(fm).not.toBeNull()
        tempFile = fm![1]
      }
      expect(existsSync(tempFile)).toBe(true)
      expect(realpathSync(tempFile).startsWith(realpathSync(dir) + sep)).toBe(false)
      expect(readFileSync(tempFile, 'utf8')).toBe(prompt)

      // Settings modal reflects persisted handoffAgent and updated options
      await page.locator('#settings').click()
      await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
      const select = page.locator('#handoff-agent')
      await expect(select).toBeVisible()
      await expect(select).toHaveValue('agy')
      const options = await select.locator('option').allTextContents()
      expect(options).toContain('Antigravity CLI')
      expect(options.join('\n')).not.toMatch(/gemini/i)
    } finally {
      if (tempFile) rmSync(tempFile, { force: true })
      await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), priorClipboard).catch(() => {})
      await app.close().catch(() => {})
    }
  } finally {
    cleanUp(root)
  }
})

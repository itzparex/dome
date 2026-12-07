import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { launch } from './launch'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sceneHtml = (color: string) => `<canvas id="c" width="200" height="200"></canvas><script>
  const g = document.getElementById('c').getContext('2d')
  window.TOTAL = 0.5
  window.renderAt = () => { g.fillStyle = '${color}'; g.fillRect(0, 0, 200, 200) }
</script>`
const T = '2026-11-27T10:00:00.000Z'
const note = (n: number, scene: string, extra: object = { point: { x: 100, y: 100 } }) => ({
  n, text: `Note on ${scene}`, done: false, scene, sceneTime: 0.1, time: 0.1, frame: 3, ...extra, created: T, updated: T,
})

function project(scenes: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dome-e2e-'))
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ size: { w: 200, h: 200 }, fps: 30, scenes }))
  for (const [i, f] of scenes.entries()) writeFileSync(join(dir, f), sceneHtml(['#ff0000', '#00ff00', '#0000ff'][i]))
  return dir
}
const readJson = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'))

// shell.trashItem moves the page into `trash` instead of the OS trash, and says what it was handed. failOnce: the first
// call fails after a second, as a busy OS trash can.
const fakeTrash = (trash: string, failOnce = false) => (app: ElectronApplication) =>
  app.evaluate(({ shell }, [trash, failOnce]) => {
    const { renameSync } = process.getBuiltinModule('node:fs')
    const { basename, join } = process.getBuiltinModule('node:path')
    const g = globalThis as unknown as { trashed: string[] }
    g.trashed = []
    let fail = failOnce
    shell.trashItem = async (path: string) => {
      if (fail) throw ((fail = false), await new Promise((r) => setTimeout(r, 1000)), new Error('The trash is busy'))
      g.trashed.push(path)
      renameSync(path, join(trash as string, basename(path)))
    }
  }, [trash, failOnce] as const)
const trashed = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { trashed: string[] }).trashed)

// Every file event main forwards to the page, own ones marked: each unmarked one is Claude activity.
async function recordForwarded(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { forwarded: string[] }
    g.forwarded = []
    const wc = BrowserWindow.getAllWindows()[0].webContents
    const send = wc.send.bind(wc)
    wc.send = (channel: string, ...args: unknown[]) => (channel === 'file-saved' && g.forwarded.push(String(args[0]) + (args[1] ? ' (own)' : '')), send(channel, ...args))
  })
  return () => app.evaluate(() => (globalThis as unknown as { forwarded: string[] }).forwarded)
}

const rows = (page: Page) => page.locator('#scene-list > li')
const seekButton = (page: Page, i: number) => rows(page).nth(i).locator('button:first-child') // the row itself, not its trash
const names = (page: Page) => page.locator('#scene-list .name').allTextContents()

test('the trash icon deletes a Scene, its page goes to the trash, its Notes go, and nothing counts as Claude activity', async () => {
  const dir = project(['a.html', 'b.html', 'c.html'])
  const trash = mkdtempSync(join(tmpdir(), 'dome-trash-'))
  // Notes 2 and 3 go: a point on b.html and a span that starts in it. Note 4 is a span from a.html into b.html: it stays.
  mkdirSync(join(dir, 'notes'))
  writeFileSync(join(dir, 'notes', 'note-2.png'), 'x')
  writeFileSync(
    join(dir, 'notes.json'),
    JSON.stringify({
      version: 1,
      next: 5,
      notes: [
        note(1, 'a.html'),
        { ...note(2, 'b.html'), image: 'notes/note-2.png' },
        note(3, 'b.html', { range: { start: 0.6, end: 1.2 }, scenes: ['b.html', 'c.html'] }),
        note(4, 'a.html', { range: { start: 0.4, end: 0.6 }, scenes: ['a.html', 'b.html'] }),
      ],
    }),
  )
  const { app, page } = await launch({ project: dir, onLaunch: fakeTrash(trash) })
  try {
    await expect(page.locator('#note-list li')).toHaveCount(4)
    const forwarded = await recordForwarded(app)
    const del = rows(page).nth(1).getByRole('button', { name: 'Delete Scene b.html' })
    await expect(del).toBeHidden()
    await rows(page).nth(1).hover()
    await expect(del).toBeVisible()
    await del.click()
    const confirm = page.getByRole('dialog', { name: 'Delete Scene' })
    await expect(confirm).toBeVisible()
    await expect(confirm).toContainText('Delete b.html and its 2 Notes?')
    // Cancel changes nothing.
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(confirm).toBeHidden()
    expect(readJson(dir, 'project.json').scenes).toEqual(['a.html', 'b.html', 'c.html'])

    await rows(page).nth(1).hover()
    await del.click()
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirm).toBeHidden()
    // The Scene list and the Timeline drop it without a reopen.
    await expect(rows(page)).toHaveCount(2)
    expect(await names(page)).toEqual(['01  a.html', '02  c.html'])
    await expect(page.locator('#strips > div')).toHaveCount(2)
    expect(readJson(dir, 'project.json').scenes).toEqual(['a.html', 'c.html'])
    expect(await trashed(app)).toEqual([join(dir, 'b.html')])
    expect(existsSync(join(trash, 'b.html'))).toBe(true) // moved, never erased
    await expect.poll(() => readJson(dir, 'notes.json').notes.map((n: { n: number }) => n.n)).toEqual([1, 4])
    await expect.poll(() => existsSync(join(dir, 'notes', 'note-2.png'))).toBe(false)
    await expect(page.locator('#note-list li')).toHaveCount(2)
    // A file saved after the delete is reported after it: the page's move is the only other event, and it is the app's own.
    writeFileSync(join(dir, 'later.txt'), 'x')
    await expect.poll(forwarded).toContain('later.txt')
    expect(await forwarded()).toEqual(['b.html (own)', 'later.txt'])
  } finally {
    await app.close()
  }
})

test('Delete or Backspace on the selected Scene opens the confirm; a Scene with no Notes says so; a failed delete can be tried again', async () => {
  const dir = project(['a.html', 'b.html', 'c.html'])
  const trash = mkdtempSync(join(tmpdir(), 'dome-trash-'))
  const { app, page } = await launch({ project: dir, onLaunch: fakeTrash(trash, true) })
  try {
    const confirm = page.getByRole('dialog', { name: 'Delete Scene' })
    // A focused row: Backspace, the Mac keyboard's delete key.
    await seekButton(page, 1).click()
    await page.keyboard.press('Backspace')
    await expect(confirm).toContainText('Delete b.html?')
    await page.keyboard.press('Escape')
    await expect(confirm).toBeHidden()
    // Nothing focused: the current Scene (b.html, clicked above).
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.keyboard.press('Delete')
    await expect(confirm).toContainText('Delete b.html?')
    const ok = confirm.getByRole('button', { name: 'Delete', exact: true })
    await expect(confirm.getByRole('button', { name: 'Cancel' })).toBeFocused() // a stray Enter keeps the Scene
    await page.keyboard.press('Tab')
    await page.keyboard.press('Enter')
    // While main works the confirm stays, locked: its answer is about the Scene it names.
    await expect(ok).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(confirm).toContainText('The trash is busy')
    await expect(confirm).toBeVisible()
    expect(readJson(dir, 'project.json').scenes).toEqual(['a.html', 'b.html', 'c.html']) // a failed move changes nothing
    expect(existsSync(join(dir, 'b.html'))).toBe(true)
    await ok.click() // tried again
    await expect(confirm).toBeHidden()
    await expect(rows(page)).toHaveCount(2)
    expect(await trashed(app)).toEqual([join(dir, 'b.html')])

    await seekButton(page, 0).click()
    await page.keyboard.press('Shift+Delete') // a modifier: not this shortcut
    await expect(confirm).toBeHidden()
    await page.keyboard.press('Delete')
    await expect(confirm).toContainText('Delete a.html?')
    await ok.click()
    await expect(rows(page)).toHaveCount(1)
    expect(readJson(dir, 'project.json').scenes).toEqual(['c.html'])
    expect(await trashed(app)).toEqual([join(dir, 'b.html'), join(dir, 'a.html')])
  } finally {
    await app.close()
  }
})

test('the last Scene cannot be deleted: its button is off with a tooltip, and main refuses it too', async () => {
  const dir = project(['a.html'])
  const trash = mkdtempSync(join(tmpdir(), 'dome-trash-'))
  const { app, page } = await launch({ project: dir, onLaunch: fakeTrash(trash) })
  try {
    const del = rows(page).nth(0).getByRole('button', { name: 'Delete Scene a.html' })
    await rows(page).nth(0).hover()
    await expect(del).toBeDisabled()
    await expect(del).toHaveAttribute('title', 'The last Scene of a Project cannot be deleted')
    // The key does nothing either.
    await seekButton(page, 0).click()
    await page.keyboard.press('Delete')
    const confirm = page.getByRole('dialog', { name: 'Delete Scene' })
    await expect(confirm).toBeHidden()
    // A page that skips its own check (forced on here) still meets main's.
    await del.evaluate((b: HTMLButtonElement) => ((b.disabled = false), b.click()))
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirm).toContainText('The last Scene of a Project cannot be deleted')
    expect(readJson(dir, 'project.json').scenes).toEqual(['a.html'])
    expect(await trashed(app)).toEqual([])
    expect(existsSync(join(dir, 'a.html'))).toBe(true)
  } finally {
    await app.close()
  }
})

test('a delete that could not finish is refused up front: unreadable Notes, then a broken project.json', async () => {
  const dir = project(['a.html', 'b.html'])
  writeFileSync(join(dir, 'notes.json'), '{ broken')
  const { app, page } = await launch({ project: dir })
  try {
    const confirm = page.getByRole('dialog', { name: 'Delete Scene' })
    const ok = confirm.getByRole('button', { name: 'Delete', exact: true })
    await rows(page).nth(1).hover()
    await page.getByRole('button', { name: 'Delete Scene b.html' }).click()
    await expect(confirm).toContainText('notes.json could not be read')
    await expect(ok).toBeDisabled()
    await page.keyboard.press('Escape')
    writeFileSync(join(dir, 'notes.json'), JSON.stringify({ version: 1, next: 1, notes: [] }))
    await expect(page.locator('#notes-status')).toBeHidden()
    writeFileSync(join(dir, 'project.json'), '{ nope')
    await expect(page.locator('.error')).toBeVisible()
    await rows(page).nth(1).hover()
    await page.getByRole('button', { name: 'Delete Scene b.html' }).click()
    await expect(confirm).toContainText('project.json has an error')
    await expect(ok).toBeDisabled()
    expect(existsSync(join(dir, 'b.html'))).toBe(true)
  } finally {
    await app.close()
  }
})

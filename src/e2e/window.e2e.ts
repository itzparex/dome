import { expect, test, type ElectronApplication } from '@playwright/test'
import { launch } from './launch'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function oneScene() {
  const dir = mkdtempSync(join(tmpdir(), 'dome-e2e-'))
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ size: { w: 200, h: 200 }, fps: 30, scenes: ['a.html'] }))
  writeFileSync(join(dir, 'a.html'), `<canvas id="c" width="200" height="200"></canvas><script>
    window.TOTAL = 1
    window.renderAt = () => {}
  </script>`)
  return dir
}

// Best effort: Electron's helper processes can hold the profile a moment past close on Windows.
const cleanUp = (...dirs: string[]) => {
  for (const d of dirs)
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 10 })
    } catch {
      // left in %TEMP% for the OS to clear
    }
}

const win = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow, Menu }) => {
    const w = BrowserWindow.getAllWindows()[0]
    const roles = (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items.map((s) => s.role) ?? [])
    return {
      chrome: w.getBounds().height - w.getContentBounds().height, // native title bar + menu bar height
      maximized: w.isMaximized(),
      minimized: w.isMinimized(),
      roles,
    }
  })

test('frameless window: the header drags, its own buttons (not on macOS) minimise, maximise and close, the menu keeps its shortcuts', async () => {
  const dir = oneScene()
  const { app, page } = await launch({ project: dir })
  try {
    // No native title bar or menu bar, but the menu is still set, so its accelerators work.
    const start = await win(app)
    expect(start.chrome).toBe(0)
    expect(start.roles).toEqual(expect.arrayContaining(['undo', 'copy', 'paste', 'reload', 'toggledevtools']))

    // The header drags the window; its controls still click.
    const region = (sel: string) => page.locator(sel).evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region'))
    expect(await region('header')).toBe('drag')
    const captions = process.platform === 'darwin' ? [] : ['#win-min', '#win-max', '#win-close'] // hidden on macOS
    for (const sel of ['#projects', '#projects .menu', '#export-status', '#resolution', '#export', ...captions])
      expect(await region(sel), sel).toBe('no-drag')
    // An Export error in the header can be selected and copied.
    expect(await page.locator('#export-status').evaluate((el) => getComputedStyle(el).userSelect)).toBe('text')
    // While files from disk are dragged over the window the header takes drops too (a drag region is OS caption area).
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(['x'], 'x.txt'))
      window.dispatchEvent(new DragEvent('dragover', { dataTransfer }))
    })
    expect(await region('header')).toBe('no-drag')
    await page.evaluate(() => window.dispatchEvent(new DragEvent('drop')))
    expect(await region('header')).toBe('drag')

    // Maximise / restore by keyboard: the label and the window follow. The one test that takes focus in a hidden run:
    // Windows activates a window it maximises, and the menu accelerators below need it. macOS hides these buttons for
    // its own traffic lights (the macOS test below).
    if (process.platform !== 'darwin') {
      const max = page.getByRole('button', { name: 'Maximise' })
      await max.focus()
      await page.keyboard.press('Enter')
      await expect.poll(async () => (await win(app)).maximized).toBe(true)
      await expect(page.getByRole('button', { name: 'Restore' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect.poll(async () => (await win(app)).maximized).toBe(false)
      await expect(max).toBeVisible()

      await page.getByRole('button', { name: 'Minimise' }).click()
      await expect.poll(async () => (await win(app)).minimized).toBe(true)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore())
    }

    // Ctrl+Z / Ctrl+C / Ctrl+V in the Note text box.
    await page.keyboard.press('n')
    const r = (await page.locator('#marks').boundingBox())!
    await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2)
    const box = page.locator('#note-pop textarea')
    await box.fill('Bigger')
    await box.press('ControlOrMeta+a')
    await box.press('ControlOrMeta+c')
    await box.press('ArrowRight') // collapses to the end; End does not move the caret on a Mac
    await box.press('ControlOrMeta+v')
    await expect(box).toHaveValue('BiggerBigger')
    await box.press('ControlOrMeta+z')
    await expect(box).toHaveValue('Bigger')

    // A key the page leaves alone reaches the hidden menu's accelerators: Ctrl+Shift+I opens devtools. Sent as an OS-like
    // input event: Playwright's keyboard (CDP) never reaches menu accelerators, framed window or not.
    // Accelerators need the window focused, which the restore above does not always give back (main: 3 in 15 missed).
    await page.locator('#note-cancel').click()
    if (process.platform === 'darwin') {
      // macOS keeps its menu bar on a frameless window, and its key equivalents go through the native menu, which
      // sendInputEvent never reaches: check the devtools item is there instead.
      const roles = await app.evaluate(({ Menu }) =>
        Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items.map((s) => s.role) ?? []),
      )
      expect(roles).toContain('toggledevtools') // Electron reports roles in lower case
    } else {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus())
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(true)
      await app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0].webContents
        for (const type of ['keyDown', 'keyUp'] as const) w.sendInputEvent({ type, keyCode: 'I', modifiers: ['control', 'shift'] })
      })
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.isDevToolsOpened())).toBe(true)
    }

    if (process.platform !== 'darwin') {
      const closed = app.waitForEvent('close')
      // Any press feedback on Close (#77) repaints it between mouse down and up, and Playwright's click then waits for an
      // input ack the closed window never sends (main 12/12 green, with press feedback ~1 in 3 red). Only that error is
      // allowed; the close event below is the proof.
      await page
        .getByRole('button', { name: 'Close' })
        .click()
        .catch((e: Error) => expect(e.message).toContain('has been closed'))
      await closed
    }
  } finally {
    await app.close() // a no-op once Close has closed it
    cleanUp(dir)
  }
})

test('macOS: the native window buttons sit on the header line, clear of the logo, and the app hides its own', async () => {
  test.skip(process.platform !== 'darwin', 'the traffic lights are macOS only')
  const dir = oneScene()
  const { app, page } = await launch({ project: dir })
  try {
    await expect(page.locator('.win-buttons')).toBeHidden()
    // The header lines up on its text baseline: measure once the bundled fonts have loaded.
    await page.evaluate(() => document.fonts.ready)
    const lights = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getWindowButtonPosition())
    const logo = (await page.locator('header h1').boundingBox())!
    const exportButton = (await page.locator('#export').boundingBox())!
    // macOS draws three 14 px lights 6 px apart from lights.x (its sizes, checked on a real capture, not read from the
    // OS): the logo starts past them, with the header's gap to spare.
    expect(logo.x).toBeGreaterThanOrEqual(lights!.x + 3 * 14 + 2 * 6 + 14)
    // Their 14 px row is centred on the header's controls (Export is its tallest).
    expect(Math.abs(lights!.y + 7 - (exportButton.y + exportButton.height / 2))).toBeLessThanOrEqual(1.5)

    // Native full screen hides the lights: the logo goes back to the gutter, then makes room again on the way out.
    // The window's own events, not setFullScreen: a real one opens a Space on the user's screen mid-run.
    const fullScreen = (on: boolean) =>
      app.evaluate(({ BrowserWindow }, on) => BrowserWindow.getAllWindows()[0].emit(on ? 'enter-full-screen' : 'leave-full-screen'), on)
    const logoX = () => page.locator('header h1').boundingBox().then((b) => b?.x).catch(() => null) // reload-safe
    await fullScreen(true)
    await expect.poll(logoX).toBe(24) // --gutter
    await fullScreen(false)
    await expect.poll(logoX).toBe(logo.x)
    // A Project switch reloads the page, in full screen too: the page asks main at first paint.
    await app.evaluate(({ BrowserWindow }) => (BrowserWindow.getAllWindows()[0].isFullScreen = () => true))
    await page.reload()
    await expect.poll(logoX).toBe(24)
  } finally {
    await app.close()
    cleanUp(dir)
  }
})

test('caption buttons: hover lifts them onto the panel step, a press darkens them, neither moves them', async () => {
  test.skip(process.platform === 'darwin', 'macOS shows its own traffic lights instead')
  const dir = oneScene()
  const { app, page } = await launch({ project: dir })
  try {
    // Values no rule hard-codes, so a button that ignores the tokens shows (#71's lesson). The blocker keeps the
    // presses from acting (Close would close the window).
    await page.evaluate(() => {
      const root = document.documentElement.style
      root.setProperty('--panel-2', 'rgb(1, 2, 3)')
      root.setProperty('--text', 'rgb(4, 5, 6)')
      root.setProperty('--press-tone', '0.5')
      document.addEventListener('click', (e) => (e.preventDefault(), e.stopImmediatePropagation()), true)
    })
    // The fonts load after the first paint and would shift the header by half a pixel under the test (#80).
    await page.evaluate(() => document.fonts.ready)
    for (const name of ['Minimise', 'Maximise', 'Close']) {
      const button = page.getByRole('button', { name, exact: true })
      const look = () => button.evaluate((el) => ({ bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color, filter: getComputedStyle(el).filter, scale: getComputedStyle(el).scale, box: JSON.stringify(el.getBoundingClientRect()) }))
      const box = (await button.boundingBox())!
      const at = await look()
      expect(at.bg, name).toBe('rgba(0, 0, 0, 0)')
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await expect.poll(look, { message: name }).toMatchObject({ bg: 'rgb(1, 2, 3)', color: 'rgb(4, 5, 6)', filter: 'none', box: at.box })
      await page.mouse.down()
      await expect.poll(look, { message: `${name} pressed` }).toMatchObject({ filter: 'brightness(0.5)', scale: 'none', box: at.box })
      await page.mouse.up()
      await expect.poll(look, { message: `${name} released` }).toMatchObject({ filter: 'none' })
      await page.mouse.move(0, 400)
      await expect.poll(look, { message: `${name} left` }).toMatchObject({ bg: 'rgba(0, 0, 0, 0)' })
    }
  } finally {
    await app.close()
    cleanUp(dir)
  }
})

// #52: a zoomed page left the picture no room (1.5x at 1280x720 = a 1x2 px picture), and Chromium kept the zoom in
// the profile, so it came back after a relaunch. The Timeline's own zoom (+ / -, Ctrl+wheel) is not page zoom.
test('page zoom stays 1: a zoom kept in the profile is reset, Ctrl+plus / minus and Ctrl+wheel never zoom the page', async () => {
  const dir = oneScene()
  const userData = mkdtempSync(join(tmpdir(), 'dome-zoom-'))
  const zoom = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
  let { app, page } = await launch({ project: dir, userData })
  try {
    // A zoom from an older DOME, saved in the profile on close.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.5))
    await app.close()
    expect(readFileSync(join(userData, 'Preferences'), 'utf8')).toMatch(/per_host_zoom_levels.*:2\.22/) // level 2.22 = 1.5x, kept for the relaunch
    ;({ app, page } = await launch({ project: dir, userData }))
    await expect.poll(() => zoom(app)).toBe(1)

    // No menu item zooms the page: macOS key equivalents go through the native menu, which sendInputEvent never reaches.
    const zoomItems = await app.evaluate(({ Menu }) =>
      (Menu.getApplicationMenu()?.items ?? []).flatMap((i) => i.submenu?.items ?? []).filter((s) => /^(zoomin|zoomout|resetzoom)$/.test(s.role ?? '') && s.enabled).map((s) => s.role),
    )
    expect(zoomItems).toEqual([])
    if (process.platform !== 'darwin') {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus())
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFocused())).toBe(true)
      const s = (await page.locator('#stage').boundingBox())!
      await app.evaluate(({ BrowserWindow }, s) => {
        const w = BrowserWindow.getAllWindows()[0].webContents
        w.sendInputEvent({ type: 'mouseWheel', x: Math.round(s.x + s.width / 2), y: Math.round(s.y + s.height / 2), deltaY: 120, modifiers: ['control'] })
        // Twice in, once out, so no mix of them cancels out. Ctrl+Shift+= is the Plus the menu's Zoom In answers to.
        for (const [keyCode, shift] of [['Plus', true], ['Plus', false], ['-', false]] as const)
          for (const type of ['keyDown', 'keyUp'] as const) w.sendInputEvent({ type, keyCode, modifiers: shift ? ['control', 'shift'] : ['control'] })
        // Last, a menu shortcut that does act: once devtools opens, every key before it has been through the menu.
        for (const type of ['keyDown', 'keyUp'] as const) w.sendInputEvent({ type, keyCode: 'I', modifiers: ['control', 'shift'] })
      }, s)
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.isDevToolsOpened())).toBe(true)
    }
    expect(await zoom(app)).toBe(1)
  } finally {
    await app.close()
    cleanUp(dir, userData)
  }
})

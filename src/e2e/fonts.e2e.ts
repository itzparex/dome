import { expect, test } from '@playwright/test'
import { launch } from './launch'

// The editor's fonts ship inside the app: opening it asks no font host for anything, so none sees the user's IP, and
// offline it looks the same as online.
test('the editor loads its fonts from the app, never from a font host on the internet', async () => {
  const { app, page } = await launch({
    waitForExport: false,
    // Before the window loads, every web request the app makes is recorded. Ready-guard first: electron.launch()
    // can resolve before the app fires 'ready' on a loaded runner, and session.defaultSession then throws "can
    // only be received when app is ready" underneath this hook — attempt 1 of run 48020259221, root-caused from
    // the job log (banked at KapeCut-win-e2e/.scratch/pr2-macos-failed.log). Polling isReady() lets a degraded
    // runner delay the instrumentation instead of failing it: the #78/#94 flake-under-load family. Scoped here
    // rather than to launch.ts because this is the only ready-gated session accessor among all e2e hooks
    // (verified by grep over src/e2e), and launch.ts serves every test in the suite.
    onLaunch: async (app) => {
      const deadline = Date.now() + 30_000
      for (;;) {
        try {
          if (await app.evaluate(({ app: ea }) => ea.isReady())) break
        } catch {
          // The poll itself can race the connection for a moment; keep polling until the budget ends.
        }
        if (Date.now() > deadline) throw new Error('fonts guard: the Electron app never became ready within 30 s')
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      await app.evaluate(({ session }) => {
        const web: string[] = []
        Object.assign(globalThis, { web })
        session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (d, done) => (web.push(d.url), done({})))
      })
    },
  })
  try {
    // Each face the look uses loads (a missing file would leave document.fonts.load empty, not throw).
    for (const font of ['22px "Archivo Black"', '400 16px Geist', '600 16px Geist', '500 12px "Geist Mono"'])
      expect(await page.evaluate((f) => document.fonts.load(f).then((faces) => faces.length), font), font).toBeGreaterThan(0)
    const web = await app.evaluate(() => (globalThis as unknown as { web: string[] }).web)
    expect(web.filter((url) => /google|gstatic/i.test(new URL(url).hostname))).toEqual([])
  } finally {
    await app.close()
  }
})

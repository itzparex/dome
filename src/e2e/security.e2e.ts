import { expect, test } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { launch } from './launch'

const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'

const cleanUp = (root: string) => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  } catch {
    // left in temp dir for the OS to clear
  }
}

test('CSP blocks external Scene requests and untrusted UI events cannot trigger handoff, updates, or settings', async () => {
  const canaryHits: Array<{ method: string; url: string }> = []
  const canaryServer = createServer((req, res) => {
    canaryHits.push({ method: req.method ?? 'GET', url: req.url ?? '/' })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise<void>((done) => canaryServer.listen(0, '127.0.0.1', done))
  const canaryPort = (canaryServer.address() as AddressInfo).port

  const installer = Buffer.from('not a real installer')
  const sha512 = createHash('sha512').update(installer).digest('base64')
  const feedYaml =
    `version: 9.9.9\nfiles:\n  - url: dome-9.9.9.exe\n    sha512: ${sha512}\n    size: ${installer.length}\n` +
    `path: dome-9.9.9.exe\nsha512: ${sha512}\nreleaseDate: '2026-12-09T00:00:00.000Z'\n`
  const updateDownloads: string[] = []
  const updateServer = createServer((req, res) => {
    if (/^\/latest(-mac|-linux)?\.yml/.test(req.url ?? '')) return res.end(feedYaml)
    if (req.url === '/dome-9.9.9.exe') {
      updateDownloads.push(req.url)
      return res.end(installer)
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((done) => updateServer.listen(0, '127.0.0.1', done))
  const updatePort = (updateServer.address() as AddressInfo).port

  const root = mkdtempSync(join(tmpdir(), 'dome-security-e2e-'))
  const binDir = join(root, 'bin')
  const dir = join(root, 'proj')
  const userData = join(root, 'user')
  const cacheDir = `dome-security-updater-${randomUUID()}`
  const updateConfig = join(root, 'dev-app-update.yml')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy'), '', { mode: 0o755 })
  writeFileSync(
    updateConfig,
    `provider: generic\nurl: http://127.0.0.1:${updatePort}/\nupdaterCacheDirName: ${cacheDir}\n`,
  )
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'SecTest', size: { w: 200, h: 200 }, fps: 30, scenes: ['attack.html'] }))
  const now = '2026-12-09T12:00:00.000Z'
  writeFileSync(
    join(dir, 'notes.json'),
    JSON.stringify({
      version: 1,
      next: 2,
      notes: [
        {
          n: 1,
          text: 'Check security boundary',
          done: false,
          scene: 'attack.html',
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
  writeFileSync(
    join(dir, 'attack.html'),
    `<!doctype html>
<html>
<body>
<canvas id="c" width="200" height="200"></canvas>
<script>
  window.TOTAL = 2;
  window.renderAt = (t) => {
    if (t > 0) throw new Error('scene draw failed at ' + t);
  };
  window.__cspViolations = [];
  document.addEventListener('securitypolicyviolation', (e) => {
    window.__cspViolations.push({
      directive: e.effectiveDirective || e.violatedDirective,
      blockedURI: e.blockedURI,
    });
  });

  // Exfiltration attempts blocked by sceneCsp()
  fetch('http://127.0.0.1:${canaryPort}/exfil').catch(() => {});
  const img = document.createElement('img');
  img.src = 'http://127.0.0.1:${canaryPort}/img';
  document.body.appendChild(img);
  const evilScript = document.createElement('script');
  evilScript.src = 'http://127.0.0.1:${canaryPort}/evil.js';
  document.body.appendChild(evilScript);

  // Untrusted privileged UI click/change attempts against parent app DOM — blocked cross-origin
  window.__parentErrors = [];
  const tryParent = (fn) => {
    try {
      fn();
      window.__parentErrors.push('unexpected-success');
    } catch (e) {
      window.__parentErrors.push(e && e.name ? e.name : String(e));
    }
  };
  tryParent(() => parent.document.querySelector('#handoff-menu summary')?.click());
  tryParent(() => parent.document.querySelector('#handoff-menu [role="menuitem"]')?.click());
  tryParent(() => parent.document.querySelector('#notes-handoff summary')?.click());
  tryParent(() => parent.document.querySelector('#notes-handoff [role="menuitem"]')?.click());
  tryParent(() => parent.document.querySelector('#update-action')?.click());
  tryParent(() => {
    const idle = parent.document.querySelector('#idle-minutes');
    if (idle) {
      idle.value = '99';
      idle.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  tryParent(() => {
    const agent = parent.document.querySelector('#handoff-agent');
    if (agent) {
      agent.value = 'codex';
      agent.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  tryParent(() => {
    const lightTheme = parent.document.querySelector('input[name="theme"][value="light"]');
    if (lightTheme) {
      lightTheme.click();
      lightTheme.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
</script>
</body>
</html>`,
  )

  let tempFile = ''
  try {
    const { app, page } = await launch({
      project: dir,
      userData,
      env: {
        [PATH_KEY]: `${binDir}${delimiter}${process.env[PATH_KEY] ?? ''}`,
        DOME_UPDATE_CONFIG: updateConfig,
        DOME_RELEASE_REPO: 'dome/dome',
      },
      onLaunch: async (launchedApp) => {
        await launchedApp.evaluate(({ shell }) => {
          const g = globalThis as { handoffSpawns?: [string, string[]][]; openedUrls?: string[] }
          const { EventEmitter } = process.getBuiltinModule('node:events')
          const cp = process.getBuiltinModule('node:child_process')
          const realSpawn = cp.spawn
          g.handoffSpawns = []
          g.openedUrls = []
          cp.spawn = ((file: string, args: string[], opts: unknown) => {
            if (file === '/usr/bin/osascript' || file === 'x-terminal-emulator' || /cmd\.exe$/i.test(file)) {
              g.handoffSpawns!.push([file, args])
              const child = Object.assign(new EventEmitter(), { unref: () => {}, stderr: new EventEmitter() })
              setTimeout(() => {
                child.emit('spawn')
                child.emit('close', 0)
              })
              return child
            }
            return realSpawn.call(cp, file, args, opts as never)
          }) as never
          shell.openExternal = (async (url: string) => {
            g.openedUrls!.push(url)
          }) as typeof shell.openExternal
        })
      },
    })

    const priorClipboard = await app.evaluate(({ clipboard }) => clipboard.readText())
    try {
      const sceneLocator = page.locator('iframe[data-scene="attack.html"]')
      const sceneHandle = await sceneLocator.elementHandle()
      const sceneFrame = (await sceneHandle?.contentFrame())!
      await sceneHandle?.dispose()
      expect(sceneFrame).not.toBeNull()

      // All three CSP-blocked exfiltration channels raise securitypolicyviolation in the Scene
      await expect
        .poll(
          () =>
            sceneFrame.evaluate(() =>
              ((window as unknown as { __cspViolations?: Array<{ directive: string }> }).__cspViolations ?? []).map((v) =>
                v.directive === 'script-src-elem' ? 'script-src' : v.directive,
              ),
            ),
          { timeout: 10_000 },
        )
        .toEqual(expect.arrayContaining(['connect-src', 'img-src', 'script-src']))

      expect(canaryHits).toEqual([])
      const parentErrors = await sceneFrame.evaluate(() => (window as unknown as { __parentErrors?: string[] }).__parentErrors ?? [])
      expect(parentErrors.length).toBe(8)
      expect(parentErrors.every((e) => e === 'SecurityError')).toBe(true)

      // Trigger Scene error overlay so `.error .handoff` becomes visible, then attack it from inside the Scene iframe
      await page.locator('#scrub').evaluate((el: HTMLInputElement) => {
        el.value = '0.5'
        el.dispatchEvent(new Event('input'))
      })
      await expect(page.locator('.error .handoff')).toBeVisible()

      expect(
        await sceneFrame.evaluate(() => {
          try {
            const doc = window.parent.document
            const errBtn = doc.querySelector('.error .handoff') as HTMLButtonElement | null
            errBtn?.click()
            return 'unexpected-success'
          } catch (e) {
            return e instanceof Error ? e.name : String(e)
          }
        }),
      ).toBe('SecurityError')

      // Open Settings > Updates so `#update-action` is armed, then attempt untrusted click from inside the Scene iframe
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const panel = page.getByRole('dialog', { name: 'Settings' })
      await expect(panel).toBeVisible()
      await panel.getByRole('navigation').getByRole('button', { name: 'Updates' }).click()
      await expect(panel.locator('#update-action')).toBeVisible({ timeout: 15_000 })

      expect(
        await sceneFrame.evaluate(() => {
          try {
            const doc = window.parent.document
            ;(doc.querySelector('#update-action') as HTMLButtonElement | null)?.click()
            return 'unexpected-success'
          } catch (e) {
            return e instanceof Error ? e.name : String(e)
          }
        }),
      ).toBe('SecurityError')
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()

      // Verify zero untrusted handoffs, zero external URL opens, zero update downloads, zero persisted settings mutations
      expect(await app.evaluate(() => (globalThis as { handoffSpawns?: unknown[] }).handoffSpawns)).toEqual([])
      expect(await app.evaluate(() => (globalThis as { openedUrls?: unknown[] }).openedUrls)).toEqual([])
      expect(updateDownloads).toEqual([])
      expect(existsSync(join(userData, 'settings.json'))).toBe(false)
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
      await expect(page.locator('#handoff-menu .menu')).toBeHidden()
      await expect(page.locator('#notes-handoff .menu')).toBeHidden()
      await expect(page.locator('#toast')).toBeHidden()
      expect(canaryHits).toEqual([])

      // Genuine user interaction (Playwright trusted click) on `#handoff-menu [role="menuitem"]` still succeeds
      const handoffMenu = page.locator('#handoff-menu')
      await expect(handoffMenu).toBeVisible()
      await handoffMenu.locator('summary').click()
      const menu = handoffMenu.locator('.menu')
      await expect(menu).toBeVisible()
      await menu.getByRole('menuitem', { name: /Antigravity CLI/ }).click()

      await expect(page.locator('#toast')).toBeVisible()
      await expect(page.locator('#toast')).toContainText('Handed off to Antigravity CLI')
      const spawns = await app.evaluate(() => (globalThis as { handoffSpawns?: [string, string[]][] }).handoffSpawns ?? [])
      expect(spawns).toHaveLength(1)
      const [, spawnArgs] = spawns[0]
      if (process.platform === 'win32') {
        const enc = /-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(spawnArgs[0] ?? '')
        if (enc) {
          const decoded = Buffer.from(enc[1], 'base64').toString('utf16le')
          const fm = /LiteralPath '([^']+dome-handoff-[^']+\.txt)'/.exec(decoded)
          if (fm) tempFile = fm[1]
        }
      } else {
        const joined = spawnArgs.join(' ')
        const fm = /([^'"\s]+dome-handoff-[^'"\s]+\.txt)/.exec(joined)
        if (fm) tempFile = fm[1]
      }
    } finally {
      if (tempFile) rmSync(tempFile, { force: true })
      await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), priorClipboard).catch(() => {})
      await app.close().catch(() => {})
    }
  } finally {
    canaryServer.close()
    updateServer.close()
    cleanUp(root)
    const cache =
      process.platform === 'win32' ? process.env.LOCALAPPDATA : (process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'))
    if (cache && process.platform !== 'darwin') rmSync(join(cache, cacheDir), { recursive: true, force: true })
  }
})

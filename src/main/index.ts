import { app, BrowserWindow, clipboard, dialog, Menu, nativeTheme, net, protocol, shell } from 'electron'
import { createReadStream, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { APP_URL, handle, isAppPage, on } from './app-sender'
import { appCsp, sceneCsp, withCspHeader } from './csp'
import { fileUnder } from './file-under'
import {
  SCENE_HOST,
  SCENE_ORIGIN,
  SCENE_SCHEME,
  injectSceneBootstrap,
  isBlockedSceneProjectPath,
  isResolvedSceneFileBlocked,
  renderSandboxBootstrapJs,
  renderTier2RunnerHtml,
} from './scene-sandbox'
import { watchProject } from './watch-project'
import { exporting, handleExport } from './export'
import { handleHybridExport, type HybridExporter } from './hybrid/hybrid-export'
import { addRecent, removeRecent } from './recent-projects'
import { materializeSampleProject, sampleProjectPath } from './sample-project'
import { ownNotesWrite, writeNoteImage, writeNotes } from './notes-files'
import { ownLanded, ownTemp, ownWrite } from './owned-writes'
import { copyIn, deleteScene, listFiles, readDrop, writeAudio } from './project-files'
import { inspectFolderHealth, type FolderHealthReport } from './doctor/media-health'
import { ingestProject } from './ingest'
import { ensureProjectManifest } from './orchestration/export-preflight'
import { isDomeCachePath } from './proxies/proxies'
import { inspectReviewGate, saveReviewGate, type ReviewKnobs } from './review/review-plan'
import { writeSession } from './session-file'
import { handleUpdates } from './updates'
import { blurs, ground, readSettings, withHandoffAgent, withIdleMinutes, withTheme, writeSettings, type Settings } from './settings'
import { handoffTask } from './handoff'
import { runInstall } from './terminal'
import { allPass, installSkill, mediaChecks, refreshPath, runChecks, skillState, withInstallDirs, type Checks } from './setup-checks'
import { createWhisperInstaller } from './whisper/whisper-ipc'

if (process.platform !== 'win32') process.env.PATH = withInstallDirs(process.env.PATH ?? '', homedir())

// The app page lives on dome://app while untrusted Scenes run inside the cross-origin dome-scene://scene sandbox.
protocol.registerSchemesAsPrivileged([
  { scheme: 'dome', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: SCENE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

// The open Project folder, or null. Every /project/ URL is served from it, so switching re-points the path guard too.
let projectDir: string | null = null
let isHybridExporting = () => false
let opens = 0 // which open of a Project this is: the page's own reloads keep it, opening a Project again does not
let stopWatch = () => {}
let healthSeq = 0
let publishHealth: (dir: string) => Promise<FolderHealthReport | undefined> = async () => undefined
const shouldRefreshHealthForFile = (file: string): boolean => {
  if (!file || file.startsWith('.dome/') || file.startsWith('.dome-cache/')) return false
  if (file === 'notes.json' || file === 'assets.json') return false
  return (
    file === 'project.json' ||
    /\.(?:mp4|mov|mkv|webm|m4v|mp3|wav|m4a|aac|flac|ogg|png|jpg|jpeg|webp|html?|mjs|js|json)$/i.test(file)
  )
}
const rendererDir = join(__dirname, '../renderer')
const recentFile = () => join(app.getPath('userData'), 'recent-projects.json')
const sessionFile = () => join(app.getPath('userData'), 'session.json')
const settingsFile = () => join(app.getPath('userData'), 'settings.json')
const MAX_CLIPBOARD = 64 * 1024 // a prompt, never a file's worth
const isFolder = (dir: unknown) => {
  try {
    return typeof dir === 'string' && !!statSync(dir, { throwIfNoEntry: false })?.isDirectory()
  } catch {
    return false // EACCES / EPERM: not a folder we can open
  }
}

// The list as saved, folders that are gone included: a drive plugged back in brings them back.
function savedRecent(): string[] {
  try {
    const list: unknown = JSON.parse(readFileSync(recentFile(), 'utf8'))
    return Array.isArray(list) ? list.filter((d) => typeof d === 'string') : []
  } catch {
    return [] // first launch, or an unreadable list: start without recents
  }
}
const readRecent = () => savedRecent().filter(isFolder)

// File-based hand-off: an agent saves a Scene, the viewer reloads it. The old Project's watch stops first.
function useProject(win: BrowserWindow, dir: string) {
  stopWatch()
  const watched = resolve(dir)
  projectDir = watched
  opens++
  healthSeq++
  // Claude checks this file names the folder it works in before any job (ADR 0005). The Project still opens without it.
  writeSession(sessionFile(), watched).catch((e) => console.error('[dome] could not write the Session file:', e))
  stopWatch = watchProject(watched, (file) => {
    // The app's own notes.json writes never reach the page, so they reload nothing (no loop with Claude's writes).
    if (file === 'notes.json' && ownNotesWrite(watched)) return
    if (file === 'project.json' && ownWrite(join(watched, 'project.json'))) return // the Timeline's own edits
    if (file === 'assets.json' && ownWrite(join(watched, 'assets.json'))) return // the doctor pass's own manifest (#63 runtime enforcement)
    if (file === '.dome/review.json' && ownWrite(join(watched, '.dome/review.json'))) return
    // The rest of the app's own writes: temp files, Note pictures, an Export's scratch. Not Claude activity (ADR 0005).
    if (ownTemp(file) || /^notes\/note-\d+\.png$/.test(file) || /(^|\/)\.dome-(export|hybrid)-/.test(file) || isDomeCachePath(file)) return
    // An Export's MP4 saved in the Project: Files lists it, but it is the app's own (own = true, not Claude activity).
    if (!win.isDestroyed()) win.webContents.send('file-saved', file, ownLanded(join(watched, file)))
    if (shouldRefreshHealthForFile(file)) void publishHealth(watched)
  })
}

// A fresh page per Project, so nothing of the old one (Scene frame, transport, listeners) survives.
function openProject(win: BrowserWindow, dir: string) {
  if (!passed) return 'Install what the Setup window lists first'
  if (!isFolder(dir)) return `${dir} is not a folder DOME can open`
  useProject(win, dir)
  // Runtime enforcement (Slice 1): the doctor pass runs first at open, producing assets.json. Fire-and-forget
  // like the Session file — the Project still opens; a producer failure logs the producer's own named error.
  ingestProject(dir, { whisper: { dataDir: app.getPath('userData') } })
    .catch((e) => console.error('[dome] ingest/doctor pass failed:', e))
    .finally(() => void publishHealth(dir))
  try {
    writeFileSync(recentFile(), JSON.stringify(addRecent(savedRecent(), projectDir!)))
  } catch (e) {
    console.error('[dome] could not save recent Projects:', e) // the Project still opens
  }
  win.webContents.reload()
}

const ASSET_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
}

function parseByteRange(header: string, totalSize: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!m) return null
  const [, rawStart, rawEnd] = m
  if (totalSize <= 0) return null
  if (rawStart === '' && rawEnd === '') return null
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    const start = Math.max(0, totalSize - suffix)
    return { start, end: totalSize - 1 }
  }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return null
  const end = rawEnd === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(rawEnd))
  if (!Number.isSafeInteger(end) || end < start) return null
  return { start, end }
}

async function serveProjectFileRange(
  req: Request,
  file: string,
  csp: string,
  forcedMime?: string,
): Promise<Response> {
  let size: number
  try {
    const st = await stat(file)
    if (!st.isFile()) return withCspHeader(new Response('Not found', { status: 404 }), csp)
    size = st.size
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return withCspHeader(new Response(code === 'ENOENT' ? 'Not found' : 'Cannot read', { status: code === 'ENOENT' ? 404 : 500 }), csp)
  }

  const rangeHeader = req.headers.get('range')!
  const parsed = parseByteRange(rangeHeader, size)
  if (!parsed) {
    return withCspHeader(
      new Response(null, {
        status: 416,
        headers: {
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
          'content-range': `bytes */${size}`,
        },
      }),
      csp,
    )
  }

  const { start, end } = parsed
  const contentType = forcedMime ?? ASSET_MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'content-length': String(end - start + 1),
    'content-range': `bytes ${start}-${end}/${size}`,
    'content-type': contentType,
  })
  if (req.method === 'HEAD') {
    return withCspHeader(new Response(null, { status: 206, headers }), csp)
  }

  const rs = createReadStream(file, { start, end })
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      rs.on('data', (chunk) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
        if (controller.desiredSize !== null && controller.desiredSize <= 0) rs.pause()
      })
      rs.once('end', () => {
        try {
          controller.close()
        } catch {}
      })
      rs.once('error', (err) => {
        try {
          controller.error(err)
        } catch {}
      })
    },
    pull() {
      rs.resume()
    },
    cancel() {
      rs.destroy()
    },
  })
  return withCspHeader(new Response(body, { status: 206, headers }), csp)
}

function serve(req: Request) {
  const { pathname, search } = new URL(req.url)
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const inProject = pathname.startsWith('/project/')
  const csp = inProject ? sceneCsp() : appCsp({ devUrl, sceneOrigin: SCENE_ORIGIN })
  // Vite answers a stylesheet with CSS only when Accept says text/css, else with a JS module. Forwarding every header breaks the page load.
  if (!inProject && devUrl)
    return net
      .fetch(devUrl + pathname + search, { headers: { accept: req.headers.get('accept') ?? '*/*' } })
      .then((r) => withCspHeader(r, csp))
  const file = inProject
    ? projectDir && fileUnder(projectDir, pathname.slice('/project'.length))
    : fileUnder(rendererDir, pathname)
  const notFound = () => withCspHeader(new Response('Not found', { status: 404 }), csp)
  // net.fetch rejects on a missing file; turn that into a 404 the page can read. One that is there but cannot be read (a
  // folder, locked mid-write) is a 500, so a Project with a project.json never looks like Set-up state.
  const failed = () => (existsSync(file!) ? withCspHeader(new Response('Cannot read', { status: 500 }), csp) : notFound())
  if (!file) return notFound()
  if (inProject && req.headers.get('range')) {
    return serveProjectFileRange(req, file, csp)
  }
  const res = net.fetch(pathToFileURL(file).href)
  if (!inProject) return res.then((r) => withCspHeader(r, csp), failed)
  // Claude edits Project files under the open page: a reloaded Scene must refetch its shared kc.js, never reuse it (#115).
  // Audio is refetched too, as loadAudio already asks with cache: 'no-store'.
  return res.then((r) => {
    const headers = new Headers(r.headers)
    headers.set('cache-control', 'no-store')
    headers.set('accept-ranges', 'bytes')
    if (req.method === 'HEAD') void r.body?.cancel()
    return withCspHeader(new Response(req.method === 'HEAD' ? null : r.body, { status: r.status, statusText: r.statusText, headers }), csp)
  }, failed)
}

const SCENE_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json; charset=utf-8',
}

async function serveScene(req: Request): Promise<Response> {
  const csp = sceneCsp()
  const notFound = () => withCspHeader(new Response('Not found', { status: 404 }), csp)
  const headSafe = (res: Response, headers: Headers) => {
    if (req.method === 'HEAD') void res.body?.cancel()
    return withCspHeader(
      new Response(req.method === 'HEAD' ? null : res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      }),
      csp,
    )
  }

  const { host, pathname } = new URL(req.url)
  if (host !== SCENE_HOST) return notFound()
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return withCspHeader(new Response('Method not allowed', { status: 405 }), csp)
  }

  if (pathname === '/__dome_tier2__/bootstrap.js') {
    return withCspHeader(
      new Response(req.method === 'HEAD' ? null : renderSandboxBootstrapJs(), {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' },
      }),
      csp,
    )
  }

  if (pathname === '/__dome_tier2__/runner.html') {
    return withCspHeader(
      new Response(req.method === 'HEAD' ? null : renderTier2RunnerHtml(), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      }),
      csp,
    )
  }

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (pathname === '/dome-video.js') {
    if (devUrl) {
      return net
        .fetch(`${devUrl}/dome-video.js`, { method: req.method, headers: { accept: req.headers.get('accept') ?? '*/*' } })
        .then((r) => {
          const headers = new Headers(r.headers)
          headers.set('cache-control', 'no-store')
          headers.set('content-type', 'text/javascript; charset=utf-8')
          return headSafe(r, headers)
        })
    }
    const dvFile = fileUnder(rendererDir, '/dome-video.js')
    if (!dvFile) return notFound()
    return net.fetch(pathToFileURL(dvFile).href).then(
      (r) => {
        const headers = new Headers(r.headers)
        headers.set('cache-control', 'no-store')
        headers.set('content-type', 'text/javascript; charset=utf-8')
        return headSafe(r, headers)
      },
      () => withCspHeader(new Response(existsSync(dvFile) ? 'Cannot read' : 'Not found', { status: existsSync(dvFile) ? 500 : 404 }), csp),
    )
  }

  if (pathname.startsWith('/project/')) {
    const rel = pathname.slice('/project'.length)
    const dir = projectDir
    if (!dir || isBlockedSceneProjectPath(rel)) return notFound()
    const file = fileUnder(dir, rel)
    if (!file || (await isResolvedSceneFileBlocked(dir, file))) return notFound()

    if (/\.html?$/i.test(file)) {
      try {
        const html = await readFile(file, 'utf8')
        return withCspHeader(
          new Response(req.method === 'HEAD' ? null : injectSceneBootstrap(html), {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          }),
          csp,
        )
      } catch {
        return withCspHeader(
          new Response(existsSync(file) ? 'Cannot read' : 'Not found', { status: existsSync(file) ? 500 : 404 }),
          csp,
        )
      }
    }

    const forcedMime = SCENE_MIME[extname(file).toLowerCase()]
    if (req.headers.get('range')) {
      return serveProjectFileRange(req, file, csp, forcedMime)
    }
    return net.fetch(pathToFileURL(file).href).then(
      (r) => {
        const headers = new Headers(r.headers)
        headers.set('cache-control', 'no-store')
        headers.set('accept-ranges', 'bytes')
        if (forcedMime) headers.set('content-type', forcedMime)
        return headSafe(r, headers)
      },
      () => withCspHeader(new Response(existsSync(file) ? 'Cannot read' : 'Not found', { status: existsSync(file) ? 500 : 404 }), csp),
    )
  }

  return notFound()
}

// The Setup window's skill check (#89): the repo's copy against Claude Code's, both fixed here, never from the page.
// The prompts point every Agent at this copy: the repo's in dev, the install folder's when packaged (ADR 0008).
// shortcut: a quarantined Mac app run outside Applications is translocated to a temp path that goes when it quits;
// install-mac.sh puts it in /Applications unquarantined. Warn in Setup if users hit it.
// out/main/ -> repo root: the installer keeps that layout, unpacked (package-files.test.ts), like the icon.
const SKILL_FROM = join(__dirname, '../../skills/dome')
const SAMPLE_FROM = join(__dirname, '../../resources/sample-project')
const skillTo = () => join(homedir(), '.claude', 'skills', 'dome') // per call: USERPROFILE / HOME decide it
// Until every check passes no Project opens, here as well as in the page (the launch one waits in onPass).
let passed = false
let onPass = () => {} // runs once, on the first pass
async function checks() {
  const found = await runChecks(SKILL_FROM, skillTo(), { dataDir: app.getPath('userData') })
  if (!passed && allPass(found)) (passed = true), onPass() // once in, in: Export's own ffmpeg check never shuts Projects
  return found
}

// No path from the page: notes.json, notes/note-<n>.png, project.json's audio and Scene lists in the open Project, and its file list.
function handleProjectFiles() {
  const dir = () => projectDir ?? Promise.reject(new Error('No Project open'))
  handle('notes:write', async (_e, json: unknown) => writeNotes(await dir(), json))
  handle('notes:image', async (_e, n: unknown, png: unknown) => writeNoteImage(await dir(), n, png))
  handle('files:list', async () => listFiles(await dir()))
  handle('project:health', async () =>
    inspectFolderHealth(await dir(), { whisperDataDir: app.getPath('userData'), readOnly: true }),
  )
  handle('project:manifest', async () => ensureProjectManifest(await dir()))
  handle('project:audio', async (_e, list: unknown) => writeAudio(await dir(), list))
  handle('review:inspect', async (_e, knobs: unknown) =>
    inspectReviewGate(await dir(), {
      dataDir: app.getPath('userData'),
      draftKnobs: knobs && typeof knobs === 'object' && !Array.isArray(knobs) ? (knobs as Partial<ReviewKnobs>) : undefined,
    }),
  )
  handle('review:save', async (_e, req: unknown) => saveReviewGate(await dir(), req))
  // Not while an Export writes its file. The page turns the trash off for the whole Export, from the click on.
  handle('project:delete-scene', async (_e, index: unknown, file: unknown) => {
    if (exporting() || isHybridExporting()) throw new Error('Delete Scenes once the Export is done')
    return deleteScene(await dir(), index, file, (p) => shell.trashItem(p))
  })
}

/** Copies files into the open Project; says what was added and what was refused. */
async function copyAll(paths: string[]) {
  const dir = projectDir
  if (!dir) return 'Open a Project folder first, then drop files on it'
  const added: string[] = []
  const refused: string[] = []
  const there: string[] = []
  for (const path of paths) await copyIn(dir, path).then(({ name, copied }) => (copied ? added : there).push(name), (e) => refused.push(e.message))
  const health = added.length ? await publishHealth(dir) : undefined
  const badAdded = health ? health.blockers.filter((b) => added.includes(b.file)) : []
  const badFiles = new Set(badAdded.map((b) => b.file))
  const goodAdded = added.filter((name) => !badFiles.has(name))
  return [
    ...(goodAdded.length ? [`Added ${goodAdded.join(', ')}`] : []),
    ...(there.length ? [`Already in the Project: ${there.join(', ')}`] : []),
    ...badAdded.map((b) => `${b.summary} ${b.action}`),
    ...refused,
  ].join('. ')
}

app.whenReady().then(() => {
  process.env.DOME_DATA_DIR ||= app.getPath('userData')
  protocol.handle('dome', serve)
  protocol.handle(SCENE_SCHEME, serveScene)
  handleProjectFiles()
  // Text only, size capped: the page copies the prompts it builds. Scenes cannot reach the bridge (ADR 0003).
  handle('clipboard:write', (_e, text: unknown) => {
    if (typeof text !== 'string' || text.length > MAX_CLIPBOARD) throw new Error('Nothing to copy, or too much')
    clipboard.writeText(text)
  })
  // Hands off a task prompt to the selected AI agent CLI (Claude, Antigravity, Codex, OpenCode, Grok, Cursor Agent) or clipboard.
  handle('agent:handoff', (_e, target: unknown, prompt: unknown, rawOpts?: unknown) =>
    handoffTask({
      target,
      prompt,
      projectDir,
      allowNoProject: typeof rawOpts === 'object' && rawOpts !== null && (rawOpts as { allowNoProject?: unknown }).allowNoProject === true,
      copy: (text) => clipboard.writeText(text),
    }),
  )
  // The page's first ask gets checks begun now, while the window and page load, so a launch waits on them less.
  let early: Promise<Checks> | null = checks()
  handle('tools', () => {
    const found = early ?? checks()
    early = null
    return found
  })
  handle('tools:passed', () => passed)
  handle('tools:media', mediaChecks)
  handle('tools:recheck', async () => (await refreshPath(), checks()))
  handle('tools:run', (_e, id: unknown) => runInstall(id))
  handleExport(() => {
    if (isHybridExporting()) throw new Error('Another Export is already in progress')
    return projectDir
  })
  let settings = readSettings(settingsFile())
  // e2e and shots set DOME_GUIDE_SEEN=1 (scripts/ready-env.mjs): every launch has a fresh profile, so the Guide
  // would open over the editor in each; guide.e2e.ts clears it to test the first launch.
  handle('settings:get', () => ({ ...settings, guideSeen: settings.guideSeen || process.env.DOME_GUIDE_SEEN === '1' }))
  // The window's ground before CSS paints: kept on the theme's --bg, also when System follows an OS change. Glass (#20)
  // blurs the desktop behind a clear ground, switched live: Windows acrylic, Mac vibrancy, none on Linux.
  // Off where the OS cannot blur or the user asked for less transparency: there Glass is solid ink. Set on a change only.
  let blurring = false
  const paintGround = () => {
    if (win.isDestroyed()) return
    const blur = settings.theme === 'glass' && blurs() && !nativeTheme.prefersReducedTransparency
    if (blur !== blurring) {
      blurring = blur
      if (process.platform === 'win32') win.setBackgroundMaterial(blur ? 'acrylic' : 'none')
      if (process.platform === 'darwin') win.setVibrancy(blur ? 'under-window' : null)
    }
    win.setBackgroundColor(ground(settings.theme, nativeTheme.shouldUseDarkColors, blur)) // after the material, which sets its own
  }
  nativeTheme.on('updated', paintGround)
  // In memory first, so a second change made while the first is still writing builds on it (idle minutes then theme).
  // A failed write puts the old value back, unless a later change has already replaced it.
  const save = (next: Settings) => {
    const before = settings
    settings = next
    return writeSettings(settingsFile(), next).catch((e) => {
      if (settings === next) settings = before
      throw e
    })
  }
  handle('settings:idle-minutes', async (_e, n: unknown) => (await save(withIdleMinutes(settings, n))).idleMinutes) // refuses all but 1 to 120
  handle('settings:theme', async (_e, t: unknown) => {
    const { theme } = await save(withTheme(settings, t)) // refuses a theme not in Theme
    paintGround()
    return theme
  })
  handle('settings:handoff-agent', async (_e, target: unknown) => (await save(withHandoffAgent(settings, target))).handoffAgent)
  // The Guide opened by itself once (#27): never again.
  handle('settings:guide-seen', async () => (await save({ ...settings, guideSeen: true })).guideSeen)
  // Read in step by the preload, so the page has its theme before it first paints (#114).
  on('settings:theme-now', (e) => (e.returnValue = settings.theme))

  // e2e and shots set DOME_HIDDEN=1: see-through, click-through, shown without focus, so a run never covers or steals
  // from the user's work. Shown, as one left hidden stalls screenshots; on screen, as off it a resize gets a wrong inset.
  const hidden = process.env.DOME_HIDDEN === '1'
  // The Mac Dock ignores the window icon and shows the running bundle's: Electron.app in dev and e2e.
  if (process.platform === 'darwin') app.dock?.setIcon(join(__dirname, '../../resources/logo/dome-512.png'))
  app.setAboutPanelOptions({
    applicationName: 'DOME',
    applicationVersion: app.getVersion(),
    copyright: 'Copyright © 2026 Rexbelly P. Zipagan (@itzparex)',
    credits: 'Created and maintained by Rexbelly P. Zipagan (@itzparex)\nhttps://github.com/itzparex/dome',
    website: 'https://github.com/itzparex/dome',
  })
  const win = new BrowserWindow({
    ...(hidden && { show: false, opacity: 0, type: 'toolbar' }), // toolbar: no taskbar or Alt+Tab entry
    width: 1280,
    height: 900,
    // The smallest window the layout is tested at (layout and files e2e): narrower, the viewer's transport clips.
    // 600 high fits a 1920x1080 laptop at 150% (1280x672 under the taskbar, #52).
    minWidth: 1000,
    minHeight: 600,
    backgroundColor: ground(settings.theme, nativeTheme.shouldUseDarkColors),
    // The header is the title bar (drag region) with the app's own window buttons. The default application menu stays
    // set, hidden with the frame, so its undo / copy / paste / reload / devtools shortcuts keep working.
    titleBarStyle: 'hidden',
    // macOS keeps its traffic lights on a hidden title bar: on the gutter (24 px, tokens.css) and centred on the
    // header's controls, while the app hides its own buttons (app.css, data-platform from the preload).
    // active: Glass's vibrancy stays blurred while another app has focus.
    ...(process.platform === 'darwin' && { trafficLightPosition: { x: 24, y: 27 }, visualEffectState: 'active' }),
    title: 'DOME',
    // Window and taskbar icon (docs/design/logo.md). The .ico carries the hand-checked 16-48 px sizes, a PNG would be
    // shrunk from 256. out/main/ -> repo root, in dev and in the build.
    icon: join(__dirname, '../../resources/logo', process.platform === 'win32' ? 'dome.ico' : 'dome-256.png'),
    webPreferences: { preload: join(__dirname, '../preload/index.js') },
  })
  paintGround() // Glass blurs from the first frame
  // Page zoom stays 1 (#52): zoomed, the panels left the picture no room, and Chromium kept the zoom in the profile.
  // The menu's zoom items go (Ctrl+plus / minus / 0); Electron leaves Ctrl+wheel and pinch to the page, whose
  // Timeline zooms itself.
  for (const item of Menu.getApplicationMenu()?.items.flatMap((i) => i.submenu?.items ?? []) ?? [])
    if (['zoomin', 'zoomout', 'resetzoom'].includes(item.role ?? '')) item.visible = item.enabled = false
  win.webContents.on('did-navigate', () => win.webContents.setZoomFactor(1)) // before the page lays out at a saved zoom
  win.on('focus', paintGround) // nativeTheme sends no event when the OS's reduce transparency setting changes
  // Scenes share the app page's origin: none may send the window off it or open another one with a fresh bridge (#126).
  win.webContents.on('will-navigate', (e) => !isAppPage(e.url) && e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // A top URL changed some other way (a Scene's history.replaceState, then a reload) goes back to the app page.
  const back = (url: string) => !isAppPage(url) && void win.loadURL(APP_URL)
  win.webContents.on('did-navigate', (_e, url) => back(url))
  win.webContents.on('did-navigate-in-page', (_e, url, isMainFrame) => isMainFrame && back(url))
  if (hidden) {
    win.setIgnoreMouseEvents(true)
    win.showInactive()
  }
  handle('window:minimize', () => win.minimize())
  handle('window:toggle-maximize', () => (win.isMaximized() ? win.unmaximize() : win.maximize()))
  handle('window:close', () => win.close())
  handle('window:is-maximized', () => win.isMaximized())
  // Also on a double-click of the header or a drag to the screen edge, so the button's icon always matches.
  const sendMaximized = (maximized: boolean) => !win.isDestroyed() && win.webContents.send('window:maximized', maximized)
  win.on('maximize', () => sendMaximized(true))
  win.on('unmaximize', () => sendMaximized(false))
  // macOS full screen hides the traffic lights, so the header drops the room it keeps for them (app.css). Read in step
  // at first paint too, as a Project switch reloads the page.
  const sendFullScreen = (on: boolean) => !win.isDestroyed() && win.webContents.send('window:full-screen', on)
  win.on('enter-full-screen', () => sendFullScreen(true))
  win.on('leave-full-screen', () => sendFullScreen(false))
  on('window:full-screen-now', (e) => (e.returnValue = win.isFullScreen()))
  publishHealth = async (dir: string) => {
    const target = resolve(dir)
    const seq = ++healthSeq
    if (projectDir !== target) return undefined
    const report = await inspectFolderHealth(target, { whisperDataDir: app.getPath('userData'), readOnly: true })
    if (seq !== healthSeq || projectDir !== target) return report
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('project:health', report)
    }
    return report
  }
  handleUpdates(win.webContents)
  const whisperInstaller = createWhisperInstaller({
    dataDir: () => app.getPath('userData'),
    isPackaged: app.isPackaged,
    sendProgress: (p) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('whisper:progress', p)
    },
    runChecks: checks,
    onInstalled: () => {
      if (projectDir) {
        const current = projectDir
        void ingestProject(current, { whisper: { dataDir: app.getPath('userData') } })
          .catch((e) => console.error('[dome] whisper post-install ingest failed:', e))
          .finally(() => void publishHealth(current))
      }
    },
  })
  handle('whisper:status', () => whisperInstaller.status())
  handle('whisper:install', () => whisperInstaller.install())
  handle('whisper:cancel', () => whisperInstaller.cancel())
  app.on('before-quit', () => void whisperInstaller.cancel())
  const hybridExporter: HybridExporter = handleHybridExport(handle, {
    projectDir: () => projectDir,
    isOtherExporting: exporting,
    setBackgroundThrottling: (throttling) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.setBackgroundThrottling(throttling)
      }
    },
    chooseOut: async ({ defaultName }) => {
      if (win.isDestroyed()) throw new Error('The DOME window is gone')
      const pick = await dialog.showSaveDialog(win, {
        defaultPath: basename(defaultName),
        filters: [{ name: 'MP4 video', extensions: ['mp4'] }],
      })
      return pick.canceled || !pick.filePath ? null : pick.filePath
    },
  })
  isHybridExporting = () => hybridExporter.exporting()
  const discardHybrid = () =>
    void hybridExporter.abort().catch((e) => console.warn('[dome] Could not abort hybrid Export:', e))
  app.on('before-quit', discardHybrid)
  win.webContents.on('render-process-gone', discardHybrid)
  win.webContents.on('did-navigate', discardHybrid)
  // DOME_PROJECT (set by the e2e tests) wins over the last opened Project.
  const start = [process.env.DOME_PROJECT, readRecent()[0]].find(isFolder)
  if (start) onPass = () => useProject(win, start)
  // Update replaces the folder whole and the user may have edited their copy, so main asks, whatever the page did.
  handle('tools:install-skill', async () => {
    const ask: Electron.MessageBoxOptions = { type: 'question', buttons: ['Update', 'Cancel'], defaultId: 1, cancelId: 1, message: "Replace your ~/.claude/skills/dome with this DOME's copy?", detail: 'Your changes to it are lost.' }
    const state = skillState(SKILL_FROM, skillTo())
    if (state === 'missing' || (state === 'outdated' && (await dialog.showMessageBox(win, ask)).response === 0)) installSkill(SKILL_FROM, skillTo())
    return checks()
  })
  win.on('closed', () => (discardHybrid(), stopWatch(), nativeTheme.off('updated', paintGround)))
  handle('project:state', () => ({
    current: projectDir,
    recent: readRecent(),
    session: sessionFile(),
    skill: join(SKILL_FROM, 'SKILL.md'),
    opened: opens,
    sceneOrigin: SCENE_ORIGIN,
  }))
  // A drop on the window: one folder opens as a Project (unless an Export runs), files are copied into the open one. The
  // paths come from the preload, which takes them from a real OS drop only (ADR 0004).
  handle('project:drop', (_e, paths: unknown, mayOpen: unknown) => {
    let drop: ReturnType<typeof readDrop>
    try {
      drop = readDrop(paths)
    } catch (e) {
      return (e as Error).message
    }
    if ('copy' in drop) return copyAll(drop.copy)
    return mayOpen === true && !exporting() && !isHybridExporting()
      ? openProject(win, drop.open)
      : 'Cancel the Export before opening another Project'
  })
  handle('project:open-recent', (_e, dir: string) =>
    readRecent().includes(dir) ? openProject(win, dir) : `${dir} is not a recent Project`,
  )
  // Off the list only: the folder is never touched, and an open Project stays open (#18). Resolves to the new list.
  handle('project:remove-recent', (_e, dir: unknown) => {
    const recent = removeRecent(savedRecent(), dir) // the saved list, so no other entry goes with it
    writeFileSync(recentFile(), JSON.stringify(recent))
    return recent.filter(isFolder)
  })
  handle('project:choose', async () => {
    const pick = await dialog.showOpenDialog(win, { title: 'Open a Project folder', properties: ['openDirectory'] })
    if (!pick.canceled && pick.filePaths[0]) return openProject(win, pick.filePaths[0])
  })
  handle('project:open-sample', () => {
    if (!passed) return 'Install what the Setup window lists first'
    if (exporting() || isHybridExporting()) return 'Cancel the Export before opening another Project'
    const target = sampleProjectPath(app.getPath('userData'))
    try {
      const dir = materializeSampleProject(SAMPLE_FROM, app.getPath('userData'), {
        onBeforeSwap: () => {
          if (projectDir === target) stopWatch()
        },
      })
      return openProject(win, dir)
    } catch (e) {
      return (e as Error).message
    }
  })
  // The keyboard's way to add Files: the same copy as a drop.
  handle('files:choose', async () => {
    const pick = await dialog.showOpenDialog(win, { title: 'Add files to the Project', properties: ['openFile', 'multiSelections'] })
    return pick.canceled || !pick.filePaths.length ? '' : copyAll(pick.filePaths)
  })
  win.loadURL(APP_URL)
})

app.on('window-all-closed', () => app.quit())
// With DOME closed no Project is open: Claude finds no Session file and stops, instead of trusting the last one.
app.on('will-quit', () => {
  try {
    rmSync(sessionFile(), { force: true })
  } catch (e) {
    console.error('[dome] could not remove the Session file:', e)
  }
})

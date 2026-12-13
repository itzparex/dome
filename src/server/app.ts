import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { appCsp, sceneCsp } from '../main/csp'
import { inspectFolderHealth, type FolderHealthReport } from '../main/doctor/media-health'
import { fileUnder } from '../main/file-under'
import { handoffTask } from '../main/handoff'
import { ingestProject } from '../main/ingest'
import { ensureProjectManifest } from '../main/orchestration/export-preflight'
import { ownNotesWrite, writeNoteImage, writeNotes } from '../main/notes-files'
import { ownLanded, ownTemp, ownWrite } from '../main/owned-writes'
import { copyIn, deleteScene, listFiles, writeAudio } from '../main/project-files'
import { isDomeCachePath } from '../main/proxies/proxies'
import { addRecent, removeRecent } from '../main/recent-projects'
import { materializeSampleProject, sampleProjectPath } from '../main/sample-project'
import { inspectReviewGate, saveReviewGate, type ReviewKnobs } from '../main/review/review-plan'
import {
  injectSceneBootstrap,
  isBlockedSceneProjectPath,
  isResolvedSceneFileBlocked,
  renderSandboxBootstrapJs,
  renderTier2RunnerHtml,
} from '../main/scene-sandbox'
import { writeSession } from '../main/session-file'
import { readSettings, withHandoffAgent, withIdleMinutes, withTheme, writeSettings, type Settings } from '../main/settings'
import { allPass, installSkill, mediaChecks, refreshPath, runChecks, skillState, withInstallDirs, type Checks } from '../main/setup-checks'
import { runInstall } from '../main/terminal'
import { watchProject } from '../main/watch-project'
import { createWhisperInstaller } from '../main/whisper/whisper-ipc'
import { copyToClipboard, ensureDir, pickFilesDialog, pickFolderDialog, pickSaveFileDialog, trashFile, userDataDir, type PickFilesResult, type PickFolderResult } from './os-bridge'
import { renderWebBridgeScript } from './web-bridge-script'
import { createWebExport } from './web-export'

const MAX_CLIPBOARD = 64 * 1024
const MAX_JSON_BODY = 4 * 1024 * 1024
const MAX_BINARY_BODY = 512 * 1024 * 1024

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json; charset=utf-8',
}

export const mimeType = (file: string) => MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'

export type DomeServerOptions = {
  rendererDir: string
  skillFrom: string
  sampleFrom?: string
  logoDir: string
  version: string
  isPackaged?: boolean
  dataDir?: string
  initialProject?: string
  skillTo?: () => string
  checkTools?: (skillFrom: string, skillTo: string, opts?: { dataDir?: string }) => Promise<Checks>
  copyClipboard?: (text: string) => void
  pickFolder?: (title: string) => Promise<PickFolderResult>
  pickFiles?: (title: string) => Promise<PickFilesResult>
  pickSave?: (defaultName: string, defaultDir?: string) => Promise<PickFolderResult>
  trash?: (path: string) => Promise<void>
  handoff?: typeof handoffTask
  installRun?: typeof runInstall
}

export type DomeServerHandle = {
  server: Server
  token: string
  port: number
  url: string
  sceneOrigin: string
  close(): Promise<void>
}

const isFolder = (dir: unknown): dir is string => {
  try {
    return typeof dir === 'string' && !!statSync(dir, { throwIfNoEntry: false })?.isDirectory()
  } catch {
    return false
  }
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new Error('Payload too large')
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const buf = await readBody(req, MAX_JSON_BODY)
  if (!buf.length) return {}
  const parsed: unknown = JSON.parse(buf.toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a JSON object')
  return parsed as Record<string, unknown>
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const raw = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(raw),
  })
  res.end(raw)
}

function serveStaticFile(req: IncomingMessage, res: ServerResponse, file: string, noStore: boolean, csp: string) {
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(file)
    if (!info.isFile()) {
      res.writeHead(existsSync(file) ? 500 : 404, {
        'content-type': 'text/plain; charset=utf-8',
        'content-security-policy': csp,
      })
      res.end(existsSync(file) ? 'Cannot read' : 'Not found')
      return
    }
  } catch {
    res.writeHead(existsSync(file) ? 500 : 404, {
      'content-type': 'text/plain; charset=utf-8',
      'content-security-policy': csp,
    })
    res.end(existsSync(file) ? 'Cannot read' : 'Not found')
    return
  }

  const baseHeaders: Record<string, string | number> = {
    'content-type': mimeType(file),
    'accept-ranges': 'bytes',
    'content-security-policy': csp,
    ...(noStore && { 'cache-control': 'no-store' }),
  }

  const range = req.headers.range
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [rawStart, rawEnd] = range.slice(6).split('-')
    const start = rawStart === '' ? Math.max(0, info.size - Number(rawEnd)) : Number(rawStart)
    const end = rawEnd === '' ? info.size - 1 : Math.min(info.size - 1, Number(rawEnd))
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= info.size) {
      res.writeHead(416, { 'content-range': `bytes */${info.size}`, 'content-security-policy': csp })
      res.end()
      return
    }
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${start}-${end}/${info.size}`,
      'content-length': end - start + 1,
    })
    if (req.method === 'HEAD') return res.end()
    const stream = createReadStream(file, { start, end })
    stream.on('error', () => !res.writableEnded && res.destroy())
    stream.pipe(res)
    return
  }

  res.writeHead(200, { ...baseHeaders, 'content-length': info.size })
  if (req.method === 'HEAD') return res.end()
  const stream = createReadStream(file)
  stream.on('error', () => !res.writableEnded && res.destroy())
  stream.pipe(res)
}

async function saveUploadedFile(dir: string, rawName: string, data: Buffer): Promise<{ name: string; copied: boolean }> {
  const clean = basename(rawName).replace(/[\u0000-\u001f]/g, '').trim()
  if (!clean || clean === '.' || clean === '..') throw new Error('Invalid file name')
  const ext = extname(clean)
  const stem = ext ? clean.slice(0, -ext.length) : clean
  for (let i = 1; i < 1000; i++) {
    const to = i === 1 ? clean : `${stem}-${i}${ext}`
    const full = join(dir, to)
    try {
      const fh = await open(full, 'wx')
      try {
        await fh.writeFile(data)
      } finally {
        await fh.close()
      }
      return { name: to, copied: true }
    } catch (e) {
      if (!(await lstat(full).catch(() => null))) throw e
    }
  }
  throw new Error(`Too many files named like ${clean} in the Project`)
}

/** Creates DOME's local HTTP server (bound to 127.0.0.1 only) with full browser bridge support. */
export async function startDomeServer(opts: DomeServerOptions, port = 4173, strictPort = false): Promise<DomeServerHandle> {
  if (process.platform !== 'win32') process.env.PATH = withInstallDirs(process.env.PATH ?? '', homedir())

  const dataDir = ensureDir(opts.dataDir ?? userDataDir())
  const sampleFrom = opts.sampleFrom ?? join(opts.skillFrom, '../../resources/sample-project')
  const recentFile = () => join(dataDir, 'recent-projects.json')
  const sessionFile = () => join(dataDir, 'session.json')
  const settingsFile = () => join(dataDir, 'settings.json')
  const skillTo = opts.skillTo ?? (() => join(homedir(), '.claude', 'skills', 'dome'))
  const runToolsCheck = opts.checkTools ?? runChecks
  const copyClip = opts.copyClipboard ?? ((text: string) => copyToClipboard(text))
  const pickFolder = opts.pickFolder ?? ((title: string) => pickFolderDialog(title))
  const pickFiles = opts.pickFiles ?? ((title: string) => pickFilesDialog(title))
  const pickSave = opts.pickSave ?? ((name: string, dir?: string) => pickSaveFileDialog(name, dir))
  const trash = opts.trash ?? ((p: string) => trashFile(p))
  const doHandoff = opts.handoff ?? handoffTask
  const doInstall = opts.installRun ?? runInstall

  const token = randomBytes(32).toString('hex')
  const tokenBuf = Buffer.from(token, 'utf8')
  const validToken = (req: IncomingMessage) => {
    const header = req.headers['x-dome-token']
    if (typeof header !== 'string') return false
    const got = Buffer.from(header, 'utf8')
    return got.length === tokenBuf.length && timingSafeEqual(got, tokenBuf)
  }

  let settings: Settings = readSettings(settingsFile())
  let projectDir: string | null = null
  let opens = 0
  let stopWatch = () => {}
  let healthSeq = 0
  let passed = false
  let onPass = () => {}
  const shouldRefreshHealthForFile = (file: string): boolean => {
    if (!file || file.startsWith('.dome/') || file.startsWith('.dome-cache/')) return false
    if (file === 'notes.json' || file === 'assets.json') return false
    return (
      file === 'project.json' ||
      /\.(?:mp4|mov|mkv|webm|m4v|mp3|wav|m4a|aac|flac|ogg|png|jpg|jpeg|webp|html?|mjs|js|json)$/i.test(file)
    )
  }

  const sseClients = new Set<ServerResponse>()
  const broadcastSse = (event: string | null, data: unknown) => {
    const prefix = event ? `event: ${event}\n` : ''
    const payload = `${prefix}data: ${JSON.stringify(data)}\n\n`
    for (const res of sseClients) {
      if (res.writableEnded) sseClients.delete(res)
      else res.write(payload)
    }
  }
  const broadcastFileSaved = (file: string, own: boolean) => broadcastSse(null, { file, own })
  const emitHealth = async (dir: string): Promise<FolderHealthReport | undefined> => {
    const target = resolve(dir)
    const seq = ++healthSeq
    if (projectDir !== target) return undefined
    const report = await inspectFolderHealth(target, { whisperDataDir: dataDir, readOnly: true })
    if (seq !== healthSeq || projectDir !== target) return report
    broadcastSse('health', report)
    return report
  }

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      if (res.writableEnded) sseClients.delete(res)
      else res.write(': ping\n\n')
    }
  }, 20_000)
  heartbeat.unref()

  function savedRecent(): string[] {
    try {
      const list: unknown = JSON.parse(readFileSync(recentFile(), 'utf8'))
      return Array.isArray(list) ? list.filter((d): d is string => typeof d === 'string') : []
    } catch {
      return []
    }
  }
  const readRecent = () => savedRecent().filter(isFolder)

  function useProject(dir: string) {
    stopWatch()
    const watched = resolve(dir)
    projectDir = watched
    opens++
    healthSeq++
    writeSession(sessionFile(), watched).catch((e) => console.error('[dome] could not write the Session file:', e))
    stopWatch = watchProject(watched, (file) => {
      if (file === 'notes.json' && ownNotesWrite(watched)) return
      if (file === 'project.json' && ownWrite(join(watched, 'project.json'))) return
      if (file === 'assets.json' && ownWrite(join(watched, 'assets.json'))) return
      if (file === '.dome/review.json' && ownWrite(join(watched, '.dome/review.json'))) return
      if (ownTemp(file) || /^notes\/note-\d+\.png$/.test(file) || /(^|\/)\.dome-(export|hybrid)-/.test(file) || isDomeCachePath(file)) return
      broadcastFileSaved(file, ownLanded(join(watched, file)))
      if (shouldRefreshHealthForFile(file)) void emitHealth(watched)
    })
  }

  function openProject(dir: string): { reloaded?: true; error?: string } {
    if (!passed) return { error: 'Install what the Setup window lists first' }
    if (!isFolder(dir)) return { error: `${dir} is not a folder DOME can open` }
    useProject(dir)
    ingestProject(dir, { whisper: { dataDir } })
      .catch((e) => console.error('[dome] ingest/doctor pass failed:', e))
      .finally(() => void emitHealth(dir))
    try {
      writeFileSync(recentFile(), JSON.stringify(addRecent(savedRecent(), projectDir!)))
    } catch (e) {
      console.error('[dome] could not save recent Projects:', e)
    }
    return { reloaded: true }
  }

  async function copyAll(paths: string[]) {
    const dir = projectDir
    if (!dir) return 'Open a Project folder first, then add files to it'
    const added: string[] = []
    const refused: string[] = []
    const there: string[] = []
    for (const p of paths) {
      await copyIn(dir, p).then(
        ({ name, copied }) => (copied ? added : there).push(name),
        (e) => refused.push((e as Error).message),
      )
    }
    const health = added.length ? await emitHealth(dir) : undefined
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

  async function checks(): Promise<Checks> {
    const found = await runToolsCheck(opts.skillFrom, skillTo(), { dataDir })
    if (!passed && allPass(found)) {
      passed = true
      onPass()
    }
    return found
  }

  const startDir = [opts.initialProject, process.env.DOME_PROJECT, readRecent()[0]].find(isFolder)
  if (startDir) onPass = () => useProject(startDir)

  let early: Promise<Checks> | null = checks()
  const webExport = createWebExport(() => projectDir, pickSave)
  const whisperInstaller = createWhisperInstaller({
    dataDir: () => dataDir,
    isPackaged: opts.isPackaged ?? false,
    sendProgress: (p) => broadcastSse('whisper', p),
    runChecks: checks,
    onInstalled: () => {
      if (projectDir) {
        const current = projectDir
        void ingestProject(current, { whisper: { dataDir } })
          .catch((e) => console.error('[dome] whisper post-install ingest failed:', e))
          .finally(() => void emitHealth(current))
      }
    },
  })

  const saveSettings = (next: Settings) => {
    const before = settings
    settings = next
    return writeSettings(settingsFile(), next).catch((e) => {
      if (settings === next) settings = before
      throw e
    })
  }

  const requireProjectDir = () => {
    if (!projectDir) throw new Error('No Project open')
    return projectDir
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!validToken(req)) return sendJson(res, 403, { error: 'Forbidden' })

    const method = req.method ?? 'GET'
    const path = url.pathname

    try {
      if (method === 'GET' && path === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(': connected\n\n')
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      if (method === 'GET' && path === '/api/project/state') {
        return sendJson(res, 200, {
          current: projectDir,
          recent: readRecent(),
          session: sessionFile(),
          skill: join(opts.skillFrom, 'SKILL.md'),
          opened: opens,
          sceneOrigin,
        })
      }

      if (method === 'POST' && path === '/api/project/choose') {
        if (!passed) return sendJson(res, 200, { error: 'Install what the Setup window lists first' })
        const picked = await pickFolder('Open a Project folder')
        if (!picked.supported) return sendJson(res, 200, { needPrompt: true })
        if (!picked.path) return sendJson(res, 200, {})
        return sendJson(res, 200, openProject(picked.path))
      }

      if (method === 'POST' && path === '/api/project/open-sample') {
        if (!passed) return sendJson(res, 200, { error: 'Install what the Setup window lists first' })
        if (webExport.exporting()) return sendJson(res, 200, { error: 'Cancel the Export before opening another Project' })
        const target = sampleProjectPath(dataDir)
        try {
          const dir = materializeSampleProject(sampleFrom, dataDir, {
            onBeforeSwap: () => {
              if (projectDir === target) stopWatch()
            },
          })
          return sendJson(res, 200, openProject(dir))
        } catch (e) {
          return sendJson(res, 200, { error: (e as Error).message })
        }
      }

      if (method === 'POST' && path === '/api/project/open') {
        const { dir } = await readJson(req)
        if (typeof dir !== 'string' || !dir.trim()) return sendJson(res, 400, { error: 'Enter a folder path' })
        return sendJson(res, 200, openProject(dir.trim()))
      }

      if (method === 'POST' && path === '/api/project/open-recent') {
        const { dir } = await readJson(req)
        if (typeof dir !== 'string' || !readRecent().includes(dir)) return sendJson(res, 200, { error: `${String(dir)} is not a recent Project` })
        return sendJson(res, 200, openProject(dir))
      }

      if (method === 'POST' && path === '/api/project/remove-recent') {
        const { dir } = await readJson(req)
        const recent = removeRecent(savedRecent(), dir)
        writeFileSync(recentFile(), JSON.stringify(recent))
        return sendJson(res, 200, { recent: recent.filter(isFolder) })
      }

      if (method === 'POST' && path === '/api/project/audio') {
        const { list } = await readJson(req)
        const changed = await writeAudio(requireProjectDir(), list)
        return sendJson(res, 200, { changed })
      }

      if (method === 'POST' && path === '/api/project/delete-scene') {
        if (webExport.exporting()) throw new Error('Delete Scenes once the Export is done')
        const { index, file } = await readJson(req)
        const scenes = await deleteScene(requireProjectDir(), index, file, trash)
        return sendJson(res, 200, { scenes })
      }

      if (method === 'GET' && path === '/api/project/manifest') {
        return sendJson(res, 200, await ensureProjectManifest(requireProjectDir()))
      }

      if (method === 'GET' && path === '/api/project/health') {
        return sendJson(
          res,
          200,
          await inspectFolderHealth(requireProjectDir(), { whisperDataDir: dataDir, readOnly: true }),
        )
      }

      if (method === 'POST' && path === '/api/review/inspect') {
        const dir = requireProjectDir()
        const body = await readJson(req)
        const rawKnobs = 'knobs' in body ? body.knobs : body
        const draftKnobs =
          rawKnobs && typeof rawKnobs === 'object' && !Array.isArray(rawKnobs)
            ? (rawKnobs as Partial<ReviewKnobs>)
            : undefined
        return sendJson(res, 200, await inspectReviewGate(dir, { dataDir, draftKnobs }))
      }

      if (method === 'POST' && path === '/api/review/save') {
        const dir = requireProjectDir()
        const body = await readJson(req)
        return sendJson(res, 200, await saveReviewGate(dir, body))
      }

      if (method === 'GET' && path === '/api/files/list') {
        const files = await listFiles(requireProjectDir())
        return sendJson(res, 200, { files })
      }

      if (method === 'POST' && path === '/api/files/choose') {
        requireProjectDir()
        const picked = await pickFiles('Add files to the Project')
        if (!picked.supported) return sendJson(res, 200, { needUpload: true })
        if (!picked.paths.length) return sendJson(res, 200, { message: '' })
        return sendJson(res, 200, { message: await copyAll(picked.paths) })
      }

      if (method === 'POST' && path === '/api/files/upload') {
        const dir = requireProjectDir()
        const rawHeader = req.headers['x-dome-filename']
        const rawName = typeof rawHeader === 'string' ? decodeURIComponent(rawHeader) : 'file'
        const data = await readBody(req, MAX_BINARY_BODY)
        const saved = await saveUploadedFile(dir, rawName, data)
        const health = await emitHealth(dir)
        const blocker = health?.blockers.find((b) => b.file === saved.name)
        return sendJson(
          res,
          200,
          blocker ? { ...saved, blocker: `${blocker.summary} ${blocker.action}` } : saved,
        )
      }

      if (method === 'POST' && path === '/api/clipboard') {
        const { text } = await readJson(req)
        if (typeof text !== 'string' || text.length > MAX_CLIPBOARD) throw new Error('Nothing to copy, or too much')
        copyClip(text)
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'POST' && path === '/api/agent/handoff') {
        const { target, prompt, allowNoProject } = await readJson(req)
        const result = await doHandoff({
          target,
          prompt,
          projectDir,
          ...(allowNoProject === true && { allowNoProject: true }),
          copy: copyClip,
        })
        return sendJson(res, 200, result)
      }

      if (method === 'GET' && path === '/api/tools') {
        const found = early ?? checks()
        early = null
        return sendJson(res, 200, await found)
      }

      if (method === 'GET' && path === '/api/tools/passed') {
        return sendJson(res, 200, { passed })
      }

      if (method === 'GET' && path === '/api/tools/media') {
        return sendJson(res, 200, await mediaChecks())
      }

      if (method === 'POST' && path === '/api/tools/recheck') {
        await refreshPath()
        return sendJson(res, 200, await checks())
      }

      if (method === 'POST' && path === '/api/tools/install-skill') {
        const { force } = await readJson(req)
        const state = skillState(opts.skillFrom, skillTo())
        if (state === 'outdated' && force !== true) return sendJson(res, 200, { confirmReplace: true })
        if (state === 'missing' || state === 'outdated') installSkill(opts.skillFrom, skillTo())
        return sendJson(res, 200, { checks: await checks() })
      }

      if (method === 'POST' && path === '/api/tools/run') {
        const { id } = await readJson(req)
        await doInstall(id)
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'GET' && path === '/api/whisper/status') {
        return sendJson(res, 200, whisperInstaller.status())
      }

      if (method === 'POST' && path === '/api/whisper/install') {
        return sendJson(res, 200, await whisperInstaller.install())
      }

      if (method === 'POST' && path === '/api/whisper/cancel') {
        await whisperInstaller.cancel()
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'GET' && path === '/api/settings') {
        return sendJson(res, 200, { ...settings, guideSeen: settings.guideSeen || process.env.DOME_GUIDE_SEEN === '1' })
      }

      if (method === 'POST' && path === '/api/settings/idle-minutes') {
        const { minutes } = await readJson(req)
        const saved = await saveSettings(withIdleMinutes(settings, minutes))
        return sendJson(res, 200, { idleMinutes: saved.idleMinutes })
      }

      if (method === 'POST' && path === '/api/settings/theme') {
        const { theme } = await readJson(req)
        const saved = await saveSettings(withTheme(settings, theme))
        return sendJson(res, 200, { theme: saved.theme })
      }

      if (method === 'POST' && path === '/api/settings/handoff-agent') {
        const { target } = await readJson(req)
        const saved = await saveSettings(withHandoffAgent(settings, target))
        return sendJson(res, 200, { handoffAgent: saved.handoffAgent })
      }

      if (method === 'POST' && path === '/api/settings/guide-seen') {
        const saved = await saveSettings({ ...settings, guideSeen: true })
        return sendJson(res, 200, { guideSeen: saved.guideSeen })
      }

      if (method === 'POST' && path === '/api/notes/write') {
        const { json } = await readJson(req)
        await writeNotes(requireProjectDir(), json)
        return sendJson(res, 200, { ok: true })
      }

      if ((method === 'PUT' || method === 'DELETE') && path === '/api/notes/image') {
        const n = Number(url.searchParams.get('n'))
        const png = method === 'DELETE' ? null : new Uint8Array(await readBody(req, 16 * 1024 * 1024))
        await writeNoteImage(requireProjectDir(), n, png)
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'POST' && path === '/api/export/check') {
        const { audio, target } = await readJson(req)
        await webExport.check(audio, target)
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'POST' && path === '/api/export/begin') {
        const { defaultName, audio } = await readJson(req)
        const target = await webExport.begin(typeof defaultName === 'string' ? defaultName : 'video.mp4', audio)
        return sendJson(res, 200, { target })
      }

      if (method === 'POST' && path === '/api/export/write') {
        const position = Number(url.searchParams.get('position'))
        if (!Number.isInteger(position) || position < 0) throw new Error('Invalid write position')
        const data = await readBody(req, 64 * 1024 * 1024)
        await webExport.write(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), position)
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'POST' && path === '/api/export/finish') {
        await webExport.finish()
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'POST' && path === '/api/export/abort') {
        await webExport.abort()
        return sendJson(res, 200, { ok: true })
      }

      if (method === 'POST' && path === '/api/export/running') {
        const { on } = await readJson(req)
        webExport.setRunning(on === true)
        return sendJson(res, 200, { ok: true })
      }

      return sendJson(res, 404, { error: 'Not found' })
    } catch (e) {
      return sendJson(res, 400, { error: (e as Error).message || String(e) })
    }
  }

  let sceneOrigin = ''

  function serveIndex(res: ServerResponse, headOnly: boolean) {
    const htmlPath = join(opts.rendererDir, 'index.html')
    if (!existsSync(htmlPath)) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': appCsp({ sceneOrigin }) })
      res.end('DOME renderer bundle not found. Run "npm run build" first.')
      return
    }
    const raw = readFileSync(htmlPath, 'utf8')
    const nonce = randomBytes(16).toString('base64')
    const boot = `<link rel="icon" type="image/png" href="/favicon.png" />\n    <script nonce="${nonce}">${renderWebBridgeScript({ token, initialTheme: settings.theme, version: opts.version })}</script>`
    const html = raw.includes('<head>')
      ? raw.replace('<head>', `<head>\n    ${boot}`)
      : raw.includes('</head>')
        ? raw.replace('</head>', `    ${boot}\n  </head>`)
        : boot + raw
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': appCsp({ scriptNonce: nonce, sceneOrigin }),
      'content-length': Buffer.byteLength(html),
    })
    res.end(headOnly ? undefined : html)
  }

  const sceneServer = createServer((req, res) => {
    void (async () => {
      const csp = sceneCsp()
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': csp })
        res.end('Method not allowed')
        return
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = url.pathname
      const headOnly = req.method === 'HEAD'

      if (pathname === '/__dome_tier2__/bootstrap.js') {
        const body = renderSandboxBootstrapJs()
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': csp,
          'content-length': Buffer.byteLength(body),
        })
        res.end(headOnly ? undefined : body)
        return
      }

      if (pathname === '/__dome_tier2__/runner.html') {
        const body = renderTier2RunnerHtml()
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': csp,
          'content-length': Buffer.byteLength(body),
        })
        res.end(headOnly ? undefined : body)
        return
      }

      if (pathname === '/dome-video.js') {
        const dvFile = fileUnder(opts.rendererDir, '/dome-video.js')
        if (!dvFile) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': csp })
          res.end('Not found')
          return
        }
        serveStaticFile(req, res, dvFile, true, csp)
        return
      }

      if (pathname.startsWith('/project/')) {
        const rel = pathname.slice('/project'.length)
        const dir = projectDir
        const file = dir && !isBlockedSceneProjectPath(rel) ? fileUnder(dir, rel) : null
        if (!dir || !file || (await isResolvedSceneFileBlocked(dir, file))) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': csp })
          res.end('Not found')
          return
        }
        if (/\.html?$/i.test(file)) {
          try {
            const info = statSync(file)
            if (!info.isFile()) throw new Error('Not a file')
            const raw = readFileSync(file, 'utf8')
            const html = injectSceneBootstrap(raw)
            res.writeHead(200, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
              'content-security-policy': csp,
              'content-length': Buffer.byteLength(html),
            })
            res.end(headOnly ? undefined : html)
          } catch {
            const exists = existsSync(file)
            res.writeHead(exists ? 500 : 404, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': csp })
            res.end(exists ? 'Cannot read' : 'Not found')
          }
          return
        }
        serveStaticFile(req, res, file, true, csp)
        return
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': csp })
      res.end('Not found')
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': sceneCsp() })
      }
      if (!res.writableEnded) res.end('Internal error')
    })
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname

    if (pathname.startsWith('/api/')) {
      void handleApi(req, res, url)
      return
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Method not allowed')
      return
    }

    if (pathname === '/' || pathname === '/index.html') {
      serveIndex(res, req.method === 'HEAD')
      return
    }

    if (pathname === '/favicon.png' || pathname === '/favicon.ico') {
      const iconFile = join(opts.logoDir, pathname === '/favicon.ico' ? 'dome.ico' : 'dome-32.png')
      if (existsSync(iconFile)) return serveStaticFile(req, res, iconFile, false, appCsp({ sceneOrigin }))
      res.writeHead(404, { 'content-security-policy': appCsp({ sceneOrigin }) })
      res.end()
      return
    }

    if (pathname.startsWith('/project/')) {
      const file = projectDir && fileUnder(projectDir, pathname.slice('/project'.length))
      if (!file) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': sceneCsp() })
        res.end('Not found')
        return
      }
      serveStaticFile(req, res, file, true, sceneCsp())
      return
    }

    const file = fileUnder(opts.rendererDir, pathname)
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': appCsp({ sceneOrigin }) })
      res.end('Not found')
      return
    }
    serveStaticFile(req, res, file, false, appCsp({ sceneOrigin }))
  })

  const listenServer = (srv: Server, candidate: number): Promise<number> =>
    new Promise((resolvePort, rejectPort) => {
      const onErr = (err: NodeJS.ErrnoException) => {
        srv.off('listening', onListening)
        rejectPort(err)
      }
      const onListening = () => {
        srv.off('error', onErr)
        const addr = srv.address()
        resolvePort(typeof addr === 'object' && addr ? addr.port : candidate)
      }
      srv.once('error', onErr)
      srv.once('listening', onListening)
      srv.listen(candidate, '127.0.0.1')
    })

  const scenePort = await listenServer(sceneServer, 0)
  sceneOrigin = `http://127.0.0.1:${scenePort}`

  let boundPort = port
  try {
    if (port === 0 || strictPort) {
      boundPort = await listenServer(server, port)
    } else {
      let lastErr: unknown
      let ok = false
      for (let p = port; p < port + 20; p++) {
        try {
          boundPort = await listenServer(server, p)
          ok = true
          break
        } catch (e) {
          lastErr = e
          if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
        }
      }
      if (!ok) throw lastErr
    }
  } catch (err) {
    await new Promise<void>((done) => sceneServer.close(() => done()))
    throw err
  }

  return {
    server,
    token,
    port: boundPort,
    url: `http://localhost:${boundPort}`,
    sceneOrigin,
    close: async () => {
      clearInterval(heartbeat)
      stopWatch()
      await whisperInstaller.cancel().catch(() => {})
      await webExport.abort().catch(() => {})
      for (const client of sseClients) client.end()
      sseClients.clear()
      try {
        rmSync(sessionFile(), { force: true })
      } catch {}
      await Promise.all([
        new Promise<void>((done) => server.close(() => done())),
        new Promise<void>((done) => sceneServer.close(() => done())),
      ])
    },
  }
}

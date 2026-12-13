import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AssetsManifest } from '../main/doctor/doctor'
import type { FolderHealthReport } from '../main/doctor/media-health'
import type { HandoffResult, HandoffTarget } from '../main/handoff'
import type {
  HybridExportBeginRequest,
  HybridExportBeginResult,
  HybridExportFinishResult,
  HybridExportFinishStats,
} from '../main/hybrid/hybrid-export'
import type { Settings, Theme } from '../main/settings'
import type { Checks, Media } from '../main/setup-checks'
import type { UpdateStatus } from '../main/update-status'
import type { WhisperProgressState } from '../main/whisper/whisper-ipc'
import type { ReviewInspection, ReviewKnobs, ReviewSavedRecord, ReviewSaveRequest } from '../main/review/review-plan'

// The theme (#114) is on <html> before the page's first paint (read in step from main), and System follows the OS live.
// So is the platform: on a Mac the header gives way to the OS's own window buttons from the first frame.
let theme = ipcRenderer.sendSync('settings:theme-now') as Theme
const osLight = matchMedia('(prefers-color-scheme: light)')
const paint = () => (document.documentElement.dataset.theme = theme === 'system' ? (osLight.matches ? 'light' : 'dark') : theme)
// Full screen too (macOS hides the traffic lights there): asked in step for a reloaded page, then followed live.
const fullScreen = (on: boolean) => document.documentElement.toggleAttribute('data-full-screen', on)
const firstPaint = () => {
  document.documentElement.dataset.platform = process.platform
  fullScreen(ipcRenderer.sendSync('window:full-screen-now') === true)
  paint()
}
ipcRenderer.on('window:full-screen', (_e, on: boolean) => document.documentElement && fullScreen(on))
osLight.addEventListener('change', paint)
// The preload runs before <html> exists: paint once the parser adds it, a microtask, so still before the first frame.
if (document.documentElement) firstPaint()
else new MutationObserver((_, seen) => document.documentElement && (seen.disconnect(), firstPaint())).observe(document, { childList: true })

const bridge = {
  project: {
    state: (): Promise<{ current: string | null; recent: string[]; session: string; skill: string; opened: number; sceneOrigin?: string }> =>
      ipcRenderer.invoke('project:state'),
    // Both resolve to an error message, or undefined once the window is reloading into the new Project.
    choose: (): Promise<string | undefined> => ipcRenderer.invoke('project:choose'),
    openSample: (): Promise<string | undefined> => ipcRenderer.invoke('project:open-sample'),
    // No call takes a free path: Scenes share this page's origin and must not point the file server at any folder.
    // Only a real OS drop gives a File a disk path, so a Scene cannot forge one.
    // One folder opens as a Project (mayOpen: no Export runs); files are copied into the open one. Resolves to a message.
    drop: (files: File[], mayOpen: boolean): Promise<string | undefined> =>
      ipcRenderer.invoke('project:drop', files.map((f) => webUtils.getPathForFile(f)), mayOpen),
    openRecent: (dir: string): Promise<string | undefined> => ipcRenderer.invoke('project:open-recent', dir),
    // Main takes dir off the list only if it is on it; the folder stays on disk. Resolves to the new list.
    removeRecent: (dir: string): Promise<string[]> => ipcRenderer.invoke('project:remove-recent', dir),
    // Resolves true when project.json had changed on disk since the app last wrote it: read it again.
    setAudio: (list: unknown): Promise<boolean> => ipcRenderer.invoke('project:audio', list),
    // Main checks the Scene is still `file` at `index` in project.json, and refuses the last one. Resolves to the list it
    // took the Scene from.
    deleteScene: (index: number, file: string): Promise<string[]> => ipcRenderer.invoke('project:delete-scene', index, file),
    manifest: (): Promise<AssetsManifest> => ipcRenderer.invoke('project:manifest'),
    health: (): Promise<FolderHealthReport> => ipcRenderer.invoke('project:health'),
    onHealthChange: (cb: (report: FolderHealthReport) => void) => {
      ipcRenderer.on('project:health', (_e, report: FolderHealthReport) => cb(report))
    },
  },
  files: {
    list: (): Promise<string[]> => ipcRenderer.invoke('files:list'),
    choose: (): Promise<string> => ipcRenderer.invoke('files:choose'),
  },
  clipboard: { write: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:write', text) },
  agent: {
    handoff: (target: HandoffTarget, prompt: string, opts?: { allowNoProject?: boolean }): Promise<HandoffResult> =>
      opts ? ipcRenderer.invoke('agent:handoff', target, prompt, opts) : ipcRenderer.invoke('agent:handoff', target, prompt),
  },
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke('window:toggle-maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    // Called with the current state, then on every change.
    onMaximized: (cb: (maximized: boolean) => void) => {
      ipcRenderer.on('window:maximized', (_e, maximized: boolean) => cb(maximized))
      void ipcRenderer.invoke('window:is-maximized').then(cb)
    },
  },
  tools: (): Promise<Checks> => ipcRenderer.invoke('tools'),
  // True once every check has passed in this run: a page reload (a Project switch) skips the Setup window.
  setupPassed: (): Promise<boolean> => ipcRenderer.invoke('tools:passed'),
  media: (): Promise<Media> => ipcRenderer.invoke('tools:media'),
  // Re-reads PATH from the registry first (Windows), so a tool installed since launch is found.
  recheckTools: (): Promise<Checks> => ipcRenderer.invoke('tools:recheck'),
  // Copies the repo's skills/dome over ~/.claude/skills/dome. Main fixes both paths.
  installSkill: (): Promise<Checks> => ipcRenderer.invoke('tools:install-skill'),
  // Only the row id: main picks the command from its fixed table.
  runInstall: (id: string): Promise<void> => ipcRenderer.invoke('tools:run', id),
  settings: {
    get: (): Promise<Settings> => ipcRenderer.invoke('settings:get'),
    setIdleMinutes: (n: number): Promise<number> => ipcRenderer.invoke('settings:idle-minutes', n),
    setTheme: async (t: Theme): Promise<Theme> => ((theme = await ipcRenderer.invoke('settings:theme', t)), paint(), theme),
    setHandoffAgent: (target: HandoffTarget): Promise<HandoffTarget> => ipcRenderer.invoke('settings:handoff-agent', target),
    markGuideSeen: (): Promise<boolean> => ipcRenderer.invoke('settings:guide-seen'),
  },
  // Nothing takes a URL or a version: main acts on the status it holds (src/main/updates.ts).
  updates: {
    version: (): Promise<string> => ipcRenderer.invoke('updates:version'),
    check: (): Promise<void> => ipcRenderer.invoke('updates:check'),
    download: (): Promise<void> => ipcRenderer.invoke('updates:download'),
    install: (): Promise<void> => ipcRenderer.invoke('updates:install'),
    open: (): Promise<void> => ipcRenderer.invoke('updates:open'),
    // Called with the current status, then on every change.
    onStatus: (cb: (s: UpdateStatus) => void) => {
      ipcRenderer.on('updates:status', (_e, s: UpdateStatus) => cb(s))
      void ipcRenderer.invoke('updates:status').then(cb)
    },
  },
  whisper: {
    status: (): Promise<WhisperProgressState> => ipcRenderer.invoke('whisper:status'),
    install: (): Promise<Checks> => ipcRenderer.invoke('whisper:install'),
    cancel: (): Promise<void> => ipcRenderer.invoke('whisper:cancel'),
    onProgress: (cb: (p: WhisperProgressState) => void) => {
      ipcRenderer.on('whisper:progress', (_e, p: WhisperProgressState) => cb(p))
      void ipcRenderer.invoke('whisper:status').then(cb)
    },
  },
  onFileSaved: (cb: (file: string, own: boolean) => void) => void ipcRenderer.on('file-saved', (_e, file: string, own: boolean) => cb(file, own)),
  notes: {
    write: (json: string): Promise<void> => ipcRenderer.invoke('notes:write', json),
    // null deletes the picture.
    image: (n: number, png: Uint8Array | null): Promise<void> => ipcRenderer.invoke('notes:image', n, png),
  },
  export: {
    // audio: project.json's list as the page parsed it; main checks every file is inside the open Project.
    check: (audio: unknown, target?: unknown): Promise<void> => ipcRenderer.invoke('export:check', audio, target),
    begin: (defaultName: string, audio: unknown): Promise<string | null> => ipcRenderer.invoke('export:begin', defaultName, audio),
    write: (data: Uint8Array, position: number): Promise<void> => ipcRenderer.invoke('export:write', data, position),
    finish: (): Promise<void> => ipcRenderer.invoke('export:finish'),
    abort: (): Promise<void> => ipcRenderer.invoke('export:abort'),
    setRunning: (on: boolean): Promise<void> => ipcRenderer.invoke('export:running', on),
  },
  hybridExport: {
    begin: (req: HybridExportBeginRequest): Promise<HybridExportBeginResult | null> =>
      ipcRenderer.invoke('hybrid-export:begin', req),
    writeFrame: (chunk: Uint8Array): Promise<void> => ipcRenderer.invoke('hybrid-export:write', chunk),
    finish: (stats?: HybridExportFinishStats): Promise<HybridExportFinishResult> =>
      ipcRenderer.invoke('hybrid-export:finish', stats),
    abort: (): Promise<void> => ipcRenderer.invoke('hybrid-export:abort'),
  },
  review: {
    inspect: (knobs?: Partial<ReviewKnobs>): Promise<ReviewInspection> => ipcRenderer.invoke('review:inspect', knobs),
    save: (req: ReviewSaveRequest): Promise<ReviewSavedRecord> => ipcRenderer.invoke('review:save', req),
  },
}

// The app's first module takes the bridge before any Scene loads; subframes and later take() calls are refused.
let taken = false
contextBridge.exposeInMainWorld('dome', {
  take: () => {
    if (window.top !== window) throw new Error('The DOME bridge is only available to the top app window')
    if (taken) throw new Error('The DOME bridge is already taken')
    taken = true
    return bridge
  },
})

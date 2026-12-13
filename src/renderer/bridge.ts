import type { AssetsManifest } from '../main/doctor/doctor'
import type { FolderHealthReport, MediaBlocker, MediaBlockerCode } from '../main/doctor/media-health'
import type { HandoffResult, HandoffTarget } from '../main/handoff'
import type {
  HybridExportBeginRequest,
  HybridExportBeginResult,
  HybridExportFinishResult,
  HybridExportFinishStats,
  HybridExportMode,
  HybridExportTimings,
} from '../main/hybrid/hybrid-export'
import type { Settings, Theme } from '../main/settings'
import type { Checks, Media } from '../main/setup-checks'
import type { UpdateStatus } from '../main/update-status'
import type { WhisperProgressState } from '../main/whisper/whisper-ipc'
import type {
  ReviewFrameSample,
  ReviewInspection,
  ReviewSavedRecord,
  ReviewSaveRequest,
} from '../main/review/review-plan'
import type {
  LockedReviewSummary,
  PacingVariant,
  PacingVariantId,
  ReviewAspect,
  ReviewBeat,
  ReviewKnobs,
  ReviewStyle,
} from '../shared/review-contracts'
import type { Audio, Size } from './viewer/project'

export type {
  FolderHealthReport,
  HybridExportBeginRequest,
  HybridExportBeginResult,
  HybridExportFinishResult,
  HybridExportFinishStats,
  HybridExportMode,
  HybridExportTimings,
  LockedReviewSummary,
  MediaBlocker,
  MediaBlockerCode,
  PacingVariant,
  PacingVariantId,
  ReviewAspect,
  ReviewBeat,
  ReviewFrameSample,
  ReviewInspection,
  ReviewKnobs,
  ReviewSavedRecord,
  ReviewSaveRequest,
  ReviewStyle,
}

/** What main offers the app page (src/preload/index.ts). */
export type Bridge = {
  project: {
    /** session: the Session file's absolute path (ADR 0005). skill: the shipped SKILL.md's (ADR 0008). opened: which open
     *  of a Project this is (a reload keeps it). */
    state(): Promise<{ current: string | null; recent: string[]; session: string; skill: string; opened: number; sceneOrigin?: string }>
    choose(): Promise<string | undefined>
    /** Materializes the bundled Sample Project into userData and opens it. Resolves to an error message or undefined. */
    openSample(): Promise<string | undefined>
    /** A drop on the window: one folder opens as a Project, files are copied into the open one. Resolves to a message. */
    drop(files: File[], mayOpen: boolean): Promise<string | undefined>
    openRecent(dir: string): Promise<string | undefined>
    /** Takes `dir` off Recent Projects, never touching the folder. Throws when it is not on the list. Resolves to the list. */
    removeRecent(dir: string): Promise<string[]>
    /** Writes project.json's audio list. True: the file had changed on disk, read it again. */
    setAudio(list: Audio[]): Promise<boolean>
    /** Takes Scene `index` (named `file`) out of project.json and moves its page to the OS trash. Throws on the last Scene,
     *  when the list on disk no longer has `file` there, or during an Export. Resolves to the list it took the Scene from. */
    deleteScene(index: number, file: string): Promise<string[]>
    /** Produces and returns a fresh Project manifest (assets.json) on demand. */
    manifest(): Promise<AssetsManifest>
    /** Inspects folder health (media readability, symlinks, missing assets, project.json). */
    health(): Promise<FolderHealthReport>
    /** Called whenever folder health refreshes after ingest, drop/pick, or file changes. */
    onHealthChange(cb: (report: FolderHealthReport) => void): void
  }
  /** The open Project's files ('/'-separated). choose copies picked files in and resolves to a message. */
  files: {
    list(): Promise<string[]>
    choose(): Promise<string>
  }
  /** The system clipboard (Electron's, so it works without page focus). */
  clipboard: { write(text: string): Promise<void> }
  /** Hands off a prompt to a chosen AI agent CLI (Claude, Antigravity, Codex, OpenCode, Grok, Cursor Agent) or clipboard. */
  agent: {
    handoff(target: HandoffTarget, prompt: string, opts?: { allowNoProject?: boolean }): Promise<HandoffResult>
  }
  window: {
    minimize(): Promise<void>
    toggleMaximize(): Promise<void>
    close(): Promise<void>
    /** Called with the current state, then on every change. */
    onMaximized(cb: (maximized: boolean) => void): void
  }
  /** The Setup window's checks (#89), also listed in Settings. */
  tools(): Promise<Checks>
  /** True once every check has passed in this run, so a page reload skips the Setup window. */
  setupPassed(): Promise<boolean>
  /** ffmpeg and ffprobe only, for Export. */
  media(): Promise<Media>
  /** The checks again, after re-reading PATH from the registry on Windows (an install since launch). */
  recheckTools(): Promise<Checks>
  /** Copies the repo's skill over the installed one (main fixes both paths), then checks again. */
  installSkill(): Promise<Checks>
  /** Opens a visible terminal running a Setup row's install command; main picks it by the row id, never page text. */
  runInstall(id: string): Promise<void>
  /** settings.json in app data. Each setter resolves to the value saved; main refuses idle minutes but 1 to 120 and a
   *  theme not in Theme. setTheme also repaints the page (the preload keeps data-theme on <html>). */
  settings: {
    get(): Promise<Settings>
    setIdleMinutes(n: number): Promise<number>
    setTheme(t: Theme): Promise<Theme>
    setHandoffAgent(target: HandoffTarget): Promise<HandoffTarget>
    /** Keeps the Guide seen, so it never opens by itself again (#27). */
    markGuideSeen(): Promise<boolean>
  }
  /** Updates from GitHub Releases (#138). Each step acts on the status main holds; none takes a URL or a version. */
  updates: {
    version(): Promise<string>
    check(): Promise<void>
    download(): Promise<void>
    install(): Promise<void>
    /** The Mac's step: opens the found version's Release page. */
    open(): Promise<void>
    /** Called with the current status, then on every change. */
    onStatus(cb: (s: UpdateStatus) => void): void
  }
  whisper: {
    status(): Promise<WhisperProgressState>
    install(): Promise<Checks>
    cancel(): Promise<void>
    onProgress(cb: (p: WhisperProgressState) => void): void
  }
  /** own: the app wrote it itself (an Export's MP4), so it is not Claude activity. */
  onFileSaved(cb: (file: string, own: boolean) => void): void
  notes: {
    write(json: string): Promise<void>
    image(n: number, png: Uint8Array | null): Promise<void>
  }
  export: {
    /** Throws naming a missing Audio file, or when ffmpeg cannot mix. */
    check(audio: Audio[], target?: Size): Promise<void>
    begin(defaultName: string, audio: Audio[]): Promise<string | null>
    write(data: Uint8Array, position: number): Promise<void>
    finish(): Promise<void>
    abort(): Promise<void>
    /** true from the Export click until it ends: the window then keeps full speed even when hidden or minimised. */
    setRunning(on: boolean): Promise<void>
  }
  hybridExport: {
    begin(req: HybridExportBeginRequest): Promise<HybridExportBeginResult | null>
    writeFrame(chunk: Uint8Array): Promise<void>
    finish(stats?: HybridExportFinishStats): Promise<HybridExportFinishResult>
    abort(): Promise<void>
  }
  review: {
    inspect(knobs?: Partial<ReviewKnobs>): Promise<ReviewInspection>
    save(req: ReviewSaveRequest): Promise<ReviewSavedRecord>
  }
}

declare global {
  interface Window {
    dome: { take(): Bridge }
  }
}

// Taken as the page's first module runs, before any Scene frame exists. Scenes share this origin and can read
// parent.dome, but take() answers only once, so the bridge stays with the app.
export const dome = window.dome.take()

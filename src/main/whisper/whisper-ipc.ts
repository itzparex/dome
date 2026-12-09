import type { Checks } from '../setup-checks'
import {
  DEFAULT_WHISPER_MODEL,
  WINDOWS_WHISPER_BINARIES,
  downloadWhisperModel,
  inspectWhisperSetup,
  installWindowsWhisperBinary,
  type DownloadProgress,
} from './whisper-setup'

export type WhisperProgressState =
  | { state: 'idle' }
  | {
      state: 'downloading'
      target: 'binary' | 'model'
      percent: number | null
      downloadedBytes: number
      totalBytes: number | null
    }
  | { state: 'verifying'; target: 'binary' | 'model' }
  | { state: 'done' }
  | { state: 'cancelled' }
  | { state: 'error'; message: string }

export type WhisperInstallerDeps = {
  dataDir: () => string
  isPackaged: boolean
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: NodeJS.Architecture
  sendProgress: (p: WhisperProgressState) => void
  runChecks: () => Promise<Checks>
  onInstalled?: () => void
  fetchImpl?: typeof fetch
}

type TestArtifactOverrides = {
  modelUrl?: string
  modelSha256?: string
  modelBytes?: number
  winZipUrl?: string
  winZipSha256?: string
  winZipBytes?: number
}

function parseOptionalBytes(raw: string | undefined, name: string): number | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name} value: ${trimmed}`)
  }
  return parsed
}

// Mirrors updates.ts's DOME_UPDATE_CONFIG guard: packaged apps always use pinned official artifacts.
function resolveTestOverrides(isPackaged: boolean, env: NodeJS.ProcessEnv): TestArtifactOverrides {
  if (isPackaged) return {}
  return {
    modelUrl: env.DOME_WHISPER_TEST_MODEL_URL?.trim() || undefined,
    modelSha256: env.DOME_WHISPER_TEST_MODEL_SHA256?.trim() || undefined,
    modelBytes: parseOptionalBytes(env.DOME_WHISPER_TEST_MODEL_BYTES, 'DOME_WHISPER_TEST_MODEL_BYTES'),
    winZipUrl: env.DOME_WHISPER_TEST_WIN_ZIP_URL?.trim() || undefined,
    winZipSha256: env.DOME_WHISPER_TEST_WIN_ZIP_SHA256?.trim() || undefined,
    winZipBytes: parseOptionalBytes(env.DOME_WHISPER_TEST_WIN_ZIP_BYTES, 'DOME_WHISPER_TEST_WIN_ZIP_BYTES'),
  }
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const singleLine = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  return (singleLine || 'Whisper setup failed').slice(0, 240)
}

function missingBinaryMessage(platform: NodeJS.Platform): string {
  return platform === 'darwin'
    ? 'Install Whisper binary first (brew install whisper-cpp), then download the offline model.'
    : 'Install whisper-cli on PATH first, then download the offline model.'
}

/**
 * Coordinates explicit on-demand Whisper setup (Windows prebuilt binary + pinned SHA-256 model).
 * Never initiates any network download until `install()` is called.
 */
export function createWhisperInstaller(deps: WhisperInstallerDeps): {
  status(): WhisperProgressState
  install(): Promise<Checks>
  cancel(): Promise<void>
} {
  let currentStatus: WhisperProgressState = { state: 'idle' }
  let activeInstall: Promise<Checks> | null = null
  let activeController: AbortController | null = null

  const emit = (next: WhisperProgressState) => {
    currentStatus = next
    deps.sendProgress(next)
  }

  const runInstall = async (): Promise<Checks> => {
    const controller = new AbortController()
    activeController = controller
    const env = deps.env ?? process.env
    const platform = deps.platform ?? process.platform
    const arch = deps.arch ?? process.arch
    const dataDir = deps.dataDir()

    const trackProgress = (target: 'binary' | 'model', initialTotal: number | null) => {
      let verifying = false
      emit({ state: 'downloading', target, percent: 0, downloadedBytes: 0, totalBytes: initialTotal })
      return (p: DownloadProgress) => {
        if (controller.signal.aborted) return
        emit({
          state: 'downloading',
          target,
          percent: p.percent,
          downloadedBytes: p.downloadedBytes,
          totalBytes: p.totalBytes,
        })
        if (!verifying && p.totalBytes !== null && p.downloadedBytes >= p.totalBytes) {
          verifying = true
          emit({ state: 'verifying', target })
        }
      }
    }

    try {
      const overrides = resolveTestOverrides(deps.isPackaged, env)
      let setup = inspectWhisperSetup({ dataDir, env, platform })

      if (!setup.binary) {
        if (platform !== 'win32') {
          throw new Error(missingBinaryMessage(platform))
        }
        const defaultWin =
          arch === 'x64' || arch === 'ia32' || arch === 'arm64' ? WINDOWS_WHISPER_BINARIES[arch] : undefined
        const winTotal =
          overrides.winZipBytes ?? (overrides.winZipUrl === undefined ? defaultWin?.bytes ?? null : null)
        await installWindowsWhisperBinary({
          dataDir,
          env,
          platform,
          arch,
          url: overrides.winZipUrl,
          expectedSha256: overrides.winZipSha256,
          expectedBytes: overrides.winZipBytes,
          signal: controller.signal,
          fetchImpl: deps.fetchImpl,
          onProgress: trackProgress('binary', winTotal),
        })
        if (controller.signal.aborted) throw new Error('Whisper download cancelled')
        setup = inspectWhisperSetup({ dataDir, env, platform })
      }

      if (!setup.model) {
        const modelTotal =
          overrides.modelBytes ?? (overrides.modelUrl === undefined ? DEFAULT_WHISPER_MODEL.bytes : null)
        await downloadWhisperModel({
          dataDir,
          env,
          platform,
          url: overrides.modelUrl,
          expectedSha256: overrides.modelSha256,
          expectedBytes: overrides.modelBytes,
          signal: controller.signal,
          fetchImpl: deps.fetchImpl,
          onProgress: trackProgress('model', modelTotal),
        })
        if (controller.signal.aborted) throw new Error('Whisper download cancelled')
      }

      emit({ state: 'done' })
      deps.onInstalled?.()
      return await deps.runChecks()
    } catch (err) {
      if (controller.signal.aborted) {
        if (currentStatus.state !== 'cancelled') emit({ state: 'cancelled' })
        throw new Error('Whisper download cancelled')
      }
      const message = sanitizeErrorMessage(err)
      emit({ state: 'error', message })
      throw err instanceof Error ? err : new Error(message)
    }
  }

  return {
    status: () => currentStatus,
    install: () => {
      if (activeInstall) return activeInstall
      activeInstall = runInstall().finally(() => {
        activeInstall = null
        activeController = null
      })
      return activeInstall
    },
    cancel: async () => {
      const controller = activeController
      const pending = activeInstall
      if (controller) controller.abort(new Error('Whisper download cancelled'))
      if (pending) await pending.catch(() => {})
      if (controller && currentStatus.state !== 'cancelled') emit({ state: 'cancelled' })
    },
  }
}

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { proxyResolution } from '../../renderer/export/resolution'
import { parseProject, type Audio, type Project, type Size, type Transition } from '../../renderer/viewer/project'
import { fileUnder, pathCompareKey, staysUnder } from '../file-under'
import { audioInputs } from '../mix'
import { validateProjectExport } from '../orchestration/export-preflight'
import { markLanded, ownLanded, writeOwned } from '../owned-writes'
import { buildHybridArgs } from './hybrid-graph'
import { mapPixelFormat, type HybridPixFmt } from './pixel-format'

export type HybridExportMode = 'export' | 'proxy'

export type HybridExportBeginRequest = {
  mode: HybridExportMode
  footage: string
  width: number
  height: number
  fps: 30 | 60
  pixFmt: string
  crf?: number
  audio?: Audio[]
  defaultName?: string
}

export type HybridExportBeginResult = {
  target: string
  targetSize: Size
  pixFmt: HybridPixFmt
  fps: 30 | 60
}

export type HybridExportFinishStats = {
  captureMs?: number
}

export type HybridExportTimings = {
  mode: HybridExportMode
  width: number
  height: number
  fps: 30 | 60
  frames: number
  durationSec: number
  pixFmt: HybridPixFmt
  captureMs: number
  encodeMs: number
  finalizeMs: number
  ffmpegWallMs: number
  totalMs: number
  extrapolated60sMs: number
}

export type HybridExportFinishResult = {
  target: string
  frames: number
  bytes: number
  timings: HybridExportTimings
}

export type HybridExporterDeps = {
  projectDir: () => string | null
  chooseOut?: (opts: { mode: HybridExportMode; root: string; defaultName: string; targetSize: Size }) => Promise<string | null>
  setBackgroundThrottling?: (throttling: boolean) => void
  isOtherExporting?: () => boolean
  spawn?: typeof nodeSpawn
  killTimeoutMs?: number
}

export type HybridExporter = {
  exporting(): boolean
  begin(req: unknown): Promise<HybridExportBeginResult | null>
  writeFrame(chunk: unknown): Promise<void>
  finish(clientStats?: unknown): Promise<HybridExportFinishResult>
  abort(): Promise<void>
}

export type HybridExportRegister = <A extends unknown[]>(
  channel: string,
  fn: (e: unknown, ...args: A) => unknown,
) => void

const MAX_STDERR_BYTES = 32 * 1024
const DEFAULT_KILL_TIMEOUT_MS = 2000

type HybridJob = {
  mode: HybridExportMode
  root: string
  target: string
  scratch: string
  scratchOut: string
  width: number
  height: number
  fps: 30 | 60
  pixFmt: HybridPixFmt
  frameBytes: number
  child: ChildProcess
  stdin: Writable
  stderrChunks: string[]
  exited: boolean
  exitCode: number | null
  exitSignal: NodeJS.Signals | null
  processError: Error | null
  stdinError: Error | null
  closePromise: Promise<void>
  abortWaiters: Set<() => void>
  aborted: boolean
  finishing: boolean
  throttlingDisabled: boolean
  frames: number
  bytes: number
  beginAtMs: number
  ffmpegSpawnAtMs: number
  ffmpegClosedAtMs: number | null
  pipeWriteMs: number
  scratchCleanup?: Promise<void>
}

const round2 = (n: number): number => Math.round(n * 100) / 100

function parseClientStats(clientStats: unknown): number {
  if (clientStats === undefined) return 0
  if (typeof clientStats !== 'object' || clientStats === null || Array.isArray(clientStats)) {
    throw new Error('Invalid hybrid export finish stats: expected an object')
  }
  const captureMs = (clientStats as Record<string, unknown>).captureMs
  if (captureMs === undefined) return 0
  if (typeof captureMs !== 'number' || !Number.isFinite(captureMs) || captureMs < 0) {
    throw new Error(`Invalid hybrid export captureMs ${JSON.stringify(captureMs)}: expected a finite number >= 0`)
  }
  return captureMs
}

const isPositiveEvenInt = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n > 0 && n % 2 === 0

function assertPlainObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid hybrid export request')
  }
  return value as Record<string, unknown>
}

async function readParsedProject(root: string): Promise<Project> {
  let raw: string
  try {
    raw = await readFile(join(root, 'project.json'), 'utf8')
  } catch (e) {
    throw new Error(`Cannot export: missing or unreadable project.json — ${(e as Error).message}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`project.json: invalid JSON — ${(e as Error).message}`)
  }
  return parseProject(parsed)
}

async function resolveProjectFootage(root: string, footage: unknown): Promise<string> {
  if (
    typeof footage !== 'string' ||
    !footage ||
    footage.startsWith('/') ||
    footage.includes('\\') ||
    footage.includes('\0')
  ) {
    throw new Error(`Footage file ${JSON.stringify(footage)} must be a relative path inside the Project folder`)
  }
  const encoded = '/' + footage.split('/').map(encodeURIComponent).join('/')
  const resolved = fileUnder(root, encoded)
  if (!resolved) {
    throw new Error(`Footage file ${footage} must be inside the Project folder`)
  }
  const found = await stat(resolved).catch(() => null)
  if (!found?.isFile()) {
    throw new Error(`Footage file ${footage} is missing from the Project`)
  }
  return resolved
}

async function assertContainedUnderCache(root: string, target: string): Promise<void> {
  const resolvedRoot = resolve(root)
  const realRoot = await realpath(resolvedRoot)
  const cacheDir = join(resolvedRoot, '.dome-cache')
  const hybridDir = join(cacheDir, 'hybrid')
  const hybridPrefix = hybridDir.endsWith(sep) ? hybridDir : hybridDir + sep
  const resolvedTarget = resolve(target)
  if (!pathCompareKey(resolvedTarget).startsWith(pathCompareKey(hybridPrefix))) {
    throw new Error(`Proxy output path must stay under ${hybridDir}`)
  }
  const realRootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep
  for (const candidate of [cacheDir, hybridDir, resolvedTarget]) {
    const st = await lstat(candidate).catch(() => null)
    if (!st) continue
    let realCandidate: string
    try {
      realCandidate = await realpath(candidate)
    } catch {
      throw new Error(`Proxy output path escapes Project root: ${candidate}`)
    }
    if (!pathCompareKey(realCandidate).startsWith(pathCompareKey(realRootPrefix)) || !staysUnder(resolvedRoot, candidate)) {
      throw new Error(`Proxy output path escapes Project root: ${candidate}`)
    }
  }
  if (!staysUnder(resolvedRoot, resolvedTarget)) {
    throw new Error(`Proxy output path escapes Project root: ${resolvedTarget}`)
  }
}

function buildProxyTarget(
  root: string,
  parts: { footage: string; targetSize: Size; fps: number; pixFmt: HybridPixFmt; crf: number; transitions?: Transition[] },
): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        parts.footage,
        parts.targetSize.w,
        parts.targetSize.h,
        parts.fps,
        parts.pixFmt,
        parts.crf,
        ...(parts.transitions?.length ? [parts.transitions] : []),
      ]),
    )
    .digest('hex')
  return join(root, '.dome-cache', 'hybrid', `${hash}.mp4`)
}

function safeDefaultExportName(defaultName: unknown, projectName: string | undefined): string {
  if (defaultName !== undefined && typeof defaultName !== 'string') {
    throw new Error('Invalid defaultName: expected string')
  }
  const raw = (defaultName?.trim() || projectName?.trim() || 'export').replace(/[\\/:*?"<>|]/g, '-')
  const base = basename(raw) || 'export'
  return base.toLowerCase().endsWith('.mp4') ? base : `${base}.mp4`
}

function buildFailureError(job: HybridJob, explicitError?: Error, codeOverride?: number | null, signalOverride?: NodeJS.Signals | null): Error {
  const stderr = job.stderrChunks.join('').trim().slice(-500)
  const suffix = stderr ? `: ${stderr}` : ''
  const err = explicitError ?? job.processError ?? job.stdinError
  if (err) {
    return new Error(`ffmpeg failed: ${err.message}${suffix}`)
  }
  const code = codeOverride !== undefined ? codeOverride : job.exitCode
  const signal = signalOverride !== undefined ? signalOverride : job.exitSignal
  if (code !== null) {
    return new Error(`ffmpeg exited with code ${code}${suffix}`)
  }
  if (signal !== null) {
    return new Error(`ffmpeg exited with signal ${signal}${suffix}`)
  }
  return new Error(`ffmpeg closed unexpectedly${suffix}`)
}

async function waitForSpawn(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const cleanup = () => {
      child.off('spawn', onSpawn)
      child.off('error', onError)
    }
    const onSpawn = () => {
      cleanup()
      resolvePromise()
    }
    const onError = (err: Error) => {
      cleanup()
      rejectPromise(new Error(`Could not run ffmpeg: ${err.message}`))
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

function awaitDrain(job: HybridJob): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false
    const cleanup = () => {
      job.stdin.off('drain', onDrain)
      job.stdin.off('error', onStdinError)
      job.stdin.off('close', onStdinClose)
      job.child.off('error', onChildError)
      job.child.off('close', onChildClose)
      job.abortWaiters.delete(onAbort)
    }
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(err)
    }
    const succeed = () => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise()
    }
    const onDrain = () => {
      if (job.aborted) return fail(new Error('Hybrid Export aborted'))
      if (job.processError || job.stdinError || job.exited) {
        return fail(buildFailureError(job))
      }
      succeed()
    }
    const onChildError = (err: Error) => fail(buildFailureError(job, err))
    const onChildClose = (code: number | null, signal: NodeJS.Signals | null) =>
      fail(buildFailureError(job, undefined, code, signal))
    const onStdinError = (err: Error) => fail(buildFailureError(job, err))
    const onStdinClose = () =>
      fail(job.aborted ? new Error('Hybrid Export aborted') : buildFailureError(job))
    const onAbort = () => fail(new Error('Hybrid Export aborted'))

    job.stdin.on('drain', onDrain)
    job.stdin.on('error', onStdinError)
    job.stdin.on('close', onStdinClose)
    job.child.on('error', onChildError)
    job.child.on('close', onChildClose)
    job.abortWaiters.add(onAbort)

    if (job.aborted) return onAbort()
    if (job.processError || job.stdinError || job.exited) {
      return fail(buildFailureError(job))
    }
  })
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await rename(src, dest)
    } catch (e) {
      if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) {
        throw e
      }
      await sleep(25)
    }
  }
}

async function waitWithTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((res) => {
        timer = setTimeout(() => res(false), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function cleanupScratchOnce(job: HybridJob): Promise<void> {
  if (!job.scratchCleanup) {
    job.scratchCleanup = rm(job.scratch, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
  return job.scratchCleanup
}

/**
 * Pure Node controller for the main-process hybrid raw-overlay FFmpeg exporter (ADR 0009).
 * Enforces Project preflight, path containment, bounded backpressure, and atomic output landing.
 */
export function createHybridExporter(deps: HybridExporterDeps): HybridExporter {
  const spawnFn = deps.spawn ?? nodeSpawn
  const killTimeoutMs = deps.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS

  let job: HybridJob | null = null
  let starting = false
  let generation = 0
  let discarding: Promise<void> = Promise.resolve()

  const restoreThrottling = (state: { throttlingDisabled: boolean }) => {
    if (!state.throttlingDisabled) return
    state.throttlingDisabled = false
    deps.setBackgroundThrottling?.(true)
  }

  async function discardJob(targetJob: HybridJob): Promise<void> {
    targetJob.aborted = true
    for (const notify of targetJob.abortWaiters) notify()
    targetJob.abortWaiters.clear()

    try {
      targetJob.stdin.destroy()
    } catch {}

    if (!targetJob.exited) {
      try {
        targetJob.child.kill('SIGTERM')
      } catch {}
      const exitedGracefully = await waitWithTimeout(targetJob.closePromise, killTimeoutMs)
      if (!exitedGracefully && !targetJob.exited) {
        try {
          targetJob.child.kill('SIGKILL')
        } catch {}
        await waitWithTimeout(targetJob.closePromise, Math.min(killTimeoutMs, 1000))
      }
    }

    await cleanupScratchOnce(targetJob)
    restoreThrottling(targetJob)
  }

  async function abort(): Promise<void> {
    generation++
    if (!job) return discarding
    const current = job
    job = null
    discarding = discardJob(current)
    return discarding
  }

  async function begin(rawReq: unknown): Promise<HybridExportBeginResult | null> {
    const beginAtMs = performance.now()
    if (starting || job !== null) {
      throw new Error('A hybrid Export is already in progress')
    }
    if (deps.isOtherExporting?.()) {
      throw new Error('Another Export is already in progress')
    }
    const rawDir = deps.projectDir()
    if (!rawDir) {
      throw new Error('No Project open')
    }
    const root = resolve(rawDir)

    starting = true
    const mine = ++generation
    const throttleState = { throttlingDisabled: false }
    let scratch: string | null = null
    let spawnedChild: ChildProcess | null = null

    const stillActive = () => {
      if (generation !== mine || deps.projectDir() !== rawDir) {
        throw new Error('Hybrid Export aborted')
      }
      if (deps.isOtherExporting?.()) {
        throw new Error('Another Export is already in progress')
      }
    }

    try {
      await discarding
      stillActive()

      const req = assertPlainObject(rawReq)
      const mode = req.mode
      if (mode !== 'export' && mode !== 'proxy') {
        throw new Error(`Invalid hybrid export mode ${JSON.stringify(mode)}: expected 'export' or 'proxy'`)
      }

      const project = await readParsedProject(root)
      stillActive()

      const targetSize = mode === 'proxy' ? proxyResolution(project.size) : project.size
      const pixFmt = mapPixelFormat(req.pixFmt as string | null | undefined)

      if (!isPositiveEvenInt(req.width) || !isPositiveEvenInt(req.height)) {
        throw new Error(
          `Invalid overlay dimensions ${String(req.width)}x${String(req.height)}: expected positive even integers matching ${targetSize.w}x${targetSize.h}`,
        )
      }
      if (req.width !== targetSize.w || req.height !== targetSize.h) {
        throw new Error(
          `Overlay dimensions ${req.width}x${req.height} do not match target size ${targetSize.w}x${targetSize.h}`,
        )
      }
      if (req.fps !== 30 && req.fps !== 60) {
        throw new Error(`Invalid overlay fps ${JSON.stringify(req.fps)}: expected 30 or 60`)
      }
      const fps: 30 | 60 = req.fps

      const crf = req.crf === undefined ? (mode === 'proxy' ? 28 : 20) : req.crf
      if (typeof crf !== 'number' || !Number.isFinite(crf) || crf < 0 || crf > 51) {
        throw new Error(`Invalid crf ${JSON.stringify(crf)}: expected a finite number in [0, 51]`)
      }

      const defaultName = safeDefaultExportName(req.defaultName, project.name)

      const proxyTarget =
        mode === 'proxy'
          ? buildProxyTarget(root, {
              footage: typeof req.footage === 'string' ? req.footage : '',
              targetSize,
              fps,
              pixFmt,
              crf,
              transitions: project.transitions,
            })
          : null

      if (proxyTarget) {
        await assertContainedUnderCache(root, proxyTarget)
      }

      await validateProjectExport(root, undefined, { target: targetSize, allowProxy: mode === 'proxy' })
      stillActive()

      const footagePath = await resolveProjectFootage(root, req.footage)
      const audio = await audioInputs(root, req.audio ?? project.audio)
      stillActive()

      let target: string
      if (mode === 'export') {
        if (!deps.chooseOut) {
          throw new Error('No output chooser configured for hybrid export')
        }
        const picked = await deps.chooseOut({ mode: 'export', root, defaultName, targetSize })
        stillActive()
        if (!picked) return null
        target = resolve(picked)
      } else {
        target = proxyTarget!
        await assertContainedUnderCache(root, target)
        await mkdir(dirname(target), { recursive: true })
        if (!staysUnder(root, dirname(target)) || !staysUnder(root, target)) {
          throw new Error(`Proxy output path escapes Project root: ${target}`)
        }
      }
      stillActive()

      scratch = await mkdtemp(join(dirname(target), '.dome-hybrid-'))
      const scratchOut = join(scratch, 'out.mp4')
      const args = buildHybridArgs({
        footage: footagePath,
        overlay: { width: req.width, height: req.height, fps, pixFmt },
        targetSize,
        crf,
        audio,
        out: scratchOut,
      })

      deps.setBackgroundThrottling?.(false)
      throttleState.throttlingDisabled = true

      const ffmpegSpawnAtMs = performance.now()
      const child = spawnFn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true })
      spawnedChild = child
      if (!child.stdin) {
        throw new Error('Could not run ffmpeg: stdin pipe unavailable')
      }

      const stderrChunks: string[] = []
      let stderrBytes = 0
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        stderrChunks.push(chunk)
        stderrBytes += chunk.length
        while (stderrBytes > MAX_STDERR_BYTES && stderrChunks.length > 1) {
          stderrBytes -= stderrChunks.shift()!.length
        }
      })

      let resolveClose!: () => void
      const closePromise = new Promise<void>((res) => {
        resolveClose = res
      })

      const nextJob: HybridJob = {
        mode,
        root,
        target,
        scratch,
        scratchOut,
        width: req.width,
        height: req.height,
        fps,
        pixFmt,
        frameBytes: req.width * req.height * 4,
        child,
        stdin: child.stdin,
        stderrChunks,
        exited: false,
        exitCode: null,
        exitSignal: null,
        processError: null,
        stdinError: null,
        closePromise,
        abortWaiters: new Set(),
        aborted: false,
        finishing: false,
        throttlingDisabled: true,
        frames: 0,
        bytes: 0,
        beginAtMs,
        ffmpegSpawnAtMs,
        ffmpegClosedAtMs: null,
        pipeWriteMs: 0,
      }

      // Attach persistent stdin/child lifecycle listeners before awaiting spawn so no close/error window exists.
      child.stdin.on('error', (err: Error) => {
        nextJob.stdinError ??= err
      })
      child.on('error', (err: Error) => {
        nextJob.ffmpegClosedAtMs ??= performance.now()
        nextJob.processError ??= err
        resolveClose()
      })
      child.on('close', (code, signal) => {
        nextJob.ffmpegClosedAtMs ??= performance.now()
        nextJob.exited = true
        nextJob.exitCode = code
        nextJob.exitSignal = signal
        resolveClose()
      })

      await waitForSpawn(child)
      stillActive()

      job = nextJob
      scratch = null
      spawnedChild = null
      return { target, targetSize, pixFmt, fps }
    } catch (err) {
      if (spawnedChild) {
        try {
          spawnedChild.stdin?.destroy()
        } catch {}
        try {
          spawnedChild.kill('SIGKILL')
        } catch {}
      }
      if (scratch) {
        await rm(scratch, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
      restoreThrottling(throttleState)
      throw err
    } finally {
      starting = false
    }
  }

  async function writeFrame(chunk: unknown): Promise<void> {
    if (!job || job.aborted) {
      throw new Error('No hybrid Export in progress')
    }
    const current = job
    if (current.finishing) {
      throw new Error('Hybrid Export is already finishing')
    }
    if (!(chunk instanceof Uint8Array)) {
      throw new Error('Overlay frame chunk must be a Uint8Array')
    }
    if (chunk.byteLength !== current.frameBytes) {
      throw new Error(
        `Invalid overlay frame size: expected ${current.frameBytes} bytes (${current.width}x${current.height}x4), got ${chunk.byteLength}`,
      )
    }
    if (current.aborted) {
      throw new Error('Hybrid Export aborted')
    }
    if (current.processError || current.stdinError || current.exited) {
      throw buildFailureError(current)
    }
    if (current.stdin.destroyed || !current.stdin.writable) {
      throw buildFailureError(current)
    }

    const pipeWriteStartMs = performance.now()
    const ok = current.stdin.write(chunk)
    if (current.aborted) {
      throw new Error('Hybrid Export aborted')
    }
    if (current.processError || current.stdinError || current.exited) {
      throw buildFailureError(current)
    }
    if (!ok) {
      await awaitDrain(current)
    }
    current.pipeWriteMs += performance.now() - pipeWriteStartMs
    current.frames += 1
    current.bytes += chunk.byteLength
  }

  async function finish(clientStats?: unknown): Promise<HybridExportFinishResult> {
    if (!job) {
      throw new Error('No hybrid Export in progress')
    }
    const current = job
    if (current.finishing) {
      throw new Error('Hybrid Export is already finishing')
    }
    if (current.aborted) {
      throw new Error('Hybrid Export aborted')
    }
    const rawCaptureMs = parseClientStats(clientStats)
    current.finishing = true

    try {
      if (current.frames === 0) {
        throw new Error('Hybrid Export received zero overlay frames')
      }
      if (current.processError || current.stdinError) {
        throw buildFailureError(current)
      }
      const finalizeStartMs = performance.now()
      if (!current.stdin.destroyed && !current.stdin.writableEnded) {
        current.stdin.end()
      }

      await current.closePromise

      if (job !== current || current.aborted) {
        throw new Error('Hybrid Export aborted')
      }
      if (current.processError || current.stdinError || current.exitCode !== 0) {
        throw buildFailureError(current)
      }

      const outStat = await stat(current.scratchOut).catch(() => null)
      if (!outStat?.isFile() || outStat.size <= 0) {
        throw new Error('ffmpeg finished without producing an output file')
      }

      job = null // Past point of no return: late abort must not touch the landed file
      // watchProject skips .dome-cache via isDomeCachePath, so only export runs enter owned-writes landed set.
      if (current.mode === 'export') markLanded(current.target)
      await renameWithRetry(current.scratchOut, current.target).catch((err) => {
        if (current.mode === 'export') ownLanded(current.target)
        return Promise.reject(err)
      })
      const landedAtMs = performance.now()

      const finalizeMs = round2(landedAtMs - finalizeStartMs)
      const encodeMs = round2(current.pipeWriteMs + finalizeMs)
      const ffmpegWallMs = round2(Math.max(0, (current.ffmpegClosedAtMs ?? landedAtMs) - current.ffmpegSpawnAtMs))
      const totalMs = round2(landedAtMs - current.beginAtMs)
      const durationSec = current.frames / current.fps
      const extrapolated60sMs = Math.round((totalMs / durationSec) * 60)
      const timings: HybridExportTimings = {
        mode: current.mode,
        width: current.width,
        height: current.height,
        fps: current.fps,
        frames: current.frames,
        durationSec,
        pixFmt: current.pixFmt,
        captureMs: round2(rawCaptureMs),
        encodeMs,
        finalizeMs,
        ffmpegWallMs,
        totalMs,
        extrapolated60sMs,
      }

      const timingsPath = join(current.root, '.dome-cache', 'hybrid', 'last-timings.json')
      await assertContainedUnderCache(current.root, timingsPath)
      await mkdir(dirname(timingsPath), { recursive: true })
      await assertContainedUnderCache(current.root, timingsPath)
      await writeOwned(timingsPath, JSON.stringify(timings, null, 2) + '\n')
      console.info('[dome:hybrid-timing]', JSON.stringify(timings))

      return { target: current.target, frames: current.frames, bytes: current.bytes, timings }
    } catch (err) {
      if (job === current) {
        job = null
        await (discarding = discardJob(current))
      }
      throw err
    } finally {
      await cleanupScratchOnce(current)
      restoreThrottling(current)
    }
  }

  return {
    exporting: () => starting || job !== null,
    begin,
    writeFrame,
    finish,
    abort,
  }
}

/**
 * Registers the four `hybrid-export:*` IPC channels using the caller-provided `fromApp`-guarded
 * registration function. Pure Node so main wiring and unit tests share one entry point.
 */
export function handleHybridExport(
  register: HybridExportRegister,
  depsOrExporter: HybridExporterDeps | HybridExporter,
): HybridExporter {
  const exporter = 'begin' in depsOrExporter ? depsOrExporter : createHybridExporter(depsOrExporter)
  register('hybrid-export:begin', (_e, req: unknown) => exporter.begin(req))
  register('hybrid-export:write', (_e, chunk: unknown) => exporter.writeFrame(chunk))
  register('hybrid-export:finish', (_e, clientStats?: unknown) => exporter.finish(clientStats))
  register('hybrid-export:abort', () => exporter.abort())
  return exporter
}

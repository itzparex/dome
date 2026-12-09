import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { access, mkdtemp, open, rename, rm, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { audioInputs, remuxArgs, type AudioInput } from '../main/mix'
import { validateProjectExport } from '../main/orchestration/export-preflight'
import { markLanded, ownLanded } from '../main/owned-writes'
import type { Size } from '../renderer/viewer/project'
import { pickSaveFileDialog, type PickFolderResult } from './os-bridge'

type Job = { target: string; scratch: string; file: FileHandle; dir: string; audio: AudioInput[]; ffmpeg?: ChildProcess }

const canMix = () =>
  new Promise<boolean>((done) =>
    execFile('ffmpeg', ['-hide_banner', '-h', 'filter=amix'], { windowsHide: true, timeout: 5000 }, (err, out) => done(!err && /\bnormalize\b/.test(out))),
  )

async function uniqueExportPath(dir: string, defaultName: string): Promise<string> {
  const safe = basename(defaultName) || 'video.mp4'
  const ext = extname(safe) || '.mp4'
  const stem = ext ? safe.slice(0, -ext.length) : safe
  for (let i = 1; i < 1000; i++) {
    const candidate = join(dir, i === 1 ? `${stem}${ext}` : `${stem}-${i}${ext}`)
    const exists = await access(candidate).then(() => true, () => false)
    if (!exists) return candidate
  }
  return join(dir, `${stem}-${Date.now()}${ext}`)
}

export type WebExportController = {
  exporting(): boolean
  check(audio: unknown, target?: unknown): Promise<void>
  begin(defaultName: string, audio: unknown): Promise<string | null>
  write(data: Uint8Array, position: number): Promise<void>
  finish(): Promise<void>
  abort(): Promise<void>
  setRunning(on: boolean): void
}

/** Pure-Node MP4 export manager mirroring src/main/export.ts for localhost mode. */
export function createWebExport(
  projectDir: () => string | null,
  pickSave: (defaultName: string, defaultDir?: string) => Promise<PickFolderResult> = pickSaveFileDialog,
): WebExportController {
  let job: Job | null = null
  let running = false
  let run = 0
  let discarding: Promise<void> = Promise.resolve()

  const part = (j: Job) => join(j.scratch, 'encoded.mp4')
  const remuxed = (j: Job) => join(j.scratch, 'remuxed.mp4')

  function discard(): Promise<void> {
    if (!job) return discarding
    const { scratch, file, ffmpeg } = job
    job = null
    ffmpeg?.kill()
    return (discarding = (async () => {
      await file.close().catch(() => {})
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
    })())
  }

  async function checkAudio(audio: unknown) {
    const dir = projectDir()
    if (!dir) throw new Error('No Project open')
    const inputs = await audioInputs(dir, audio)
    if (inputs.length && !(await canMix())) throw new Error('This ffmpeg is too old to mix Audio files. Install ffmpeg 4.4 or newer')
    return { dir, inputs }
  }

  async function remux(current: Job) {
    const audio = await audioInputs(current.dir, current.audio)
    if (job !== current) throw new Error('Export cancelled')
    const ffmpeg = (current.ffmpeg = spawn('ffmpeg', remuxArgs(part(current), audio, remuxed(current)), { windowsHide: true }))
    let err = ''
    ffmpeg.stderr.on('data', (d) => (err += d))
    return new Promise<void>((done, fail) => {
      ffmpeg.on('error', (e) => fail(new Error(`Could not run ffmpeg: ${e.message}`)))
      ffmpeg.on('close', (code) => {
        if (code === 0) return done()
        const bad = [...audio].sort((a, b) => b.path.length - a.path.length).find((a) => err.includes(a.path))
        fail(new Error(`${bad ? `Audio file ${bad.file} could not be read. ` : ''}ffmpeg failed (${code}): ${err.trim().slice(-300)}`))
      })
    })
  }

  return {
    exporting: () => job !== null,
    check: async (audio, target) => {
      const { dir } = await checkAudio(audio)
      await validateProjectExport(dir, undefined, target !== undefined ? { target: target as Size } : undefined)
    },
    setRunning: (on) => {
      running = on
      run++
    },
    abort: () => discard(),
    begin: async (defaultName, audio) => {
      const mine = run
      const stillRunning = () => {
        if (run !== mine || !running) throw new Error('Export stopped: the browser page reloaded or cancelled')
      }
      await discard()
      const { dir, inputs } = await checkAudio(audio)
      stillRunning()
      const pick = await pickSave(basename(defaultName), dir)
      let target: string | null = pick.path
      if (!pick.supported) target = await uniqueExportPath(dir, defaultName)
      if (!target) return null
      stillRunning()
      const scratch = await mkdtemp(join(dirname(target), '.dome-export-'))
      try {
        const file = await open(join(scratch, 'encoded.mp4'), 'w')
        try {
          stillRunning()
        } catch (err) {
          await file.close().catch(() => {})
          throw err
        }
        job = { target, scratch, file, dir, audio: inputs }
      } catch (err) {
        await rm(scratch, { recursive: true, force: true })
        throw err
      }
      return target
    },
    write: async (data, position) => {
      if (!job) throw new Error('No Export in progress')
      await job.file.write(data, 0, data.byteLength, position)
    },
    finish: async () => {
      if (!job) throw new Error('No Export in progress')
      const current = job
      try {
        await current.file.close()
        await remux(current)
        if (job !== current) throw new Error('Export cancelled')
        job = null
      } catch (err) {
        if (job === current) await discard()
        throw err
      }
      try {
        markLanded(current.target)
        await rename(remuxed(current), current.target).catch((err) => (ownLanded(current.target), Promise.reject(err)))
      } finally {
        await rm(current.scratch, { recursive: true, force: true })
      }
    },
  }
}

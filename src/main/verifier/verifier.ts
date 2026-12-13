import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { validateScene, type Scene } from '../../renderer/scene-schema/scene-schema'
import { parseProject, type Project } from '../../renderer/viewer/project'
import { frameCount } from '../../renderer/viewer/project-time'
import { verifyPinnedProjectPlan } from '../adaptive/adaptive-plan'
import { inspectProject, type AssetsManifest } from '../doctor/doctor'
import { staysUnder } from '../file-under'
import { findTier2LimitViolation } from '../scene-sandbox'
import { readTier2Sources, validateStyleSources } from '../styles/style-gates'

export type VerificationCode =
  | 'multi_resolution_plan'
  | 'plan_invalid'
  | 'playbook_pin_mismatch'
  | 'project_invalid'
  | 'tier2_limit_exceeded'
  | 'style_source_gate'
  | 'manifest_error'
  | 'missing_asset'
  | 'unwired_voiceover'
  | 'silent_audio'
  | 'tier1_invalid_json'
  | 'tier1_schema'
  | 'mixed_caption_presets'
  | 'scene_length'
  | 'solo_scene_length'
  | 'blank_frame'
  | 'scene_check_failed'
  | 'checker_unavailable'

export type VerificationIssue = {
  code: VerificationCode
  target: string
  message: string
  path?: string
}

export type VerificationReport = {
  ok: boolean
  manifest: AssetsManifest | null
  issues: VerificationIssue[]
}

export type VerifyProjectOptions = {
  produceManifest?: (project: Project, dir: string) => Promise<AssetsManifest | null>
  checkerPath?: string
  domeHome?: string
}

type SceneFramesRule = {
  sceneLength: (total: number, fps: number) => { frames: number; min: number; max: number; ok: boolean }
  soloSceneLength: (
    total: number,
    overlapIn: number | undefined,
    overlapOut: number | undefined,
    fps: number,
  ) => { frames: number; solo: number; soloFrames: number; min: number; max: number; ok: boolean }
}

const MULTI_RESOLUTION_KEYS = ['resolutions', 'outputs', 'targets', 'outputSize'] as const
const SILENT_DB_THRESHOLD = -60
const BLANK_RGB_THRESHOLD = 2
const SUBPROCESS_TIMEOUT_MS = 120_000
const FFMPEG_TIMEOUT_MS = 30_000

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Walks upward from this module and cwd so skill assets resolve from both src/ and bundled out/main/. */
function resolveSkillFile(fileName: string): string | null {
  const startDirs = [dirname(fileURLToPath(import.meta.url)), process.cwd()]
  for (const start of startDirs) {
    let dir = resolve(start)
    while (true) {
      const candidate = join(dir, 'skills', 'dome', fileName)
      if (existsSync(candidate)) return candidate
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

async function loadSceneFramesRule(): Promise<SceneFramesRule | null> {
  const path = resolveSkillFile('scene-frames.mjs')
  if (!path) return null
  return (await import(/* @vite-ignore */ pathToFileURL(path).href)) as SceneFramesRule
}

function execFileBuffer(cmd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      cmd,
      args,
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: FFMPEG_TIMEOUT_MS, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8').trim() : ''
          return rejectPromise(new Error(stderrText || err.message))
        }
        resolvePromise(stdout)
      },
    )
  })
}

function execFileText(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      cmd,
      args,
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: FFMPEG_TIMEOUT_MS, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) return rejectPromise(Object.assign(err, { stdout, stderr }))
        resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )
  })
}

async function checkVolumedetectSilence(filePath: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileText('ffmpeg', [
      '-hide_banner',
      '-i',
      filePath,
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ])
    const output = `${stderr}\n${stdout}`
    const match = /max_volume:\s*([-\d.]+|-inf)\s*dB/i.exec(output)
    if (!match) return 'volumedetect produced no max_volume reading'
    const raw = match[1].toLowerCase()
    const peakDb = raw === '-inf' ? Number.NEGATIVE_INFINITY : Number(raw)
    if (!Number.isFinite(peakDb) || peakDb <= SILENT_DB_THRESHOLD) {
      return `max_volume ${match[1]} dB <= ${SILENT_DB_THRESHOLD} dB`
    }
    return null
  } catch (err) {
    const e = err as { stderr?: string; message: string }
    return `volumedetect failed: ${(e.stderr?.trim() || e.message).trim()}`
  }
}

function parseColorChannel(token: string): number | null {
  const t = token.trim()
  if (t.endsWith('%')) {
    const pct = Number(t.slice(0, -1))
    return Number.isFinite(pct) ? pct : null
  }
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function parseColorAlpha(token: string): number | null {
  const t = token.trim()
  if (t.endsWith('%')) {
    const pct = Number(t.slice(0, -1))
    return Number.isFinite(pct) ? pct / 100 : null
  }
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function isInvisibleOrBlackColor(raw: string): boolean {
  const c = raw.trim().toLowerCase()
  if (!c || c === 'black' || c === 'transparent') return true

  const hex = /^#([0-9a-f]+)$/.exec(c)?.[1]
  if (hex) {
    if (hex.length === 3) return hex === '000'
    if (hex.length === 4) return hex[3] === '0' || hex.slice(0, 3) === '000'
    if (hex.length === 6) return hex === '000000'
    if (hex.length === 8) return hex.slice(6, 8) === '00' || hex.slice(0, 6) === '000000'
  }

  const rgb = /^rgba?\(([^)]+)\)$/.exec(c)?.[1]
  if (rgb) {
    const parts = rgb.replace(/\s*\/\s*/g, ' ').split(/[\s,]+/).filter(Boolean)
    if (parts.length >= 3) {
      if (parts.length >= 4) {
        const a = parseColorAlpha(parts[3])
        if (a !== null && a <= 0) return true
      }
      const r = parseColorChannel(parts[0])
      const g = parseColorChannel(parts[1])
      const b = parseColorChannel(parts[2])
      if (r !== null && g !== null && b !== null && r <= 0 && g <= 0 && b <= 0) return true
    }
  }

  const hsl = /^hsla?\(([^)]+)\)$/.exec(c)?.[1]
  if (hsl) {
    const parts = hsl.replace(/\s*\/\s*/g, ' ').split(/[\s,]+/).filter(Boolean)
    if (parts.length >= 3) {
      if (parts.length >= 4) {
        const a = parseColorAlpha(parts[3])
        if (a !== null && a <= 0) return true
      }
      const l = parseColorChannel(parts[2])
      if (l !== null && l <= 0) return true
    }
  }

  return false
}

function hasVisibleTier1PrimitiveAt(primitives: Scene['primitives'], t: number, inheritedActive = false): boolean {
  for (const p of primitives) {
    const active = inheritedActive || (typeof p.from === 'number' && typeof p.to === 'number' && p.from <= t && t < p.to)
    if (!active) continue
    if (p.kind === 'image') return true
    if (p.kind === 'text') {
      if (typeof p.props.color === 'string' && !isInvisibleOrBlackColor(p.props.color)) return true
    } else if (p.kind === 'rect') {
      if (typeof p.props.fill === 'string' && !isInvisibleOrBlackColor(p.props.fill)) return true
    } else if (p.kind === 'caption') {
      if (
        (typeof p.props.color === 'string' && !isInvisibleOrBlackColor(p.props.color)) ||
        (typeof p.props.accent === 'string' && !isInvisibleOrBlackColor(p.props.accent)) ||
        (typeof p.props.bg === 'string' && !isInvisibleOrBlackColor(p.props.bg))
      ) {
        return true
      }
    } else if (p.kind === 'callout') {
      if (
        (typeof p.props.color === 'string' && !isInvisibleOrBlackColor(p.props.color)) ||
        (typeof p.props.accent === 'string' && !isInvisibleOrBlackColor(p.props.accent)) ||
        (typeof p.props.bg === 'string' && !isInvisibleOrBlackColor(p.props.bg))
      ) {
        return true
      }
    } else if (p.kind === 'group') {
      const children = p.props.children
      if (Array.isArray(children) && hasVisibleTier1PrimitiveAt(children as Scene['primitives'], t, true)) return true
    }
  }
  return false
}

function collectCaptionPresets(
  primitives: readonly Scene['primitives'][number][],
  sceneFile: string,
  prefix = 'primitives',
  out: Array<{ sceneFile: string; path: string; preset: string }> = [],
): Array<{ sceneFile: string; path: string; preset: string }> {
  primitives.forEach((p, idx) => {
    const pPath = `${prefix}[${idx}]`
    if (p.kind === 'caption' && typeof p.props.preset === 'string') {
      out.push({ sceneFile, path: `${pPath}.props.preset`, preset: p.props.preset })
    } else if (p.kind === 'group' && Array.isArray(p.props.children)) {
      collectCaptionPresets(
        p.props.children as Scene['primitives'],
        sceneFile,
        `${pPath}.props.children`,
        out,
      )
    }
  })
  return out
}

type CheckerRunResult = {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  error?: Error
}

function runCheckerSubprocess(
  checkerPath: string,
  projectDir: string,
  stillsDir: string,
  domeHome?: string,
): Promise<CheckerRunResult> {
  return new Promise((resolvePromise) => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (domeHome !== undefined) {
      env.DOME_HOME = domeHome
    }
    // E2E ready-env sets HOME/USERPROFILE to a temp folder, which causes Chrome/Edge in check-scenes.mjs to fail on Windows.
    try {
      const realHome = userInfo().homedir
      if (realHome) {
        env.HOME = realHome
        if (process.platform === 'win32') {
          env.USERPROFILE = realHome
        }
      }
    } catch {}
    if (process.versions.electron) {
      env.ELECTRON_RUN_AS_NODE = '1'
    } else {
      delete env.ELECTRON_RUN_AS_NODE
    }

    const child = spawn(process.execPath, [checkerPath, projectDir, stillsDir], {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let settled = false
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, SUBPROCESS_TIMEOUT_MS)

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))

    const finish = (result: CheckerRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }

    child.on('error', (err) => {
      finish({
        exitCode: null,
        signal: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error: err,
      })
    })

    child.on('close', (code, signal) => {
      finish({
        exitCode: code,
        signal,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        ...(timedOut ? { error: new Error(`check-scenes.mjs timed out after ${SUBPROCESS_TIMEOUT_MS} ms`) } : {}),
      })
    })
  })
}

function parseCheckerFailures(output: string): Array<{ target: string; message: string }> {
  const failures: Array<{ target: string; message: string }> = []
  let current: { target: string; lines: string[] } | null = null

  const flush = () => {
    if (!current) return
    failures.push({
      target: current.target,
      message: current.lines.length ? current.lines.join('\n') : 'Scene check failed',
    })
    current = null
  }

  for (const line of output.split(/\r?\n/)) {
    const failHeader = /^FAIL (.+)$/.exec(line)
    if (failHeader) {
      flush()
      current = { target: failHeader[1].trim(), lines: [] }
      continue
    }
    if (current) {
      if (line.startsWith('  ')) {
        current.lines.push(line.slice(2))
        continue
      }
      flush()
    }
  }
  flush()
  return failures
}

async function inspectStillBlankness(pngPath: string): Promise<string | null> {
  try {
    const rgba = await execFileBuffer('ffmpeg', [
      '-v',
      'error',
      '-i',
      pngPath,
      '-vf',
      'scale=64:64',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-',
    ])
    if (rgba.length < 4) return 'still decoded to empty buffer'
    let maxAlpha = 0
    let maxRgb = 0
    for (let offset = 0; offset + 3 < rgba.length; offset += 4) {
      const a = rgba[offset + 3]
      if (a > maxAlpha) maxAlpha = a
      if (a > 0) {
        const rgb = Math.max(rgba[offset], rgba[offset + 1], rgba[offset + 2])
        if (rgb > maxRgb) maxRgb = rgb
      }
    }
    if (maxAlpha === 0) return 'empty transparent canvas (max alpha 0)'
    if (maxRgb <= BLANK_RGB_THRESHOLD) return `solid black frame (max RGB ${maxRgb})`
    return null
  } catch (err) {
    return `failed to inspect rendered still: ${(err as Error).message}`
  }
}

/**
 * Programmatically verifies a DOME Project across plan, manifest, audio wiring/silence, Tier 1 JSON
 * schemas/frames, and Tier 2 HTML browser/pixel checks. Never throws on broken user Projects.
 */
export async function verifyProject(dir: string, opts?: VerifyProjectOptions): Promise<VerificationReport> {
  const issues: VerificationIssue[] = []

  // 1. Plan & project.json layer
  let rawText: string
  try {
    rawText = await readFile(join(dir, 'project.json'), 'utf8')
  } catch (err) {
    issues.push({
      code: 'project_invalid',
      target: 'project.json',
      message: `Cannot read project.json: ${(err as Error).message}`,
    })
    return { ok: false, manifest: null, issues }
  }

  let rawJson: unknown
  try {
    rawJson = JSON.parse(rawText)
  } catch (err) {
    issues.push({
      code: 'project_invalid',
      target: 'project.json',
      message: `project.json is not valid JSON: ${(err as Error).message}`,
    })
    return { ok: false, manifest: null, issues }
  }

  if (isPlainObject(rawJson)) {
    for (const key of MULTI_RESOLUTION_KEYS) {
      if (key in rawJson) {
        issues.push({
          code: 'multi_resolution_plan',
          target: 'project.json',
          path: key,
          message: `plan: one output resolution per plan — forbidden multi-output key "${key}" in project.json`,
        })
      }
    }
  }

  let tier2Violation: ReturnType<typeof findTier2LimitViolation> = null
  let tier2Sources = new Map<string, string>()
  if (isPlainObject(rawJson) && Array.isArray(rawJson.scenes) && rawJson.scenes.every((s): s is string => typeof s === 'string' && s.length > 0)) {
    tier2Sources = await readTier2Sources(dir, rawJson.scenes)
    tier2Violation = findTier2LimitViolation(rawJson.scenes, tier2Sources)
    if (tier2Violation) {
      issues.push({
        code: 'tier2_limit_exceeded',
        target: 'project.json',
        path: 'scenes',
        message: tier2Violation.message,
      })
    }
  }

  let project: Project
  try {
    project = parseProject(rawJson)
  } catch (err) {
    const message = (err as Error).message
    if (!(tier2Violation && message === `project.json: ${tier2Violation.message}`)) {
      issues.push({
        code: 'project_invalid',
        target: 'project.json',
        message,
      })
    }
    return { ok: false, manifest: null, issues }
  }
  if (tier2Violation) {
    return { ok: false, manifest: null, issues }
  }

  const planCheck = await verifyPinnedProjectPlan(dir, { domeHome: opts?.domeHome })
  if (!planCheck.ok) {
    for (const iss of planCheck.issues) {
      issues.push({
        code: iss.code,
        target: '.dome/plan.json',
        ...(iss.path !== undefined ? { path: iss.path } : {}),
        message: iss.message,
      })
    }
  }

  // 2. Ingest / Doctor Manifest layer
  const produceManifest = opts?.produceManifest ?? inspectProject
  let manifest: AssetsManifest | null = null
  try {
    manifest = await produceManifest(project, dir)
  } catch (err) {
    issues.push({
      code: 'manifest_error',
      target: 'assets.json',
      message: (err as Error).message,
    })
    return { ok: false, manifest: null, issues }
  }
  if (!manifest) {
    issues.push({
      code: 'manifest_error',
      target: 'assets.json',
      message: 'Project manifest could not be produced (null)',
    })
    return { ok: false, manifest: null, issues }
  }

  for (const missing of manifest.missing) {
    issues.push({
      code: 'missing_asset',
      target: missing.file,
      message: `Missing asset "${missing.file}" referenced by ${missing.referencedBy.join(', ')}`,
    })
  }

  // 3. Audio Wiring & Non-Silence layer
  for (const entry of manifest.media) {
    if (entry.kind !== 'audio') continue
    if (entry.role === 'voiceover' && entry.referencedBy.length === 0) {
      issues.push({
        code: 'unwired_voiceover',
        target: entry.file,
        message: `Voiceover "${entry.file}" is present in the Project folder but not wired in project.json audio`,
      })
      continue
    }
    if (entry.referencedBy.length > 0) {
      if (entry.loudnessLufs !== null) {
        if (entry.loudnessLufs <= SILENT_DB_THRESHOLD) {
          issues.push({
            code: 'silent_audio',
            target: entry.file,
            message: `Wired audio "${entry.file}" is silent (${entry.loudnessLufs} LUFS <= ${SILENT_DB_THRESHOLD} LUFS)`,
          })
        }
      } else {
        const silentReason = await checkVolumedetectSilence(join(dir, entry.file))
        if (silentReason !== null) {
          issues.push({
            code: 'silent_audio',
            target: entry.file,
            message: `Wired audio "${entry.file}" is silent (${silentReason})`,
          })
        }
      }
    }
  }

  // 4. Tier 1 .json Scene layer
  const tier1Scenes = new Map<string, unknown>()
  const tier1ParseErrors = new Map<string, string>()
  for (const sceneFile of project.scenes) {
    if (!sceneFile.toLowerCase().endsWith('.json')) continue
    const scenePath = join(dir, sceneFile)
    if (!staysUnder(dir, scenePath)) continue
    try {
      tier1Scenes.set(sceneFile, JSON.parse(await readFile(scenePath, 'utf8')))
    } catch (err) {
      tier1ParseErrors.set(sceneFile, (err as Error).message)
    }
  }

  for (const iss of validateStyleSources({ project, manifest, tier1Scenes, tier2Sources })) {
    issues.push({
      code: 'style_source_gate',
      target: iss.target,
      message: iss.message,
    })
  }

  const hasJsonScenes = project.scenes.some((s) => s.toLowerCase().endsWith('.json'))
  if (hasJsonScenes) {
    const rules = await loadSceneFramesRule()
    if (!rules) {
      issues.push({
        code: 'checker_unavailable',
        target: 'scene-frames.mjs',
        message: 'Cannot locate skills/dome/scene-frames.mjs',
      })
    } else {
      const hasTransitions =
        Array.isArray(project.transitions) && project.transitions.length === project.scenes.length - 1
      for (const [i, sceneFile] of project.scenes.entries()) {
        if (!sceneFile.toLowerCase().endsWith('.json')) continue

        if (tier1ParseErrors.has(sceneFile)) {
          issues.push({
            code: 'tier1_invalid_json',
            target: sceneFile,
            message: `Scene "${sceneFile}" is not valid JSON: ${tier1ParseErrors.get(sceneFile)}`,
          })
          continue
        }
        const rawScene = tier1Scenes.get(sceneFile)

        const validated = validateScene(rawScene, { size: project.size, manifest })
        if (!validated.ok) {
          for (const err of validated.errors) {
            issues.push({
              code: 'tier1_schema',
              target: sceneFile,
              path: err.path,
              message: `[${err.code}] ${err.message}`,
            })
          }
        }

        const duration = validated.ok
          ? validated.value.duration
          : isPlainObject(rawScene) &&
              typeof rawScene.duration === 'number' &&
              Number.isFinite(rawScene.duration) &&
              rawScene.duration > 0
            ? rawScene.duration
            : null

        if (duration !== null) {
          const length = rules.sceneLength(duration, project.fps)
          if (!length.ok) {
            issues.push({
              code: 'scene_length',
              target: sceneFile,
              path: 'duration',
              message: `${duration} s is ${length.frames} Frames; Scenes run 2–6 s (${length.min}–${length.max} F)`,
            })
          } else if (hasTransitions && project.transitions) {
            const overlapIn = i > 0 ? project.transitions[i - 1].duration : 0
            const overlapOut = i < project.scenes.length - 1 ? project.transitions[i].duration : 0
            const solo = rules.soloSceneLength(duration, overlapIn, overlapOut, project.fps)
            if (!solo.ok) {
              issues.push({
                code: 'solo_scene_length',
                target: sceneFile,
                path: 'duration',
                message: `${duration} s leaves ${solo.solo} s (${solo.soloFrames} solo Frames) after transition overlaps (${overlapIn} s in, ${overlapOut} s out); solo time must be at least ${solo.min} F`,
              })
            }
          }
        }

        if (validated.ok) {
          const scene = validated.value
          const end = Math.max(0, (frameCount(scene.duration, project.fps) - 1) / project.fps)
          const samples: ReadonlyArray<[string, number]> = [
            ['start', 0],
            ['middle', scene.duration / 2],
            ['end', end],
          ]
          for (const [sampleName, t] of samples) {
            if (!hasVisibleTier1PrimitiveAt(scene.primitives, t)) {
              issues.push({
                code: 'blank_frame',
                target: sceneFile,
                path: sampleName,
                message: `Scene "${sceneFile}" has no visibly non-blank primitive at ${sampleName} (t=${t})`,
              })
            }
          }
        }
      }
    }

    const allCaptionPresets: Array<{ sceneFile: string; path: string; preset: string }> = []
    for (const sceneFile of project.scenes) {
      if (!sceneFile.toLowerCase().endsWith('.json')) continue
      const rawScene = tier1Scenes.get(sceneFile)
      if (isPlainObject(rawScene) && Array.isArray(rawScene.primitives)) {
        collectCaptionPresets(rawScene.primitives as Scene['primitives'], sceneFile, 'primitives', allCaptionPresets)
      }
    }
    if (allCaptionPresets.length > 1) {
      const firstPreset = allCaptionPresets[0].preset
      const seenConflicting = new Set<string>()
      for (const entry of allCaptionPresets) {
        if (entry.preset !== firstPreset) {
          const key = `${entry.sceneFile}:${entry.path}`
          if (seenConflicting.has(key)) continue
          seenConflicting.add(key)
          issues.push({
            code: 'mixed_caption_presets',
            target: entry.sceneFile,
            path: entry.path,
            message: `Project mixes Tier 1 caption presets ("${firstPreset}" in ${allCaptionPresets[0].sceneFile} vs "${entry.preset}" in ${entry.sceneFile}) — keep one caption preset across all Scenes`,
          })
        }
      }
    }
  }

  // 5. Tier 2 .html Subprocess & Blank-Frame Pixel layer
  const hasHtmlScenes = project.scenes.some((s) => !s.toLowerCase().endsWith('.json'))
  if (hasHtmlScenes) {
    const checkerPath = opts?.checkerPath ?? resolveSkillFile('check-scenes.mjs')
    if (!checkerPath || !existsSync(checkerPath)) {
      issues.push({
        code: 'checker_unavailable',
        target: 'check-scenes.mjs',
        message: 'Cannot locate skills/dome/check-scenes.mjs',
      })
    } else {
      const stillsDir = await mkdtemp(join(tmpdir(), 'dome-verify-stills-'))
      try {
        const result = await runCheckerSubprocess(checkerPath, dir, stillsDir, opts?.domeHome)
        const combined = `${result.stdout}\n${result.stderr}`
        if (result.error || result.signal || result.exitCode === 2) {
          issues.push({
            code: 'checker_unavailable',
            target: 'check-scenes.mjs',
            message:
              result.error?.message ??
              (combined.trim() || `check-scenes.mjs exited with ${result.signal ?? result.exitCode}`),
          })
        } else {
          const parsedFails = parseCheckerFailures(combined)
          for (const fail of parsedFails) {
            if (fail.target.toLowerCase().endsWith('.json')) continue
            if (fail.target === '.dome/plan.json') continue
            if (fail.target === 'project.json' && /\[style_source_gate\]/.test(fail.message)) continue
            if (fail.target.startsWith('audio ')) {
              const audioFile = fail.target.slice(6)
              if (issues.some((iss) => iss.code === 'missing_asset' && iss.target === audioFile)) continue
            }
            issues.push({
              code: 'scene_check_failed',
              target: fail.target,
              message: fail.message,
            })
          }
          if (result.exitCode !== 0 && parsedFails.length === 0) {
            issues.push({
              code: 'scene_check_failed',
              target: 'check-scenes.mjs',
              message: combined.trim() || `check-scenes.mjs exited with code ${result.exitCode}`,
            })
          }
        }

        for (const [i, sceneFile] of project.scenes.entries()) {
          if (sceneFile.toLowerCase().endsWith('.json')) continue
          for (const sampleName of ['start', 'middle', 'end'] as const) {
            const pngPath = join(stillsDir, `scene-${i + 1}-${sampleName}.png`)
            if (!existsSync(pngPath)) continue
            const blankReason = await inspectStillBlankness(pngPath)
            if (blankReason !== null) {
              issues.push({
                code: 'blank_frame',
                target: sceneFile,
                path: sampleName,
                message: `Scene "${sceneFile}" rendered a blank frame at ${sampleName}: ${blankReason}`,
              })
            }
          }
        }
      } finally {
        await rm(stillsDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  }

  return { ok: issues.length === 0, manifest, issues }
}

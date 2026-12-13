// A4 (Slice 3 live wiring): the export preflight — the call site that puts the Tier 1 Scene validator in front of
// every Export. Pure and Electron-free so the wired path is testable without mocking IPC. It owns the seam call:
// produce a fresh manifest, read only the Tier 1 .json Scenes, validate them, and fail closed. The manifest is
// never read a second time and a missing one is never replaced with a { media: [] } fallback.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyPinnedProjectPlan } from '../adaptive/adaptive-plan'
import { inspectProject, type AssetsManifest } from '../doctor/doctor'
import { staysUnder } from '../file-under'
import { ingestProject } from '../ingest'
import { findTier2LimitViolation } from '../scene-sandbox'
import { readTier2Sources, validateStyleSources } from '../styles/style-gates'
import { assertSinglePlanResolution } from '../../renderer/export/resolution'
import { validateScene } from '../../renderer/scene-schema/scene-schema'
import { parseProject, type Size } from '../../renderer/viewer/project'
import { validateProjectScenes, type ManifestSource } from './project-validation'

/**
 * Produces a fresh Project manifest on demand (writing `assets.json` via `writeOwned` inside `inspectProject`),
 * failing closed on missing or invalid `project.json` or media — never returns a `{ media: [] }` fallback.
 */
export async function ensureProjectManifest(dir: string): Promise<AssetsManifest> {
  let raw: string
  try {
    raw = await readFile(join(dir, 'project.json'), 'utf8')
  } catch (e) {
    throw new Error(`project.json could not be read: ${(e as Error).message}`)
  }
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (e) {
    throw new Error(`project.json is not valid JSON: ${(e as Error).message}`)
  }
  const project = parseProject(json)
  return inspectProject(project, dir)
}

const MULTI_RESOLUTION_KEYS = ['resolutions', 'outputs', 'targets', 'outputSize'] as const

async function readRawProjectObject(dir: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Reads the Project's Tier 1 .json Scenes for validation. project.json's scene list is partitioned by extension:
 * only .json entries are read and returned for the validator, and every other Scene (Tier 2 .html today) passes
 * through untouched and is never validated. A .json Scene that cannot be parsed fails closed with its own named
 * error — it is never silently skipped.
 */
async function readTier1Scenes(dir: string): Promise<readonly unknown[]> {
  const project = JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))
  const scenes = project?.scenes
  if (!Array.isArray(scenes)) return []
  const out: unknown[] = []
  for (const name of scenes) {
    if (typeof name !== 'string' || !name.endsWith('.json')) continue // Tier 2 .html and anything else — untouched
    let scene: unknown
    try {
      scene = JSON.parse(await readFile(join(dir, name), 'utf8'))
    } catch (e) {
      throw new Error(`Scene ${name}: invalid JSON — ${(e as Error).message}`)
    }
    out.push(scene)
  }
  return out
}

/**
 * The wired export path: validates every Tier 1 .json Scene of the Project at `dir` against a freshly produced
 * manifest, fail-closed. Resolves with the validated Scene count when the Project is exportable; throws when it
 * is not — Scene failures (exit 1) name every error, and a missing manifest (exit 2) is never worked around with
 * an empty one. The live producer is ingestProject (a fresh manifest, no stale assets.json trust); `produce` is
 * injectable so the exit-2 path is provable without a missing file on disk.
 */
export async function validateProjectExport(
  dir: string,
  produce: ManifestSource = ingestProject,
  opts?: { target?: Size; allowProxy?: boolean; domeHome?: string },
): Promise<{ validated: number }> {
  const planCheck = await verifyPinnedProjectPlan(dir, { domeHome: opts?.domeHome })
  if (!planCheck.ok) {
    throw new Error(
      `Cannot export: ${planCheck.issues.map((i) => `${i.target} [${i.code}]: ${i.message}`).join('; ')}`,
    )
  }

  const result = await validateProjectScenes({ dir, produceManifest: produce, readScenes: readTier1Scenes, validate: validateScene })
  if (!result.ok) {
    if (result.exitCode === 2) throw new Error('Cannot export: the Project manifest is missing. Reopen the Project or run Doctor, then try again.')
    const detail = result.failures.map((f) => `  ${f.scene} ${f.path} [${f.code}]: ${f.message}`).join('\n')
    throw new Error(`Cannot export: ${result.failures.length} Scene error${result.failures.length === 1 ? '' : 's'}.\n${detail}`)
  }

  const planSize = result.manifest.project.size
  const raw = await readRawProjectObject(dir)
  if (raw && MULTI_RESOLUTION_KEYS.some((k) => k in raw)) {
    throw new Error(
      `plan: one output resolution per plan — expected ${planSize.w}x${planSize.h}, got multiple/extra output resolutions in project.json`,
    )
  }
  const rawScenes = raw?.scenes
  if (Array.isArray(rawScenes) && rawScenes.every((s): s is string => typeof s === 'string')) {
    const tier2Sources = await readTier2Sources(dir, rawScenes)
    const tier2Violation = findTier2LimitViolation(rawScenes, tier2Sources)
    if (tier2Violation) {
      throw new Error(`project.json: ${tier2Violation.message}`)
    }
    const project = parseProject(raw)
    if (project.style !== undefined) {
      const tier1Scenes = new Map<string, unknown>()
      for (const scene of project.scenes) {
        if (!scene.toLowerCase().endsWith('.json')) continue
        const scenePath = join(dir, scene)
        if (!staysUnder(dir, scenePath)) continue
        try {
          tier1Scenes.set(scene, JSON.parse(await readFile(scenePath, 'utf8')))
        } catch {
          // Invalid/missing JSON scenes already fail closed in validateProjectScenes above
        }
      }
      const styleIssues = validateStyleSources({
        project,
        manifest: result.manifest,
        tier1Scenes,
        tier2Sources,
      })
      if (styleIssues.length > 0) {
        const detail = styleIssues.map((iss) => `  ${iss.target} [${iss.code}]: ${iss.message}`).join('\n')
        throw new Error(
          `Cannot export: ${styleIssues.length} style gate error${styleIssues.length === 1 ? '' : 's'}.\n${detail}`,
        )
      }
    }
  }
  if (opts?.target !== undefined) assertSinglePlanResolution(planSize, opts.target, { allowProxy: opts.allowProxy })
  return { validated: result.validated }
}
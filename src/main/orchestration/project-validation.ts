// Call-site orchestration seam for runtime enforcement (Slice 3).
//
// The producer owns assets.json; this module owns the call site that puts it in front of the Scenes.
// It never reads a second manifest: the one object returned by `produceManifest` is the only manifest
// in play, is passed to the Scene reader, and is the only source of the Project Design size handed to
// every validator. Missing or unreadable manifests are exit 2 and touch no Scene; a producer throw is
// the producer's own error and is never converted to exit 2.
import type { AssetsManifest } from '../doctor/doctor'
import type { SceneContext, ValidationResult } from '../../renderer/scene-schema/scene-schema'

export type ManifestSource = (dir: string) => Promise<AssetsManifest | null>

export type SceneSource = (dir: string, manifest: AssetsManifest) => Promise<readonly unknown[]>

export type SceneValidator = (scene: unknown, ctx: SceneContext) => ValidationResult

export type ValidationFailure = {
  scene: string
  path: string
  code: string
  message: string
}

export type ProjectValidation =
  | { ok: true; manifest: AssetsManifest; validated: number }
  | { ok: false; exitCode: 1; failures: ValidationFailure[] }
  | { ok: false; exitCode: 2; reason: 'manifest-missing' }

export type ValidateProjectScenesOptions = {
  dir: string
  produceManifest: ManifestSource
  readScenes: SceneSource
  validate: SceneValidator
}

const UNNAMED_SCENE = '<unnamed>'

function sceneLabel(scene: unknown): string {
  if (typeof scene === 'object' && scene !== null && !Array.isArray(scene)) {
    const id = (scene as { id?: unknown }).id
    if (typeof id === 'string' && id.trim()) return id
  }
  return UNNAMED_SCENE
}

/**
 * Runs every Scene in `dir` against the manifest produced for that Project.
 *
 * Exit 1 means at least one Scene failed; every error is collected, with the Scene id and the
 * schema's path/code/message, so a run never stops at the first failure. Exit 2 means the
 * manifest itself was absent or unreadable — the caller must not render or export without it.
 */
export async function validateProjectScenes(
  options: ValidateProjectScenesOptions,
): Promise<ProjectValidation> {
  const { dir, produceManifest, readScenes, validate } = options

  const manifest = await produceManifest(dir)
  if (manifest === null) return { ok: false, exitCode: 2, reason: 'manifest-missing' }

  const scenes = await readScenes(dir, manifest)
  const failures: ValidationFailure[] = []

  for (const value of scenes) {
    const result = validate(value, { size: manifest.project.size, manifest })
    if (result.ok) continue

    const label = sceneLabel(value)
    for (const error of result.errors) failures.push({ scene: label, ...error })
  }

  return failures.length > 0
    ? { ok: false, exitCode: 1, failures }
    : { ok: true, manifest, validated: scenes.length }
}
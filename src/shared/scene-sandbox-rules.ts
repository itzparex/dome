export const SCENE_SCHEME = 'dome-scene'
export const SCENE_HOST = 'scene'
export const SCENE_ORIGIN = `${SCENE_SCHEME}://${SCENE_HOST}`
export const MAX_TIER2_SCENES = 2

/** True when `file` is a Tier 1 declarative `.json` Scene. */
export const isTier1SceneFile = (file: string): boolean => file.toLowerCase().endsWith('.json')

/** True when `file` is a Tier 2 ES module (`.js` or `.mjs`) Scene. */
export const isTier2ModuleFile = (file: string): boolean => /\.(?:mjs|js)$/i.test(file)

/** True when an HTML Scene source defines the Tier 2 `renderFrame` shorthand. */
export const hasRenderFrameSource = (htmlSource: string): boolean =>
  /\b(?:window\.|self\.|globalThis\.)?renderFrame\s*=|\bfunction\s+renderFrame\b/.test(htmlSource)

const RESERVED_APP_JSON_FILES = new Set(['project.json', 'notes.json', 'assets.json'])

/**
 * Enforces the ADR/A5 ceiling of at most 2 Tier 2 escape-hatch Scenes per video.
 * Legacy v0.0 `.html`-only `renderAt(t)` projects (with zero `.json` and zero `.js`/`.mjs` Scenes)
 * remain valid while still executing inside the cross-origin sandbox.
 */
export function findTier2LimitViolation(
  scenes: readonly string[],
  htmlSources?: ReadonlyMap<string, string>,
): { count: number; files: string[]; message: string } | null {
  const hasTier1Scene = scenes.some((s) => isTier1SceneFile(s) && !RESERVED_APP_JSON_FILES.has(s.toLowerCase()))
  const tier2 = hasTier1Scene
    ? scenes.filter((s) => !isTier1SceneFile(s))
    : scenes.filter((s) => isTier2ModuleFile(s) || (htmlSources?.has(s) === true && hasRenderFrameSource(htmlSources.get(s)!)))
  if (tier2.length <= MAX_TIER2_SCENES) return null
  return {
    count: tier2.length,
    files: tier2,
    message: `at most ${MAX_TIER2_SCENES} Tier 2 escape-hatch Scenes are allowed per video (found ${tier2.length}: ${tier2.join(', ')})`,
  }
}

/**
 * Blocks internal `.dome` handshake/plan metadata, traversal segments, backslashes, and malformed encodings
 * under `/project/*` on the Scene origin while allowing normal Project media, scripts, fonts, and `.dome-cache`.
 */
export function isBlockedSceneProjectPath(pathnameAfterProject: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathnameAfterProject)
  } catch {
    return true
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return true
  const segments = decoded.split('/').filter((seg) => seg && seg !== '.')
  return segments.some((seg) => seg === '..' || seg.toLowerCase() === '.dome')
}

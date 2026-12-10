import { realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

/** Normalizes a path string for containment comparisons (case-insensitive on Windows). */
export const pathCompareKey = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)

/** Resolves symlinks, junctions, and Windows 8.3 short names (e.g. RUNNER~1) via native realpath when available. */
export const canonicalPath = (p: string): string => (realpathSync.native ?? realpathSync)(p)

/** True when a path on disk, followed through every symlink or junction, is still inside root. Missing: nothing to reach. */
export function staysUnder(root: string, file: string): boolean {
  try {
    const realRoot = canonicalPath(root)
    const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep
    return pathCompareKey(canonicalPath(file)).startsWith(pathCompareKey(prefix))
  } catch {
    return true
  }
}

/** The file a URL path names inside root, or null if it escapes root (by name or by a link), is root, or is malformed. */
export function fileUnder(root: string, urlPath: string): string | null {
  let path: string
  try {
    path = decodeURIComponent(urlPath)
  } catch {
    return null // malformed %-escape
  }
  if (path.includes('\\')) return null // a separator on Windows only; refuse it everywhere so all platforms agree
  const baseRoot = resolve(root)
  const prefix = baseRoot.endsWith(sep) ? baseRoot : baseRoot + sep
  const file = resolve(baseRoot, '.' + path)
  return pathCompareKey(file).startsWith(pathCompareKey(prefix)) && staysUnder(baseRoot, file) ? file : null
}

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

const MAX_SYMLINK_HOPS = 40

/** Normalizes a path string for containment comparisons (separators and case-insensitive on Windows). */
export const pathCompareKey = (p: string): string =>
  process.platform === 'win32' ? p.replaceAll('/', '\\').toLowerCase() : p

/** Resolves symlinks, junctions, and Windows 8.3 short names (e.g. RUNNER~1) via native realpath when available. */
export const canonicalPath = (p: string): string => (realpathSync.native ?? realpathSync)(p)

function isMissingFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isStrictSubpath(parentReal: string, childReal: string): boolean {
  const cmpParent = pathCompareKey(parentReal)
  const cmpChild = pathCompareKey(childReal)
  if (cmpChild === cmpParent) return false
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep
  return cmpChild.startsWith(pathCompareKey(prefix))
}

function canonicalWithTail(p: string): string {
  let cur = resolve(p)
  const tail: string[] = []
  const visitedLinks = new Set<string>()
  let hops = 0

  while (true) {
    try {
      const resolved = canonicalPath(cur)
      return tail.length > 0 ? join(resolved, ...tail) : resolved
    } catch (err) {
      if (!isMissingFsError(err)) throw err

      let isSymlink = false
      try {
        isSymlink = lstatSync(cur).isSymbolicLink()
      } catch {
        isSymlink = false
      }

      if (isSymlink) {
        const key = pathCompareKey(cur)
        if (visitedLinks.has(key) || ++hops > MAX_SYMLINK_HOPS) {
          throw new Error(`Too many levels of symbolic links: ${p}`)
        }
        visitedLinks.add(key)
        const linkTarget = readlinkSync(cur)
        const parentReal = canonicalPath(dirname(cur))
        cur = resolve(parentReal, linkTarget)
        continue
      }

      const parent = dirname(cur)
      if (parent === cur) throw err
      tail.unshift(basename(cur))
      cur = parent
    }
  }
}

/** True when a path, followed through symlinks/junctions (including dangling links and missing tails), is strictly inside root. */
export function staysUnder(root: string, file: string): boolean {
  try {
    return isStrictSubpath(canonicalWithTail(root), canonicalWithTail(file))
  } catch {
    return false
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
  const file = resolve(baseRoot, '.' + path)
  return isStrictSubpath(baseRoot, file) && staysUnder(baseRoot, file) ? file : null
}

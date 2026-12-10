import { cpSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { fileUnder } from './file-under'

export const SAMPLE_FOLDER_NAME = 'DOME Sample'

export type MaterializeSampleOptions = {
  onBeforeSwap?: () => void
  rename?: typeof renameSync
}

let stageSeq = 0

export const sampleProjectPath = (dataDir: string): string => join(resolve(dataDir), SAMPLE_FOLDER_NAME)

function assertNoSymlinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = lstatSync(full)
    if (st.isSymbolicLink()) {
      throw new Error(`The built-in Sample Project contains a symbolic link (${name}) and cannot be opened`)
    }
    if (st.isDirectory()) {
      assertNoSymlinks(full)
    }
  }
}

/**
 * Copies the bundled read-only Sample Project template into `<dataDir>/DOME Sample` via a clean sibling
 * staging folder, using a reversible backup swap after staging succeeds so prior state survives failures
 * and `sampleFrom` stays untouched.
 */
export function materializeSampleProject(
  sampleFrom: string,
  dataDir: string,
  opts?: MaterializeSampleOptions,
): string {
  const fromDir = resolve(sampleFrom)
  const rootDir = resolve(dataDir)

  const fromStat = lstatSync(fromDir, { throwIfNoEntry: false })
  if (fromStat?.isSymbolicLink()) {
    throw new Error('The built-in Sample Project contains a symbolic link and cannot be opened')
  }
  if (!fromStat?.isDirectory()) {
    throw new Error('The built-in Sample Project is missing from this DOME install')
  }

  assertNoSymlinks(fromDir)

  const projStat = lstatSync(join(fromDir, 'project.json'), { throwIfNoEntry: false })
  if (!projStat?.isFile()) {
    throw new Error('The built-in Sample Project is missing from this DOME install')
  }

  mkdirSync(rootDir, { recursive: true })
  const rootStat = lstatSync(rootDir, { throwIfNoEntry: false })
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('The Sample Project data folder is invalid')
  }

  const destDir = sampleProjectPath(rootDir)
  const containedDest = fileUnder(rootDir, `/${encodeURIComponent(SAMPLE_FOLDER_NAME)}`)
  if (!containedDest || containedDest !== destDir) {
    throw new Error('The Sample Project destination escapes the DOME data folder')
  }

  const seq = ++stageSeq
  const stageDir = join(rootDir, `.dome-sample-stage-${process.pid}-${seq}`)
  const backupDir = join(rootDir, `.dome-sample-backup-${process.pid}-${seq}`)
  const doRename = opts?.rename ?? renameSync
  let movedDest = false
  try {
    cpSync(fromDir, stageDir, {
      recursive: true,
      dereference: false,
      filter: (src) => {
        if (src === fromDir) return true
        if (lstatSync(src).isSymbolicLink()) {
          throw new Error(`The built-in Sample Project contains a symbolic link (${basename(src)}) and cannot be opened`)
        }
        const parts = relative(fromDir, src).split(sep)
        if (parts.some((part) => part.startsWith('.dome'))) return false
        if (parts.length === 1 && (parts[0] === 'assets.json' || parts[0] === 'notes.json')) return false
        return true
      },
    })
    opts?.onBeforeSwap?.()
    if (lstatSync(destDir, { throwIfNoEntry: false })) {
      doRename(destDir, backupDir)
      movedDest = true
    }
    doRename(stageDir, destDir)
    if (movedDest) {
      rmSync(backupDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
    return destDir
  } catch (err) {
    if (
      movedDest &&
      !lstatSync(destDir, { throwIfNoEntry: false }) &&
      lstatSync(backupDir, { throwIfNoEntry: false })
    ) {
      try {
        renameSync(backupDir, destDir)
      } catch {}
    }
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    throw err
  }
}

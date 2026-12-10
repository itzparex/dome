import { cpSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, join, relative, resolve, sep } from 'node:path'
import { fileUnder } from './file-under'

export const SAMPLE_FOLDER_NAME = 'DOME Sample'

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
 * staging folder, resetting any prior edits or generated artifacts while leaving `sampleFrom` untouched.
 */
export function materializeSampleProject(sampleFrom: string, dataDir: string): string {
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

  const stageDir = join(rootDir, `.dome-sample-stage-${process.pid}-${++stageSeq}`)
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
    rmSync(destDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    renameSync(stageDir, destDir)
    return destDir
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    throw err
  }
}

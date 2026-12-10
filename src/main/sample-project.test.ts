import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SAMPLE_FOLDER_NAME, materializeSampleProject, sampleProjectPath } from './sample-project'
import { verifyProject } from './verifier/verifier'

const REAL_SAMPLE = resolve('resources/sample-project')
const tempDirs: string[] = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10 })
  }
})

describe('sample-project provisioning', () => {
  it('computes sampleProjectPath under resolved dataDir', () => {
    expect(SAMPLE_FOLDER_NAME).toBe('DOME Sample')
    const base = makeTemp('dome-sample-path-')
    expect(sampleProjectPath(join(base, 'nested', '.'))).toBe(join(resolve(base, 'nested'), 'DOME Sample'))
  })

  it('materializes fresh sample into <dataDir>/DOME Sample, filters generated files, and leaves sampleFrom untouched', () => {
    const root = makeTemp('dome-sample-fresh-')
    const source = join(root, 'template')
    const dataDir = join(root, 'userData')
    cpSync(REAL_SAMPLE, source, { recursive: true })
    // Seed accidental generated artifacts in template source to ensure filter excludes them.
    mkdirSync(join(source, '.dome'), { recursive: true })
    writeFileSync(join(source, '.dome', 'review.json'), '{"locked":true}')
    mkdirSync(join(source, '.dome-cache'), { recursive: true })
    writeFileSync(join(source, '.dome-cache', 'stale.json'), '{}')
    writeFileSync(join(source, 'assets.json'), '{"stale":true}')
    writeFileSync(join(source, 'notes.json'), '{"stale":true}')

    const dest = materializeSampleProject(source, dataDir)
    expect(dest).toBe(sampleProjectPath(dataDir))
    expect(existsSync(join(dest, 'project.json'))).toBe(true)
    expect(existsSync(join(dest, 'scene-1-hook.json'))).toBe(true)
    expect(existsSync(join(dest, 'scene-2-walkthrough.mjs'))).toBe(true)
    expect(existsSync(join(dest, 'scene-3-cta.json'))).toBe(true)
    expect(existsSync(join(dest, 'screen-demo.mp4'))).toBe(true)
    expect(existsSync(join(dest, 'dashboard-card.png'))).toBe(true)
    expect(existsSync(join(dest, 'vo-promo.wav'))).toBe(true)
    expect(existsSync(join(dest, 'script.txt'))).toBe(true)
    expect(existsSync(join(dest, 'brief.md'))).toBe(true)
    expect(existsSync(join(dest, 'brand.json'))).toBe(true)

    expect(existsSync(join(dest, '.dome'))).toBe(false)
    expect(existsSync(join(dest, '.dome-cache'))).toBe(false)
    expect(existsSync(join(dest, 'assets.json'))).toBe(false)
    expect(existsSync(join(dest, 'notes.json'))).toBe(false)
    expect(readdirSync(dataDir)).toEqual([SAMPLE_FOLDER_NAME])

    // Template source remains intact and untouched.
    expect(JSON.parse(readFileSync(join(source, 'project.json'), 'utf8')).name).toBe('DOME Sample Promo')
  })

  it('re-materialization resets user edits, deletions, .dome/review.json, and notes.json back to pristine template', () => {
    const root = makeTemp('dome-sample-reset-')
    const dataDir = join(root, 'userData')
    const dest = materializeSampleProject(REAL_SAMPLE, dataDir)

    const pristineBrief = readFileSync(join(dest, 'brief.md'), 'utf8')
    writeFileSync(join(dest, 'brief.md'), `${pristineBrief}\nUSER EDIT\n`)
    rmSync(join(dest, 'brand.json'))
    mkdirSync(join(dest, '.dome'), { recursive: true })
    writeFileSync(join(dest, '.dome', 'review.json'), '{"locked":true}')
    writeFileSync(join(dest, 'notes.json'), '{"version":1,"next":1,"notes":[]}')
    writeFileSync(join(dest, 'extra-user-file.txt'), 'remove me')

    const resetDest = materializeSampleProject(REAL_SAMPLE, dataDir)
    expect(resetDest).toBe(dest)
    expect(readFileSync(join(dest, 'brief.md'), 'utf8')).toBe(pristineBrief)
    expect(existsSync(join(dest, 'brand.json'))).toBe(true)
    expect(existsSync(join(dest, '.dome', 'review.json'))).toBe(false)
    expect(existsSync(join(dest, 'notes.json'))).toBe(false)
    expect(existsSync(join(dest, 'extra-user-file.txt'))).toBe(false)
    expect(readdirSync(dataDir)).toEqual([SAMPLE_FOLDER_NAME])
  })

  it('defers onBeforeSwap until after validation and staging succeed, and rolls back existing destination if swap fails', () => {
    const root = makeTemp('dome-sample-swap-')
    const dataDir = join(root, 'userData')
    const missingFrom = join(root, 'missing')
    let beforeSwapCalls = 0

    expect(() =>
      materializeSampleProject(missingFrom, dataDir, {
        onBeforeSwap: () => {
          beforeSwapCalls++
        },
      }),
    ).toThrow('The built-in Sample Project is missing from this DOME install')
    expect(beforeSwapCalls).toBe(0)

    const symlinkSource = join(root, 'symlink-template')
    const outside = join(root, 'outside.txt')
    writeFileSync(outside, 'secret')
    cpSync(REAL_SAMPLE, symlinkSource, { recursive: true })
    symlinkSync(outside, join(symlinkSource, 'bad-link.txt'))
    expect(() =>
      materializeSampleProject(symlinkSource, dataDir, {
        onBeforeSwap: () => {
          beforeSwapCalls++
        },
      }),
    ).toThrow(/symbolic link/i)
    expect(beforeSwapCalls).toBe(0)

    // Materialize initial project, add user edit, then fail swap on stageDir -> destDir.
    const dest = materializeSampleProject(REAL_SAMPLE, dataDir, {
      onBeforeSwap: () => {
        beforeSwapCalls++
      },
    })
    expect(beforeSwapCalls).toBe(1)
    writeFileSync(join(dest, 'brief.md'), 'KEEP ON ROLLBACK\n')

    expect(() =>
      materializeSampleProject(REAL_SAMPLE, dataDir, {
        onBeforeSwap: () => {
          beforeSwapCalls++
        },
        rename: (from, to) => {
          if (String(from).includes('.dome-sample-stage-')) {
            throw new Error('simulated swap failure')
          }
          renameSync(from, to)
        },
      }),
    ).toThrow('simulated swap failure')
    expect(beforeSwapCalls).toBe(2)
    expect(readFileSync(join(dest, 'brief.md'), 'utf8')).toBe('KEEP ON ROLLBACK\n')
    expect(readdirSync(dataDir)).toEqual([SAMPLE_FOLDER_NAME])
  })

  it('throws clear plain-English error when sampleFrom or project.json is missing', () => {
    const root = makeTemp('dome-sample-missing-')
    const dataDir = join(root, 'userData')
    expect(() => materializeSampleProject(join(root, 'nonexistent'), dataDir)).toThrow(
      'The built-in Sample Project is missing from this DOME install',
    )

    const emptyTemplate = join(root, 'empty-template')
    mkdirSync(emptyTemplate, { recursive: true })
    expect(() => materializeSampleProject(emptyTemplate, dataDir)).toThrow(
      'The built-in Sample Project is missing from this DOME install',
    )
  })

  it('rejects symlinks anywhere inside sampleFrom fail-closed', () => {
    const root = makeTemp('dome-sample-symlink-')
    const dataDir = join(root, 'userData')
    const source = join(root, 'template')
    const outside = join(root, 'secret.txt')
    writeFileSync(outside, 'secret')
    cpSync(REAL_SAMPLE, source, { recursive: true })
    symlinkSync(outside, join(source, 'leak.txt'))

    expect(() => materializeSampleProject(source, dataDir)).toThrow(/symbolic link|unsafe link/i)
    expect(existsSync(sampleProjectPath(dataDir))).toBe(false)
  })

  it('materialized real resources/sample-project passes verifyProject without leaving artifacts in resources/sample-project', async () => {
    const root = makeTemp('dome-sample-verify-')
    const dest = materializeSampleProject(REAL_SAMPLE, root)
    const report = await verifyProject(dest)

    expect(report.ok).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.manifest).not.toBeNull()

    // Ensure repo template remains clean of generated artifacts.
    expect(existsSync(join(REAL_SAMPLE, 'assets.json'))).toBe(false)
    expect(existsSync(join(REAL_SAMPLE, '.dome'))).toBe(false)
    expect(existsSync(join(REAL_SAMPLE, '.dome-cache'))).toBe(false)
    expect(existsSync(join(REAL_SAMPLE, 'notes.json'))).toBe(false)
  }, 60_000)
})

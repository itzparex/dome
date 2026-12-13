import { readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')))

// Comments and string literals become spaces (preserving newlines so 1-based line numbers stay exact).
const blank = (src: string): string =>
  src.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g,
    (s) => s.replace(/[^\n]/g, ' '),
  )

// Strip comments only (preserving newlines and string literals for import specifiers).
const stripComments = (src: string): string =>
  src.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '))

// Strip comments and template literals (preserving newlines and single/double-quoted module specifiers).
const stripCommentsAndTemplates = (src: string): string =>
  src.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`/g, (s) => s.replace(/[^\n]/g, ' '))

const lineAt = (src: string, index: number): number => src.slice(0, index).split('\n').length

function walkFiles(relDir: string, predicate: (relPath: string) => boolean): string[] {
  const absDir = join(ROOT, relDir)
  let entries: string[]
  try {
    entries = readdirSync(absDir, { recursive: true, encoding: 'utf8' })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    const relPath = `${relDir}/${entry.replaceAll('\\', '/')}`
    if (relPath.includes('/node_modules/') || relPath.includes('/.git/')) continue
    try {
      if (!statSync(join(ROOT, relPath)).isFile()) continue
    } catch {
      continue
    }
    if (predicate(relPath)) out.push(relPath)
  }
  return out.sort()
}

type ParsedImport = {
  specifier: string
  resolved: string
  isTypeOnly: boolean
  line: number
}

function isNamedTypeOnlyClause(namedSpecifiers: string): boolean {
  const parts = namedSpecifiers
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  return parts.length > 0 && parts.every((part) => /^type\s+/.test(part))
}

function resolveImportTarget(fromRelFile: string, specifier: string): string {
  if (!specifier.startsWith('.')) return specifier
  return posix.normalize(posix.join(posix.dirname(fromRelFile), specifier)).replace(/\.[cm]?[jt]s$/, '')
}

function extractImports(fromRelFile: string, strippedSrc: string): ParsedImport[] {
  const imports: ParsedImport[] = []
  const stmtRe =
    /^[ \t]*(?:import\s+(?:type\s+)?(['"])([^'"]+)\1|(?:import|export)\s+(type\s+)?(\*\s+as\s+[\w$]+|\*|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?)\s+from\s+(['"])([^'"]+)\5)|\b(?:import|require)\s*\(\s*(['"`])([^'"`]+)\7\s*\)/gm

  for (const m of strippedSrc.matchAll(stmtRe)) {
    const specifier = m[2] ?? m[6] ?? m[8]
    if (!specifier) continue
    const index = m.index ?? 0
    const line = lineAt(strippedSrc, index)
    const resolved = resolveImportTarget(fromRelFile, specifier)

    let isTypeOnly = false
    if (m[3]) {
      isTypeOnly = true
    } else if (m[4]) {
      const clause = m[4].trim()
      if (clause.startsWith('{') && clause.endsWith('}')) {
        isTypeOnly = isNamedTypeOnlyClause(clause.slice(1, -1))
      }
    }

    imports.push({ specifier, resolved, isTypeOnly, line })
  }
  return imports
}

const GET_BUILTIN_MODULE_RE = /\bprocess\s*(?:\?\.)?\s*(?:\.\s*getBuiltinModule|\[\s*['"]getBuiltinModule['"]\s*\])/g

function findDisallowedRuntimeDeps(
  relFile: string,
  strippedSrc: string,
  opts: { allowCrossBoundary: boolean; contextLabel: string; fixHint: string },
): string[] {
  const violations: string[] = []
  for (const imp of extractImports(relFile, strippedSrc)) {
    const isElectron = imp.specifier === 'electron' || imp.specifier.startsWith('electron/')
    const isNode = imp.specifier.startsWith('node:') || NODE_BUILTINS.has(imp.specifier)
    const isMain = imp.resolved === 'src/main' || imp.resolved.startsWith('src/main/') || imp.specifier.startsWith('src/main/')
    const isRenderer =
      imp.resolved === 'src/renderer' || imp.resolved.startsWith('src/renderer/') || imp.specifier.startsWith('src/renderer/')

    if (isElectron || isNode || (!opts.allowCrossBoundary && (isMain || isRenderer))) {
      violations.push(`${relFile}:${imp.line}: forbidden import "${imp.specifier}" in ${opts.contextLabel}. Fix: ${opts.fixHint}`)
    }
  }
  for (const m of strippedSrc.matchAll(GET_BUILTIN_MODULE_RE)) {
    const line = lineAt(strippedSrc, m.index ?? 0)
    violations.push(`${relFile}:${line}: forbidden process.getBuiltinModule in ${opts.contextLabel}. Fix: ${opts.fixHint}`)
  }
  return violations
}

describe('Poteto architectural guardrails', () => {
  test('Rule A: src/shared/** stays pure (zero electron, node:*, src/main/, src/renderer/, or process.getBuiltinModule)', () => {
    const sharedFiles = walkFiles('src/shared', (f) => f.endsWith('.ts'))
    expect(sharedFiles.length, 'Expected .ts modules under src/shared/').toBeGreaterThan(0)

    const violations: string[] = []
    for (const file of sharedFiles) {
      const stripped = stripComments(readFileSync(join(ROOT, file), 'utf8'))
      violations.push(
        ...findDisallowedRuntimeDeps(file, stripped, {
          allowCrossBoundary: false,
          contextLabel: 'src/shared/',
          fixHint: 'keep src/shared/ pure browser+Node-safe with zero electron, node:*, src/main/, src/renderer/, or process.getBuiltinModule dependencies.',
        }),
      )
    }

    expect(violations).toEqual([])
  })

  test('Rule B: renderer -> main runtime imports stay <= 1 preset-selector bridge, bridge stays pure, and import type <= 28', () => {
    const rendererFiles = walkFiles('src/renderer', (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(rendererFiles.length, 'Expected production .ts modules under src/renderer/').toBeGreaterThan(0)

    const disallowedRuntime: string[] = []
    const presetSelectorBridges: string[] = []
    const typeOnlyMainImports: string[] = []

    for (const file of rendererFiles) {
      const stripped = stripCommentsAndTemplates(readFileSync(join(ROOT, file), 'utf8'))
      for (const imp of extractImports(file, stripped)) {
        const pointsToMain = imp.resolved.startsWith('src/main/') || imp.specifier.startsWith('src/main/')
        if (!pointsToMain) continue

        if (imp.isTypeOnly) {
          typeOnlyMainImports.push(`${file}:${imp.line} -> ${imp.resolved}`)
          continue
        }

        if (imp.resolved === 'src/main/presets/preset-selector') {
          presetSelectorBridges.push(`${file}:${imp.line}`)
        } else {
          disallowedRuntime.push(
            `${file}:${imp.line}: disallowed renderer runtime import "${imp.specifier}" (${imp.resolved}). Fix: move pure shared logic into src/shared/ or convert to "import type" if only types are needed.`,
          )
        }
      }
    }

    if (presetSelectorBridges.length > 1) {
      for (const loc of presetSelectorBridges) {
        disallowedRuntime.push(
          `${loc}: multiple renderer runtime imports of src/main/presets/preset-selector (${presetSelectorBridges.length} > 1). Fix: keep at most 1 renderer bridge or move preset-selector into src/shared/.`,
        )
      }
    }

    expect(disallowedRuntime).toEqual([])
    expect(
      typeOnlyMainImports.length,
      `src/renderer/** -> src/main/** "import type" count (${typeOnlyMainImports.length}) exceeds ratchet ceiling 28. Fix: move shared contract types to src/shared/ instead of adding main type imports:\n  ${typeOnlyMainImports.join('\n  ')}`,
    ).toBeLessThanOrEqual(28)

    // Verify the sole allowed preset-selector bridge itself imports zero node:* or electron APIs.
    const bridgeRel = 'src/main/presets/preset-selector.ts'
    const bridgeStripped = stripComments(readFileSync(join(ROOT, bridgeRel), 'utf8'))
    const bridgeViolations = findDisallowedRuntimeDeps(bridgeRel, bridgeStripped, {
      allowCrossBoundary: true,
      contextLabel: 'renderer-accessible bridge',
      fixHint: 'keep preset-selector.ts browser-safe with zero node:*, electron, or process.getBuiltinModule usage.',
    })
    expect(bridgeViolations).toEqual([])
  })

  test('Rule C: main -> renderer blocks UI/DOM modules and ratchets total main -> renderer imports <= 23', () => {
    const mainFiles = walkFiles('src/main', (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    expect(mainFiles.length, 'Expected production .ts modules under src/main/').toBeGreaterThan(0)

    const uiViolations: string[] = []
    const allMainToRenderer: string[] = []

    for (const file of mainFiles) {
      const stripped = stripCommentsAndTemplates(readFileSync(join(ROOT, file), 'utf8'))
      for (const imp of extractImports(file, stripped)) {
        const pointsToRenderer = imp.resolved.startsWith('src/renderer/') || imp.specifier.startsWith('src/renderer/')
        if (!pointsToRenderer) continue

        allMainToRenderer.push(`${file}:${imp.line} -> ${imp.resolved}`)
        const isForbiddenUiModule =
          /(?:^|\/)[^/]+-ui$/.test(imp.resolved) ||
          imp.resolved === 'src/renderer/main' ||
          imp.resolved === 'src/renderer/dom' ||
          imp.resolved === 'src/renderer/bridge'

        if (isForbiddenUiModule) {
          uiViolations.push(
            `${file}:${imp.line}: main module imports renderer UI/DOM module "${imp.resolved}". Fix: never import *-ui, renderer/main, renderer/dom, or renderer/bridge from src/main/; move shared contracts to src/shared/.`,
          )
        }
      }
    }

    expect(uiViolations).toEqual([])
    expect(
      allMainToRenderer.length,
      `src/main/** -> src/renderer/** import count (${allMainToRenderer.length}) exceeds ratchet ceiling 23. Fix: extract shared pure helpers/types into src/shared/ instead of importing from src/renderer/:\n  ${allMainToRenderer.join('\n  ')}`,
    ).toBeLessThanOrEqual(23)
  })

  test('Rule D: CODING_STANDARDS null-safe SceneWindow casts and as unknown as ceiling <= 6', () => {
    const prodFiles = walkFiles('src', (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('src/e2e/'))
    expect(prodFiles.length).toBeGreaterThan(0)

    const nullUnsafeViolations: string[] = []
    const allDoubleCasts: string[] = []
    const unsafeWindowRe = /(?:\.\s*|\?\.\s*)contentWindow\s+as\s+unknown\s+as\s+SceneWindow\b(?!\s*\|\s*null\b)/g
    const doubleCastRe = /\bas\s+unknown\s+as\b/g

    for (const file of prodFiles) {
      const stripped = blank(readFileSync(join(ROOT, file), 'utf8'))
      for (const m of stripped.matchAll(unsafeWindowRe)) {
        const line = lineAt(stripped, m.index ?? 0)
        nullUnsafeViolations.push(
          `${file}:${line}: ".contentWindow as unknown as SceneWindow" omits "| null" (CODING_STANDARDS.md). Fix: cast to "SceneWindow | null" and optional-chain or null-check before use.`,
        )
      }
      for (const m of stripped.matchAll(doubleCastRe)) {
        const line = lineAt(stripped, m.index ?? 0)
        allDoubleCasts.push(`${file}:${line}`)
      }
    }

    expect(nullUnsafeViolations).toEqual([])
    expect(
      allDoubleCasts.length,
      `Production "as unknown as" count (${allDoubleCasts.length}) exceeds ratchet ceiling 6. Fix: replace double casts with explicit type guards or typed shared interfaces:\n  ${allDoubleCasts.join('\n  ')}`,
    ).toBeLessThanOrEqual(6)
  })

  test('Rule E: zero execFileSync calls in prod src/** and timer/RAF call ratchet <= 22', () => {
    const prodFiles = walkFiles('src', (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('src/e2e/'))
    expect(prodFiles.length).toBeGreaterThan(0)

    const execSyncViolations: string[] = []
    const timerCalls: string[] = []
    const timerCallRe = /(?<![\w$.])(?:(?:window|globalThis|self)\s*\.\s*)?(?:setTimeout|setInterval|requestAnimationFrame)\s*\(/g

    for (const file of prodFiles) {
      const stripped = blank(readFileSync(join(ROOT, file), 'utf8'))
      for (const m of stripped.matchAll(/\bexecFileSync\b/g)) {
        const line = lineAt(stripped, m.index ?? 0)
        execSyncViolations.push(
          `${file}:${line}: forbidden synchronous "execFileSync" in production code. Fix: use async "execFile" (promisified) so the event loop stays responsive.`,
        )
      }
      for (const m of stripped.matchAll(timerCallRe)) {
        const line = lineAt(stripped, m.index ?? 0)
        timerCalls.push(`${file}:${line}`)
      }
    }

    expect(execSyncViolations).toEqual([])
    expect(
      timerCalls.length,
      `Production setTimeout/setInterval/requestAnimationFrame call count (${timerCalls.length}) exceeds ratchet ceiling 22. Fix: use event-driven callbacks or existing transport/retry utilities instead of adding ad-hoc timers:\n  ${timerCalls.join('\n  ')}`,
    ).toBeLessThanOrEqual(22)
  })

  test('Rule F: pre-open-source secret guard finds zero hardcoded API keys in src/, scripts/, and skills/', () => {
    const scanDirs = ['src', 'scripts', 'skills']
    const sourceFiles = scanDirs.flatMap((dir) => walkFiles(dir, (f) => /\.(?:ts|mjs|md|json)$/.test(f)))
    expect(sourceFiles.length).toBeGreaterThan(0)

    const secretPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'Anthropic API key', regex: /sk-ant-[a-zA-Z0-9_-]{20,}/g },
      { label: 'OpenAI project key', regex: /sk-proj-[a-zA-Z0-9_-]{20,}/g },
      { label: 'OpenRouter API key', regex: /sk-or-v1-[a-zA-Z0-9]{32,}/g },
      { label: 'Google API key', regex: /AIzaSy[a-zA-Z0-9_-]{33}/g },
      { label: 'GitHub token', regex: /ghp_[a-zA-Z0-9]{36}/g },
      { label: 'ElevenLabs API key', regex: /xi-[a-zA-Z0-9]{28,}/g },
    ]

    const violations: string[] = []
    for (const file of sourceFiles) {
      const raw = readFileSync(join(ROOT, file), 'utf8')
      for (const { label, regex } of secretPatterns) {
        for (const m of raw.matchAll(regex)) {
          const line = lineAt(raw, m.index ?? 0)
          const redacted = `${m[0].slice(0, 8)}...`
          violations.push(
            `${file}:${line}: hardcoded ${label} detected (${redacted}). Fix: remove the secret from tracked files and read credentials from environment variables or OS keychain.`,
          )
        }
      }
    }

    expect(violations).toEqual([])
  })
})

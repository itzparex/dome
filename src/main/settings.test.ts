import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { BACKGROUND, blurs, CLEAR, ground, readSettings, withHandoffAgent, withIdleMinutes, withTheme, writeSettings, type Settings } from './settings'

it("the window's ground is --bg of each palette in tokens.css", () => {
  const tokens = readFileSync(new URL('../renderer/styles/tokens.css', import.meta.url), 'utf8')
  const bg = (block: RegExp) => tokens.match(block)?.[1].match(/--bg:\s*(#[0-9a-f]{6})/i)?.[1].toLowerCase()
  expect(bg(/^:root\s*\{([^}]*)\}/m)).toBe(BACKGROUND.dark)
  expect(bg(/^:root\[data-theme='light'\]\s*\{([^}]*)\}/m)).toBe(BACKGROUND.light)
  expect(bg(/^:root\[data-theme='coffee'\]\s*\{([^}]*)\}/m)).toBe(BACKGROUND.coffee)
  expect(bg(/^:root\[data-theme='glass'\]\s*\{([^}]*)\}/m)).toBe(BACKGROUND.glass)
  // System is Dark or Light (the stone one), never Coffee.
  expect([ground('coffee', true), ground('dark', false), ground('light', true), ground('system', true), ground('system', false)]).toEqual(['#f4efe6', '#15120f', '#f1f0ec', '#15120f', '#f1f0ec'])
  // Glass: see-through where the OS blurs the desktop behind the window (Windows acrylic, Mac vibrancy), solid ink elsewhere.
  expect([ground('glass', true, true), ground('glass', false, false), ground('dark', true, true)]).toEqual([CLEAR, BACKGROUND.glass, '#15120f'])
  // Acrylic needs Windows 11 22H2 (build 22621); Linux has no window blur.
  expect([blurs('darwin', '23.0.0'), blurs('win32', '10.0.22621'), blurs('win32', '10.0.26200'), blurs('win32', '10.0.22000'), blurs('win32', '10.0.19045'), blurs('linux', '6.8.0')]).toEqual([true, true, true, false, false, false])
})

const made: string[] = []
afterEach(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
const folder = () => (made.push(mkdtempSync(join(tmpdir(), 'dome-settings-'))), made.at(-1)!)
const DEFAULTS: Settings = { idleMinutes: 15, theme: 'dark', guideSeen: false, handoffAgent: 'auto' }

it('gives the defaults for a missing file, bad JSON or a value out of range', () => {
  const file = join(folder(), 'settings.json')
  expect(readSettings(file)).toEqual(DEFAULTS)
  for (const text of ['{', 'null', '[]', '{"version":1}', ...[0, 121, 1.5, '"15"', -3, 'null'].map((n) => `{"version":1,"idleMinutes":${n}}`), '{"version":3,"idleMinutes":30}']) {
    writeFileSync(file, text)
    expect(readSettings(file), text).toEqual(DEFAULTS)
  }
})

it('reads the idle minutes, 1 to 120', () => {
  const file = join(folder(), 'settings.json')
  for (const n of [1, 30, 120]) {
    writeFileSync(file, JSON.stringify({ version: 2, idleMinutes: n }))
    expect(readSettings(file)).toEqual({ ...DEFAULTS, idleMinutes: n })
  }
})

it('reads the theme, dark by default; a bad theme does not lose the idle minutes', () => {
  const file = join(folder(), 'settings.json')
  for (const theme of ['dark', 'light', 'coffee', 'glass', 'system']) {
    writeFileSync(file, JSON.stringify({ version: 2, idleMinutes: 9, theme }))
    expect(readSettings(file)).toEqual({ idleMinutes: 9, theme, guideSeen: false, handoffAgent: 'auto' })
  }
  for (const theme of ['Light', '', 'auto', 'Glass', 1, null]) {
    writeFileSync(file, JSON.stringify({ version: 2, idleMinutes: 9, theme }))
    expect(readSettings(file), String(theme)).toEqual({ idleMinutes: 9, theme: 'dark', guideSeen: false, handoffAgent: 'auto' })
  }
})

it('a 0.0.1 file (version 1) keeps its look: light becomes coffee, glass becomes light, once', async () => {
  const file = join(folder(), 'settings.json')
  for (const [old, now] of [['dark', 'dark'], ['light', 'coffee'], ['glass', 'light'], ['system', 'system'], ['coffee', 'dark'], ['bad', 'dark'], [['light'], 'dark'], ['toString', 'dark']]) {
    writeFileSync(file, JSON.stringify({ version: 1, idleMinutes: 9, theme: old }))
    expect(readSettings(file), String(old)).toEqual({ idleMinutes: 9, theme: now, guideSeen: false, handoffAgent: 'auto' })
  }
  // Once: the next write is version 2, so its light is read as light from then on.
  writeFileSync(file, JSON.stringify({ version: 1, idleMinutes: 9, theme: 'glass' }))
  await writeSettings(file, readSettings(file))
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 2, idleMinutes: 9, theme: 'light', guideSeen: false, handoffAgent: 'auto' })
  expect(readSettings(file)).toEqual({ idleMinutes: 9, theme: 'light', guideSeen: false, handoffAgent: 'auto' })
})

it('takes idle minutes 1 to 120, theme, and handoffAgent; refuses invalid values', () => {
  expect(withIdleMinutes(DEFAULTS, 7)).toEqual({ idleMinutes: 7, theme: 'dark', guideSeen: false, handoffAgent: 'auto' })
  for (const bad of [0, 121, 2.5, '30', null, NaN]) expect(() => withIdleMinutes(DEFAULTS, bad)).toThrow('1 to 120')
  expect(withTheme({ ...DEFAULTS, idleMinutes: 7 }, 'light')).toEqual({ idleMinutes: 7, theme: 'light', guideSeen: false, handoffAgent: 'auto' })
  expect(withTheme(DEFAULTS, 'coffee')).toEqual({ idleMinutes: 15, theme: 'coffee', guideSeen: false, handoffAgent: 'auto' })
  expect(withTheme(DEFAULTS, 'glass')).toEqual({ idleMinutes: 15, theme: 'glass', guideSeen: false, handoffAgent: 'auto' })
  expect(withTheme(DEFAULTS, 'system')).toEqual({ idleMinutes: 15, theme: 'system', guideSeen: false, handoffAgent: 'auto' })
  for (const bad of ['Light', 'auto', '', 'Glass', 1, null, undefined, { toString: () => 'dark' }]) expect(() => withTheme(DEFAULTS, bad)).toThrow('Theme must be dark, light, coffee, glass or system')
  expect(withHandoffAgent(DEFAULTS, 'agy')).toEqual({ ...DEFAULTS, handoffAgent: 'agy' })
  expect(withHandoffAgent(DEFAULTS, 'claude')).toEqual({ ...DEFAULTS, handoffAgent: 'claude' })
  expect(withHandoffAgent(DEFAULTS, 'clipboard')).toEqual({ ...DEFAULTS, handoffAgent: 'clipboard' })
  for (const bad of ['chatgpt', 'gemini', '', 1, null]) expect(() => withHandoffAgent(DEFAULTS, bad)).toThrow('AI agent must be')
  const legacyFile = join(folder(), 'settings.json')
  writeFileSync(legacyFile, '{"version":2,"idleMinutes":15,"theme":"dark","guideSeen":false,"handoffAgent":"gemini"}')
  expect(readSettings(legacyFile)).toEqual(DEFAULTS)
})

it('keeps the Guide seen only as true; anything else is not seen yet', () => {
  const file = join(folder(), 'settings.json')
  for (const [guideSeen, seen] of [[true, true], [false, false], ['true', false], [1, false], [undefined, false]] as const) {
    writeFileSync(file, JSON.stringify({ version: 2, idleMinutes: 9, theme: 'dark', guideSeen }))
    expect(readSettings(file).guideSeen, String(guideSeen)).toBe(seen)
  }
})

it('writes the Settings whole, with no temp file left', async () => {
  const dir = folder()
  const file = join(dir, 'settings.json')
  const next = withTheme(withIdleMinutes(DEFAULTS, 7), 'light')
  expect(await writeSettings(file, next)).toEqual(next)
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 2, idleMinutes: 7, theme: 'light', guideSeen: false, handoffAgent: 'auto' })
  expect(readSettings(file)).toEqual(next)
  expect(readdirSync(dir)).toEqual(['settings.json'])
})

it('the last change wins when writes overlap', async () => {
  const file = join(folder(), 'settings.json')
  await Promise.all([3, 4, 5].map((n) => writeSettings(file, withIdleMinutes(DEFAULTS, n))))
  expect(readSettings(file)).toEqual({ ...DEFAULTS, idleMinutes: 5 })
})

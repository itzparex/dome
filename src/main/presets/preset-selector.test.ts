import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { contrastRatio, parseColor } from './preset-catalog'
import { resolvePresetSelection, selectPresetProfile } from './preset-selector'
import { readProjectPresetSignals } from '../review/review-plan'

const strContrast = (fg: string, bg: string) => contrastRatio(parseColor(fg)!, parseColor(bg)!)

const temps: string[] = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'dome-preset-selector-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('selectPresetProfile (5-signal auto selector)', () => {
  it('never throws and falls back cleanly with plain-English reason when all signals are missing', () => {
    const empty = selectPresetProfile({})
    const undef = selectPresetProfile(undefined)
    expect(empty).toEqual(undef)
    expect(strContrast(empty.brandText, empty.brandBg)).toBeGreaterThanOrEqual(4.5)
    expect(strContrast(empty.brandAccent, empty.brandBg)).toBeGreaterThanOrEqual(3.0)
    expect(empty.reason).toMatch(/default/i)
    // Must not expose internal developer jargon
    expect(empty.reason).not.toMatch(/ADR|Tier 1|ReviewKnobs|WCAG|claude|skill/i)
  })

  it('selects highlight + slide-snap + punch-in-callout for screen-share product demos', () => {
    const profile = selectPresetProfile({
      briefText: 'Product launch demo: walk through the dashboard UI and show speed gains.',
      assets: [
        { file: 'screen-demo.mp4', kind: 'video', role: 'screen' },
        { file: 'dashboard-card.png', kind: 'image', role: 'ui-card' },
      ],
      aspect: '16:9',
      cadence: { wordsPerSec: 2.5, pauseDensity: 0.1 },
    })
    expect(profile.caption).toBe('highlight')
    expect(profile.motion).toBe('slide-snap')
    expect(profile.framing).toBe('punch-in-callout')
    expect(profile.signalsUsed).toContain('script')
    expect(profile.signalsUsed).toContain('media files')
    expect(profile.signalsUsed).toContain('frame shape')
    expect(profile.signalsUsed).toContain('speech pace')
    expect(profile.reason).toMatch(/screen|demo|script|speech pace/i)
    expect(profile.reason).not.toMatch(/ADR|Tier 1|ReviewKnobs|WCAG/i)
  })

  it('adapts caption style to Whisper speech cadence & pause density (rapid vs dramatic)', () => {
    const rapid = selectPresetProfile({
      briefText: 'Quick bold points in rapid succession.',
      assets: [{ file: 'vo.wav', kind: 'audio' }],
      aspect: '9:16',
      cadence: { wordsPerSec: 3.4, pauseDensity: 0.04 },
    })
    expect(rapid.caption).toBe('pop')

    const dramatic = selectPresetProfile({
      briefText: 'A measured reflection on strategy and decisive clarity.',
      assets: [{ file: 'vo.wav', kind: 'audio' }],
      aspect: '9:16',
      cadence: { wordsPerSec: 1.7, pauseDensity: 0.32 },
    })
    expect(['kinetic-stack', 'editorial', 'keyword-emphasis']).toContain(dramatic.caption)
  })

  it('selects karaoke + punch-in-zoom for talking head A-roll + B-roll with moderate narration', () => {
    const aroll = selectPresetProfile({
      briefText: 'Creator talking head story with B-roll cutaway scenes.',
      assets: [
        { file: 'aroll.mp4', kind: 'video', role: 'aroll' },
        { file: 'broll.mp4', kind: 'video', role: 'broll' },
        { file: 'vo-host.wav', kind: 'audio', role: 'voiceover' },
      ],
      aspect: '9:16',
      cadence: { wordsPerSec: 2.4, pauseDensity: 0.12 },
    })
    expect(aroll.caption).toBe('karaoke')
    expect(['punch-in-zoom', 'punch-in-callout']).toContain(aroll.framing)
  })

  it('uses valid high-contrast brand.json colors and falls back safely on low-contrast or malformed brand.json', async () => {
    const goodBrand = selectPresetProfile({
      brand: { accent: '#f97316', text: '#ffffff', bg: '#111827' },
    })
    expect(goodBrand.brandAccent).toBe('#f97316')
    expect(goodBrand.brandText).toBe('#ffffff')
    expect(goodBrand.brandBg).toBe('#111827')
    expect(goodBrand.signalsUsed).toContain('brand colors')

    const badContrast = selectPresetProfile({
      brand: { accent: '#222222', text: '#181818', bg: '#111111' },
    })
    expect(strContrast(badContrast.brandText, badContrast.brandBg)).toBeGreaterThanOrEqual(4.5)
    expect(strContrast(badContrast.brandAccent, badContrast.brandBg)).toBeGreaterThanOrEqual(3.0)
    expect(badContrast.fallbacks).toContain('brand contrast')

    const dir = makeTempDir()
    writeFileSync(join(dir, 'brand.json'), '{ not valid json')
    writeFileSync(join(dir, 'script.txt'), 'Walk through our app demo.')
    mkdirSync(join(dir, '.dome-cache', 'whisper'), { recursive: true })
    writeFileSync(
      join(dir, '.dome-cache', 'whisper', 'cached.json'),
      JSON.stringify({
        words: [
          { word: 'Hello', start: 0.0, end: 0.3 },
          { word: 'world', start: 0.35, end: 0.7 },
          { word: 'today', start: 0.75, end: 1.1 },
        ],
      }),
    )
    const signals = await readProjectPresetSignals(dir)
    const resolved = selectPresetProfile(signals)
    expect(resolved.brandText).toBeTruthy()
    expect(strContrast(resolved.brandText, resolved.brandBg)).toBeGreaterThanOrEqual(4.5)
    expect(signals.cadence?.wordsPerSec).toBeGreaterThan(2)
  })

  it('enforces Priority Hierarchy: Locked user choice > Optional user override > Automatic selection', () => {
    const auto = selectPresetProfile({
      briefText: 'Screen share UI demo',
      assets: [{ file: 'screen.mp4', kind: 'video' }],
      aspect: '16:9',
    })

    const autoSel = resolvePresetSelection(auto, { captionPreset: 'auto', motionPreset: 'auto', framingPreset: 'auto' }, false)
    expect(autoSel.mode).toBe('auto')
    expect(autoSel.effectiveCaption).toBe(auto.caption)

    const overrideSel = resolvePresetSelection(
      auto,
      { captionPreset: 'editorial', motionPreset: 'auto', framingPreset: 'none' },
      false,
    )
    expect(overrideSel.mode).toBe('override')
    expect(overrideSel.effectiveCaption).toBe('editorial')
    expect(overrideSel.effectiveMotion).toBe(auto.motion)
    expect(overrideSel.effectiveFraming).toBe('none')
    expect(overrideSel.reason).toMatch(/editorial/i)

    const lockedSel = resolvePresetSelection(
      auto,
      { captionPreset: 'karaoke', motionPreset: 'spring-scale', framingPreset: 'callout-pill' },
      true,
    )
    expect(lockedSel.mode).toBe('locked')
    expect(lockedSel.effectiveCaption).toBe('karaoke')
    expect(lockedSel.effectiveMotion).toBe('spring-scale')
    expect(lockedSel.effectiveFraming).toBe('callout-pill')
    expect(lockedSel.reason).toMatch(/locked/i)
  })
})

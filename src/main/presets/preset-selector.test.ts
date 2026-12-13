import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeDirectorSignals } from '../../shared/director-intelligence'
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
    expect(lockedSel.directorInsights).toEqual(auto.directorInsights)
  })
})

describe('director intelligence & intent subtext', () => {
  const FORBIDDEN_JARGON = /ADR|Tier 1|Tier 2|ReviewKnobs|WCAG|claude|skill/i

  it('classifies all 6 viewer intents from subtext and blends boosts without breaking defaults', () => {
    const walkthrough = selectPresetProfile({
      briefText: 'SaaS onboarding workflow changelog: how-to feature tour.',
      assets: [{ file: 'app-walkthrough.mp4', kind: 'video', role: 'screen' }],
      aspect: '16:9',
    })
    expect(walkthrough.directorInsights?.intent).toBe('product-walkthrough')
    expect(walkthrough.caption).toBe('highlight')
    expect(walkthrough.framing).toBe('punch-in-callout')

    const promo = selectPresetProfile({
      briefText: 'Limited-time launch pricing offer! Sign up now or book your free trial spot.',
      assets: [{ file: 'launch-clip.mp4', kind: 'video' }],
      aspect: '9:16',
      cadence: { wordsPerSec: 2.9, pauseDensity: 0.05 },
    })
    expect(promo.directorInsights?.intent).toBe('conversion-promo')
    expect(['kinetic-stack', 'pop', 'highlight']).toContain(promo.caption)
    expect(['spring-scale', 'slide-snap']).toContain(promo.motion)

    const story = selectPresetProfile({
      briefText: 'Behind the scenes founder lesson and customer quote on why we built this.',
      assets: [
        { file: 'founder-aroll.mp4', kind: 'video', role: 'aroll' },
        { file: 'office-broll.mp4', kind: 'video', role: 'broll' },
      ],
      aspect: '9:16',
    })
    expect(story.directorInsights?.intent).toBe('creator-story')
    expect(story.caption).toBe('karaoke')

    const statement = selectPresetProfile({
      briefText: '2026 manifesto: 10x faster releases. Bold announcement teaser.',
      assets: [{ file: 'vo.wav', kind: 'audio' }],
      aspect: '9:16',
    })
    expect(statement.directorInsights?.intent).toBe('kinetic-statement')
    expect(statement.caption).toBe('kinetic-stack')

    const editorial = selectPresetProfile({
      briefText: 'Deep dive architecture research and distributed systems case study.',
      assets: [{ file: 'vo.wav', kind: 'audio' }],
      aspect: '16:9',
      cadence: { wordsPerSec: 1.8, pauseDensity: 0.3 },
    })
    expect(editorial.directorInsights?.intent).toBe('editorial-explainer')
    expect(editorial.caption).toBe('editorial')

    const general = selectPresetProfile({
      briefText: 'Hello world today.',
      assets: [{ file: 'clip.mp4', kind: 'video' }],
    })
    expect(general.directorInsights?.intent).toBe('general')

    for (const profile of [walkthrough, promo, story, statement, editorial, general]) {
      expect(profile.reason).not.toMatch(FORBIDDEN_JARGON)
      expect(profile.directorInsights?.intentLabel).not.toMatch(FORBIDDEN_JARGON)
      expect(profile.directorInsights?.coachingTip).not.toMatch(FORBIDDEN_JARGON)
    }
  })

  it('estimates CPS from wordsPerSec or targetDurationSec and flags tight/crammed reading speeds', () => {
    const comfortable = analyzeDirectorSignals({
      briefText: 'Short clear line.',
      wordsPerSec: 2.1,
    })
    expect(comfortable.cpsRisk).toBe('comfortable')
    expect(comfortable.estimatedCps).toBeLessThanOrEqual(15)

    const tight = analyzeDirectorSignals({
      wordsPerSec: 2.8,
    })
    expect(tight.estimatedCps).toBeCloseTo(16.2, 1)
    expect(tight.cpsRisk).toBe('tight')

    const crammedFromWps = analyzeDirectorSignals({
      briefText: 'Comprehensive architectural walkthrough showcasing synchronized pipelines.',
      wordsPerSec: 2.5,
    })
    expect(crammedFromWps.estimatedCps).toBeGreaterThan(18)
    expect(crammedFromWps.cpsRisk).toBe('crammed')
    expect(crammedFromWps.coachingTip).toMatch(/trim|split|crammed/i)

    const crammedFromDuration = selectPresetProfile({
      briefText: 'A'.repeat(95),
      targetDurationSec: 4,
    })
    expect(crammedFromDuration.directorInsights?.estimatedCps).toBeCloseTo(23.8, 1)
    expect(crammedFromDuration.directorInsights?.cpsRisk).toBe('crammed')
    expect(crammedFromDuration.directorInsights?.coachingTip).not.toMatch(FORBIDDEN_JARGON)

    const noTiming = analyzeDirectorSignals({ briefText: 'No duration or cadence yet.' })
    expect(noTiming.estimatedCps).toBeNull()
    expect(noTiming.cpsRisk).toBe('comfortable')
  })

  it('detects hybrid talking A-roll + UI/screen footage and selects punch-in-callout cutaways', () => {
    const hybrid = selectPresetProfile({
      briefText: 'Founder walks through the live product workflow.',
      assets: [
        { file: 'founder-aroll.mp4', kind: 'video', role: 'aroll' },
        { file: 'dashboard-ui.png', kind: 'image', role: 'ui-card' },
      ],
      aspect: '9:16',
      cadence: { wordsPerSec: 2.4, pauseDensity: 0.1 },
    })
    expect(hybrid.directorInsights?.hybridFootage).toBe(true)
    expect(hybrid.framing).toBe('punch-in-callout')
    expect(hybrid.directorInsights?.coachingTip).toMatch(/punch-in callout/i)
    expect(hybrid.directorInsights?.coachingTip).not.toMatch(FORBIDDEN_JARGON)

    const nonHybrid = analyzeDirectorSignals({
      briefText: 'Talking head story with atmospheric cutaways.',
      assetDescriptors: ['aroll.mp4 video aroll', 'broll.mp4 video broll'],
    })
    expect(nonHybrid.hybridFootage).toBe(false)
  })
})

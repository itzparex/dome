import { describe, expect, it } from 'vitest'
import { alignWordsToScript, buildWhisperPrompt, mergeWhisperTokens, type WhisperTokenInput, type WhisperWord } from './word-timing'

describe('mergeWhisperTokens', () => {
  it('ignores control tokens, starts words on leading whitespace, and merges BPE subwords and punctuation', () => {
    const tokens: WhisperTokenInput[] = [
      { text: '[_BEG_]', fromMs: 0, toMs: 0 },
      { text: ' Welcome', fromMs: 10, toMs: 490 },
      { text: ' to', fromMs: 490, toMs: 630 },
      { text: ' DOM', fromMs: 630, toMs: 840 },
      { text: ',', fromMs: 840, toMs: 890 },
      { text: ' un', fromMs: 900, toMs: 1000 },
      { text: 'pack', fromMs: 1000, toMs: 1120 },
      { text: 'aging', fromMs: 1120, toMs: 1250 },
      { text: '. ', fromMs: 1250, toMs: 1290 },
      { text: '[_TT_135]', fromMs: 1290, toMs: 1290 },
      { text: '[_EOT_]', fromMs: 1290, toMs: 1290 },
    ]

    expect(mergeWhisperTokens(tokens)).toEqual([
      { word: 'Welcome', start: 0.01, end: 0.49 },
      { word: 'to', start: 0.49, end: 0.63 },
      { word: 'DOM,', start: 0.63, end: 0.89 },
      { word: 'unpackaging.', start: 0.9, end: 1.29 },
    ])
  })

  it('starts cleanly when the first visible token has no leading space and skips empty tokens', () => {
    const tokens: WhisperTokenInput[] = [
      { text: '   ', fromMs: 0, toMs: 50 },
      { text: '', fromMs: 50, toMs: 60 },
      { text: 'DOME', fromMs: 100, toMs: 320 },
      { text: '!', fromMs: 320, toMs: 360 },
      { text: ' ready', fromMs: 400, toMs: 650 },
    ]

    expect(mergeWhisperTokens(tokens)).toEqual([
      { word: 'DOME!', start: 0.1, end: 0.36 },
      { word: 'ready', start: 0.4, end: 0.65 },
    ])
  })

  it('clamps negative and non-monotonic timestamps cleanly', () => {
    const tokens: WhisperTokenInput[] = [
      { text: ' First', fromMs: -50, toMs: -10 },
      { text: ' Second', fromMs: 500, toMs: 400 },
      { text: ' Third', fromMs: 300, toMs: 600 },
    ]

    const words = mergeWhisperTokens(tokens)
    expect(words).toEqual([
      { word: 'First', start: 0, end: 0 },
      { word: 'Second', start: 0.5, end: 0.5 },
      { word: 'Third', start: 0.5, end: 0.6 },
    ])
  })

  it('splits segmentFallback evenly when all tokens are empty or control tokens', () => {
    const tokens: WhisperTokenInput[] = [
      { text: '[_BEG_]', fromMs: 0, toMs: 0 },
      { text: ' ', fromMs: 0, toMs: 100 },
      { text: '[_TT_100]', fromMs: 1000, toMs: 1000 },
    ]

    expect(mergeWhisperTokens(tokens, { text: '  one two three four  ', start: 1, end: 3 })).toEqual([
      { word: 'one', start: 1, end: 1.5 },
      { word: 'two', start: 1.5, end: 2 },
      { word: 'three', start: 2, end: 2.5 },
      { word: 'four', start: 2.5, end: 3 },
    ])
    expect(mergeWhisperTokens(tokens)).toEqual([])
  })
})

describe('buildWhisperPrompt', () => {
  it('returns undefined when inputs are empty or contain only common lowercase words', () => {
    expect(buildWhisperPrompt({})).toBeUndefined()
    expect(buildWhisperPrompt({ prompt: '   ', projectName: '', scriptText: '   ' })).toBeUndefined()
    expect(buildWhisperPrompt({ scriptText: 'welcome to the code where every frame draws cleanly.' })).toBeUndefined()
  })

  it('combines explicit prompt, projectName, and distinct capitalized/rare vocabulary within ~220 chars', () => {
    const prompt = buildWhisperPrompt({
      prompt: 'Technical narration',
      projectName: 'KapeCut Demo',
      scriptText: 'The quick demo uses DOME, WhisperCLI, and WebGL2 inside project.json with Kenneth.',
    })
    expect(prompt).toBeDefined()
    expect(prompt!).toContain('Technical narration')
    expect(prompt!).toContain('KapeCut Demo')
    expect(prompt!).toContain('DOME')
    expect(prompt!).toContain('WhisperCLI')
    expect(prompt!).toContain('WebGL2')
    expect(prompt!).toContain('project.json')
    expect(prompt!).toContain('Kenneth')
    expect(prompt!.length).toBeLessThanOrEqual(220)
  })

  it('caps output cleanly at <= 220 characters on large scripts while prioritizing acronyms and camelCase', () => {
    const rareTerms = Array.from({ length: 40 }, (_, i) => `CustomBrand${i}API`).join(' ')
    const scriptText = `The first sentence. This second sentence. ${rareTerms}`
    const prompt = buildWhisperPrompt({ projectName: 'AlphaLaunch', scriptText })
    expect(prompt).toBeDefined()
    expect(prompt!.length).toBeLessThanOrEqual(220)
    expect(prompt!).toContain('AlphaLaunch')
    expect(prompt!).toContain('CustomBrand0API')
    expect(prompt!).not.toMatch(/\bThe\b/)
  })
})

describe('alignWordsToScript', () => {
  it('matches misheard/abbreviated words like "dom" -> "DOME," while locking adjacent anchors and preserving script casing/punctuation', () => {
    const whisperWords: WhisperWord[] = [
      { word: 'Welcome', start: 0.01, end: 0.49 },
      { word: 'to', start: 0.49, end: 0.63 },
      { word: 'DOM,', start: 0.63, end: 0.89 },
      { word: 'where', start: 1.14, end: 1.32 },
      { word: 'code', start: 1.41, end: 1.61 },
      { word: 'draws', start: 1.61, end: 1.91 },
      { word: 'every', start: 1.96, end: 2.23 },
      { word: 'frame.', start: 2.34, end: 2.68 },
    ]
    const script = 'Welcome to DOME, where code draws every frame.'

    const aligned = alignWordsToScript(whisperWords, script, 2.75)
    expect(aligned).toEqual([
      { word: 'Welcome', start: 0.01, end: 0.49 },
      { word: 'to', start: 0.49, end: 0.63 },
      { word: 'DOME,', start: 0.63, end: 0.89 },
      { word: 'where', start: 1.14, end: 1.32 },
      { word: 'code', start: 1.41, end: 1.61 },
      { word: 'draws', start: 1.61, end: 1.91 },
      { word: 'every', start: 1.96, end: 2.23 },
      { word: 'frame.', start: 2.34, end: 2.68 },
    ])
  })

  it('interpolates omitted and extra-split script words monotonically between anchored boundaries', () => {
    const whisperWords: WhisperWord[] = [
      { word: 'Start', start: 0.2, end: 0.5 },
      { word: 'capecut', start: 1.5, end: 2.0 },
      { word: 'now', start: 2.1, end: 2.4 },
    ]
    // "missing" and "word" are omitted between "Start" (end 0.5) and "KapeCut" (start 1.5)
    // "is" and "live!" are trailing after "now" (end 2.4) up to totalDuration 3.0
    const script = 'Intro Start missing word KapeCut now is live!'

    const aligned = alignWordsToScript(whisperWords, script, 3.0)
    expect(aligned.map((w) => w.word)).toEqual(['Intro', 'Start', 'missing', 'word', 'KapeCut', 'now', 'is', 'live!'])

    // Anchored words keep exact spoken timings
    expect(aligned[1]).toEqual({ word: 'Start', start: 0.2, end: 0.5 })
    expect(aligned[4]).toEqual({ word: 'KapeCut', start: 1.5, end: 2.0 })
    expect(aligned[5]).toEqual({ word: 'now', start: 2.1, end: 2.4 })

    // Leading unmatched "Intro" sits in [0, 0.2]
    expect(aligned[0].start).toBe(0)
    expect(aligned[0].end).toBeCloseTo(0.2, 6)

    // Middle unmatched "missing" (7 chars) and "word" (4 chars) split [0.5, 1.5] proportionally
    expect(aligned[2].start).toBeCloseTo(0.5, 6)
    expect(aligned[2].end).toBeCloseTo(0.5 + 7 / 11, 6)
    expect(aligned[3].start).toBeCloseTo(0.5 + 7 / 11, 6)
    expect(aligned[3].end).toBeCloseTo(1.5, 6)

    // Trailing unmatched "is" (2 chars) and "live!" (4 normalized chars) split [2.4, 3.0]
    expect(aligned[6].start).toBeCloseTo(2.4, 6)
    expect(aligned[7].end).toBeCloseTo(3.0, 6)

    for (let i = 0; i < aligned.length; i++) {
      expect(aligned[i].start).toBeGreaterThanOrEqual(0)
      expect(aligned[i].end).toBeGreaterThanOrEqual(aligned[i].start)
      if (i > 0) expect(aligned[i].start).toBeGreaterThanOrEqual(aligned[i - 1].start)
    }
  })

  it('distributes proportionally across [0, totalDuration] when whisperWords is empty and returns [] for blank script', () => {
    expect(alignWordsToScript([], '   \n\t  ', 5)).toEqual([])
    const aligned = alignWordsToScript([], 'Alpha BetaGamma', 3.0)
    expect(aligned.map((w) => w.word)).toEqual(['Alpha', 'BetaGamma'])
    expect(aligned[0].start).toBe(0)
    expect(aligned[0].end).toBeCloseTo((3.0 * 5) / 14, 6)
    expect(aligned[1].start).toBeCloseTo((3.0 * 5) / 14, 6)
    expect(aligned[1].end).toBeCloseTo(3.0, 6)
  })
})

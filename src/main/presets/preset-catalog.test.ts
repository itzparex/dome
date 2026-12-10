import { describe, expect, it } from 'vitest'
import {
  CAPTION_PRESETS,
  CAPTION_PRESET_CHOICES,
  ENTRANCE_PRESETS,
  FRAMING_PRESETS,
  FRAMING_PRESET_CHOICES,
  MOTION_DIRECTIONS,
  MOTION_PRESETS,
  MOTION_PRESET_CHOICES,
  PRESET_CATALOG,
  contrastRatio,
  parseColor,
} from './preset-catalog'

describe('preset-catalog — 3-role composable Tier 1 preset catalog', () => {
  it('defines the exact 3 preset roles and allowed preset names', () => {
    expect(CAPTION_PRESETS).toEqual([
      'pop',
      'highlight',
      'karaoke',
      'kinetic-stack',
      'keyword-emphasis',
      'editorial',
    ])
    expect(ENTRANCE_PRESETS).toEqual(['slide-snap', 'spring-scale', 'pop'])
    expect(MOTION_DIRECTIONS).toEqual(['up', 'down', 'left', 'right'])
    expect(MOTION_PRESETS).toEqual(['slide-snap', 'spring-scale', 'pop', 'punch-in'])
    expect(FRAMING_PRESETS).toEqual(['punch-in-zoom', 'callout-pill', 'punch-in-callout', 'none'])

    expect(CAPTION_PRESET_CHOICES).toEqual(['auto', ...CAPTION_PRESETS])
    expect(MOTION_PRESET_CHOICES).toEqual(['auto', ...ENTRANCE_PRESETS, 'none'])
    expect(FRAMING_PRESET_CHOICES).toEqual(['auto', ...FRAMING_PRESETS])

    expect(Object.keys(PRESET_CATALOG)).toEqual(['caption', 'entrance', 'framing'])
    expect(Object.keys(PRESET_CATALOG.caption)).toEqual([...CAPTION_PRESETS])
    expect(Object.keys(PRESET_CATALOG.entrance)).toEqual([...ENTRANCE_PRESETS])
    expect(Object.keys(PRESET_CATALOG.framing)).toEqual(['callout-pill', 'punch-in-zoom', 'trimStart'])
  })

  it('parses #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(), and rgba() and computes WCAG contrast accurately', () => {
    expect(parseColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 })
    expect(parseColor('#12100e')).toEqual({ r: 18, g: 16, b: 14, a: 1 })
    expect(parseColor('#f0a726cc')).toEqual({ r: 240, g: 167, b: 38, a: 0xcc / 255 })
    expect(parseColor('rgb(244, 239, 230)')).toEqual({ r: 244, g: 239, b: 230, a: 1 })
    expect(parseColor('rgba(21, 18, 15, 0.94)')).toEqual({ r: 21, g: 18, b: 15, a: 0.94 })
    expect(parseColor('rgb(21 18 15 / 50%)')).toEqual({ r: 21, g: 18, b: 15, a: 0.5 })
    expect(parseColor('not-a-color')).toBeNull()

    const white = parseColor('#ffffff')!
    const black = parseColor('#000000')!
    const ink = parseColor('#12100e')!
    const subtleDark = parseColor('#1c1814')!
    const amber = parseColor('#f0a726')!

    expect(contrastRatio(white, black)).toBeCloseTo(21, 2)
    expect(contrastRatio(amber, ink)).toBeGreaterThan(8)
    expect(contrastRatio(subtleDark, ink)).toBeLessThan(1.5)
  })
})

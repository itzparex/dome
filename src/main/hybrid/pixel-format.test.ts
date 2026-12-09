import { describe, expect, it } from 'vitest'
import { mapPixelFormat, type HybridPixFmt } from './pixel-format'

describe('mapPixelFormat', () => {
  it('maps BGRA and RGBA to ffmpeg rawvideo pixel formats', () => {
    const bgra: HybridPixFmt = mapPixelFormat('BGRA')
    const rgba: HybridPixFmt = mapPixelFormat('RGBA')
    expect(bgra).toBe('bgra')
    expect(rgba).toBe('rgba')
  })

  it('fails closed on unsupported, lowercase, empty, or nullish formats', () => {
    const unsupported = ['BGRX', 'RGBX', 'I420', 'NV12', 'bgra', 'rgba', '', null, undefined] as const
    for (const bad of unsupported) {
      expect(() => mapPixelFormat(bad)).toThrow(
        `Unsupported VideoFrame format ${JSON.stringify(bad)} (expected BGRA or RGBA with alpha)`,
      )
    }
  })
})

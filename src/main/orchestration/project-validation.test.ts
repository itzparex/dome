import { describe, expect, it, vi } from 'vitest'
import type { AssetsManifest } from '../doctor/doctor'
import { validateScene, type Scene } from '../../renderer/scene-schema/scene-schema'
import { validateProjectScenes } from './project-validation'

const scene = (id: string, w: number, h: number): Scene => ({
  version: 1,
  id,
  duration: 2,
  size: { w, h },
  primitives: [
    {
      id: `${id}-text`,
      kind: 'text',
      from: 0,
      to: 2,
      props: { text: 'hello', x: 100, y: 100, size: 32, color: '#ffffff' },
    },
  ],
})

const manifest = (w = 1920, h = 1080): AssetsManifest => ({
  version: 1,
  project: { size: { w, h }, fps: 30 },
  media: [],
  missing: [],
  tools: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
})

describe('validateProjectScenes', () => {
  it('produces the manifest before reading Scenes and passes the produced manifest through unchanged', async () => {
    const produced = manifest()
    const reads: unknown[] = []

    const result = await validateProjectScenes({
      dir: '/project',
      produceManifest: async () => produced,
      readScenes: async (_dir, incoming) => {
        reads.push(incoming)
        return [scene('intro', 1920, 1080)]
      },
      validate: validateScene,
    })

    expect(reads).toEqual([produced])
    expect(result).toEqual({ ok: true, manifest: produced, validated: 1 })
  })

  it('derives SceneContext.size solely from the manifest design size', async () => {
    const produced = manifest(1920, 1080)
    const sizes: { w: number; h: number }[] = []

    const result = await validateProjectScenes({
      dir: '/project',
      produceManifest: async () => produced,
      readScenes: async () => [scene('intro', 1920, 1080), scene('wrong', 1080, 1920)],
      validate: (value, ctx) => {
        sizes.push(ctx.size)
        return validateScene(value, ctx)
      },
    })

    expect(result).toMatchObject({
      ok: false,
      exitCode: 1,
      failures: [
        {
          scene: 'wrong',
          path: 'size',
          code: 'size_mismatch',
          message: 'scene: size must equal the Project Design size 1920×1080',
        },
      ],
    })
    expect(sizes).toEqual([
      { w: 1920, h: 1080 },
      { w: 1920, h: 1080 },
    ])
  })

  it('returns exit 2 and reads nothing when no manifest is available', async () => {
    const readScenes = vi.fn(async () => [scene('intro', 1920, 1080)])
    const validate = vi.fn(validateScene)

    const result = await validateProjectScenes({
      dir: '/project',
      produceManifest: async () => null,
      readScenes,
      validate,
    })

    expect(result).toEqual({ ok: false, exitCode: 2, reason: 'manifest-missing' })
    expect(readScenes).not.toHaveBeenCalled()
    expect(validate).not.toHaveBeenCalled()
  })

  it('propagates a producer throw as the producer error, never as exit 2', async () => {
    const boom = new Error('corrupt.mp4: ffprobe could not read the file')
    const readScenes = vi.fn(async () => [scene('intro', 1920, 1080)])

    await expect(
      validateProjectScenes({
        dir: '/project',
        produceManifest: async () => {
          throw boom
        },
        readScenes,
        validate: validateScene,
      }),
    ).rejects.toBe(boom)
    expect(readScenes).not.toHaveBeenCalled()
  })

  it('collects every error per Scene and keeps validating the rest', async () => {
    const produced = manifest()

    const result = await validateProjectScenes({
      dir: '/project',
      produceManifest: async () => produced,
      readScenes: async () => [
        { id: 'broken-a' },
        { id: 'ok' },
      ],
      validate: (value) =>
        (value as { id: string }).id === 'broken-a'
          ? {
              ok: false,
              errors: [
                { path: 'size', code: 'size_mismatch', message: 'first' },
                { path: 'primitives', code: 'bad_primitives', message: 'second' },
              ],
            }
          : { ok: true, value: value as Scene },
    })

    expect(result).toEqual({
      ok: false,
      exitCode: 1,
      failures: [
        { scene: 'broken-a', path: 'size', code: 'size_mismatch', message: 'first' },
        { scene: 'broken-a', path: 'primitives', code: 'bad_primitives', message: 'second' },
      ],
    })
  })

  it('returns exit 0 and the Scene count when every Scene validates', async () => {
    const produced = manifest()

    const result = await validateProjectScenes({
      dir: '/project',
      produceManifest: async () => produced,
      readScenes: async () => [scene('one', 1920, 1080), scene('two', 1920, 1080)],
      validate: validateScene,
    })

    expect(result).toEqual({ ok: true, manifest: produced, validated: 2 })
  })

  it('labels an unidentifiable Scene as <unnamed>', async () => {
    const result = await validateProjectScenes({
      dir: '/project',
      produceManifest: async () => manifest(),
      readScenes: async () => [42],
      validate: validateScene,
    })

    expect(result).toMatchObject({
      ok: false,
      exitCode: 1,
      failures: [{ scene: '<unnamed>', path: '', code: 'not_object' }],
    })
  })
})
import { scaleSize, type Size } from '../viewer/project'

// Each Export resolution names the short side of the video.
const SHORT_SIDES = [['720p', 720], ['1080p', 1080], ['1440p', 1440], ['4K', 2160]] as const

export type ExportResolution = Size & { label: string; scale: number; unsupported?: string }

export const DEFAULT_RESOLUTION = '1080p'

/** Every Export resolution for this Design size and fps; `unsupported` says unsupported this machine cannot encode one. */
export function exportResolutions(size: Size, fps: number, canEncode: (w: number, h: number, fps: number) => Promise<boolean>) {
  return Promise.all(
    SHORT_SIDES.map(async ([label, side]): Promise<ExportResolution> => {
      const scale = side / Math.min(size.w, size.h)
      const { w, h } = scaleSize(size, scale)
      const ok = await canEncode(w, h, fps).catch(() => false)
      return { label, scale, w, h, unsupported: ok ? undefined : 'not on this machine' }
    }),
  )
}

/** True when at least one Scene in `scenes` is a Tier 1 `.json` Scene. */
export function hasTier1Scenes(scenes: readonly string[]): boolean {
  return scenes.some((s) => typeof s === 'string' && s.toLowerCase().endsWith('.json'))
}

/** Single-resolution Export picker option for Tier 1 `.json` Projects, locked to the Plan size (A11). */
export async function planResolutions(
  size: Size,
  fps: number,
  canEncode: (w: number, h: number, fps: number) => Promise<boolean>,
): Promise<ExportResolution[]> {
  const ok = await canEncode(size.w, size.h, fps).catch(() => false)
  return [
    {
      label: `${Math.min(size.w, size.h)}p`,
      scale: 1,
      w: size.w,
      h: size.h,
      unsupported: ok ? undefined : 'not on this machine',
    },
  ]
}

/** Short side in pixels for the single allowed preview proxy alongside a Plan's one output resolution (A11). */
export const PROXY_SHORT_SIDE = 540

const even = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) % 2 === 0

/** Preview proxy dimensions for `planSize`, scaling its short side to `PROXY_SHORT_SIDE` (540px). */
export function proxyResolution(planSize: Size): Size {
  return scaleSize(planSize, PROXY_SHORT_SIDE / Math.min(planSize.w, planSize.h))
}

/**
 * Enforces A11 (One Output Resolution Per Plan): `target` must match `planSize` exactly, or match
 * `proxyResolution(planSize)` when `opts?.allowProxy === true`. Fails closed on any invalid or mismatched size.
 */
export function assertSinglePlanResolution(planSize: Size, target: Size, opts?: { allowProxy?: boolean }): void {
  if (!even(planSize?.w) || !even(planSize?.h)) throw new Error('plan: size {w, h} must be positive even numbers')
  const mismatch = (got: string) => new Error(`plan: one output resolution per plan — expected ${planSize.w}x${planSize.h}, got ${got}`)
  if (!even(target?.w) || !even(target?.h)) throw mismatch(`${String(target?.w)}x${String(target?.h)}`)
  if (target.w === planSize.w && target.h === planSize.h) return
  if (opts?.allowProxy === true) {
    const proxy = proxyResolution(planSize)
    if (target.w === proxy.w && target.h === proxy.h) return
  }
  throw mismatch(`${target.w}x${target.h}`)
}

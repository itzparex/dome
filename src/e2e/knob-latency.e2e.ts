import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './launch'
import { wav } from './wav'

// C2 slice 1: the knob-latency measurement harness. The renderer's only role=slider surface today is the Timeline's
// audio-lane start sliders (main.ts laneControl), and they have two latency paths (@whatsapp2's split, verified):
//   drag  — pointermove previews by transform once |dx| >= NEAR px (below that shiftRow's target computes to 0, so
//           the row is repositioned but visibly moves none), and release commits through moveLane -> audio.edit.
//   arrow — ArrowLeft/Right call moveLane per keypress: commit and relayout immediately, no preview-then-write.
// So this probe times, per path: drag-follow = first pointermove crossing NEAR -> first visible block shift; and
// commit = input (pointerup / keydown) -> the relayout that flips aria-valuenow (lanes.replaceChildren rebuilds the
// elements, so the probe re-resolves the lane by aria-label every frame instead of holding refs). Settle (input ->
// geometry at rest again) is reported alongside as context, never folded into the latency numbers: a successful
// right-drag has no spring, and where one exists it is deliberate UX polish, not latency.
// The 1 s bar is ADVISORY in this slice (a measurement tool, per the ticket): numbers print against it and land in
// .scratch/knob-latency.json; the ticket pin can turn the bar into an assertion later. Hard expectations here are
// infrastructure only (every commit observed, the sub-NEAR control observes input but nothing moves), so a broken
// probe cannot masquerade as fast. Zero product code, zero new dependencies.

const BAR_MS = 1000
const NEAR_PX = 4 // main.ts's `const NEAR = 4`; the guard test below pins this copy against the source
const LABEL = 'tone.wav start' // the lane's aria-label: `<file> start`
const EPS_PX = 0.5 // the codebase's own "visibly moved" threshold (main.ts settles/springs use 0.5)
const TRIALS = 5

interface Ev {
  type: string
  t: number
  x: number
  key: string
}
interface S {
  t: number
  now: string | null
  left: number
}
interface Probe {
  events: Ev[]
  samples: S[]
  armed: boolean
}

/** Installs the in-page recorder: capture-phase input timestamps + an rAF sampler keyed on the lane's aria-label. */
async function installProbe(page: Page) {
  await page.evaluate((label) => {
    const w = window as unknown as { __probe?: Probe }
    const p: Probe = { events: [], samples: [], armed: false }
    w.__probe = p
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'keydown'])
      document.addEventListener(
        type,
        (e) => {
          if (!p.armed) return
          const pe = e as PointerEvent
          p.events.push({ type, t: performance.now(), x: typeof pe.clientX === 'number' ? pe.clientX : 0, key: (e as KeyboardEvent).key ?? '' })
        },
        true,
      )
    const tick = () => {
      if (!p.armed) return
      const el = [...document.querySelectorAll<HTMLElement>('#lanes .lane')].find((n) => n.getAttribute('aria-label') === label)
      p.samples.push({ t: performance.now(), now: el?.getAttribute('aria-valuenow') ?? null, left: el?.getBoundingClientRect().left ?? NaN })
      requestAnimationFrame(tick)
    }
    p.armed = true
    requestAnimationFrame(tick)
  }, LABEL)
}

const dump = (page: Page) => page.evaluate(() => (window as unknown as { __probe: Probe }).__probe)

/** Three-second scenes and a 1 s tone from 0 s: long enough that a 150 px drag spans several Frames at any window size. */
function project() {
  const dir = join(tmpdir(), `dome-knob-latency-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'KnobLatency', size: { w: 108, h: 192 }, fps: 30, scenes: ['a.html'], audio: [{ file: 'tone.wav', start: 0 }] }))
  writeFileSync(join(dir, 'a.html'), '<canvas id="c" width="108" height="192"></canvas><script>window.TOTAL = 3; window.renderAt = () => {}</script>')
  writeFileSync(join(dir, 'tone.wav'), wav(1))
  return dir
}

// --- analysis (pure): the drive order is known, so events parse into five drag groups, one jiggle group, five arrows

const groupsOf = (evs: Ev[]) => {
  const groups: Ev[][] = []
  for (const e of evs) {
    if (e.type === 'keydown') continue // arrows belong to the focus path, never inside a drag group
    if (e.type === 'pointerdown') groups.push([e])
    else if (groups.length) groups[groups.length - 1].push(e)
  }
  return groups
}

/** drag-follow: NEAR-crossing move -> first sampled shift of the block from its at-rest position. */
function dragFollow(g: Ev[], samples: S[]) {
  const down = g.find((e) => e.type === 'pointerdown')!
  const cross = g.find((e) => e.type === 'pointermove' && Math.abs(e.x - down.x) >= NEAR_PX)
  if (!cross) throw new Error('probe bug: no pointermove crossed NEAR — the drive never became a drag')
  const base = [...samples].reverse().find((s) => s.t < down.t && !Number.isNaN(s.left))
  if (!base) throw new Error('probe bug: no at-rest sample before pointerdown')
  const visible = samples.find((s) => s.t >= cross.t && Math.abs(s.left - base.left) >= EPS_PX)
  return { cross_ms: +(cross.t - down.t).toFixed(1), follow_ms: visible ? +(visible.t - cross.t).toFixed(1) : null }
}

/** commit: input timestamp -> first sampled aria-valuenow flip (the relayout after audio.edit's save await). */
function commitFrom(inputT: number, v0: number, samples: S[]) {
  const flip = samples.find((s) => s.t >= inputT && s.now !== null && Number(s.now) !== v0)
  return flip ? +(flip.t - inputT).toFixed(1) : null
}

/** settle context: input -> geometry quiet (within EPS_PX for 5 straight frames) again. */
function settleFrom(inputT: number, samples: S[]) {
  const after = samples.filter((s) => s.t >= inputT && !Number.isNaN(s.left))
  for (let i = 4; i < after.length; i++)
    if (after.slice(i - 4, i + 1).every((s) => Math.abs(s.left - after[i].left) < EPS_PX)) return +(after[i].t - inputT).toFixed(1)
  return null
}

test.describe.configure({ mode: 'serial' })

test('times both lane-slider paths against the 1 s bar', async () => {
  const dir = project()
  const { app, page } = await launch({ project: dir })
  const perTrial: Record<string, unknown>[] = []
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(page.locator('#lanes .lane > svg')).toHaveCount(1) // tone.wav decoded
    // A small screen opens the window narrower: measure the track only once it fills the view (same wait as timeline-motion, #29).
    await expect
      .poll(() =>
        page.locator('#tl-scroll').evaluate((el) => {
          const [width, pad] = [document.getElementById('tl-track')?.getBoundingClientRect().width, parseFloat(getComputedStyle(el).paddingLeft)]
          return width ? Math.abs(width - (el.clientWidth - 2 * pad)) : NaN
        }),
      )
      .toBeLessThan(1)
    await installProbe(page)
    await page.waitForTimeout(250) // at-rest baseline samples

    const lane = page.locator(`#lanes .lane[aria-label="${LABEL}"]`)
    const startOf = async () => Number(await lane.getAttribute('aria-valuenow'))
    const boxOf = async () => (await lane.boundingBox())!
    const jsonStart = async () => JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')).audio[0].start as number

    // Drag path, five trials: grab at rest, 10 steps of 15 px (every step past NEAR), release.
    for (let i = 0; i < TRIALS; i++) {
      const v0 = await startOf()
      const b = await boxOf()
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
      await page.mouse.down()
      for (let s = 1; s <= 10; s++) await page.mouse.move(b.x + b.width / 2 + s * 15, b.y + b.height / 2)
      await page.mouse.up()
      await expect.poll(startOf, { timeout: 5_000 }).not.toBe(v0) // commit observed before measuring
      await expect.poll(jsonStart, { timeout: 5_000 }).toBe(await startOf()) // the commit reached disk
      perTrial.push({ trial: `drag-${i + 1}`, v0 })
      await page.waitForTimeout(300) // springs/layout quiet before the next grab
    }

    // Control: a sub-NEAR jiggle must register as input yet move nothing — a dead probe cannot pass as fast.
    {
      const v0 = await startOf()
      const b = await boxOf()
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
      await page.mouse.down()
      for (const dx of [2, 0, 2, -2, 0]) await page.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2)
      await page.mouse.up()
      await page.waitForTimeout(300)
      perTrial.push({ trial: 'jiggle-control', v0 })
    }

    // Arrow path, five trials: focus without pointer events, one ArrowRight each.
    for (let i = 0; i < TRIALS; i++) {
      const v0 = await startOf()
      await lane.focus()
      await page.keyboard.press('ArrowRight')
      await expect.poll(startOf, { timeout: 5_000 }).not.toBe(v0)
      await expect.poll(jsonStart, { timeout: 5_000 }).toBe(await startOf())
      perTrial.push({ trial: `arrow-${i + 1}`, v0 })
      await page.waitForTimeout(300)
    }

    const probe = (await dump(page)) as Probe
    await page.evaluate(() => ((window as unknown as { __probe: Probe }).__probe.armed = false))

    // Parse the known drive order out of the event log.
    const groups = groupsOf(probe.events)
    expect(groups).toHaveLength(TRIALS + 1) // five drags + the jiggle control
    const keys = probe.events.filter((e) => e.type === 'keydown' && e.key === 'ArrowRight')
    expect(keys).toHaveLength(TRIALS)
    const drags = groups.slice(0, TRIALS).map((g, i) => ({ g, rec: perTrial[i] as { v0: number } }))
    const jiggle = groups[TRIALS]

    const stats = (xs: (number | null)[]) => {
      const ok = xs.filter((x): x is number => x !== null).sort((a, b) => a - b)
      return { n: ok.length, median_ms: ok[Math.floor(ok.length / 2)] ?? null, max_ms: ok.at(-1) ?? null }
    }
    const follow = drags.map(({ g }) => dragFollow(g, probe.samples))
    const commitRelease = drags.map(({ g, rec }) => commitFrom(g.find((e) => e.type === 'pointerup')!.t, rec.v0, probe.samples))
    const settleRelease = drags.map(({ g }) => settleFrom(g.find((e) => e.type === 'pointerup')!.t, probe.samples))
    const commitArrow = keys.map((e, i) => commitFrom(e.t, (perTrial[TRIALS + 1 + i] as { v0: number }).v0, probe.samples))

    // The control: input was seen, yet nothing moved and nothing committed.
    const jiggleSeen = jiggle.some((e) => e.type === 'pointermove' && Math.abs(e.x - jiggle[0].x) > 0)
    const jBase = [...probe.samples].reverse().find((s) => s.t < jiggle[0].t && !Number.isNaN(s.left))!
    const jiggleWindow = probe.samples.filter((s) => s.t >= jiggle[0].t && s.t <= (jiggle.find((e) => e.type === 'pointerup')?.t ?? Infinity) + 200)
    const jiggleMoved = jiggleWindow.some((s) => Math.abs(s.left - jBase.left) >= EPS_PX)
    const jiggleCommitted = jiggleWindow.some((s) => s.now !== null && Number(s.now) !== (perTrial[TRIALS] as { v0: number }).v0)
    expect(jiggleSeen && !jiggleMoved && !jiggleCommitted, 'sub-NEAR jiggle must register as input but move and commit nothing').toBe(true)

    const report = {
      bar_ms: BAR_MS,
      near_px: NEAR_PX,
      machine: `${process.platform} ${process.arch} / node ${process.version}`,
      paths: {
        'drag-follow (NEAR crossing -> visible shift)': { ...stats(follow.map((f) => f.follow_ms)), crossing_to_release_ms: stats(follow.map((f) => f.cross_ms)) },
        'commit-release (pointerup -> valuenow flip)': stats(commitRelease),
        'commit-arrow (keydown -> valuenow flip)': stats(commitArrow),
        'settle-release (context, not latency)': stats(settleRelease),
      },
      per_trial: perTrial.map((r, i) => ({ ...r, follow_ms: follow[i]?.follow_ms ?? null, commit_ms: i < TRIALS ? commitRelease[i] : i < TRIALS + 1 ? null : commitArrow[i - TRIALS - 1] })),
    }
    mkdirSync('.scratch', { recursive: true })
    writeFileSync('.scratch/knob-latency.json', JSON.stringify(report, null, 2))
    for (const [path, s] of Object.entries(report.paths))
      console.log(`${path}: median ${s.median_ms ?? '—'} ms, max ${s.max_ms ?? '—'} ms, n=${s.n} — vs ${BAR_MS} ms bar: ${s.max_ms !== null && s.max_ms < BAR_MS ? 'PASS' : 'REF'}`)

    // Infrastructure guards only: every observed number is real and nothing is wedged. The bar stays advisory.
    for (const s of [...commitRelease, ...commitArrow]) expect(s, 'a commit was never observed').not.toBeNull()
    for (const f of follow) expect(f.follow_ms, 'a visible shift was never sampled').not.toBeNull()
    expect(Math.max(...commitRelease.filter((x): x is number => x !== null), ...commitArrow.filter((x): x is number => x !== null))).toBeLessThan(5_000)
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

test('the harness NEAR copy matches main.ts', () => {
  const src = readFileSync(join(process.cwd(), 'src/renderer/main.ts'), 'utf8')
  const m = src.match(/const NEAR = (\d+)/)
  expect(m, 'main.ts no longer defines `const NEAR = <digits>` — update knob-latency.e2e.ts').toBeTruthy()
  expect(Number(m![1])).toBe(NEAR_PX)
})

interface ReviewProbeEv {
  type: string
  t: number
  x: number
  key: string
  val: string
}

interface ReviewProbeSample {
  t: number
  val: string
  checksum: number
}

interface ReviewProbe {
  events: ReviewProbeEv[]
  samples: ReviewProbeSample[]
  armed: boolean
}

test('times Review Gate structured scene-knob drag and arrow paths against the 1 s bar', async () => {
  const dir = join(tmpdir(), `dome-review-knob-latency-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=#d9534f:size=360x640:rate=30:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'ultrafast',
      join(dir, 'clip.mp4'),
    ],
    { stdio: 'pipe', timeout: 30_000 },
  )
  writeFileSync(join(dir, 'vo-intro.wav'), wav(4))
  writeFileSync(
    join(dir, 'scene-1.html'),
    '<canvas id="c" width="1080" height="1920"></canvas><script>window.TOTAL=3;window.renderAt=()=>{}</script>',
  )
  writeFileSync(
    join(dir, 'project.json'),
    JSON.stringify({
      name: 'ReviewKnobLatency',
      size: { w: 1080, h: 1920 },
      fps: 30,
      scenes: ['scene-1.html'],
      audio: [{ file: 'vo-intro.wav', start: 0 }],
    }),
  )

  const { app, page } = await launch({ project: dir })
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.locator('#review-open').click()
    await expect(page.locator('#review-panel')).toBeVisible()
    await expect(page.locator('#review-frames .review-frame-btn')).toHaveCount(2)
    await page.waitForTimeout(250) // allow initial sprite image decode & preview paint to settle

    await page.evaluate(() => {
      const w = window as unknown as { __reviewProbe?: ReviewProbe }
      const p: ReviewProbe = { events: [], samples: [], armed: true }
      w.__reviewProbe = p
      const slider = document.getElementById('review-caption-y') as HTMLInputElement
      const preview = document.getElementById('review-preview') as HTMLCanvasElement
      const checksum = () => {
        const data = preview.getContext('2d')!.getImageData(0, 0, preview.width, preview.height).data
        let h = 2166136261
        for (let i = 0; i < data.length; i += 32) {
          h ^= data[i] + (data[i + 1] << 8) + (data[i + 2] << 16)
          h = Math.imul(h, 16777619)
        }
        return h >>> 0
      }
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'input', 'keydown']) {
        slider.addEventListener(
          type,
          (e) => {
            if (!p.armed) return
            const pe = e as PointerEvent
            p.events.push({
              type,
              t: performance.now(),
              x: typeof pe.clientX === 'number' ? pe.clientX : 0,
              key: (e as KeyboardEvent).key ?? '',
              val: slider.value,
            })
          },
          true,
        )
      }
      const tick = () => {
        if (!p.armed) return
        p.samples.push({ t: performance.now(), val: slider.value, checksum: checksum() })
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    await page.waitForTimeout(200)

    const slider = page.locator('#review-caption-y')
    const valOf = () => slider.inputValue()
    const dragFollowMs: number[] = []
    const dragCommitMs: number[] = []
    const arrowFollowMs: number[] = []

    const dragTrials: Array<{ v0: string; downT?: number; firstInputT?: number; upT?: number; baseSum?: number; vEnd?: string }> = []
    for (let i = 0; i < TRIALS; i++) {
      const v0 = await valOf()
      const b = (await slider.boundingBox())!
      const fromRatio = i % 2 === 0 ? 0.25 : 0.75
      const toRatio = i % 2 === 0 ? 0.75 : 0.25
      const y = b.y + b.height / 2
      await page.mouse.move(b.x + b.width * fromRatio, y)
      await page.mouse.down()
      for (let s = 1; s <= 10; s++) {
        await page.mouse.move(b.x + b.width * (fromRatio + ((toRatio - fromRatio) * s) / 10), y)
      }
      await page.mouse.up()
      await expect.poll(valOf, { timeout: 5_000 }).not.toBe(v0)
      const vEnd = await valOf()
      dragTrials.push({ v0, vEnd })
      await page.waitForTimeout(150)
    }

    const arrowTrials: Array<{ v0: string; vEnd?: string }> = []
    for (let i = 0; i < TRIALS; i++) {
      const v0 = await valOf()
      await slider.focus()
      await page.keyboard.press(i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft')
      await expect.poll(valOf, { timeout: 5_000 }).not.toBe(v0)
      arrowTrials.push({ v0, vEnd: await valOf() })
      await page.waitForTimeout(150)
    }

    const probe = await page.evaluate(() => {
      const p = (window as unknown as { __reviewProbe: ReviewProbe }).__reviewProbe
      p.armed = false
      return p
    })

    // Partition drag groups (pointerdown .. pointerup) and keydown arrow events
    const dragGroups: ReviewProbeEv[][] = []
    for (const e of probe.events) {
      if (e.type === 'keydown') continue
      if (e.type === 'pointerdown') dragGroups.push([e])
      else if (dragGroups.length && dragGroups[dragGroups.length - 1].at(-1)?.type !== 'pointerup') {
        dragGroups[dragGroups.length - 1].push(e)
      }
    }
    const keyEvents = probe.events.filter((e) => e.type === 'keydown' && (e.key === 'ArrowRight' || e.key === 'ArrowLeft'))
    expect(dragGroups).toHaveLength(TRIALS)
    expect(keyEvents).toHaveLength(TRIALS)

    for (let i = 0; i < TRIALS; i++) {
      const g = dragGroups[i]
      const down = g.find((e) => e.type === 'pointerdown')!
      const up = g.find((e) => e.type === 'pointerup')!
      const baseSample = [...probe.samples].reverse().find((s) => s.t < down.t)!
      const firstChange = g.find((e) => e.type === 'input' && e.val !== baseSample.val) ?? g.find((e) => e.type === 'pointermove')!
      const firstPaint = probe.samples.find((s) => s.t >= firstChange.t && s.checksum !== baseSample.checksum)
      expect(firstPaint, `drag ${i + 1} never repainted #review-preview`).toBeDefined()
      dragFollowMs.push(+(firstPaint!.t - firstChange.t).toFixed(1))

      const finalSample = probe.samples.find((s) => s.t >= up.t && s.val === dragTrials[i].vEnd && s.checksum !== baseSample.checksum)
      expect(finalSample, `drag ${i + 1} never committed settled canvas frame`).toBeDefined()
      dragCommitMs.push(+(finalSample!.t - up.t).toFixed(1))
    }

    for (let i = 0; i < TRIALS; i++) {
      const ev = keyEvents[i]
      const baseSample = [...probe.samples].reverse().find((s) => s.t < ev.t)!
      const paint = probe.samples.find((s) => s.t >= ev.t && s.val === arrowTrials[i].vEnd && s.checksum !== baseSample.checksum)
      expect(paint, `arrow ${i + 1} never repainted #review-preview`).toBeDefined()
      arrowFollowMs.push(+(paint!.t - ev.t).toFixed(1))
    }

    const stats = (xs: number[]) => {
      const sorted = [...xs].sort((a, b) => a - b)
      return { n: sorted.length, median_ms: sorted[Math.floor(sorted.length / 2)] ?? null, max_ms: sorted.at(-1) ?? null }
    }

    const reviewStats = {
      'review-knob-drag-follow (captionY input -> preview pixels)': stats(dragFollowMs),
      'review-knob-commit-release (pointerup -> settled preview pixels)': stats(dragCommitMs),
      'review-knob-arrow (keydown -> preview pixels)': stats(arrowFollowMs),
    }
    for (const [label, s] of Object.entries(reviewStats)) {
      console.log(`${label}: median ${s.median_ms} ms, max ${s.max_ms} ms, n=${s.n} — vs ${BAR_MS} ms bar: ${s.max_ms !== null && s.max_ms < BAR_MS ? 'PASS' : 'FAIL'}`)
      expect(s.max_ms).not.toBeNull()
      expect(s.max_ms!).toBeLessThan(BAR_MS)
    }

    mkdirSync('.scratch', { recursive: true })
    let existing: Record<string, unknown> = { bar_ms: BAR_MS, near_px: NEAR_PX, paths: {} }
    if (existsSync('.scratch/knob-latency.json')) {
      try {
        existing = JSON.parse(readFileSync('.scratch/knob-latency.json', 'utf8')) as Record<string, unknown>
      } catch {
        // overwrite unreadable scratch file
      }
    }
    const existingPaths = (existing.paths as Record<string, unknown> | undefined) ?? {}
    writeFileSync(
      '.scratch/knob-latency.json',
      JSON.stringify(
        {
          ...existing,
          paths: { ...existingPaths, ...reviewStats },
          review_knob: {
            bar_ms: BAR_MS,
            drag_follow_ms: dragFollowMs,
            commit_release_ms: dragCommitMs,
            arrow_ms: arrowFollowMs,
            stats: reviewStats,
          },
        },
        null,
        2,
      ),
    )
  } finally {
    await app.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { measureSourceOnsetMs, verifyWaveformSync } from '../main/hybrid/waveform-sync'
import { answerSave, launch } from './launch'

const MAX_BUFFER = 64 * 1024 * 1024

const fixturesDir = join(__dirname, 'fixtures')
const speech1Fixture = join(fixturesDir, 'vo-c4-speech-1.wav')
const speech2Fixture = join(fixturesDir, 'vo-c4-speech-2.wav')

const ffmpeg = (args: string[]) =>
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], {
    timeout: 60_000,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  })

function probe(file: string): { streams: Array<{ codec_type: string; codec_name: string; width?: number; height?: number; nb_read_frames?: string }>; format: { duration?: string } } {
  return JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
    }),
  )
}

function pixelAt(file: string, frame: number, x: number, y: number): [number, number, number] {
  // Even 2x2 crop required for yuv420p chroma sampling alignment
  const cx = x - (x % 2)
  const cy = y - (y % 2)
  const raw = ffmpeg([
    '-i', file,
    '-vf', `select=eq(n\\,${frame}),crop=2:2:${cx}:${cy}`,
    '-frames:v', '1',
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-',
  ])
  expect(raw.length).toBeGreaterThanOrEqual(3)
  return [raw[0]!, raw[1]!, raw[2]!]
}

const isBlue = (px: [number, number, number]) => px[2] > 200 && px[0] < 45 && px[1] < 45
const isAmber = (px: [number, number, number]) => px[0] > 200 && px[1] > 125 && px[1] < 205 && px[2] < 75

test('C4: exported MP4 spoken voiceovers match timeline waveform and caption transitions within +/- 1 frame', async () => {
  test.setTimeout(180_000)
  const dir = mkdtempSync(join(tmpdir(), 'dome-c4-sync-'))
  const outDir = mkdtempSync(join(tmpdir(), 'dome-c4-out-'))
  const out1080 = join(outDir, 'c4-waveform-sync.mp4')

  try {
    const src1Info = await measureSourceOnsetMs(speech1Fixture)
    const src2Info = await measureSourceOnsetMs(speech2Fixture)
    expect(src1Info.onsetMs).not.toBeNull()
    expect(src2Info.onsetMs).not.toBeNull()
    expect(src1Info.meanVolumeDb).toBeGreaterThan(-30)
    expect(src2Info.meanVolumeDb).toBeGreaterThan(-30)

    const onset1Sec = src1Info.onsetMs! / 1000
    const onset2Sec = src2Info.onsetMs! / 1000
    const start1Sec = 0.8
    const start2Sec = 3.4

    copyFileSync(speech1Fixture, join(dir, 'vo-c4-speech-1.wav'))
    copyFileSync(speech2Fixture, join(dir, 'vo-c4-speech-2.wav'))

    // 6.0 s solid blue 1080x1920 @ 30 fps footage (180 frames)
    ffmpeg([
      '-f', 'lavfi',
      '-i', 'color=c=0x0000ff:s=1080x1920:r=30:d=6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '18',
      join(dir, 'base.mp4'),
    ])

    // Transparent Tier 1 overlay whose bottom caption bar turns amber rgb(240, 167, 38) on
    // [0.80 + onset1Sec, 3.0) and [3.40 + onset2Sec, 5.8).
    writeFileSync(
      join(dir, 'captions.json'),
      JSON.stringify({
        version: 1,
        id: 'c4-captions',
        duration: 6,
        size: { w: 1080, h: 1920 },
        primitives: [
          {
            id: 'transparent-base',
            kind: 'rect',
            from: 0,
            to: 6,
            props: { x: 0, y: 0, w: 1080, h: 1920, fill: 'rgba(0, 0, 0, 0)' },
          },
          {
            id: 'caption-1',
            kind: 'group',
            from: start1Sec + onset1Sec,
            to: 3.0,
            props: {
              children: [
                { id: 'bar-1', kind: 'rect', props: { x: 80, y: 1560, w: 920, h: 200, fill: 'rgb(240, 167, 38)' } },
                { id: 'txt-1', kind: 'text', props: { text: 'And so my fellow Americans,', x: 110, y: 1640, size: 48, color: '#111111' } },
              ],
            },
          },
          {
            id: 'caption-2',
            kind: 'group',
            from: start2Sec + onset2Sec,
            to: 5.8,
            props: {
              children: [
                { id: 'bar-2', kind: 'rect', props: { x: 80, y: 1560, w: 920, h: 200, fill: 'rgb(240, 167, 38)' } },
                { id: 'txt-2', kind: 'text', props: { text: 'Laying plans.', x: 110, y: 1640, size: 48, color: '#111111' } },
              ],
            },
          },
        ],
      }),
    )

    writeFileSync(
      join(dir, 'project.json'),
      JSON.stringify({
        name: 'C4WaveformSync',
        size: { w: 1080, h: 1920 },
        fps: 30,
        footage: 'base.mp4',
        scenes: ['captions.json'],
        audio: [
          { file: 'vo-c4-speech-1.wav', start: start1Sec, volume: 1 },
          { file: 'vo-c4-speech-2.wav', start: start2Sec, volume: 1 },
        ],
      }),
    )

    const { app, page } = await launch({ project: dir, onLaunch: answerSave(out1080) })
    try {
      await expect(page.locator('#resolution')).toHaveValue('1080p')
      await page.locator('#export').click()
      await expect(page.locator('#export-status')).toHaveText(/^Exported /, { timeout: 90_000 })
      expect(existsSync(out1080)).toBe(true)
    } finally {
      await app.close()
    }

    const info = probe(out1080)
    expect(info.streams.find((s) => s.codec_type === 'video')?.nb_read_frames).toBe('180')
    expect(info.streams.some((s) => s.codec_type === 'audio' && s.codec_name === 'aac')).toBe(true)

    const report = await verifyWaveformSync({
      mp4Path: out1080,
      fps: 30,
      clips: [
        { file: speech1Fixture, label: 'vo-c4-speech-1.wav', startSec: start1Sec, volume: 1 },
        { file: speech2Fixture, label: 'vo-c4-speech-2.wav', startSec: start2Sec, volume: 1 },
      ],
    })

    expect(report.ok, `Waveform sync failures: ${report.failures.join('; ')}`).toBe(true)
    expect(report.meanVolumeDb).toBeGreaterThan(-35)
    expect(report.results).toHaveLength(2)

    for (const r of report.results) {
      expect(r.ok).toBe(true)
      expect(r.onsetDriftMs).not.toBeNull()
      expect(Math.abs(r.onsetDriftMs!)).toBeLessThanOrEqual(33.34)
      expect(Math.abs(r.xcorrLagMs)).toBeLessThanOrEqual(33.34)
      expect(Math.abs(r.xcorrLagFrames)).toBeLessThanOrEqual(1)
      expect(r.xcorrPeak).toBeGreaterThanOrEqual(0.85)
    }

    // Visual caption bar sync vs measured audio onset frame: sample onsetFrame - 2 (blue) vs onsetFrame + 1 (amber)
    const visualSync = report.results.map((r) => {
      const audioOnsetFrame = Math.round((r.measuredOnsetMs! / 1000) * 30)
      const preFrame = Math.max(0, audioOnsetFrame - 2)
      const postFrame = Math.min(179, audioOnsetFrame + 1)
      const prePx = pixelAt(out1080, preFrame, 540, 1590)
      const postPx = pixelAt(out1080, postFrame, 540, 1590)
      expect(isBlue(prePx), `${r.label} preFrame ${preFrame} expected blue, got ${prePx}`).toBe(true)
      expect(isAmber(postPx), `${r.label} postFrame ${postFrame} expected amber, got ${postPx}`).toBe(true)

      let visualOnsetFrame: number | null = null
      for (let f = preFrame; f <= postFrame; f++) {
        if (isAmber(pixelAt(out1080, f, 540, 1590))) {
          visualOnsetFrame = f
          break
        }
      }
      expect(visualOnsetFrame).not.toBeNull()
      const avFrameDelta = visualOnsetFrame! - audioOnsetFrame
      expect(Math.abs(avFrameDelta)).toBeLessThanOrEqual(1)
      return {
        label: r.label,
        audioOnsetFrame,
        preFrame,
        preRgb: prePx,
        postFrame,
        postRgb: postPx,
        visualOnsetFrame,
        avFrameDelta,
      }
    })

    // Negative control: verifyWaveformSync must fail closed when checked against +70 ms shifted start times
    const negativeControl = await verifyWaveformSync({
      mp4Path: out1080,
      fps: 30,
      clips: [
        { file: speech1Fixture, label: 'vo-c4-speech-1.wav', startSec: start1Sec + 0.07, volume: 1 },
        { file: speech2Fixture, label: 'vo-c4-speech-2.wav', startSec: start2Sec + 0.07, volume: 1 },
      ],
    })
    expect(negativeControl.ok).toBe(false)
    expect(negativeControl.failures.length).toBeGreaterThan(0)

    const customProofDir = process.env.DOME_PROOF_DIR?.trim()
    const proofOut = customProofDir
      ? join(customProofDir, 'c4-waveform-sync-metrics.json')
      : join(outDir, 'c4-waveform-sync-metrics.json')
    mkdirSync(dirname(proofOut), { recursive: true })
    writeFileSync(
      proofOut,
      JSON.stringify(
        {
          recordedAt: new Date().toISOString(),
          fps: 30,
          durationSec: 6,
          totalFrames: 180,
          toleranceMs: report.toleranceMs,
          report,
          visualSync,
          negativeControlPlus70ms: {
            ok: negativeControl.ok,
            failures: negativeControl.failures,
            results: negativeControl.results.map((r) => ({
              label: r.label,
              onsetDriftMs: r.onsetDriftMs,
              xcorrLagMs: r.xcorrLagMs,
              xcorrLagFrames: r.xcorrLagFrames,
              xcorrPeak: r.xcorrPeak,
            })),
          },
        },
        null,
        2,
      ) + '\n',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

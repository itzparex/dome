import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { audioFiltergraph, type AudioInput } from '../mix'
import { measureSourceOnsetMs, verifyWaveformSync } from './waveform-sync'

const skipFfmpeg = !process.env.CI && !!spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error

const fixturesDir = fileURLToPath(new URL('../../e2e/fixtures', import.meta.url))
const speech1 = join(fixturesDir, 'vo-c4-speech-1.wav')
const speech2 = join(fixturesDir, 'vo-c4-speech-2.wav')

const ff = (args: string[]) =>
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], {
    windowsHide: true,
    stdio: 'pipe',
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  })

describe.skipIf(skipFfmpeg)('verifyWaveformSync', () => {
  let dir: string
  let alignedMp4: string
  let shiftedLateMp4: string
  let silentMp4: string
  let noAudioMp4: string
  let swappedMp4: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dome-waveform-sync-'))
    const baseVid = join(dir, 'base.mp4')
    ff(['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=30:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', baseVid])

    const muxWithFilter = (out: string, clips: AudioInput[]) => {
      ff([
        '-i', baseVid,
        ...clips.flatMap((c) => ['-i', c.path]),
        '-filter_complex', audioFiltergraph(clips, 1),
        '-map', '0:v', '-map', '[mix]',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest',
        out,
      ])
    }

    alignedMp4 = join(dir, 'aligned.mp4')
    muxWithFilter(alignedMp4, [
      { file: 'vo-c4-speech-1.wav', path: speech1, start: 0.8, volume: 1 },
      { file: 'vo-c4-speech-2.wav', path: speech2, start: 3.4, volume: 1 },
    ])

    // Deliberately shift clip 1 late by +67 ms (~2 frames @ 30 fps)
    shiftedLateMp4 = join(dir, 'shifted-late-67ms.mp4')
    muxWithFilter(shiftedLateMp4, [
      { file: 'vo-c4-speech-1.wav', path: speech1, start: 0.867, volume: 1 },
      { file: 'vo-c4-speech-2.wav', path: speech2, start: 3.4, volume: 1 },
    ])

    // Silent audio track via anullsrc
    silentMp4 = join(dir, 'silent.mp4')
    ff([
      '-i', baseVid,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-map', '0:v', '-map', '1:a',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-shortest',
      silentMp4,
    ])

    // Video-only MP4 (missing audio stream)
    noAudioMp4 = baseVid

    // Swapped audio track (speech2 placed where speech1 is expected)
    swappedMp4 = join(dir, 'swapped.mp4')
    muxWithFilter(swappedMp4, [
      { file: 'vo-c4-speech-2.wav', path: speech2, start: 0.8, volume: 1 },
    ])
  }, 60_000)

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('passes when real spoken voiceovers are muxed at scheduled timestamps within <= 1 frame at 30 fps', async () => {
    const res = await verifyWaveformSync({
      mp4Path: alignedMp4,
      fps: 30,
      clips: [
        { file: speech1, startSec: 0.8, volume: 1 },
        { file: speech2, startSec: 3.4, volume: 1 },
      ],
    })

    expect(res.ok).toBe(true)
    expect(res.failures).toEqual([])
    expect(res.meanVolumeDb).toBeGreaterThan(-35)
    expect(res.maxVolumeDb).toBeGreaterThan(-15)
    expect(res.results).toHaveLength(2)

    for (const clip of res.results) {
      expect(clip.ok).toBe(true)
      expect(clip.sourceOnsetMs).toBeGreaterThanOrEqual(40)
      expect(clip.sourceOnsetMs).toBeLessThanOrEqual(110)
      expect(clip.measuredOnsetMs).not.toBeNull()
      expect(clip.onsetDriftMs).not.toBeNull()
      expect(Math.abs(clip.onsetDriftMs!)).toBeLessThanOrEqual(33.34)
      expect(Math.abs(clip.xcorrLagMs)).toBeLessThanOrEqual(33.34)
      expect(Math.abs(clip.xcorrLagFrames)).toBeLessThanOrEqual(1)
      expect(clip.xcorrPeak).toBeGreaterThanOrEqual(0.85)
    }
  }, 30_000)

  it('fails closed on silent audio (anullsrc)', async () => {
    const res = await verifyWaveformSync({
      mp4Path: silentMp4,
      fps: 30,
      clips: [{ file: speech1, startSec: 0.8 }],
    })

    expect(res.ok).toBe(false)
    expect(res.meanVolumeDb).toBeLessThanOrEqual(-40)
    expect(res.failures.length).toBeGreaterThan(0)
  }, 30_000)

  it('fails closed on missing audio stream', async () => {
    const res = await verifyWaveformSync({
      mp4Path: noAudioMp4,
      fps: 30,
      clips: [{ file: speech1, startSec: 0.8 }],
    })

    expect(res.ok).toBe(false)
    expect(res.failures.some((f) => /audio stream|no audio/i.test(f))).toBe(true)
  }, 30_000)

  it('fails closed on +67 ms (~2 frames at 30 fps) delayed audio and -67 ms early shift', async () => {
    const lateRes = await verifyWaveformSync({
      mp4Path: shiftedLateMp4,
      fps: 30,
      clips: [
        { file: speech1, startSec: 0.8, volume: 1 },
        { file: speech2, startSec: 3.4, volume: 1 },
      ],
    })
    expect(lateRes.ok).toBe(false)
    expect(lateRes.results[0]!.ok).toBe(false)
    expect(lateRes.results[0]!.onsetDriftMs).toBeGreaterThan(50)
    expect(lateRes.results[0]!.xcorrLagMs).toBeGreaterThan(50)
    expect(lateRes.results[0]!.xcorrLagFrames).toBeGreaterThan(1)
    expect(lateRes.results[1]!.ok).toBe(true)
    expect(lateRes.failures.length).toBeGreaterThan(0)

    const earlyRes = await verifyWaveformSync({
      mp4Path: alignedMp4,
      fps: 30,
      clips: [
        { file: speech1, startSec: 0.867, volume: 1 },
        { file: speech2, startSec: 3.4, volume: 1 },
      ],
    })
    expect(earlyRes.ok).toBe(false)
    expect(earlyRes.results[0]!.ok).toBe(false)
    expect(earlyRes.results[0]!.onsetDriftMs).toBeLessThan(-50)
    expect(earlyRes.results[0]!.xcorrLagMs).toBeLessThan(-50)
    expect(earlyRes.results[0]!.xcorrLagFrames).toBeLessThan(-1)
  }, 30_000)

  it('fails closed on uncorrelated / wrong audio clip and missing inputs', async () => {
    const wrongRes = await verifyWaveformSync({
      mp4Path: swappedMp4,
      fps: 30,
      clips: [{ file: speech1, startSec: 0.8 }],
    })
    expect(wrongRes.ok).toBe(false)
    expect(wrongRes.failures.length).toBeGreaterThan(0)

    const emptyClips = await verifyWaveformSync({
      mp4Path: alignedMp4,
      fps: 30,
      clips: [],
    })
    expect(emptyClips.ok).toBe(false)
    expect(emptyClips.failures.length).toBeGreaterThan(0)

    const missingMp4 = await verifyWaveformSync({
      mp4Path: join(dir, 'does-not-exist.mp4'),
      fps: 30,
      clips: [{ file: speech1, startSec: 0.8 }],
    })
    expect(missingMp4.ok).toBe(false)
    expect(missingMp4.failures.length).toBeGreaterThan(0)
  }, 30_000)

  it('measures clean speech onset and volume on both public domain voiceover fixtures', async () => {
    const s1 = await measureSourceOnsetMs(speech1)
    const s2 = await measureSourceOnsetMs(speech2)
    expect(s1.meanVolumeDb).toBeGreaterThan(-30)
    expect(s2.meanVolumeDb).toBeGreaterThan(-30)
    expect(s1.onsetMs).toBeGreaterThanOrEqual(40)
    expect(s1.onsetMs).toBeLessThanOrEqual(100)
    expect(s2.onsetMs).toBeGreaterThanOrEqual(40)
    expect(s2.onsetMs).toBeLessThanOrEqual(100)
  }, 30_000)
})

// Step 0 spike: 10 s vertical (1080x1920) with a screen-share clip, a caption and a VO track.
// Ingest -> proxy -> Chromium RGBA frames -> one ffmpeg filtergraph -> MP4, with numbers printed.
// Not production code: this is the measurement the ADR and Step 2 would otherwise guess at.
// SUPERSEDED by spike-hybrid.mjs: this one measures Chromium <video> seeking, not the
// FFmpeg-base + RGBA-overlay architecture. Its timings must not back the ADR.
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { join } from 'node:path'
import { chromium } from 'playwright'

const dir = process.argv[2] ?? 'spike/step0/out'
const frames = join(dir, 'frames')
const FPS = 30
const SECONDS = 10
const N = FPS * SECONDS
mkdirSync(frames, { recursive: true })
rmSync(join(dir, 'screen.mp4'), { force: true })
rmSync(join(dir, 'vo.wav'), { force: true })
rmSync(join(dir, 'step0.mp4'), { force: true })

// 1. Sources: a 10 s vertical "screen share" and a VO track with a silent gap, so the mix has something to do.
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', `testsrc2=size=1080x1920:rate=${FPS}:duration=${SECONDS}`,
  '-vf', 'drawbox=x=60:y=60:w=960:h=1800:color=0x224466@0.35:t=10',
  '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', join(dir, 'screen.mp4'),
])
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'sine=frequency=320:duration=4',
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:duration=10',
  '-filter_complex', '[0:a][1:a]amix=inputs=2:duration=longest[a]', '-map', '[a]', '-c:a', 'pcm_s16le', join(dir, 'vo.wav'),
])

// 2. The Scene: same contract a scene author writes. renderAt(t) draws the clip and the caption.
writeFileSync(join(dir, 'scene.html'), `<!doctype html><canvas id="c" width="1080" height="1920"></canvas>
<video id="v" src="screen.mp4" muted playsinline preload="auto"></video>
<script>
const c = document.getElementById('c'), x = c.getContext('2d'), v = document.getElementById('v')
window.TOTAL = ${SECONDS}
window.seek = (t) => new Promise((res) => { if (v.readyState >= 2) { v.currentTime = t; v.onseeked = () => res() } else v.onloadeddata = () => { v.currentTime = t; v.onseeked = () => res() } })
window.renderAt = (t) => {
  x.fillStyle = '#111'; x.fillRect(0, 0, 1080, 1920)
  x.drawImage(v, 0, 0, 1080, 1920)
  x.fillStyle = 'rgba(0,0,0,0.55)'; x.fillRect(0, 1680, 1080, 240)
  x.fillStyle = '#fff'; x.font = '600 54px system-ui'; x.fillText('Step 0: screen share + caption + VO', 80, 1790)
  x.fillStyle = '#8f8'; x.font = '40px system-ui'; x.fillText(t.toFixed(2) + 's', 80, 1870)
}
window.ready = true
</script>`)

// 3. Serve it so the video asset is a real fetch, then render every frame in Chromium.
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') { res.writeHead(204); return res.end() }
  const file = join(dir, decodeURIComponent(req.url === '/' ? '/scene.html' : req.url))
  try {
    const buf = readFileSync(file)
    const range = req.headers.range
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      const start = m[1] ? Number(m[1]) : 0
      const end = m[2] ? Number(m[2]) : buf.length - 1
      res.writeHead(206, { 'content-type': file.endsWith('.mp4') ? 'video/mp4' : 'text/html', 'content-range': `bytes ${start}-${end}/${buf.length}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes' })
      return res.end(buf.subarray(start, end + 1))
    }
    res.writeHead(200, { 'content-type': file.endsWith('.mp4') ? 'video/mp4' : 'text/html', 'accept-ranges': 'bytes', 'content-length': buf.length })
    res.end(buf)
  } catch { if (!res.headersSent) res.writeHead(404); res.end() }
}).listen(0)
const port = server.address().port
const launch = (o) => chromium.launch(o).catch((e) => { throw e })
const browser = await (async () => {
  for (const channel of ['chrome', 'msedge']) {
    const b = await chromium.launch({ channel }).catch(() => null)
    if (b) return b
  }
  return chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
})()
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } })
const t0 = Date.now()
await page.goto(`http://127.0.0.1:${port}/scene.html`)
await page.waitForFunction(() => window.ready)
await page.waitForFunction(() => document.getElementById('v').readyState >= 2, null, { timeout: 20000 })

const shot = page.locator('#c')
const perFrame = [], renderOnly = [], shotOnly = []
for (let i = 0; i < N; i++) {
  const a = Date.now()
  await page.evaluate((t) => window.seek(t), i / FPS)
  const b = Date.now()
  await page.evaluate((t) => window.renderAt(t), i / FPS)
  const c = Date.now()
  await shot.screenshot({ path: join(frames, String(i).padStart(4, '0') + '.png') })
  const d = Date.now()
  renderOnly.push(c - b)
  shotOnly.push(d - c)
  perFrame.push(d - a)
}
const renderMs = perFrame.reduce((s, n) => s + n, 0) / perFrame.length
const encodeStart = Date.now()
// 4. One ffmpeg pass: frames + VO, single filtergraph (audio gain), H.264 + AAC.
const ff = spawn('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-framerate', String(FPS), '-i', join(frames, '%04d.png'),
  '-i', join(dir, 'vo.wav'),
  '-filter_complex', '[1:a]volume=1.0,alimiter=limit=0.95[a]',
  '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-shortest', join(dir, 'step0.mp4'),
])
await new Promise((res, rej) => { ff.on('close', (code) => (code === 0 ? res() : rej(new Error('ffmpeg ' + code)))) })
const encodeMs = Date.now() - encodeStart
await browser.close()
server.close()

const probe = (f) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_name,width,height,r_frame_rate', '-of', 'default=nw=1', f]).toString()
console.log(JSON.stringify({
  frames: N,
  renderAvgMs: +renderMs.toFixed(1),
  renderAtOnlyAvgMs: +(renderOnly.reduce((s, n) => s + n, 0) / N).toFixed(1),
  screenshotOnlyAvgMs: +(shotOnly.reduce((s, n) => s + n, 0) / N).toFixed(1),
  p95FrameMs: +perFrame.sort((a, b) => a - b)[Math.floor(N * 0.95)].toFixed(1),
  renderTotalS: +((Date.now() - t0) / 1000).toFixed(1),
  encodeMs,
  encodeS: +(encodeMs / 1000).toFixed(1),
  mp4: probe(join(dir, 'step0.mp4')).trim().split('\n'),
}, null, 2))
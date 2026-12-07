// Step 0 HYBRID spike: FFmpeg base (footage) + Chromium RGBA overlay frames + one ffmpeg
// overlay filtergraph -> MP4. Supersedes spike.mjs, which measured Chromium <video>
// seeking — the path the locked spec bans — so its timings don't describe the architecture.
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { chromium } from 'playwright'

const dir = process.argv[2] ?? 'spike/step0/out-hybrid'
const frames = join(dir, 'overlays')
const FPS = 30, SECONDS = 10, N = FPS * SECONDS

const ff = (args) => execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args])
const probe = (f) => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_name,width,height,nb_frames', '-of', 'default=nw=1', f]).toString()

rmSync(dir, { recursive: true, force: true })
mkdirSync(frames, { recursive: true })

// 1. Footage stand-in + VO, and a 540p proxy of each — the preview path we'd actually ship.
ff(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=10', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', join(dir, 'footage.mp4')])
ff(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:duration=10', '-c:a', 'pcm_s16le', join(dir, 'vo.wav')])
ff(['-i', join(dir, 'footage.mp4'), '-vf', 'scale=540:960', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', join(dir, 'footage-540.mp4')])

// 2. The overlay layer only: transparent canvas, no <video>, no base. Same renderAt(t) contract.
writeFileSync(join(dir, 'overlay.html'), `<!doctype html><canvas id="c" width="1080" height="1920"></canvas>
<script>
const c = document.getElementById('c'), x = c.getContext('2d')
window.TOTAL = ${SECONDS}
window.renderAt = (t) => {
  x.clearRect(0, 0, 1080, 1920)                     // transparent, not opaque
  const cap = (t >= 2 && t < 6) ? 'Caption one: share the tab, not the desktop'
    : (t >= 7 && t < 9) ? 'Caption two: second line of copy' : null
  if (cap) {
    x.fillStyle = 'rgba(0,0,0,0.55)'; x.fillRect(0, 1680, 1080, 240)
    x.fillStyle = '#fff'; x.font = '600 54px system-ui'; x.fillText(cap, 80, 1790)
  }
  x.fillStyle = 'rgba(140,255,180,0.9)'; x.font = '40px system-ui'; x.fillText(t.toFixed(2) + 's', 80, 1870)
}
window.ready = true
</script>`)

const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') { res.writeHead(204); return res.end() }
  const file = join(dir, decodeURIComponent(req.url === '/' ? '/overlay.html' : req.url))
  try { res.writeHead(200, { 'content-type': 'text/html' }); res.end(readFileSync(file)) }
  catch { res.writeHead(404); res.end() }
}).listen(0)
const port = server.address().port

const browser = await (async () => {
  for (const channel of ['chrome', 'msedge']) {
    const b = await chromium.launch({ channel }).catch(() => null)
    if (b) return b
  }
  return chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
})()
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } })
const t0 = Date.now()
await page.goto(`http://127.0.0.1:${port}/overlay.html`)
await page.waitForFunction(() => window.ready)

const shot = page.locator('#c')
const renderOnly = [], shotOnly = [], perFrame = []
for (let i = 0; i < N; i++) {
  const a = Date.now()
  await page.evaluate((t) => window.renderAt(t), i / FPS)
  const b = Date.now()
  await shot.screenshot({ path: join(frames, String(i).padStart(4, '0') + '.png'), omitBackground: true })
  const d = Date.now()
  renderOnly.push(b - a); shotOnly.push(d - b); perFrame.push(d - a)
}
const avg = (s) => +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(1)
const p95 = +(perFrame.sort((a, b) => a - b)[Math.floor(N * 0.95)]).toFixed(1)

// 3. Same filtergraph, two resolutions: 1080 export and 540 proxy.
const encode = (foot, out, w, h, crf) => new Promise((res, rej) => {
  const t = Date.now()
  const f = spawn('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', foot,
    '-framerate', String(FPS), '-start_number', '0', '-i', join(frames, '%04d.png'),
    '-i', join(dir, 'vo.wav'),
    '-filter_complex',
      `[0:v]scale=${w}:${h},setsar=1[base];[1:v]scale=${w}:${h},setsar=1[ov];[base][ov]overlay=0:0:format=auto,format=yuv420p[v];` +
      `[2:a]volume=1.0,alimiter=limit=0.95[a]`,
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-shortest', out,
  ])
  f.on('close', (code) => (code === 0 ? res(Date.now() - t) : rej(new Error('ffmpeg ' + code))))
})
const exportMs = await encode(join(dir, 'footage.mp4'), join(dir, 'hybrid-1080.mp4'), 1080, 1920, 20)
const proxyMs = await encode(join(dir, 'footage.mp4'), join(dir, 'hybrid-540.mp4'), 540, 960, 28)

// Proxy parity: same graph at 540 vs 1080 downscaled to 540. This is the number the ADR wants.
const pr = spawnSync('ffmpeg', ['-hide_banner', '-i', join(dir, 'hybrid-1080.mp4'), '-i', join(dir, 'hybrid-540.mp4'),
  '-filter_complex', '[0:v]scale=540:960,psnr', '-f', 'null', '-'], { encoding: 'utf8' })
const psnr = ((pr.stderr ?? '') + (pr.stdout ?? '')).match(/average:([\d.inf]+)/)?.[1]

await browser.close()
server.close()
console.log(JSON.stringify({
  frames: N,
  renderOnlyAvgMs: avg(renderOnly), screenshotOnlyAvgMs: avg(shotOnly), p95FrameMs: p95,
  chromiumTotalS: +((Date.now() - t0) / 1000).toFixed(1),
  exportMs, proxyMs, psnr540: psnr,
  export: probe(join(dir, 'hybrid-1080.mp4')).trim().split('\n'),
  proxy: probe(join(dir, 'hybrid-540.mp4')).trim().split('\n'),
}, null, 2))
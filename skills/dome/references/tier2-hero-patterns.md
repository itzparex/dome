# Tier 2 Hero Patterns (`<= 2` Scenes Cap)

Read this file **only** when spending one of your `<= 2` Tier 2 escape-hatch slots (`.js`, `.mjs`, or `.html`). Keep `~85%+` of Scenes as Tier 1 `.json`; exceeding 2 Tier 2 Scenes fails closed (`tier2_limit_exceeded`).

## Hard Sandbox & Contract Rules

- **Sandbox (`dome-scene://scene`):** Zero host DOM/bridge access (`window.parent`, `window.top`, `window.dome` are isolated). Zero external network requests (offline CSP — no CDNs, Google Fonts, or remote `fetch`). Every asset path (`loadImage`, `openVideo`, `domeVideo`) MUST stay inside the Project folder with forward slashes (`no /`, `\`, `..`, symlinks, or `.dome/`).
- **`.js` / `.mjs` module contract (preferred):** Export `duration` (or `TOTAL`), `renderFrame(ctx, state)` (`state = { t, frame, fps, duration, progress, width, height, scale, data }`), optional `setup(init)` (`{ width, height, scale, fps, duration, loadImage, openVideo }` — always `const v = init.openVideo('clip.mp4'); await v.ready`), and optional `EVENTS = [{ name, t }]`.
- **`.html` contract (for WebGL / `three.js`):** `<canvas id="c">`, `window.TOTAL`, `window.renderAt(t)` (or `window.renderFrame(ctx, state)`), `window.ready` (`<= 15 s`), `?t=` and `?scale=` support. Keep `?v=` cache-busting on shared scripts.

---

## 1. Animated Counter (`.mjs`)

Deterministic hero stat reveal that climbs smoothly and holds its settled metric for the tail `0.7 s` so `(frameCount - 1) / fps` captures the complete number cleanly.

```js
export const duration = 3.0
export const EVENTS = [{ name: 'counter-lock', t: 2.1 }]

const clamp01 = (x) => Math.max(0, Math.min(1, x))
const easeOut = (x) => 1 - Math.pow(1 - clamp01(x), 4)

export function renderFrame(ctx, state) {
  const { t, width, height } = state
  const ramp = easeOut((t - 0.25) / 1.85)
  const value = Math.round(12400 * ramp).toLocaleString('en-US')
  const badgeSlide = easeOut(t / 0.35)

  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, width, height)

  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#38bdf8'
  ctx.font = '700 32px Geist, system-ui, sans-serif'
  ctx.globalAlpha = badgeSlide
  ctx.fillText('ACTIVE TEAMS', width * 0.5, height * 0.41 + (1 - badgeSlide) * 20)

  ctx.globalAlpha = 1
  ctx.fillStyle = '#f8fafc'
  ctx.font = '800 132px Geist, system-ui, sans-serif'
  ctx.fillText(`${value}+`, width * 0.5, height * 0.5)
}
```

---

## 2. Before/After Diagonal Wipe (`.mjs`)

Compares two aligned screenshots or video frames across an angled split that sweeps smoothly across `t`.

```js
export const duration = 3.4
export const EVENTS = [{ name: 'wipe-mid', t: 1.7 }]

let beforeImg
let afterImg
const clamp01 = (x) => Math.max(0, Math.min(1, x))
const easeInOut = (x) => {
  const u = clamp01(x)
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2
}

export async function setup(init) {
  beforeImg = await init.loadImage('before.png')
  afterImg = await init.loadImage('after.png')
}

export function renderFrame(ctx, state) {
  const { t, width, height } = state
  const box = { x: Math.round(width * 0.1), y: Math.round(height * 0.24), w: Math.round(width * 0.8), h: Math.round(height * 0.48) }
  const split = easeInOut((t - 0.45) / 2.1)
  const slant = 90
  const xCut = box.x - slant + split * (box.w + slant * 2)

  ctx.fillStyle = '#12100e'
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(beforeImg, box.x, box.y, box.w, box.h)

  ctx.save()
  ctx.beginPath()
  ctx.moveTo(box.x, box.y)
  ctx.lineTo(xCut + slant, box.y)
  ctx.lineTo(xCut - slant, box.y + box.h)
  ctx.lineTo(box.x, box.y + box.h)
  ctx.closePath()
  ctx.clip()
  ctx.drawImage(afterImg, box.x, box.y, box.w, box.h)
  ctx.restore()

  ctx.strokeStyle = '#f0a726'
  ctx.lineWidth = 6
  ctx.beginPath()
  ctx.moveTo(xCut + slant, box.y)
  ctx.lineTo(xCut - slant, box.y + box.h)
  ctx.stroke()
}
```

---

## 3. `three.js` 3D Tilted Browser Card (`.html`)

Copy the offline MIT `three.js` + `GLTFLoader` vendor bundle into `<project>/vendor/` via `node <this skill folder>/render-3d.mjs --project <project folder> --copy-vendor` — **zero remote CDN URLs** (`dome-scene://scene` CSP blocks all network traffic). For custom CAD `.glb` models, hinged devices, and exploded views, read [sculta-3d-recipes.md](sculta-3d-recipes.md).

```html
<!doctype html>
<html>
  <head><meta charset="UTF-8" /></head>
  <body style="margin:0;background:#0f172a">
    <canvas id="c" width="1080" height="1920"></canvas>
    <script src="vendor/three-gltf.bundle.js"></script>
    <script>
      const c = document.getElementById('c')
      const W = 1080, H = 1920
      const q = new URLSearchParams(location.search)
      const k = Number(q.get('scale')) > 0 ? Number(q.get('scale')) : 1
      c.width = 2 * Math.round((W * k) / 2)
      c.height = 2 * Math.round((H * k) / 2)

      window.TOTAL = 3.2
      const renderer = new THREE.WebGLRenderer({ canvas: c, alpha: true, antialias: true, preserveDrawingBuffer: true })
      renderer.setSize(c.width, c.height, false)

      const scene = new THREE.Scene()
      const camera = new THREE.PerspectiveCamera(34, W / H, 0.1, 100)
      camera.position.set(0, 0, 5.4)

      scene.add(new THREE.AmbientLight(0xffffff, 0.9))
      const key = new THREE.DirectionalLight(0x38bdf8, 1.3)
      key.position.set(2.5, 3, 4)
      scene.add(key)

      let card
      window.ready = new Promise((resolve, reject) => {
        new THREE.TextureLoader().load('ui-card.png', (tex) => {
          tex.colorSpace = THREE.SRGBColorSpace
          card = new THREE.Mesh(
            new THREE.BoxGeometry(2.6, 1.62, 0.08),
            [
              new THREE.MeshStandardMaterial({ color: 0x1e293b }),
              new THREE.MeshStandardMaterial({ color: 0x1e293b }),
              new THREE.MeshStandardMaterial({ color: 0x1e293b }),
              new THREE.MeshStandardMaterial({ color: 0x1e293b }),
              new THREE.MeshStandardMaterial({ map: tex, roughness: 0.35 }),
              new THREE.MeshStandardMaterial({ color: 0x0f172a }),
            ],
          )
          scene.add(card)
          Promise.resolve(document.fonts.ready).then(resolve, reject)
        }, undefined, reject)
      })

      window.renderAt = (t) => {
        const u = Math.min(1, Math.max(0, t / window.TOTAL))
        const ease = 1 - Math.pow(1 - Math.min(1, t / 1.1), 3)
        card.rotation.y = -0.35 + ease * 0.5 + Math.sin(u * Math.PI) * 0.12
        card.rotation.x = 0.18 - ease * 0.12
        renderer.render(scene, camera)
      }

      if (q.has('t')) window.ready.then(() => window.renderAt(Number(q.get('t')) || 0))
    </script>
  </body>
</html>
```

---

## 4. Waveform Visualizer (`.mjs`)

Deterministic multi-bar capsule spectrum driven strictly by `state.t` and pre-computed energy envelopes (no runtime `AudioContext` decode delays), sized cleanly inside `9:16` safe zone (`x 90..890, y 260..1420`).

```js
export const duration = 3.2
const ENVELOPE = [0.22, 0.48, 0.85, 0.72, 0.95, 0.64, 0.4, 0.78, 0.9, 0.55, 0.32, 0.68]

export function renderFrame(ctx, state) {
  const { t, width, height } = state
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, width, height)

  const bars = 24
  const areaW = Math.min(720, width * 0.68)
  const startX = (width - areaW) / 2
  const slotW = areaW / bars
  const barW = Math.max(8, Math.round(slotW * 0.56))
  const midY = height * 0.56
  const maxH = Math.min(260, height * 0.16)

  for (let i = 0; i < bars; i++) {
    const envIdx = Math.floor((t / duration) * ENVELOPE.length + i * 0.25) % ENVELOPE.length
    const pulse = 0.25 + 0.75 * Math.abs(Math.sin(t * 7.2 + i * 0.55)) * ENVELOPE[envIdx]
    const h = Math.max(18, Math.round(maxH * pulse))
    const x = startX + i * slotW + (slotW - barW) / 2
    ctx.fillStyle = i % 3 === 0 ? '#38bdf8' : '#e2e8f0'
    ctx.beginPath()
    ctx.roundRect(x, midY - h / 2, barW, h, barW / 2)
    ctx.fill()
  }
}
```

---

## 5. Studio Specular Sweep & Grounded Reflection (`three.js` `.html`, MIT `cpp-3d-styles` adapted)

Sweeps a warm key + cool rim light across a metallic enamel bevel slab (`metalness: 0.78, roughness: 0.24`) above a grounded floor (`roughness: 0.42`) and subtle lower bounce plane:

```html
<!doctype html>
<html>
<head><meta charset="UTF-8" /></head>
<body style="margin:0;background:#12161c">
<canvas id="c" width="1920" height="1080"></canvas>
<script src="vendor/three-gltf.bundle.js"></script>
<script>
const c = document.getElementById('c'), W = 1920, H = 1080, q = new URLSearchParams(location.search)
const k = Number(q.get('scale')) > 0 ? Number(q.get('scale')) : 1
c.width = 2 * Math.round((W * k) / 2); c.height = 2 * Math.round((H * k) / 2)
window.TOTAL = 3.2
const renderer = new THREE.WebGLRenderer({ canvas: c, alpha: true, antialias: true, preserveDrawingBuffer: true })
renderer.setSize(c.width, c.height, false)
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(34, W / H, 0.1, 100)
camera.position.set(0, 0.55, 5.2); camera.lookAt(0, -0.05, 0)
scene.add(new THREE.AmbientLight(0xdbeafe, 0.35))
const key = new THREE.DirectionalLight(0xffe0a3, 2.4); scene.add(key)
const rim = new THREE.DirectionalLight(0x6495ed, 1.25); rim.position.set(-3.2, 1.6, -2.6); scene.add(rim)
const s = new THREE.Shape(), hw = 1.3, hh = 0.72, r = 0.14
s.moveTo(-hw + r, -hh); s.lineTo(hw - r, -hh); s.quadraticCurveTo(hw, -hh, hw, -hh + r)
s.lineTo(hw, hh - r); s.quadraticCurveTo(hw, hh, hw - r, hh); s.lineTo(-hw + r, hh)
s.quadraticCurveTo(-hw, hh, -hw, hh - r); s.lineTo(-hw, -hh + r); s.quadraticCurveTo(-hw, -hh, -hw + r, -hh)
const geo = new THREE.ExtrudeGeometry(s, { depth: 0.08, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 3 })
geo.center()
const slab = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.78, roughness: 0.24 }))
scene.add(slab)
const floor = new THREE.Mesh(new THREE.PlaneGeometry(10, 6), new THREE.MeshStandardMaterial({ color: 0x12161c, metalness: 0.4, roughness: 0.42 }))
floor.rotation.x = -Math.PI / 2; floor.position.y = -0.98; scene.add(floor)
const bounce = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 0.7), new THREE.MeshStandardMaterial({ color: 0x263244, metalness: 0.65, roughness: 0.42, transparent: true, opacity: 0.35 }))
bounce.rotation.x = -Math.PI / 2; bounce.position.y = -0.975; scene.add(bounce)
window.ready = Promise.resolve(document.fonts.ready)
window.renderAt = (t) => {
  const u = Math.min(1, Math.max(0, t / window.TOTAL)), ease = 1 - Math.pow(1 - u, 3)
  key.position.set(-3.4 + ease * 6.8, 2.6, 3.2)
  slab.rotation.y = -0.22 + ease * 0.38
  bounce.position.x = slab.rotation.y * 0.35
  renderer.render(scene, camera)
}
if (q.has('t')) window.ready.then(() => window.renderAt(Number(q.get('t')) || 0))
</script>
</body>
</html>
```

- **`Single Motion-Proof Check`:** Every Tier 2 hero Scene MUST verify one concrete physical detail across `>= 3` `--at=` timestamps (e.g., `check-scenes.mjs <dir> <stills> --at=0.4,1.6,2.8`) confirming the specular sweep crosses the bevel without flat plastic lighting or visual clutter.

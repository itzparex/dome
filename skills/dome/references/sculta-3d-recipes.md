# Sculta 3D + Three.js Studio Recipes (DOME)

Read this playbook **only** when the Project folder contains `.glb`/`.stl`/`.obj` assets or the brief truly benefits from hard-surface 3D props, product enclosures, architecture, or exploded mechanical views.

---

## 1. "Earn Your 3D" Taste Gate

Every 3D beat must earn its screen time and obey DOME's `<= 2` Tier 2 cap:

| Project `style` / Brief | 3D Allowance | Rules & Composition Strategy |
|---|---|---|
| `aroll-broll-captions` (human talking-head + B-roll) | **0% 3D** | Never force 3D CAD props into talking-head cuts. Keep faces, B-roll, and captions clean in Tier 1 `.json`. |
| `kinetic-typography` (voice / music only) | **Stay 2D** | Keep bold 2D typography and `Waveform Visualizer` unless the script explicitly explains a physical mechanism or object. |
| `screen-share-promo` (app recording / Website URL) | **0–1 hero beat max** | Use 3D at most once (e.g., a hinged device opening with `site-scroll.mp4` or `site-hero.png` on a **dedicated flat `16:9` `THREE.PlaneGeometry` child mesh inside the lid pivot** — **never** map UI screenshots onto boolean-unwrapped `unwrap()` UVs!). Cut immediately to flat 2D `punch-in` UI Scenes so UI copy stays sharp. |
| Hardware / product / architecture OR `.glb`/`.stl`/`.obj` drop | **2 Live Tier-2 + Unlimited Tier-1 Cutouts** | Render crisp transparent RGBA PNG angles via `render-3d.mjs --cutout` / `--views` for unlimited Tier 1 `.json` `image` primitives (`spring-scale`, `slide-snap`, `punch-in`, `callout`). Save your `<= 2` Tier 2 `.html` slots strictly for continuous 3D rotation, hinge reveals, or exploded assemblies. |

- **Hard Forbidden List:** Never model organic humans, faces, animals, soft cloth, hair, smoke, or fluids in Sculta. Stick to hard-surface hardware, devices, brackets, enclosures, architectural massing, gears, and geometric props.

---

## 2. Zero-Step Workflow & Graceful Fallback

Run a quick silent probe before planning 3D assets:

```sh
node <this skill folder>/render-3d.mjs --probe --json
```

- **Never** ask the user to install software during a video run and **never** run `npm install` silently.
- If `scultaInstalled: false` (or `render-3d.mjs` exits `4` with `SCULTA_NOT_INSTALLED`), copy the offline Three.js vendor bundle and fall back cleanly to procedural `three-gltf.bundle.js` primitives (`BoxGeometry`, `CylinderGeometry`, `PlaneGeometry`) or Tier 1 2D Scenes:

```sh
node <this skill folder>/render-3d.mjs --project <project folder> --copy-vendor
```

- When `scultaInstalled: true`, `render-3d.mjs` runs `sculta lint --json` (failing exit `3` on `INVALID_SOLID`, `PART_INTERSECTION`, `SELF_INTERSECTION`, `OVERLAPPING_SHELLS`, `FLOATING_SHELL`, or `SCULTA_BOOLEAN_APPROXIMATE`), builds with `--strict --scene`, renders transparent RGBA PNG cutouts, and automatically copies `vendor/three-gltf.bundle.js` + `vendor/three.LICENSE.txt` whenever `--glb` succeeds.

---

## 3. The 5 Studio 3D Recipes

### Recipe A — Unlimited Tier 1 Transparent 3D Cutouts

Turn one `.sculta` assembly into multiple transparent RGBA PNG stills (`colorType === 6`) for Tier 1 `.json` `image` Scenes (remember: Tier 1 `image.props.src` supports `.png`/`.jpg`/`.webp` only — never `.svg` or `.glb`):

```sh
node <this skill folder>/render-3d.mjs --project <dir> --script device.sculta \
  --cutout assets/hero-iso.png --view iso --views iso,front,top --cutouts-dir assets/views --size 768
```

Use `assets/views/iso.png`, `assets/views/front.png`, and `assets/views/top.png` inside Tier 1 `.json` `image` primitives with `spring-scale`, `slide-snap`, `punch-in`, and `callout` overlays (`0` Tier 2 slots spent!).

### Recipe B — Hinged Device + Live Video Screen (Tier 2 `.html`)

Model the enclosure with a named lid/screen pivot in Sculta, export `--glb assets/device.glb`, then attach a flat `16:9` `THREE.PlaneGeometry` child mesh inside the lid group in `three.js` driven by `domeVideo('site-scroll.mp4')` and a `THREE.CanvasTexture`:

```html
<!doctype html>
<html>
  <head><meta charset="UTF-8" /></head>
  <body style="margin:0;background:#0f172a">
    <canvas id="c" width="1920" height="1080"></canvas>
    <script src="/dome-video.js"></script>
    <script src="vendor/three-gltf.bundle.js"></script>
    <script>
      const c = document.getElementById('c')
      const W = 1920, H = 1080, q = new URLSearchParams(location.search)
      const k = Number(q.get('scale')) > 0 ? Number(q.get('scale')) : 1
      c.width = 2 * Math.round((W * k) / 2); c.height = 2 * Math.round((H * k) / 2)
      window.TOTAL = 3.2
      const renderer = new THREE.WebGLRenderer({ canvas: c, alpha: true, antialias: true, preserveDrawingBuffer: true })
      renderer.setSize(c.width, c.height, false)
      const scene = new THREE.Scene()
      const camera = new THREE.PerspectiveCamera(34, W / H, 0.1, 50)
      camera.position.set(0, 1.3, 4.2); camera.lookAt(0, 0.25, 0)
      scene.add(new THREE.AmbientLight(0xffffff, 1.0))
      const key = new THREE.DirectionalLight(0xffffff, 1.8); key.position.set(3, 5, 4); scene.add(key)

      const vid = domeVideo('site-scroll.mp4')
      const sc = document.createElement('canvas'); sc.width = 1280; sc.height = 720
      const sctx = sc.getContext('2d')
      const screenTex = new THREE.CanvasTexture(sc)
      screenTex.colorSpace = THREE.SRGBColorSpace
      const screenPlane = new THREE.Mesh(
        new THREE.PlaneGeometry(1.6, 0.9),
        new THREE.MeshBasicMaterial({ map: screenTex }),
      )
      let lidPivot = null
      window.ready = Promise.all([
        vid.ready,
        new Promise((ok, fail) => {
          new THREE.GLTFLoader().load('assets/device.glb', (gltf) => {
            scene.add(gltf.scene)
            lidPivot = gltf.scene.getObjectByName('lid') || gltf.scene
            screenPlane.position.set(0, 0.48, 0.03) // flat 16:9 quad in front of lid
            lidPivot.add(screenPlane)
            ok()
          }, undefined, fail)
        }),
      ])
      window.renderAt = async (t) => {
        const u = Math.min(1, Math.max(0, t / 1.4))
        const ease = 1 - Math.pow(1 - u, 3)
        if (lidPivot) lidPivot.rotation.x = -1.25 + ease * 1.15
        sctx.drawImage(await vid.frameAt(t), 0, 0, sc.width, sc.height)
        screenTex.needsUpdate = true
        renderer.render(scene, camera)
      }
      if (q.has('t')) window.ready.then(() => window.renderAt(Number(q.get('t')) || 0))
    </script>
  </body>
</html>
```

### Recipe C — Exploded-View Hardware Reveal

Stack parts flush using `on(base)` in `.sculta` so `sculta lint` reports zero `PART_INTERSECTION` or `FLOATING_SHELL` findings:

```sculta
base = box(2.4, 1.6, 0.18, z0=0) | bevel(vertical, 0.08) | mat("slate", color=(0.14, 0.2, 0.3), metallic=0.8, roughness=0.3)
core = cyl(0.45, 0.5, segs=48) | on(base) | mat("copper", color=(0.85, 0.48, 0.22), metallic=0.9, roughness=0.22)
cap  = box(2.0, 1.2, 0.12) | on(core) | mat("amber", color=(0.95, 0.68, 0.16), metallic=0.4, roughness=0.35)
```

Export `--glb assets/exploded.glb`, then in your Tier 2 `.html` Scene fetch `gltf.scene.getObjectByName('core')` and `getObjectByName('cap')` and offset their `position.y` deterministically from `t` (plus smooth `camera.position` orbit).

### Recipe D — Engineering `.svg` Blueprint -> Solid 3D Diagonal Wipe

Generate both a crisp orthographic `.svg` blueprint and a matching transparent `.png` render, then wipe diagonally in a Tier 2 `.mjs` Scene (`init.loadImage` handles `.svg` and `.png` cleanly in browser canvas):

```sh
node <this skill folder>/render-3d.mjs --project <dir> --script housing.sculta \
  --blueprint assets/housing.svg --cutout assets/housing-iso.png --view iso --size 1024
```

```js
export const duration = 3.2
let blueprintImg, solidImg
export async function setup(init) {
  blueprintImg = await init.loadImage('assets/housing.svg')
  solidImg = await init.loadImage('assets/housing-iso.png')
}
export function renderFrame(ctx, { t, width, height }) {
  const split = Math.min(1, Math.max(0, (t - 0.35) / 2.0))
  const ease = split < 0.5 ? 4 * split ** 3 : 1 - Math.pow(-2 * split + 2, 3) / 2
  const slant = 110, xCut = -slant + ease * (width + slant * 2)
  ctx.fillStyle = '#0f172a'; ctx.fillRect(0, 0, width, height)
  const pad = Math.round(Math.min(width, height) * 0.12)
  ctx.drawImage(blueprintImg, pad, pad, width - pad * 2, height - pad * 2)
  ctx.save(); ctx.beginPath()
  ctx.moveTo(0, 0); ctx.lineTo(xCut + slant, 0); ctx.lineTo(xCut - slant, height); ctx.lineTo(0, height)
  ctx.closePath(); ctx.clip()
  ctx.drawImage(solidImg, pad, pad, width - pad * 2, height - pad * 2)
  ctx.restore()
}
```

### Recipe E — Optimizing Heavy User Meshes & X-Ray Cutaways

Reduce heavy `.glb`/`.stl`/`.obj` drops before importing into `three.js` (never overwriting the input file):

```sh
node <this skill folder>/render-3d.mjs --project <dir> --optimize-mesh raw-scan.glb \
  --glb assets/product-opt.glb --decimate 0.45 \
  --mat '"anodized_teal", color=(0.18, 0.58, 0.68), metallic=0.75, roughness=0.3' \
  --cutout assets/product-opt.png --size 768
```

For cutaway X-ray hero renders, split a housing with `bisect` and assign refractive glass (`transmission=0.85, ior=1.33`) to the outer shell so internal hardware stays readable:

```sculta
shell_xray = box(2.4, 1.6, 1.0, z0=0) | shell(0.12, open_top=false)
  | bisect(normal=(1, 0, 0), offset=0.0)
  | mat("glass", color=(0.78, 0.9, 0.98), transmission=0.85, ior=1.33, roughness=0.1)
```

---

## 4. Studio Lighting & Staggered Mechanism Staging (`cpp-3d-styles` MIT adapted)

- **`Key-Direction-Before-Grade`:** Stage 3D hardware with an angled warm key light (`DirectionalLight(0xffe0a3, 2.2)` from `(3, 4, 4)`), opposite cool rim light (`(-3, 2, -2.5)`), low ambient fill (`<= 0.4`), and a grounded contact/floor plane (`roughness: 0.42`) so silhouettes and bevels read clearly before applying color look adjustments (never flat ambient-only light or ungrounded void renders).
- **`Staggered Mechanism` Transfer (`#600` adapted):** When animating shutters, lids, blades, or exploded hardware layers, stagger parts by `0.06–0.12 s` with smooth cubic easing instead of moving all pieces on the exact same frame so mechanical weight and cause-and-effect read clearly:

```js
const easeOut = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3)
parts.forEach((p, i) => {
  const u = easeOut((t - i * 0.08) / 0.85) // 0.08 s stagger per layer
  p.position.y = restY[i] + u * offsets[i]
})
```

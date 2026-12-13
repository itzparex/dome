import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'

const RENDER_3D = resolve('skills/dome/render-3d.mjs')
const CHECK_SCENES = resolve('skills/dome/check-scenes.mjs')
const VENDOR_BUNDLE = resolve('skills/dome/vendor/three-gltf.bundle.js')
const VENDOR_LICENSE = resolve('skills/dome/vendor/three.LICENSE.txt')

const temps: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function runRender3d(args: string[], envOver?: NodeJS.ProcessEnv) {
  const res = spawnSync(process.execPath, [RENDER_3D, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: envOver ?? process.env,
  })
  return {
    code: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`,
  }
}

function decodePngRgba(buf: Buffer) {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(buf.subarray(0, 8).equals(PNG_SIG)).toBe(true)
  const colorType = buf[25]
  let offset = 8
  let width = 0
  let height = 0
  const idat: Buffer[] = []
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buf.subarray(offset + 8, offset + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
    } else if (type === 'IDAT') {
      idat.push(data)
    }
    offset += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const pixels = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const rowStart = y * (stride + 1) + 1
    const outStart = y * stride
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + i]
      const a = i >= bpp ? pixels[outStart + i - bpp] : 0
      const b = y > 0 ? pixels[outStart - stride + i] : 0
      const c = y > 0 && i >= bpp ? pixels[outStart - stride + i - bpp] : 0
      let val = x
      if (filter === 1) val = (x + a) & 0xff
      else if (filter === 2) val = (x + b) & 0xff
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        val = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
      }
      pixels[outStart + i] = val
    }
  }
  return { width, height, colorType, pixels, bpp }
}

describe('skills/dome/render-3d.mjs — probe, vendor copy, missing sculta & containment', () => {
  it('runs --probe --json and --copy-vendor cleanly even when PATH/HOME have no sculta, and fails build with exit 4', () => {
    const emptyEnvDir = makeTemp('dome-r3d-emptyenv-')
    const noScultaEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: emptyEnvDir,
      HOME: emptyEnvDir,
      USERPROFILE: emptyEnvDir,
    }

    const probe = runRender3d(['--probe', '--json'], noScultaEnv)
    expect(probe.code, probe.out).toBe(0)
    const info = JSON.parse(probe.stdout)
    expect(info.ok).toBe(true)
    expect(info.scultaInstalled).toBe(false)
    expect(info.scultaPath).toBeNull()
    expect(info.scultaVersion).toBeNull()
    expect(info.threeVendorPath).toBe(VENDOR_BUNDLE)
    expect(existsSync(VENDOR_BUNDLE)).toBe(true)
    expect(existsSync(VENDOR_LICENSE)).toBe(true)

    const proj = makeTemp('dome-r3d-vendor-')
    const copyRes = runRender3d(['--project', proj, '--copy-vendor'], noScultaEnv)
    expect(copyRes.code, copyRes.out).toBe(0)
    expect(existsSync(join(proj, 'vendor', 'three-gltf.bundle.js'))).toBe(true)
    expect(existsSync(join(proj, 'vendor', 'three.LICENSE.txt'))).toBe(true)

    const buildRes = runRender3d(
      ['--project', proj, '--code', 'a = box(1, 1, 1)', '--glb', 'out.glb'],
      noScultaEnv,
    )
    expect(buildRes.code, buildRes.out).toBe(4)
    expect(buildRes.out).toContain('SCULTA_NOT_INSTALLED')
    expect(buildRes.out).toMatch(/Do NOT block or ask the user to install software/i)
  })

  it('rejects unknown flags, traversal, backslashes, .dome/ paths, escaping symlinks, and collision with exit 2', () => {
    const proj = makeTemp('dome-r3d-contain-')
    const outside = makeTemp('dome-r3d-outside-')
    const outsideScript = join(outside, 'secret.sculta')
    writeFileSync(outsideScript, 'a = box(1, 1, 1)\n')
    writeFileSync(join(proj, 'ok.sculta'), 'a = box(1, 1, 1)\n')
    writeFileSync(join(proj, 'raw.glb'), 'placeholder')
    mkdirSync(join(proj, '.dome'), { recursive: true })
    mkdirSync(join(proj, '.dome-cache'), { recursive: true })
    writeFileSync(join(proj, '.dome', 'secret.sculta'), 'a = box(1, 1, 1)\n')
    writeFileSync(join(proj, '.dome', 'secret.glb'), 'placeholder')
    if (process.platform !== 'win32') {
      symlinkSync(outsideScript, join(proj, 'escape.sculta'))
      symlinkSync(outside, join(proj, 'escape-dir'))
      symlinkSync(join(proj, '.dome', 'secret.sculta'), join(proj, 'sneaky.sculta'))
      symlinkSync(join(proj, '.dome', 'secret.glb'), join(proj, 'sneaky.glb'))
      symlinkSync(join(proj, '.dome'), join(proj, 'sneaky-dir'))
      symlinkSync(join(proj, '.dome-cache'), join(proj, 'sneaky-cache'))
    }

    const badCases: string[][] = [
      ['--bogus-flag'],
      ['--project', proj, '--script', '../outside.sculta', '--glb', 'a.glb'],
      ['--project', proj, '--script', 'ok.sculta', '--glb', '/abs/a.glb'],
      ['--project', proj, '--script', 'ok.sculta', '--cutout', 'sub\\a.png'],
      ['--project', proj, '--script', 'ok.sculta', '--blueprint', '.dome/a.svg'],
      ['--project', proj, '--script', 'ok.sculta', '--quad', '.dome/quad.png'],
      ['--project', proj, '--optimize-mesh', 'raw.glb', '--glb', 'raw.glb'],
      ['--project', proj, '--optimize-mesh', 'raw.glb', '--glb', 'opt.glb', '--mat', 'mat("x"); box(1,1,1)'],
    ]
    if (process.platform !== 'win32') {
      badCases.push(
        ['--project', proj, '--script', 'escape.sculta', '--glb', 'a.glb'],
        ['--project', proj, '--script', 'ok.sculta', '--glb', 'escape-dir/a.glb'],
        ['--project', proj, '--script', 'sneaky.sculta', '--glb', 'a.glb'],
        ['--project', proj, '--optimize-mesh', 'sneaky.glb', '--glb', 'a.glb'],
        ['--project', proj, '--script', 'ok.sculta', '--glb', 'sneaky-dir/out.glb'],
        ['--project', proj, '--script', 'ok.sculta', '--cutout', 'sneaky-cache/out.png'],
      )
    }

    for (const args of badCases) {
      const res = runRender3d(args)
      expect(res.code, `Expected exit 2 for ${args.join(' ')}:\n${res.out}`).toBe(2)
    }
  })
})

describe('skills/dome/render-3d.mjs — real sculta build, lint, optimize & file:// GLTFLoader', () => {
  it('detects installed sculta via --probe --json', () => {
    const probe = runRender3d(['--probe', '--json'])
    expect(probe.code, probe.out).toBe(0)
    const info = JSON.parse(probe.stdout)
    expect(info.ok).toBe(true)
    expect(info.scultaInstalled).toBe(true)
    expect(typeof info.scultaPath).toBe('string')
    expect(info.scultaVersion).toMatch(/\d+\.\d+\.\d+/)
  })

  it('builds multi-part .sculta to .glb, transparent RGBA --cutout/--views, .svg blueprint, and external --quad', () => {
    const proj = makeTemp('dome-r3d-build-')
    const stills = makeTemp('dome-r3d-stills-')
    const quadPath = join(stills, 'quad.png')
    writeFileSync(
      join(proj, 'device.sculta'),
      [
        'base = box(2.0, 1.4, 0.2, z0=0) | mat("slate", color=(0.14, 0.22, 0.36), metallic=0.7, roughness=0.3)',
        'post = cyl(0.28, 0.9, segs=32) | on(base) | mat("amber", color=(0.95, 0.62, 0.14), metallic=0.2, roughness=0.4)',
      ].join('\n'),
    )

    const res = runRender3d([
      '--project',
      proj,
      '--script',
      'device.sculta',
      '--glb',
      'assets/device.glb',
      '--cutout',
      'assets/device-iso.png',
      '--view',
      'iso',
      '--views',
      'iso,front',
      '--cutouts-dir',
      'assets/views',
      '--blueprint',
      'assets/device.svg',
      '--quad',
      quadPath,
      '--size',
      '256',
    ])
    expect(res.code, res.out).toBe(0)

    const glb = readFileSync(join(proj, 'assets', 'device.glb'))
    expect(glb.subarray(0, 4).toString('ascii')).toBe('glTF')
    expect(existsSync(join(proj, 'vendor', 'three-gltf.bundle.js'))).toBe(true)
    expect(existsSync(join(proj, 'vendor', 'three.LICENSE.txt'))).toBe(true)

    const svg = readFileSync(join(proj, 'assets', 'device.svg'), 'utf8')
    expect(svg).toContain('<svg')
    expect(existsSync(quadPath)).toBe(true)

    for (const rel of ['assets/device-iso.png', 'assets/views/iso.png', 'assets/views/front.png']) {
      const pngBuf = readFileSync(join(proj, rel))
      const decoded = decodePngRgba(pngBuf)
      expect(decoded.colorType, `${rel} must be RGBA`).toBe(6)
      // Corner pixel (0,0) alpha must be 0
      expect(decoded.pixels[3], `${rel} corner alpha`).toBe(0)
      // Center pixel alpha must be opaque (255)
      const midIdx = ((decoded.height >> 1) * decoded.width + (decoded.width >> 1)) * 4
      expect(decoded.pixels[midIdx + 3], `${rel} center alpha`).toBe(255)
    }
  })

  it('fails overlapping parts (PART_INTERSECTION) with exit 3 unless --allow-lint-warn is passed', () => {
    const proj = makeTemp('dome-r3d-lint-')
    const code = 'a = box(1, 1, 1)\nb = box(1, 1, 1, at=(0.3, 0, 0))'
    const failRes = runRender3d(['--project', proj, '--code', code, '--glb', 'bad.glb'])
    expect(failRes.code, failRes.out).toBe(3)
    expect(failRes.out).toContain('PART_INTERSECTION')
    expect(existsSync(join(proj, 'bad.glb'))).toBe(false)

    const allowRes = runRender3d([
      '--project',
      proj,
      '--code',
      code,
      '--glb',
      'allowed.glb',
      '--allow-lint-warn',
    ])
    expect(allowRes.code, allowRes.out).toBe(0)
    expect(readFileSync(join(proj, 'allowed.glb')).subarray(0, 4).toString('ascii')).toBe('glTF')
  })

  it('optimizes an existing .glb via --optimize-mesh --decimate --mat without overwriting input', () => {
    const proj = makeTemp('dome-r3d-opt-')
    const buildRes = runRender3d([
      '--project',
      proj,
      '--code',
      'ring = torus(1.0, 0.3) | mat("gold", color=(0.92, 0.72, 0.24))',
      '--glb',
      'raw.glb',
    ])
    expect(buildRes.code, buildRes.out).toBe(0)
    const rawBuf = readFileSync(join(proj, 'raw.glb'))

    const optRes = runRender3d([
      '--project',
      proj,
      '--optimize-mesh',
      'raw.glb',
      '--glb',
      'opt.glb',
      '--decimate',
      '0.5',
      '--mat',
      '"anodized", color=(0.2, 0.65, 0.85), metallic=0.85, roughness=0.25',
      '--cutout',
      'opt.png',
      '--size',
      '192',
    ])
    expect(optRes.code, optRes.out).toBe(0)

    const optBuf = readFileSync(join(proj, 'opt.glb'))
    expect(optBuf.subarray(0, 4).toString('ascii')).toBe('glTF')
    expect(optBuf.length).toBeLessThan(rawBuf.length)
    expect(readFileSync(join(proj, 'raw.glb')).equals(rawBuf)).toBe(true)

    const optPng = decodePngRgba(readFileSync(join(proj, 'opt.png')))
    expect(optPng.colorType).toBe(6)
    expect(optPng.pixels[3]).toBe(0)
  })

  it('renders a Tier 2 .html Scene using vendor/three-gltf.bundle.js + GLTFLoader over file:// in check-scenes.mjs', () => {
    const proj = makeTemp('dome-r3d-scene-')
    const stills = makeTemp('dome-r3d-scene-stills-')
    const buildRes = runRender3d([
      '--project',
      proj,
      '--code',
      'cube = box(1.2, 1.2, 1.2) | bevel(all, 0.08) | mat("teal", color=(0.18, 0.72, 0.88), metallic=0.3, roughness=0.35)',
      '--glb',
      'hero.glb',
    ])
    expect(buildRes.code, buildRes.out).toBe(0)

    writeFileSync(
      join(proj, 'scene-3d.html'),
      `<!doctype html>
<html>
  <head><meta charset="UTF-8" /></head>
  <body style="margin:0;background:#0f172a">
    <canvas id="c" width="540" height="540"></canvas>
    <script src="vendor/three-gltf.bundle.js"></script>
    <script>
      const c = document.getElementById('c')
      const W = 540, H = 540
      const q = new URLSearchParams(location.search)
      const k = Number(q.get('scale')) > 0 ? Number(q.get('scale')) : 1
      c.width = 2 * Math.round((W * k) / 2)
      c.height = 2 * Math.round((H * k) / 2)
      window.TOTAL = 2.4
      const renderer = new THREE.WebGLRenderer({ canvas: c, alpha: true, antialias: true, preserveDrawingBuffer: true })
      renderer.setSize(c.width, c.height, false)
      const scene = new THREE.Scene()
      const camera = new THREE.PerspectiveCamera(35, W / H, 0.1, 50)
      camera.position.set(2.4, 2.0, 2.8)
      camera.lookAt(0, 0, 0)
      scene.add(new THREE.AmbientLight(0xffffff, 1.0))
      const key = new THREE.DirectionalLight(0xffffff, 1.6)
      key.position.set(3, 4, 5)
      scene.add(key)
      let model = null
      window.ready = new Promise((resolve, reject) => {
        new THREE.GLTFLoader().load('hero.glb', (gltf) => {
          model = gltf.scene
          scene.add(model)
          resolve()
        }, undefined, reject)
      })
      window.renderAt = (t) => {
        if (model) model.rotation.y = (t / window.TOTAL) * Math.PI
        renderer.render(scene, camera)
      }
      if (q.has('t')) window.ready.then(() => window.renderAt(Number(q.get('t')) || 0))
    </script>
  </body>
</html>`,
    )
    writeFileSync(
      join(proj, 'project.json'),
      JSON.stringify({ size: { w: 540, h: 540 }, fps: 30, scenes: ['scene-3d.html'] }, null, 2),
    )

    const check = spawnSync(process.execPath, [CHECK_SCENES, proj, stills], {
      encoding: 'utf8',
      timeout: 120_000,
    })
    const out = `${check.stdout ?? ''}${check.stderr ?? ''}`
    expect(check.status, out).toBe(0)
    expect(out).toContain('PASS scene-3d.html')
    const midPng = decodePngRgba(readFileSync(join(stills, 'scene-1-middle.png')))
    let nonZeroAlpha = 0
    for (let i = 3; i < midPng.pixels.length; i += 4) {
      if (midPng.pixels[i] > 0) nonZeroAlpha++
    }
    expect(nonZeroAlpha).toBeGreaterThan(100)
  }, 120_000)

  it('copies vendor when --copy-vendor is paired with --cutout, validates enum/range args, and shims file:// via XHR while keeping dome-scene:// on fetch()', async () => {
    const proj = makeTemp('dome-r3d-cutout-vendor-')
    const res = runRender3d([
      '--project',
      proj,
      '--code',
      'b = box(1, 1, 1) | mat("amber", color=(0.9, 0.6, 0.2))',
      '--cutout',
      'iso.png',
      '--copy-vendor',
      '--size',
      '128',
    ])
    expect(res.code, res.out).toBe(0)
    expect(existsSync(join(proj, 'iso.png'))).toBe(true)
    expect(existsSync(join(proj, 'vendor', 'three-gltf.bundle.js'))).toBe(true)
    expect(existsSync(join(proj, 'vendor', 'three.LICENSE.txt'))).toBe(true)

    for (const bad of [
      ['--project', proj, '--code', 'b = box(1,1,1)', '--view', 'diagonal', '--cutout', 'x.png'],
      ['--project', proj, '--code', 'b = box(1,1,1)', '--size', '16', '--cutout', 'x.png'],
      ['--project', proj, '--code', 'b = box(1,1,1)', '--unit', 'miles', '--glb', 'x.glb'],
      ['--project', proj, '--optimize-mesh', 'iso.png', '--glb', 'x.glb'],
    ]) {
      expect(runRender3d(bad).code, bad.join(' ')).toBe(2)
    }

    // Verify file:// XHR shim vs dome-scene:// fetch() inside three-gltf.bundle.js
    const bundleCode = readFileSync(VENDOR_BUNDLE, 'utf8')
    const runShimTest = async (protocol: string, targetUrl: string) => {
      const xhrUrls: string[] = []
      const fetchUrls: string[] = []
      class FakeXHR {
        method = ''
        url = ''
        status = 0
        responseType = ''
        response: unknown = null
        responseText = ''
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        onabort: (() => void) | null = null
        open(_m: string, u: string) {
          this.url = u
        }
        setRequestHeader() {}
        send() {
          xhrUrls.push(this.url)
          this.status = 0
          this.response = new Uint8Array([1, 2, 3, 4]).buffer
          this.responseText = 'xhr-ok'
          setTimeout(() => this.onload?.(), 0)
        }
      }
      class FakeRequest {
        url: string
        constructor(u: string) {
          this.url = new URL(u, `${protocol}//scene/`).href
        }
      }
      const sandbox: Record<string, unknown> = {
        location: { protocol },
        XMLHttpRequest: FakeXHR,
        fetch: async (req: Request | string) => {
          fetchUrls.push(typeof req === 'string' ? req : req.url)
          return new Response(new Uint8Array([5, 6, 7, 8]))
        },
        Request: FakeRequest,
        Headers,
        AbortController,
        AbortSignal,
        DOMParser: class {},
        TextDecoder,
        TextEncoder,
        console,
        setTimeout,
        clearTimeout,
        URL,
        ProgressEvent: class {},
      }
      sandbox.window = sandbox
      sandbox.self = sandbox
      vm.runInNewContext(bundleCode, sandbox)
      const THREE = (sandbox as { THREE: { FileLoader: new () => { setResponseType: (t: string) => void; load: (u: string, cb: (d: unknown) => void, _p?: unknown, err?: (e: unknown) => void) => void } } }).THREE
      await new Promise<void>((resolveLoad, rejectLoad) => {
        const loader = new THREE.FileLoader()
        loader.setResponseType('arraybuffer')
        loader.load(targetUrl, () => resolveLoad(), undefined, rejectLoad)
      })
      return { xhrUrls, fetchUrls }
    }

    const fileRun = await runShimTest('file:', 'hero.glb')
    expect(fileRun.xhrUrls).toEqual(['hero.glb'])
    expect(fileRun.fetchUrls).toEqual([])

    const fileAbsRun = await runShimTest('file:', 'file:///tmp/hero.glb')
    expect(fileAbsRun.xhrUrls).toEqual(['file:///tmp/hero.glb'])
    expect(fileAbsRun.fetchUrls).toEqual([])

    const domeRun = await runShimTest('dome-scene:', 'hero.glb')
    expect(domeRun.xhrUrls).toEqual([])
    expect(domeRun.fetchUrls.some((u) => u.endsWith('/hero.glb'))).toBe(true)
  })
})

#!/usr/bin/env node
// The skill's final check: node check-scenes.mjs <project folder> [<stills folder>] [--at=<t>,<t>...]
// Loads each Scene of project.json by itself in a headless Chrome or Edge, as DOME would, and prints PASS or FAIL
// per Scene with its errors. Exits 1 when any Scene fails, 2 on a usage error, an unreadable Project or no browser.
// With Playwright it also writes start, middle and end stills of each Scene to the stills folder (default: a new temp
// folder), plus one at each --at Scene time. Without it, it prints how to install it and runs the still check
// fallback, which catches less.
import { execSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, delimiter, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STAND_IN = join(HERE, 'dome-video-stand-in.js')
// The length rule lives here, not inline: the app's viewer and Export count Frames the same way, so a Scene
// is judged by the Frames it ships. sceneLength is the only source of the band and its rounding.
const { frameCount, sceneLength, soloSceneLength } = await import('./scene-frames.mjs')
const LIMIT = 15_000 // DOME waits this long for window.ready
const DOME_VIDEO_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*["']\/dome-video\.js(?:\?[^"']*)?["']/i

const quit = (message) => {
  writeSync(2, `${message}\n`) // sync: process.exit can cut off an async write to a pipe (macOS)
  process.exit(2)
}

const USAGE = 'Usage: node check-scenes.mjs <project folder> [<stills folder>] [--at=<t>,<t>...]'
const argv = process.argv.slice(2)
const [dirArg, outArg] = argv.filter((a) => !a.startsWith('--'))
const atArg = argv.find((a) => a.startsWith('--at='))
// Extra still times (the beats a Scene animates), in Scene seconds.
const at = atArg ? atArg.slice(5).split(',').map(Number) : []
if (!dirArg || at.some((t) => !Number.isFinite(t) || t < 0)) quit(USAGE)
const dir = resolve(dirArg)
let project
try {
  project = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'))
} catch (e) {
  quit(`Cannot read ${join(dir, 'project.json')}: ${e.message}`)
}
const { size, fps, scenes } = project ?? {}
if (!size || !fps || !Array.isArray(scenes) || !scenes.length) quit('project.json needs size, fps and scenes')
const hasTransitions = Array.isArray(project.transitions) && project.transitions.length === scenes.length - 1
const transitionDuration = (t) => (t && typeof t === 'object' && typeof t.duration === 'number' ? t.duration : Number.NaN)
// DOME's rule (parseProject): every file project.json names stays inside the Project folder.
const outside = (f) => typeof f !== 'string' || !f || f.startsWith('/') || f.includes('\\') || f.split('/').includes('..')
const isTier1SceneFile = (f) => typeof f === 'string' && f.toLowerCase().endsWith('.json')
const isTier2ModuleFile = (f) => typeof f === 'string' && /\.(?:mjs|js)$/i.test(f)
const hasRenderFrameSource = (htmlSource) =>
  /\b(?:window\.|self\.|globalThis\.)?renderFrame\s*=|\bfunction\s+renderFrame\b/.test(htmlSource)

const MAX_TIER2_SCENES = 2
const htmlSources = new Map()
for (const f of scenes) {
  if (typeof f === 'string' && !outside(f) && /\.html?$/i.test(f)) {
    const full = join(dir, f)
    if (existsSync(full)) {
      try {
        htmlSources.set(f, readFileSync(full, 'utf8'))
      } catch {}
    }
  }
}
const RESERVED_APP_JSON_FILES = new Set(['project.json', 'notes.json', 'assets.json'])
const hasTier1Scene = scenes.some((s) => isTier1SceneFile(s) && !RESERVED_APP_JSON_FILES.has(s.toLowerCase()))
const tier2Scenes = hasTier1Scene
  ? scenes.filter((s) => !isTier1SceneFile(s))
  : scenes.filter((s) => isTier2ModuleFile(s) || (htmlSources.has(s) && hasRenderFrameSource(htmlSources.get(s))))
if (tier2Scenes.length > MAX_TIER2_SCENES) {
  console.log(
    `FAIL project.json\n  at most ${MAX_TIER2_SCENES} Tier 2 escape-hatch Scenes are allowed per video (found ${tier2Scenes.length}: ${tier2Scenes.join(', ')})`,
  )
  console.log('1 failed')
  process.exit(1)
}

const PROJECT_STYLES = ['screen-share-promo', 'kinetic-typography', 'aroll-broll-captions']
if (project.style !== undefined) {
  if (typeof project.style !== 'string' || !PROJECT_STYLES.includes(project.style)) {
    console.log(
      `FAIL project.json\n  project.json: "style" must be one of ${PROJECT_STYLES.join(', ')}, got ${JSON.stringify(project.style)}`,
    )
    console.log('1 failed')
    process.exit(1)
  }
}

function validateStyleGatesOnDisk() {
  if (project.style === undefined) return []
  const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v'])
  const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'])
  const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
  const VO_WORDS = new Set(['vo', 'voiceover'])
  const realDir = realpathSync(dir)
  const normalizeRef = (f) => f.trim().replace(/^\.\//, '')
  const resolveInsideFile = (raw) => {
    if (typeof raw !== 'string') return null
    const ref = normalizeRef(raw)
    if (!ref || outside(ref)) return null
    const full = join(dir, ref)
    try {
      const real = realpathSync(full)
      if (!real.startsWith(realDir + sep)) return null
      const st = statSync(real)
      if (!st.isFile() || st.size <= 0) return null
      return { ref, ext: extname(ref).toLowerCase() }
    } catch {
      return null
    }
  }

  const wiredVideos = new Set()
  const wiredImages = new Set()
  const wiredAudio = new Set()
  const wiredVoiceovers = new Set()
  let hasCaptions = false

  for (const a of Array.isArray(project.audio) ? project.audio : []) {
    const res = resolveInsideFile(a?.file)
    if (!res || !AUDIO_EXT.has(res.ext)) continue
    wiredAudio.add(res.ref)
    const words = basename(res.ref, res.ext).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    if (words.some((w) => VO_WORDS.has(w))) wiredVoiceovers.add(res.ref)
  }

  const recordVisual = (raw) => {
    const res = resolveInsideFile(raw)
    if (!res) return
    if (VIDEO_EXT.has(res.ext)) wiredVideos.add(res.ref)
    else if (IMAGE_EXT.has(res.ext)) wiredImages.add(res.ref)
  }

  if (typeof project.footage === 'string' && project.footage.trim().length > 0) {
    const res = resolveInsideFile(project.footage)
    if (res && VIDEO_EXT.has(res.ext)) wiredVideos.add(res.ref)
  }

  const walkPrimitives = (list) => {
    for (const p of list) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue
      if (p.kind === 'image' && typeof p.props?.src === 'string') {
        recordVisual(p.props.src)
      } else if (p.kind === 'text' && typeof p.props?.text === 'string' && p.props.text.trim().length > 0) {
        hasCaptions = true
      } else if (p.kind === 'caption' && Array.isArray(p.props?.words) && p.props.words.length > 0) {
        hasCaptions = true
      } else if (p.kind === 'callout' && typeof p.props?.title === 'string' && p.props.title.trim().length > 0) {
        hasCaptions = true
      } else if (p.kind === 'group' && Array.isArray(p.props?.children)) {
        walkPrimitives(p.props.children)
      }
    }
  }

  for (const file of scenes) {
    const sceneRes = resolveInsideFile(file)
    if (!sceneRes) continue
    if (isTier1SceneFile(file)) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, sceneRes.ref), 'utf8'))
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.primitives)) {
          walkPrimitives(parsed.primitives)
        }
      } catch {}
    } else {
      try {
        const src = readFileSync(join(dir, sceneRes.ref), 'utf8')
        for (const m of src.matchAll(/\bdomeVideo\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        for (const m of src.matchAll(/\bopenVideo\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        for (const m of src.matchAll(/\bloadImage\(\s*(['"])(.+?)\1/g)) recordVisual(m[2])
        if (/\.(?:fillText|strokeText)\s*\(/.test(src)) hasCaptions = true
      } catch {}
    }
  }

  const distinctVisuals = new Set([...wiredVideos, ...wiredImages])
  const errors = []
  if (project.style === 'screen-share-promo') {
    if (wiredVideos.size === 0) {
      errors.push('style "screen-share-promo" requires at least 1 wired video recording/clip via openVideo, domeVideo, Tier 1 image.src, or project.footage')
    }
  } else if (project.style === 'kinetic-typography') {
    if (wiredAudio.size === 0) {
      errors.push('style "kinetic-typography" requires at least 1 wired audio track in project.audio')
    }
    if (!hasCaptions) {
      errors.push('style "kinetic-typography" requires typography/caption text in Scenes (Tier 1 text primitive or Tier 2 fillText/strokeText)')
    }
    if (project.footage !== undefined || wiredVideos.size > 0) {
      errors.push('style "kinetic-typography" forbids video footage — remove project.footage and any video scene references')
    }
  } else if (project.style === 'aroll-broll-captions') {
    if (wiredVoiceovers.size === 0) {
      errors.push('style "aroll-broll-captions" requires at least 1 wired voiceover audio track (filename containing whole word "vo" or "voiceover") in project.audio')
    }
    if (wiredVideos.size === 0) {
      errors.push('style "aroll-broll-captions" requires at least 1 wired A-roll video asset')
    }
    if (distinctVisuals.size < 2) {
      errors.push(`style "aroll-broll-captions" requires at least 2 distinct wired visual assets (A-roll video + at least 1 B-roll video or image cutaway), found ${distinctVisuals.size}`)
    }
    if (!hasCaptions) {
      errors.push('style "aroll-broll-captions" requires captions/text in Scenes (Tier 1 text primitive or Tier 2 fillText/strokeText)')
    }
  }
  return errors
}

const hasDomeVideoScript = (htmlPath) => {
  try {
    return DOME_VIDEO_SCRIPT.test(readFileSync(htmlPath, 'utf8'))
  } catch {
    return false
  }
}

function checkDurationRules(total, index) {
  const errors = []
  // The Scene is judged by the Frames it ships, not by its fractional seconds: 1.99 s is 60 F at 30 fps and is 2 s.
  const length = sceneLength(total, fps)
  if (!length.ok) {
    errors.push(`${total} s is ${length.frames} Frames; Scenes run 2–6 s (${length.min}–${length.max} F)`)
  } else if (hasTransitions) {
    const overlapIn = index > 0 ? transitionDuration(project.transitions[index - 1]) : 0
    const overlapOut = index < scenes.length - 1 ? transitionDuration(project.transitions[index]) : 0
    const solo = soloSceneLength(total, overlapIn, overlapOut, fps)
    if (!solo.ok) {
      errors.push(
        `${total} s leaves ${solo.solo} s (${solo.soloFrames} solo Frames) after transition overlaps (${overlapIn} s in, ${overlapOut} s out); solo time must be at least ${solo.min} F`,
      )
    }
  }
  return errors
}

const CAPTION_PRESETS = ['pop', 'highlight', 'karaoke', 'kinetic-stack', 'keyword-emphasis', 'editorial']
const projectCaptionPresets = []

function checkJsonPrimitives(list, prefix, errors, sceneFile) {
  for (const [pi, p] of list.entries()) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      errors.push(`${prefix}[${pi}] must be an object`)
      continue
    }
    if (p.kind === 'image') {
      const src = p.props?.src
      if (typeof src !== 'string' || !src.trim() || outside(src)) {
        errors.push(`${prefix}[${pi}].props.src must be a file inside the Project folder`)
      } else {
        const assetPath = join(dir, src)
        if (!existsSync(assetPath) || !statSync(assetPath).isFile()) {
          errors.push(`${prefix}[${pi}].props.src "${src}" is missing`)
        }
      }
    } else if (p.kind === 'caption') {
      const preset = p.props?.preset
      if (typeof preset !== 'string' || !CAPTION_PRESETS.includes(preset)) {
        errors.push(`${prefix}[${pi}].props.preset must be one of ${CAPTION_PRESETS.join(', ')}`)
      } else {
        projectCaptionPresets.push({ sceneFile, path: `${prefix}[${pi}].props.preset`, preset })
      }
      if (!Array.isArray(p.props?.words) || p.props.words.length === 0) {
        errors.push(`${prefix}[${pi}].props.words must be a non-empty array`)
      }
    } else if (p.kind === 'callout') {
      if (typeof p.props?.title !== 'string' || !p.props.title.trim()) {
        errors.push(`${prefix}[${pi}].props.title must be non-empty text`)
      }
    } else if (p.kind === 'group') {
      const children = p.props?.children
      if (!Array.isArray(children) || children.length === 0) {
        errors.push(`${prefix}[${pi}].props.children must be a non-empty array`)
      } else {
        checkJsonPrimitives(children, `${prefix}[${pi}].props.children`, errors, sceneFile)
      }
    }
  }
}

function checkJsonScene(jsonPath, index, sceneFile) {
  let scene
  try {
    scene = JSON.parse(readFileSync(jsonPath, 'utf8'))
  } catch (e) {
    return [`invalid JSON: ${e.message}`]
  }
  if (!scene || typeof scene !== 'object' || Array.isArray(scene)) {
    return ['scene must be a JSON object']
  }
  const errors = []
  if (scene.version !== 1) errors.push(`version must be 1, got ${JSON.stringify(scene.version)}`)
  if (!scene.size || typeof scene.size !== 'object' || scene.size.w !== size.w || scene.size.h !== size.h) {
    errors.push(`size must equal Project Design size ${size.w}x${size.h}`)
  }
  if (typeof scene.duration !== 'number' || !Number.isFinite(scene.duration) || scene.duration <= 0) {
    errors.push('duration must be a positive finite number of seconds')
  } else {
    errors.push(...checkDurationRules(scene.duration, index))
  }
  if (!Array.isArray(scene.primitives) || scene.primitives.length === 0) {
    errors.push('primitives must list at least one primitive')
  } else {
    checkJsonPrimitives(scene.primitives, 'primitives', errors, sceneFile)
  }
  return errors
}

// Playwright from the Project, the current folder, this skill's folder, then the global npm folder.
function findPlaywright() {
  const from = (folder) => {
    try {
      return createRequire(join(folder, 'x.js'))('playwright')
    } catch {
      return null
    }
  }
  for (const folder of [dir, process.cwd(), HERE]) {
    const pw = from(folder)
    if (pw) return pw
  }
  try {
    return from(execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim())
  } catch {
    return null
  }
}

function createTier2ModuleRunner(jsPath) {
  const runnerDir = mkdtempSync(join(tmpdir(), 'dome-tier2-check-'))
  const runnerPath = join(runnerDir, 'runner.html')
  const projectRootUrl = pathToFileURL(resolve(dir)).href.replace(/\/?$/, '/')
  const moduleUrl = pathToFileURL(jsPath).href
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<base href="${projectRootUrl}" />
</head>
<body>
<canvas id="c" width="${size.w}" height="${size.h}"></canvas>
<script type="module">
const projectRootUrl = ${JSON.stringify(projectRootUrl)};
const moduleUrl = ${JSON.stringify(moduleUrl)};
const c = document.getElementById('c');
const resolveProjectAsset = (src) => {
  if (typeof src !== 'string' || !src.trim()) {
    throw new Error('Tier 2 asset path must stay inside the Project folder');
  }
  if (src.includes('\\\\')) {
    throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
  }
  let target;
  if (src.startsWith('/project/')) {
    const rel = src.slice('/project/'.length);
    if (rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
    }
    target = new URL(rel, projectRootUrl);
  } else if (src.startsWith('/')) {
    throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
  } else {
    target = new URL(src, moduleUrl);
  }
  if (!target.href.startsWith(projectRootUrl)) {
    throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
  }
  return target;
};

const loadImage = async (src) => {
  const target = resolveProjectAsset(src);
  const img = new Image();
  img.src = target.href;
  await img.decode();
  if (img.naturalWidth === 0 || img.naturalHeight === 0) {
    throw new Error(\`Image \${src} decoded with zero dimensions\`);
  }
  return img;
};

const openVideo = (src) => {
  const target = resolveProjectAsset(src);
  if (typeof window.domeVideo !== 'function') {
    throw new Error('draws a video (domeVideo): install Playwright to check it');
  }
  return window.domeVideo(target.href);
};

const readyPromise = (async () => {
  const mod = await import(moduleUrl);
  const total = mod.duration ?? mod.TOTAL ?? self.duration ?? self.TOTAL;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
    throw new Error('Tier 2 Scene must export duration (or TOTAL) in seconds');
  }
  const fn = mod.renderFrame ?? self.renderFrame;
  if (typeof fn !== 'function') {
    throw new Error('Tier 2 Scene must export renderFrame(ctx, state)');
  }
  window.TOTAL = total;
  const setupData = typeof mod.setup === 'function'
    ? await mod.setup({ width: ${size.w}, height: ${size.h}, scale: 1, fps: ${fps}, duration: total, loadImage, openVideo })
    : undefined;
  await document.fonts?.ready;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Tier 2 Scene canvas has no 2D context');
  window.renderAt = async (t) => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.save();
    try {
      const state = Object.freeze({
        t,
        frame: Math.round(t * ${fps}),
        fps: ${fps},
        duration: total,
        progress: total > 0 ? Math.min(1, Math.max(0, t / total)) : 0,
        width: ${size.w},
        height: ${size.h},
        scale: 1,
        data: setupData,
      });
      await fn(ctx, state);
    } finally {
      ctx.restore();
    }
  };
  const qp = new URLSearchParams(location.search);
  if (qp.has('t')) {
    await window.renderAt(Number(qp.get('t')) || 0);
  }
})().catch((err) => {
  const msg = err && err.message ? err.message : String(err);
  document.body.append(document.createTextNode('window.ready failed: ' + msg));
  throw err;
});
void readyPromise.catch(() => {});
window.ready = readyPromise;
</script>
</body>
</html>`
  writeFileSync(runnerPath, html)
  return {
    runnerPath,
    cleanup: () => {
      try {
        rmSync(runnerDir, { recursive: true, force: true })
      } catch {}
    },
  }
}

async function checkScene(browser, scenePath, out, index, isModule = false) {
  let runner
  const htmlPath = isModule ? (runner = createTier2ModuleRunner(scenePath)).runnerPath : scenePath
  const url = pathToFileURL(htmlPath).href
  const loadsDomeVideo = isModule || hasDomeVideoScript(htmlPath)
  const page = await browser.newPage()
  const errors = []
  // DOME's /dome-video.js is not there outside DOME: the stand-in draws the video only when the Scene actually loads /dome-video.js (or is a Tier 2 module).
  if (loadsDomeVideo) await page.addInitScript({ path: STAND_IN })
  page.on('pageerror', (e) => errors.push(e.message))
  page.on(
    'console',
    (m) => m.type() === 'error' && !(loadsDomeVideo && /\/dome-video\.js(?:\?|$)/.test(m.location().url)) && errors.push(m.text()),
  )
  // Each runs in the page, so each builds its own timeout: page.evaluate takes no closures.
  try {
    await page.goto(url)
    // What DOME checks before the first Frame.
    const total = await page.evaluate(
      async ({ w, h, fps, limit }) => {
        const late = new Promise((_, reject) => setTimeout(() => reject(new Error(`window.ready never resolved (waited ${limit / 1000}s)`)), limit))
        await Promise.race([window.ready ?? document.fonts.ready, late])
        const c = document.getElementById('c')
        if (typeof window.renderFrame === 'function' && typeof window.renderAt !== 'function' && c) {
          c.width = w
          c.height = h
          const ctx = c.getContext('2d')
          const fn = window.renderFrame
          window.renderAt = async (rt) => {
            ctx.setTransform(1, 0, 0, 1, 0, 0)
            ctx.clearRect(0, 0, c.width, c.height)
            ctx.save()
            try {
              const dur = window.TOTAL
              const safeDur = typeof dur === 'number' && Number.isFinite(dur) && dur > 0 ? dur : 0
              await fn(ctx, Object.freeze({
                t: rt,
                frame: Math.round(rt * fps),
                fps,
                duration: dur,
                progress: safeDur > 0 ? Math.min(1, Math.max(0, rt / safeDur)) : 0,
                width: w,
                height: h,
                scale: 1,
                data: undefined,
              }))
            } finally {
              ctx.restore()
            }
          }
        }
        if (typeof window.renderAt !== 'function') throw new Error('no window.renderAt(t)')
        if (!c || c.width !== w || c.height !== h) throw new Error(`no <canvas id="c"> of ${w}x${h}`)
        const T = window.TOTAL
        if (typeof T !== 'number' || !(T >= 0) || T === Infinity) throw new Error('no window.TOTAL length in seconds')
        return T
      },
      { ...size, fps, limit: LIMIT },
    )
    const end = Math.max(0, (frameCount(total, fps) - 1) / fps)
    errors.push(...checkDurationRules(total, index))
    for (const [name, t] of [['start', 0], ['middle', total / 2], ['end', end], ...at.map((t) => [`t${t}`, t])]) {
      const draw = ({ t, limit }) => {
        const late = new Promise((_, reject) => setTimeout(() => reject(new Error(`renderAt(${t}) never returned (waited ${limit / 1000}s)`)), limit))
        return Promise.race([window.renderAt(t), late])
      }
      await page.evaluate(draw, { t, limit: LIMIT })
      await page.locator('#c').screenshot({ path: `${out}-${name}.png`, omitBackground: true })
    }
  } catch (e) {
    // A window.ready that rejects or hangs, a contract check, a renderAt that throws or hangs.
    errors.push(e.message.split('\n')[0].replace(/^page\.evaluate: (Error: )?/, ''))
  } finally {
    await page.close()
    runner?.cleanup()
  }
  return errors
}

// The places DOME's Setup looks (src/main/setup-checks.ts findBrowser), so a browser Setup found is found here.
function findBrowser() {
  const env = process.env
  if (process.platform === 'win32')
    return [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA]
      .filter(Boolean)
      .flatMap((root) => ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'].map((b) => join(root, b)))
      .find((p) => existsSync(p))
  if (process.platform === 'darwin')
    return ['/Applications', join(homedir(), 'Applications')]
      .flatMap((apps) => ['Google Chrome', 'Microsoft Edge', 'Chromium'].map((b) => `${apps}/${b}.app/Contents/MacOS/${b}`))
      .find((p) => existsSync(p))
  // Flatpak puts its launchers (named by app id) on PATH too.
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'com.google.Chrome', 'org.chromium.Chromium', 'com.microsoft.Edge']
  return (env.PATH ?? '').split(delimiter).flatMap((d) => names.map((b) => join(d, b))).find((p) => existsSync(p))
}

// The still check with logging: a Scene fails on an uncaught error from its own files or a failed window.ready.
function stillCheck(exe, scenePath, isModule = false) {
  let runner
  try {
    const htmlPath = isModule ? (runner = createTier2ModuleRunner(scenePath)).runnerPath : scenePath
    const url = pathToFileURL(htmlPath).href
    const loadsDomeVideo = isModule || hasDomeVideoScript(htmlPath)
    const profile = mkdtempSync(join(tmpdir(), 'dome-check-'))
    const args = ['--headless', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${profile}`, '--enable-logging=stderr', '--virtual-time-budget=3000', '--dump-dom', `${url}?t=0`]
    const r = spawnSync(exe, args, { encoding: 'utf8', timeout: 2 * LIMIT, maxBuffer: 64 << 20 })
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    } catch {}
    // A browser killed by the timeout or failing to run never drew the Scene: not a pass.
    if (r.error || r.signal) return [`the browser did not finish the Scene (${r.error?.message ?? r.signal}): it may hang`]
    // dump-dom on stdout, console lines on stderr: read both.
    const log = `${r.stdout ?? ''}${r.stderr ?? ''}`
    const uncaught = log.split(/\r?\n/).filter((l) => /CONSOLE.*"Uncaught/.test(l) && l.includes('source: file:')).map((l) => /"(.*)", source/.exec(l)?.[1] ?? l)
    // The video stand-in needs Playwright's init script: only map domeVideo errors when the Scene actually loads /dome-video.js.
    if (loadsDomeVideo && (uncaught.some((e) => e.includes('domeVideo is not defined')) || log.includes('draws a video (domeVideo): install Playwright'))) {
      return ['draws a video (domeVideo): install Playwright to check it']
    }
    const ready = /window\.ready failed[^<]*/.exec(log)
    return ready ? [...uncaught, ready[0]] : uncaught
  } finally {
    runner?.cleanup()
  }
}

const needsBrowser = scenes.some((f) => typeof f === 'string' && !f.toLowerCase().endsWith('.json'))
const pw = needsBrowser ? findPlaywright() : null
let browser = null
let exe = null
let out = null
if (needsBrowser) {
  // Restore real user home/profile when launched from test harnesses (e.g. ready-env) so Chrome/Edge/Playwright find profiles.
  try {
    const realHome = userInfo().homedir
    if (realHome) {
      process.env.HOME = realHome
      if (process.platform === 'win32') process.env.USERPROFILE = realHome
    }
  } catch {}
  if (pw) {
    const opts = { args: ['--allow-file-access-from-files'] }
    const launchErrors = []
    const launch = (channel) => () =>
      pw.chromium.launch({ ...opts, channel }).catch((err) => {
        launchErrors.push(`${channel ?? 'chromium'}: ${err instanceof Error ? err.message : String(err)}`)
        throw err
      })
    // Chrome, then Edge, then Playwright's own Chromium (npx playwright install chromium).
    browser = await launch('chrome')().catch(launch('msedge')).catch(launch(undefined)).catch(() => null)
    if (!browser) {
      const detail = launchErrors.length ? `\n${launchErrors.join('\n')}` : ''
      quit(`Playwright found no browser to launch: install Google Chrome, or run npx playwright install chromium${detail}`)
    }
    out = outArg ? resolve(outArg) : mkdtempSync(join(tmpdir(), 'dome-stills-'))
  } else {
    console.log('Playwright is not installed, so this runs the still check fallback. It catches less: no console.error, Scene contract, renderAt or hanging window.ready checks.')
    console.log('For the full check: npm install playwright, in the Project folder or with -g, then run this again. It uses your Chrome or Edge.')
    exe = findBrowser()
    if (!exe) quit('No Chrome or Edge found for the still check: install Google Chrome or Microsoft Edge')
  }
}

let failed = 0
for (const [i, file] of scenes.entries()) {
  const path = join(dir, String(file))
  const isJson = isTier1SceneFile(file)
  const isModule = isTier2ModuleFile(file)
  // One Scene per page, a new page each time, so one Scene's globals never hide another's missing function.
  const errors = outside(file)
    ? [`${file} must be a file inside the Project folder`]
    : !existsSync(path)
      ? [`${file} is missing`]
      : isJson
        ? checkJsonScene(path, i, file)
        : browser
          ? await checkScene(browser, path, join(out, `scene-${i + 1}`), i, isModule)
          : stillCheck(exe, path, isModule)
  if (errors.length) failed++
  console.log(`${errors.length ? 'FAIL' : 'PASS'} ${file}`)
  for (const e of errors) console.log(`  ${e}`)
}
await browser?.close()
// A listed Audio file that is missing stops the Export.
for (const a of Array.isArray(project.audio) ? project.audio : []) {
  const file = a?.file
  const problem = outside(file) ? 'must be a file inside the Project folder' : !existsSync(join(dir, file)) ? 'is missing' : null
  if (problem) failed++, console.log(`FAIL audio ${file}\n  ${file} ${problem}`)
}
if (projectCaptionPresets.length > 1) {
  const first = projectCaptionPresets[0]
  const conflicts = projectCaptionPresets.filter((c) => c.preset !== first.preset)
  if (conflicts.length) {
    failed++
    console.log('FAIL project.json')
    for (const c of conflicts) {
      console.log(`  [mixed_caption_presets] Project mixes caption presets ("${first.preset}" in ${first.sceneFile} vs "${c.preset}" in ${c.sceneFile})`)
    }
  }
}
const styleErrors = validateStyleGatesOnDisk()
if (styleErrors.length) {
  failed++
  console.log('FAIL project.json')
  for (const e of styleErrors) console.log(`  [style_source_gate] ${e}`)
}
if (browser) console.log(`Stills (start, middle, end of each Scene): ${out}`)
console.log(failed ? `${failed} failed` : `All ${scenes.length} Scenes pass`)
process.exitCode = failed ? 1 : 0

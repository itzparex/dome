export const SCENE_SCHEME = 'dome-scene'
export const SCENE_HOST = 'scene'
export const SCENE_ORIGIN = `${SCENE_SCHEME}://${SCENE_HOST}`
export const MAX_TIER2_SCENES = 2

const BOOTSTRAP_TAG = '<script src="/__dome_tier2__/bootstrap.js"></script>'
const HAS_BOOTSTRAP_TAG = /<script\b[^>]*\bsrc\s*=\s*(['"])\/__dome_tier2__\/bootstrap\.js\1/i

/** True when `file` is a Tier 1 declarative `.json` Scene. */
export const isTier1SceneFile = (file: string): boolean => file.toLowerCase().endsWith('.json')

/** True when `file` is a Tier 2 ES module (`.js` or `.mjs`) Scene. */
export const isTier2ModuleFile = (file: string): boolean => /\.(?:mjs|js)$/i.test(file)

/** True when an HTML Scene source defines the Tier 2 `renderFrame` shorthand. */
export const hasRenderFrameSource = (htmlSource: string): boolean =>
  /\b(?:window\.|self\.|globalThis\.)?renderFrame\s*=|\bfunction\s+renderFrame\b/.test(htmlSource)

const RESERVED_APP_JSON_FILES = new Set(['project.json', 'notes.json', 'assets.json'])

/**
 * Enforces the ADR/A5 ceiling of at most 2 Tier 2 escape-hatch Scenes per video.
 * Legacy v0.0 `.html`-only `renderAt(t)` projects (with zero `.json` and zero `.js`/`.mjs` Scenes)
 * remain valid while still executing inside the cross-origin sandbox.
 */
export function findTier2LimitViolation(
  scenes: readonly string[],
  htmlSources?: ReadonlyMap<string, string>,
): { count: number; files: string[]; message: string } | null {
  const hasTier1Scene = scenes.some((s) => isTier1SceneFile(s) && !RESERVED_APP_JSON_FILES.has(s.toLowerCase()))
  const tier2 = hasTier1Scene
    ? scenes.filter((s) => !isTier1SceneFile(s))
    : scenes.filter((s) => isTier2ModuleFile(s) || (htmlSources?.has(s) === true && hasRenderFrameSource(htmlSources.get(s)!)))
  if (tier2.length <= MAX_TIER2_SCENES) return null
  return {
    count: tier2.length,
    files: tier2,
    message: `at most ${MAX_TIER2_SCENES} Tier 2 escape-hatch Scenes are allowed per video (found ${tier2.length}: ${tier2.join(', ')})`,
  }
}

/**
 * Blocks internal `.dome` handshake/plan metadata, traversal segments, backslashes, and malformed encodings
 * under `/project/*` on the Scene origin while allowing normal Project media, scripts, fonts, and `.dome-cache`.
 */
export function isBlockedSceneProjectPath(pathnameAfterProject: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(pathnameAfterProject)
  } catch {
    return true
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return true
  const segments = decoded.split('/').filter((seg) => seg && seg !== '.')
  return segments.some((seg) => seg === '..' || seg.toLowerCase() === '.dome')
}

/**
 * Resolves `projectDir` and `resolvedFile` through all symlinks/junctions and blocks any target that escapes
 * `projectDir` or resolves inside `.dome` (case-insensitive), failing closed on unreadable/missing paths.
 */
export async function isResolvedSceneFileBlocked(projectDir: string, resolvedFile: string): Promise<boolean> {
  const fsPromises = process.getBuiltinModule?.('node:fs/promises') as typeof import('node:fs/promises') | undefined
  const nodePath = process.getBuiltinModule?.('node:path') as typeof import('node:path') | undefined
  if (!fsPromises || !nodePath) return true
  try {
    const [realRoot, realFile] = await Promise.all([
      fsPromises.realpath(projectDir),
      fsPromises.realpath(resolvedFile),
    ])
    const toCompareKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
    const rootPrefix = realRoot.endsWith(nodePath.sep) ? realRoot : realRoot + nodePath.sep
    if (!toCompareKey(realFile).startsWith(toCompareKey(rootPrefix))) return true
    const rel = nodePath.relative(realRoot, realFile)
    const segments = rel.split(/[\\/]/).filter(Boolean)
    return segments.length === 0 || segments.some((seg) => seg === '..' || seg.toLowerCase() === '.dome')
  } catch {
    return true
  }
}

const maskHtmlComments = (html: string): string =>
  html.replace(/<!--[\s\S]*?(?:-->|$)/g, (m) => ' '.repeat(m.length))

/** Injects the cross-origin sandbox bootstrap script once at the earliest parse point of a Scene HTML page. */
export function injectSceneBootstrap(html: string): string {
  const masked = maskHtmlComments(html)
  if (HAS_BOOTSTRAP_TAG.test(masked)) return html
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(masked)
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length
    return html.slice(0, idx) + BOOTSTRAP_TAG + html.slice(idx)
  }
  const doctypeMatch = /<!doctype[^>]*>/i.exec(masked)
  if (doctypeMatch) {
    const idx = doctypeMatch.index + doctypeMatch[0].length
    return html.slice(0, idx) + BOOTSTRAP_TAG + html.slice(idx)
  }
  return BOOTSTRAP_TAG + html
}

/** Returns the bootstrap script executed inside the `dome-scene://scene` iframe before any Scene scripts. */
export function renderSandboxBootstrapJs(): string {
  return `(() => {
  'use strict';
  const pCreateImageBitmap = createImageBitmap;
  const pMessagePort = MessagePort;
  const pURL = URL;
  const pPromise = Promise;
  const pSetTimeout = setTimeout;
  const pClearTimeout = clearTimeout;
  const pFreeze = Object.freeze;
  const pDefineProperty = Object.defineProperty;
  const pAddEventListener = window.addEventListener.bind(window);
  const pRemoveEventListener = window.removeEventListener.bind(window);
  const pPortPostMessage = pMessagePort.prototype.postMessage;
  const pCreateElement = document.createElement.bind(document);
  const pGetElementById = document.getElementById.bind(document);
  const pGetContext = HTMLCanvasElement.prototype.getContext;
  const pClearRect = CanvasRenderingContext2D.prototype.clearRect;
  const pDrawImage = CanvasRenderingContext2D.prototype.drawImage;
  const pSetTransform = CanvasRenderingContext2D.prototype.setTransform;
  const pSave = CanvasRenderingContext2D.prototype.save;
  const pRestore = CanvasRenderingContext2D.prototype.restore;
  const pBitmapClose = typeof ImageBitmap !== 'undefined' ? ImageBitmap.prototype.close : () => {};

  const STYLE_TEXT = 'html,body{margin:0!important;overflow:hidden!important}#c{display:block}';
  let styleEl = null;
  const ensureResetStyle = () => {
    const target = document.head || document.documentElement;
    if (!target) return;
    if (!styleEl) {
      styleEl = pCreateElement('style');
      styleEl.textContent = STYLE_TEXT;
    }
    if (styleEl.parentNode !== target) target.appendChild(styleEl);
  };
  ensureResetStyle();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureResetStyle, { once: true });
  }

  class ContractError extends Error {}

  const isValidHostOrigin = (origin) => {
    if (location.protocol === 'dome-scene:') return origin === 'dome://app';
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      return /^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|\\[::1\\])(?::\\d+)?$/.test(origin);
    }
    return false;
  };

  let port = null;
  let initialized = false;
  let nextReqId = 1;
  let nextVideoId = 1;
  const videoReqs = new Map();

  const post = (msg, transfer) => {
    if (!port) return;
    if (transfer && transfer.length) pPortPostMessage.call(port, msg, transfer);
    else pPortPostMessage.call(port, msg);
  };

  async function handleOpen(msg) {
    const { reqId, size, t, scale, fps } = msg;
    try {
      ensureResetStyle();
      try {
        await (window.ready ?? document.fonts?.ready);
      } catch (err) {
        post({ type: 'dome:open-err', reqId, message: String(err) });
        return;
      }

      const c = pGetElementById('c');
      if (!c) throw new ContractError('Scene has no <canvas id="c">');

      const want = { w: 2 * Math.round((size.w * scale) / 2), h: 2 * Math.round((size.h * scale) / 2) };
      if (typeof window.renderFrame === 'function' && typeof window.renderAt !== 'function') {
        if (c.width !== want.w || c.height !== want.h) {
          c.width = want.w;
          c.height = want.h;
        }
        const ctx = pGetContext.call(c, '2d');
        if (!ctx) throw new ContractError('Scene canvas has no 2D context');
        const userRenderFrame = window.renderFrame;
        window.renderAt = async (rt) => {
          pSetTransform.call(ctx, 1, 0, 0, 1, 0, 0);
          pClearRect.call(ctx, 0, 0, c.width, c.height);
          pSave.call(ctx);
          try {
            pSetTransform.call(ctx, scale, 0, 0, scale, 0, 0);
            const dur = window.TOTAL;
            const frameRate = fps;
            const safeDur = typeof dur === 'number' && Number.isFinite(dur) && dur > 0 ? dur : 0;
            const state = pFreeze({
              t: rt,
              frame: Math.round(rt * frameRate),
              fps,
              duration: dur,
              progress: safeDur > 0 ? Math.min(1, Math.max(0, rt / safeDur)) : 0,
              width: size.w,
              height: size.h,
              scale,
              data: undefined,
            });
            const out = userRenderFrame(ctx, state);
            if (out && typeof out.then === 'function') await out;
          } finally {
            pRestore.call(ctx);
          }
        };
      }

      if (typeof window.renderAt !== 'function') throw new ContractError('Scene has no window.renderAt(t)');
      if (c.width !== want.w || c.height !== want.h) {
        throw new ContractError(
          scale === 1
            ? \`Scene canvas is \${c.width}x\${c.height}, Project Design size is \${size.w}x\${size.h}\`
            : \`Scene canvas is \${c.width}x\${c.height}, ?scale=\${+scale.toFixed(3)} needs \${want.w}x\${want.h}: \` +
                \`width 2 * Math.round(\${size.w} * scale / 2), height 2 * Math.round(\${size.h} * scale / 2)\`,
        );
      }

      const total = window.TOTAL;
      if (typeof total !== 'number' || !(total >= 0) || total === Infinity) {
        throw new ContractError('Scene has no window.TOTAL length in seconds');
      }

      try {
        const out = window.renderAt(Math.min(t, total));
        if (out && typeof out.then === 'function') await out;
      } catch (err) {
        post({ type: 'dome:open-err', reqId, message: String(err) });
        return;
      }

      const bitmap = await pCreateImageBitmap(c);
      post({ type: 'dome:open-ok', reqId, total, bitmap }, [bitmap]);
    } catch (err) {
      const message = err instanceof ContractError
        ? err.message
        : err && typeof err === 'object' && 'message' in err
          ? String(err.message)
          : String(err);
      post({ type: 'dome:open-err', reqId, message });
    }
  }

  async function handleDraw(msg) {
    const { reqId, t } = msg;
    try {
      if (typeof window.renderAt !== 'function') throw new Error('Scene has no window.renderAt(t)');
      const c = pGetElementById('c');
      if (!c) throw new Error('Scene has no <canvas id="c">');
      const out = window.renderAt(t);
      if (out && typeof out.then === 'function') await out;
      const bitmap = await pCreateImageBitmap(c);
      post({ type: 'dome:draw-ok', reqId, bitmap }, [bitmap]);
    } catch (err) {
      const message = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
      post({ type: 'dome:draw-err', reqId, message });
    }
  }

  function onPortMessage(ev) {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'dome:video-open-ok' || msg.type === 'dome:video-frame-ok' || msg.type === 'dome:video-err') {
      const pending = videoReqs.get(msg.reqId);
      if (!pending) {
        if (msg.bitmap) pBitmapClose.call(msg.bitmap);
        return;
      }
      videoReqs.delete(msg.reqId);
      if (msg.type === 'dome:video-err') pending.reject(new Error(msg.message || 'domeVideo failed'));
      else pending.resolve(msg);
      return;
    }
    if (msg.type === 'dome:open') {
      void handleOpen(msg);
      return;
    }
    if (msg.type === 'dome:draw') {
      void handleDraw(msg);
    }
  }

  const portPromise = new pPromise((resolvePort) => {
    const onInit = (ev) => {
      if (initialized) return;
      if (ev.source !== window.parent || window.parent === window) return;
      if (!isValidHostOrigin(ev.origin)) return;
      const d = ev.data;
      if (!d || typeof d !== 'object' || d.type !== 'dome:init') return;
      const p = ev.ports && ev.ports[0];
      if (!p) return;
      initialized = true;
      pRemoveEventListener('message', onInit);
      port = p;
      p.onmessage = onPortMessage;
      resolvePort(p);
    };
    pAddEventListener('message', onInit);
  });

  function requestVideo(p, payload) {
    const reqId = nextReqId++;
    return new pPromise((resolve, reject) => {
      videoReqs.set(reqId, { resolve, reject });
      pPortPostMessage.call(p, { ...payload, reqId });
    });
  }

  pDefineProperty(window, '__domeVideoBridge', {
    value: (resolvedHref) => {
      let parsed;
      try {
        parsed = new pURL(resolvedHref);
      } catch {
        throw new Error(\`domeVideo: \${resolvedHref} is not a file in the Project folder\`);
      }
      if (parsed.origin !== location.origin || !parsed.pathname.startsWith('/project/')) {
        throw new Error(\`domeVideo: \${resolvedHref} is not a file in the Project folder\`);
      }

      const videoId = nextVideoId++;
      const pic = pCreateElement('canvas');
      const picCtx = pGetContext.call(pic, '2d');
      let closed = false;
      let queue = pPromise.resolve();
      let waiting;

      const ready = (async () => {
        const p = await portPromise;
        if (closed) throw new Error('domeVideo: the video was closed');
        const ok = await requestVideo(p, { type: 'dome:video-open', videoId, pathname: parsed.pathname });
        if (closed) throw new Error('domeVideo: the video was closed');
        pic.width = ok.width;
        pic.height = ok.height;
        video.duration = ok.duration;
        video.width = ok.width;
        video.height = ok.height;
      })();
      void ready.catch(() => {});

      async function drawFrame(t) {
        await ready;
        if (closed) throw new Error('domeVideo: the video was closed');
        const p = await portPromise;
        const ok = await requestVideo(p, { type: 'dome:video-frame', videoId, t });
        if (closed) {
          if (ok.bitmap) pBitmapClose.call(ok.bitmap);
          throw new Error('domeVideo: the video was closed');
        }
        pClearRect.call(picCtx, 0, 0, pic.width, pic.height);
        pDrawImage.call(picCtx, ok.bitmap, 0, 0);
        pBitmapClose.call(ok.bitmap);
        return pic;
      }

      const video = {
        duration: 0,
        width: 0,
        height: 0,
        ready,
        frameAt: (t) => {
          if (waiting) {
            waiting.t = t;
            return waiting.frame;
          }
          const job = (waiting = { t });
          job.frame = queue.then(() => {
            waiting = undefined;
            return drawFrame(job.t);
          });
          queue = job.frame.catch(() => {});
          return job.frame;
        },
        close: () => {
          if (closed) return;
          closed = true;
          pic.width = 0;
          pic.height = 0;
          void portPromise.then((p) => pPortPostMessage.call(p, { type: 'dome:video-close', videoId })).catch(() => {});
        },
      };
      return video;
    },
    configurable: false,
    writable: false,
    enumerable: false,
  });
})();`
}

/** Returns the HTML module runner loaded inside the cross-origin sandbox for Tier 2 `.js`/`.mjs` Scenes. */
export function renderTier2RunnerHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<script src="/__dome_tier2__/bootstrap.js"></script>
<script src="/dome-video.js"></script>
</head>
<body>
<canvas id="c"></canvas>
<script type="module">
const params = new URLSearchParams(location.search);
const modulePath = params.get('module') ?? '';
const w = Number(params.get('w'));
const h = Number(params.get('h'));
const fps = Number(params.get('fps')) || 30;
const scale = Number(params.get('scale') ?? '1') || 1;
const v = params.get('v') ?? '';

const c = document.getElementById('c');
if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0 && Number.isFinite(scale) && scale > 0) {
  c.width = 2 * Math.round((w * scale) / 2);
  c.height = 2 * Math.round((h * scale) / 2);
}

const isSafeProjectPath = (rawPath) => {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/project/')) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (decoded.includes('\\\\') || decoded.includes('\\0')) return false;
  return !decoded.split('/').some((seg) => seg === '..' || seg.toLowerCase() === '.dome');
};

const readyPromise = (async () => {
  if (!isSafeProjectPath(modulePath) || !/\\.(?:mjs|js)$/i.test(modulePath)) {
    throw new Error(\`Invalid Tier 2 Scene module path: \${modulePath}\`);
  }
  const moduleUrl = new URL(modulePath, location.origin);
  if (v) moduleUrl.searchParams.set('v', v);

  const resolveProjectAsset = (src) => {
    if (typeof src !== 'string' || !src.trim()) {
      throw new Error('Tier 2 asset path must stay inside the Project folder');
    }
    let target;
    try {
      target = new URL(src, moduleUrl);
    } catch {
      throw new Error(\`Tier 2 asset "\${src}" is not a valid URL\`);
    }
    if (target.origin !== location.origin || !isSafeProjectPath(target.pathname)) {
      throw new Error(\`Tier 2 asset "\${src}" must stay inside the Project folder\`);
    }
    return target;
  };

  const loadImage = async (src) => {
    const target = resolveProjectAsset(src);
    if (v && !target.searchParams.has('v')) target.searchParams.set('v', v);
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error(\`Image \${src} could not be loaded\`));
      img.src = target.href;
    });
    if (img.naturalWidth === 0 || img.naturalHeight === 0) {
      throw new Error(\`Image \${src} decoded with zero dimensions\`);
    }
    return img;
  };

  const openedVideos = [];
  const openVideo = (src) => {
    const target = resolveProjectAsset(src);
    const bridge = window.__domeVideoBridge;
    if (typeof bridge !== 'function') throw new Error('domeVideo works only in a Scene that DOME opened');
    const video = bridge(target.href);
    openedVideos.push(video);
    return video;
  };
  addEventListener('pagehide', () => {
    while (openedVideos.length) {
      try {
        openedVideos.pop().close();
      } catch {}
    }
  });

  const mod = await import(moduleUrl.href);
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
    ? await mod.setup({ width: w, height: h, scale, fps, duration: total, loadImage, openVideo })
    : undefined;
  await document.fonts?.ready;

  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Tier 2 Scene canvas has no 2D context');

  window.renderAt = async (t) => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.save();
    try {
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      const frameRate = fps;
      const state = Object.freeze({
        t,
        frame: Math.round(t * frameRate),
        fps,
        duration: total,
        progress: total > 0 ? Math.min(1, Math.max(0, t / total)) : 0,
        width: w,
        height: h,
        scale,
        data: setupData,
      });
      await fn(ctx, state);
    } finally {
      ctx.restore();
    }
  };
})();
void readyPromise.catch(() => {});
window.ready = readyPromise;
</script>
</body>
</html>`
}

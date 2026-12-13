#!/usr/bin/env node
// Builds skills/dome/vendor/three-gltf.bundle.js (three + GLTFLoader minified IIFE with file:// XHR shim)
// and copies three.LICENSE.txt from node_modules/three using Vite's programmatic build API.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const THREE_DIR = join(ROOT, 'node_modules', 'three')
const VENDOR_DIR = join(ROOT, 'skills', 'dome', 'vendor')
const BUNDLE_OUT = join(VENDOR_DIR, 'three-gltf.bundle.js')
const LICENSE_OUT = join(VENDOR_DIR, 'three.LICENSE.txt')

const threePkg = JSON.parse(readFileSync(join(THREE_DIR, 'package.json'), 'utf8'))
const version = threePkg.version
const tempDir = mkdtempSync(join(tmpdir(), 'dome-three-vendor-'))

const ENTRY_SOURCE = `import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

// three@${version} FileLoader uses fetch(), which Chromium refuses on file:// URLs (used by offline check-scenes.mjs).
// Keep fetch() on dome-scene:// and http(s)://, while routing local file:// loads through XMLHttpRequest.
const origFileLoad = THREE.FileLoader.prototype.load;
THREE.FileLoader.prototype.load = function (url, onLoad, onProgress, onError) {
  let raw = url === undefined ? '' : url;
  if (this.path !== undefined) raw = this.path + raw;
  const resolvedUrl = this.manager.resolveURL(raw);
  const isFileProtocol = typeof location !== 'undefined' && location.protocol === 'file:';
  const isLocalUrl = !/^(?:https?:|data:|blob:|dome-scene:|dome:)/i.test(resolvedUrl);

  if (!isFileProtocol || !isLocalUrl) {
    return origFileLoad.call(this, url, onLoad, onProgress, onError);
  }

  const cacheKey = 'file:' + resolvedUrl;
  const cached = THREE.Cache.get(cacheKey);
  if (cached !== undefined) {
    this.manager.itemStart(resolvedUrl);
    setTimeout(() => {
      if (onLoad) onLoad(cached);
      this.manager.itemEnd(resolvedUrl);
    }, 0);
    return;
  }

  const manager = this.manager;
  const responseType = this.responseType || '';
  const mimeType = this.mimeType || '';
  const requestHeader = this.requestHeader || {};
  const withCredentials = Boolean(this.withCredentials);

  manager.itemStart(resolvedUrl);
  const xhr = new XMLHttpRequest();
  xhr.open('GET', resolvedUrl, true);
  xhr.withCredentials = withCredentials;
  if (
    responseType === 'arraybuffer' ||
    responseType === 'blob' ||
    responseType === 'document' ||
    responseType === 'json'
  ) {
    xhr.responseType = responseType;
  }
  if (mimeType && xhr.overrideMimeType) {
    xhr.overrideMimeType(mimeType);
  }
  for (const [key, val] of Object.entries(requestHeader)) {
    xhr.setRequestHeader(key, val);
  }
  if (onProgress) {
    xhr.onprogress = (ev) => onProgress(ev);
  }
  xhr.onload = () => {
    const hasData =
      responseType === 'arraybuffer' ||
      responseType === 'blob' ||
      responseType === 'document' ||
      responseType === 'json'
        ? xhr.response !== null && xhr.response !== undefined
        : typeof xhr.responseText === 'string' || xhr.response != null;
    if (xhr.status === 200 || (xhr.status === 0 && hasData)) {
      const data = responseType ? xhr.response : xhr.responseText;
      THREE.Cache.add(cacheKey, data);
      if (onLoad) onLoad(data);
      manager.itemEnd(resolvedUrl);
    } else {
      const err = new Error('FileLoader XHR failed for "' + resolvedUrl + '" (status ' + xhr.status + ')');
      if (onError) onError(err);
      manager.itemError(resolvedUrl);
      manager.itemEnd(resolvedUrl);
    }
  };
  xhr.onerror = () => {
    const err = new Error('FileLoader XHR network error for "' + resolvedUrl + '"');
    if (onError) onError(err);
    manager.itemError(resolvedUrl);
    manager.itemEnd(resolvedUrl);
  };
  xhr.onabort = () => {
    const err = new Error('FileLoader XHR aborted for "' + resolvedUrl + '"');
    if (onError) onError(err);
    manager.itemError(resolvedUrl);
    manager.itemEnd(resolvedUrl);
  };
  xhr.send(null);
};

const DOME_THREE = Object.assign({}, THREE, { GLTFLoader });
if (typeof window !== 'undefined') {
  window.THREE = DOME_THREE;
}
export default DOME_THREE;
`;

try {
  const entryPath = join(tempDir, 'entry.js')
  const outDir = join(tempDir, 'dist')
  writeFileSync(entryPath, ENTRY_SOURCE, 'utf8')
  mkdirSync(outDir, { recursive: true })
  mkdirSync(VENDOR_DIR, { recursive: true })

  await build({
    root: ROOT,
    configFile: false,
    logLevel: 'warn',
    resolve: {
      alias: {
        three: THREE_DIR,
      },
    },
    build: {
      outDir,
      emptyOutDir: true,
      minify: true,
      sourcemap: false,
      lib: {
        entry: entryPath,
        formats: ['iife'],
        name: '__DOME_THREE__',
        fileName: () => 'three-gltf.bundle.js',
      },
      rolldownOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  })

  const built = readFileSync(join(outDir, 'three-gltf.bundle.js'), 'utf8')
  const banner = `/*! three@${version} + GLTFLoader (MIT License — see three.LICENSE.txt) */\n`
  writeFileSync(BUNDLE_OUT, banner + built, 'utf8')
  copyFileSync(join(THREE_DIR, 'LICENSE'), LICENSE_OUT)
  console.log(`Built ${BUNDLE_OUT} (${Buffer.byteLength(banner + built, 'utf8')} bytes)`)
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}

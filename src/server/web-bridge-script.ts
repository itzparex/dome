import type { Theme } from '../main/settings'

const safeJson = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

/**
 * Generates the boot script injected into index.html when DOME runs on localhost.
 * Paints data-platform="web" and data-theme synchronously before first paint and exposes the exact same
 * one-time window.dome.take() bridge as src/preload/index.ts, backed by same-origin authenticated API calls.
 */
export function renderWebBridgeScript(opts: { token: string; initialTheme: Theme; version: string }): string {
  return `(() => {
  const TOKEN = ${safeJson(opts.token)};
  const VERSION = ${safeJson(opts.version)};
  let theme = ${safeJson(opts.initialTheme)};
  const osLight = matchMedia('(prefers-color-scheme: light)');
  const paint = () => {
    document.documentElement.dataset.theme = theme === 'system' ? (osLight.matches ? 'light' : 'dark') : theme;
  };
  document.documentElement.dataset.platform = 'web';
  paint();
  osLight.addEventListener('change', paint);

  async function api(method, path, body, extraHeaders) {
    const headers = { 'x-dome-token': TOKEN, ...(extraHeaders || {}) };
    let payload;
    if (body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof Blob) {
      payload = body;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(path, { method, headers, body: payload, cache: 'no-store' });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    if (!res.ok) {
      const msg = (data && typeof data === 'object' && typeof data.error === 'string' && data.error) || (typeof data === 'string' && data) || ('Request failed (' + res.status + ')');
      throw new Error(msg);
    }
    return data;
  }

  async function uploadFiles(files) {
    const added = [];
    const refused = [];
    for (const file of files) {
      try {
        const buf = await file.arrayBuffer();
        const res = await api('POST', '/api/files/upload', buf, {
          'content-type': 'application/octet-stream',
          'x-dome-filename': encodeURIComponent(file.name || 'file'),
        });
        if (res && res.blocker) refused.push(res.blocker);
        else if (res && res.name) added.push(res.name);
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        if (!file.type && file.size === 0) {
          refused.push((file.name || 'Folder') + ' looks like a folder. In browser mode, click Projects -> Open folder to open a Project folder');
        } else {
          refused.push((file.name || 'File') + ': ' + msg);
        }
      }
    }
    return [...(added.length ? ['Added ' + added.join(', ')] : []), ...refused].join('. ');
  }

  function pickBrowserFiles() {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.style.display = 'none';
      const done = (files) => {
        input.remove();
        resolve(files);
      };
      input.addEventListener('change', () => done(Array.from(input.files || [])), { once: true });
      input.addEventListener('cancel', () => done([]), { once: true });
      document.body.appendChild(input);
      input.click();
    });
  }

  const fileListeners = new Set();
  const whisperListeners = new Set();
  const healthListeners = new Set();
  let streamStarted = false;
  function startEventStream() {
    if (streamStarted) return;
    streamStarted = true;
    const connect = async () => {
      while (true) {
        try {
          const res = await fetch('/api/events', { headers: { 'x-dome-token': TOKEN }, cache: 'no-store' });
          if (!res.ok || !res.body) throw new Error('Event stream closed');
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\\n\\n')) !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let eventType = 'message';
              for (const line of block.split('\\n')) {
                if (line.startsWith('event:')) {
                  eventType = line.slice(6).trim();
                  continue;
                }
                if (!line.startsWith('data:')) continue;
                try {
                  const ev = JSON.parse(line.slice(5).trim());
                  if (eventType === 'whisper') {
                    for (const cb of whisperListeners) cb(ev);
                  } else if (eventType === 'health') {
                    for (const cb of healthListeners) cb(ev);
                  } else if (typeof ev.file === 'string') {
                    for (const cb of fileListeners) cb(ev.file, ev.own === true);
                  }
                } catch {}
              }
            }
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 1200));
      }
    };
    void connect();
  }

  const bridge = {
    project: {
      state: () => api('GET', '/api/project/state'),
      choose: async () => {
        const res = await api('POST', '/api/project/choose');
        if (res && res.needPrompt) {
          const entered = window.prompt('Enter the full folder path of your Project (for example: /Users/you/Movies/MyVideo):');
          if (!entered || !entered.trim()) return undefined;
          const opened = await api('POST', '/api/project/open', { dir: entered.trim() });
          if (opened && opened.reloaded) {
            location.reload();
            return undefined;
          }
          return opened && opened.error ? opened.error : undefined;
        }
        if (res && res.reloaded) {
          location.reload();
          return undefined;
        }
        return res && res.error ? res.error : undefined;
      },
      openSample: async () => {
        const res = await api('POST', '/api/project/open-sample');
        if (res && res.reloaded) {
          location.reload();
          return undefined;
        }
        return res && res.error ? res.error : undefined;
      },
      drop: async (files, _mayOpen) => {
        if (!files || !files.length) return 'Drop files to copy them into the open Project';
        return uploadFiles(files);
      },
      openRecent: async (dir) => {
        const res = await api('POST', '/api/project/open-recent', { dir });
        if (res && res.reloaded) {
          location.reload();
          return undefined;
        }
        return res && res.error ? res.error : undefined;
      },
      openSample: async () => {
        const res = await api('POST', '/api/project/open-sample');
        if (res && res.reloaded) {
          location.reload();
          return undefined;
        }
        return res && res.error ? res.error : undefined;
      },
      removeRecent: async (dir) => (await api('POST', '/api/project/remove-recent', { dir })).recent,
      setAudio: async (list) => (await api('POST', '/api/project/audio', { list })).changed === true,
      deleteScene: async (index, file) => (await api('POST', '/api/project/delete-scene', { index, file })).scenes,
      manifest: () => api('GET', '/api/project/manifest'),
      health: () => api('GET', '/api/project/health'),
      onHealthChange: (cb) => {
        healthListeners.add(cb);
        startEventStream();
      },
    },
    files: {
      list: async () => (await api('GET', '/api/files/list')).files,
      choose: async () => {
        const res = await api('POST', '/api/files/choose');
        if (res && res.needUpload) {
          const picked = await pickBrowserFiles();
          return picked.length ? uploadFiles(picked) : '';
        }
        return (res && res.message) || '';
      },
    },
    clipboard: {
      write: async (text) => {
        try {
          await api('POST', '/api/clipboard', { text });
        } catch (err) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
          } else {
            throw err;
          }
        }
      },
    },
    agent: {
      handoff: (target, prompt) => api('POST', '/api/agent/handoff', { target, prompt }),
    },
    window: {
      minimize: async () => {},
      toggleMaximize: async () => {},
      close: async () => {},
      onMaximized: (cb) => { queueMicrotask(() => cb(false)); },
    },
    tools: () => api('GET', '/api/tools'),
    setupPassed: async () => (await api('GET', '/api/tools/passed')).passed === true,
    media: () => api('GET', '/api/tools/media'),
    recheckTools: () => api('POST', '/api/tools/recheck'),
    installSkill: async () => {
      const res = await api('POST', '/api/tools/install-skill', { force: false });
      if (res && res.confirmReplace) {
        const ok = window.confirm("Replace your ~/.claude/skills/dome with this DOME's copy?\\nYour changes to it are lost.");
        if (!ok) return api('GET', '/api/tools');
        return (await api('POST', '/api/tools/install-skill', { force: true })).checks;
      }
      return res.checks;
    },
    runInstall: async (id) => { await api('POST', '/api/tools/run', { id }); },
    settings: {
      get: () => api('GET', '/api/settings'),
      setIdleMinutes: async (minutes) => (await api('POST', '/api/settings/idle-minutes', { minutes })).idleMinutes,
      setTheme: async (t) => {
        theme = (await api('POST', '/api/settings/theme', { theme: t })).theme;
        paint();
        return theme;
      },
      setHandoffAgent: async (target) => (await api('POST', '/api/settings/handoff-agent', { target })).handoffAgent,
      markGuideSeen: async () => (await api('POST', '/api/settings/guide-seen')).guideSeen === true,
    },
    updates: {
      version: async () => VERSION,
      check: async () => {},
      download: async () => {},
      install: async () => {},
      open: async () => {},
      onStatus: (cb) => { queueMicrotask(() => cb({ state: 'off' })); },
    },
    whisper: {
      status: () => api('GET', '/api/whisper/status'),
      install: () => api('POST', '/api/whisper/install'),
      cancel: async () => { await api('POST', '/api/whisper/cancel'); },
      onProgress: (cb) => {
        whisperListeners.add(cb);
        startEventStream();
        void api('GET', '/api/whisper/status').then(cb, () => {});
      },
    },
    onFileSaved: (cb) => {
      fileListeners.add(cb);
      startEventStream();
    },
    notes: {
      write: async (json) => { await api('POST', '/api/notes/write', { json }); },
      image: async (n, png) => {
        if (png === null) {
          await api('DELETE', '/api/notes/image?n=' + encodeURIComponent(String(n)));
        } else {
          await api('PUT', '/api/notes/image?n=' + encodeURIComponent(String(n)), png, { 'content-type': 'image/png' });
        }
      },
    },
    export: {
      check: async (audio, target) => { await api('POST', '/api/export/check', target === undefined ? { audio } : { audio, target }); },
      begin: async (defaultName, audio) => (await api('POST', '/api/export/begin', { defaultName, audio })).target,
      write: async (data, position) => {
        await api('POST', '/api/export/write?position=' + encodeURIComponent(String(position)), data, { 'content-type': 'application/octet-stream' });
      },
      finish: async () => { await api('POST', '/api/export/finish'); },
      abort: async () => { await api('POST', '/api/export/abort'); },
      setRunning: async (on) => { await api('POST', '/api/export/running', { on: on === true }); },
    },
    review: {
      inspect: (knobs) => api('POST', '/api/review/inspect', knobs === undefined ? {} : { knobs }),
      save: (req) => api('POST', '/api/review/save', req),
    },
  };

  let taken = false;
  Object.defineProperty(window, 'dome', {
    value: Object.freeze({
      take() {
        if (taken) throw new Error('The DOME bridge is already taken');
        taken = true;
        return bridge;
      },
    }),
    configurable: false,
    writable: false,
  });
})();`
}

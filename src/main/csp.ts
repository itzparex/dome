import { SCENE_ORIGIN } from './scene-sandbox'

const VALID_NONCE = /^[A-Za-z0-9+/=_-]+$/

function parseLocalOrigin(rawUrl: string | undefined, label: 'devUrl' | 'sceneOrigin'): { httpOrigin: string; wsOrigin: string } | null {
  const raw = rawUrl?.trim()
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid ${label} for CSP: ${rawUrl}`)
  }
  const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
  const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]'
  if (!isHttp || !isLocalHost) {
    throw new Error(`Untrusted ${label} for CSP: ${rawUrl}`)
  }
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  return { httpOrigin: parsed.origin, wsOrigin: `${wsProto}//${parsed.host}` }
}

function parseSceneOrigin(sceneOrigin?: string): string | null {
  const raw = sceneOrigin?.trim()
  if (!raw) return null
  if (raw === SCENE_ORIGIN) return SCENE_ORIGIN
  return parseLocalOrigin(raw, 'sceneOrigin')!.httpOrigin
}

/** Strict offline Content-Security-Policy for the DOME editor app window and localhost web UI. */
export function appCsp(opts?: { devUrl?: string; scriptNonce?: string; sceneOrigin?: string }): string {
  let noncePart = ''
  if (opts?.scriptNonce !== undefined && opts.scriptNonce !== '') {
    if (!VALID_NONCE.test(opts.scriptNonce)) {
      throw new Error('Invalid CSP script nonce')
    }
    noncePart = ` 'nonce-${opts.scriptNonce}'`
  }

  const dev = parseLocalOrigin(opts?.devUrl, 'devUrl')
  const parsedSceneOrigin = parseSceneOrigin(opts?.sceneOrigin)
  const extraSceneOrigin = parsedSceneOrigin && parsedSceneOrigin !== SCENE_ORIGIN ? ` ${parsedSceneOrigin}` : ''
  const frameSrc = `frame-src 'self' dome-scene:${extraSceneOrigin}`

  if (!dev) {
    return (
      `default-src 'self'; ` +
      `script-src 'self'${noncePart}; ` +
      `style-src 'self' 'unsafe-inline'; ` +
      `img-src 'self' data: blob:; ` +
      `media-src 'self' data: blob:; ` +
      `font-src 'self' data:; ` +
      `connect-src 'self' data: blob:; ` +
      `${frameSrc}; ` +
      `worker-src 'self' blob:; ` +
      `object-src 'none'; ` +
      `base-uri 'none'; ` +
      `form-action 'none'`
    )
  }

  return (
    `default-src 'self' ${dev.httpOrigin}; ` +
    `script-src 'self'${noncePart} ${dev.httpOrigin}; ` +
    `style-src 'self' 'unsafe-inline' ${dev.httpOrigin}; ` +
    `img-src 'self' data: blob: ${dev.httpOrigin}; ` +
    `media-src 'self' data: blob: ${dev.httpOrigin}; ` +
    `font-src 'self' data: ${dev.httpOrigin}; ` +
    `connect-src 'self' data: blob: ${dev.httpOrigin} ${dev.wsOrigin}; ` +
    `${frameSrc}; ` +
    `worker-src 'self' blob: ${dev.httpOrigin}; ` +
    `object-src 'none'; ` +
    `base-uri 'none'; ` +
    `form-action 'none'`
  )
}

/** Strict offline Content-Security-Policy for user/agent-authored Project Scene iframes and assets. */
export function sceneCsp(): string {
  return (
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline'; " +
    "style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; " +
    "media-src 'self' data: blob:; " +
    "font-src 'self' data:; " +
    "connect-src 'self' data: blob:; " +
    "frame-src 'none'; " +
    "worker-src 'self' blob:; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "form-action 'none'"
  )
}

/** Returns a Response with cloned headers and `content-security-policy` set to `csp`. */
export function withCspHeader(res: Response, csp: string): Response {
  const headers = new Headers(res.headers)
  headers.set('content-security-policy', csp)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

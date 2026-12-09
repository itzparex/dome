import { describe, expect, test } from 'vitest'
import { appCsp, sceneCsp, withCspHeader } from './csp'

describe('csp', () => {
  test('appCsp returns the strict offline production baseline', () => {
    const csp = appCsp()
    expect(csp).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; frame-src 'self' dome-scene:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'",
    )
    expect(csp).not.toMatch(/\bhttps?:/)
    expect(csp).not.toContain('*')
    expect(csp).not.toContain("'unsafe-eval'")
  })

  test('appCsp validates sceneOrigin and allows dome-scene://scene or loopback scene servers without duplicates', () => {
    expect(appCsp({ sceneOrigin: 'dome-scene://scene' })).toContain("frame-src 'self' dome-scene:;")
    expect(appCsp({ sceneOrigin: 'http://127.0.0.1:4321' })).toContain(
      "frame-src 'self' dome-scene: http://127.0.0.1:4321;",
    )
    expect(appCsp({ devUrl: 'http://localhost:5173', sceneOrigin: 'http://localhost:4321' })).toContain(
      "frame-src 'self' dome-scene: http://localhost:4321;",
    )

    expect(() => appCsp({ sceneOrigin: 'dome-scene://other' })).toThrow(/sceneOrigin/i)
    expect(() => appCsp({ sceneOrigin: 'https://evil.example:4321' })).toThrow(/sceneOrigin/i)
    expect(() => appCsp({ sceneOrigin: 'not-a-url' })).toThrow(/sceneOrigin/i)
  })

  test('appCsp adds script nonce when provided and rejects unsafe nonce values', () => {
    const csp = appCsp({ scriptNonce: 'abc123+==' })
    expect(csp).toContain("script-src 'self' 'nonce-abc123+=='")
    expect(csp).toContain("object-src 'none'")

    expect(() => appCsp({ scriptNonce: "bad'; object-src *" })).toThrow(/nonce/i)
    expect(() => appCsp({ scriptNonce: 'has space' })).toThrow(/nonce/i)
  })

  test('appCsp allows only the given local dev server origin and its ws HMR origin', () => {
    const csp = appCsp({ devUrl: 'http://localhost:5173/index.html?foo=bar' })
    expect(csp).toContain("script-src 'self' http://localhost:5173")
    expect(csp).toContain("connect-src 'self' data: blob: http://localhost:5173 ws://localhost:5173")
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'")
    expect(csp).not.toMatch(/(?:^|\s)https?:(?:\s|;|$)/)
    expect(csp).not.toMatch(/(?:^|\s)wss?:(?:\s|;|$)/)
    expect(csp).not.toContain('*')

    const loopback = appCsp({ devUrl: 'http://127.0.0.1:5173' })
    expect(loopback).toContain('http://127.0.0.1:5173')
    expect(loopback).toContain('ws://127.0.0.1:5173')

    const httpsDev = appCsp({ devUrl: 'https://localhost:5173' })
    expect(httpsDev).toContain('https://localhost:5173')
    expect(httpsDev).toContain('wss://localhost:5173')

    const combo = appCsp({ devUrl: 'http://localhost:5173', scriptNonce: 'n0nc3' })
    expect(combo).toContain("script-src 'self' 'nonce-n0nc3' http://localhost:5173")

    expect(() => appCsp({ devUrl: 'https://evil.example:5173' })).toThrow(/devUrl/i)
    expect(() => appCsp({ devUrl: 'not-a-url' })).toThrow(/devUrl/i)
  })

  test('sceneCsp blocks external network fetches, nested frames, objects, and forms while allowing Scene self/data/blob media', () => {
    const csp = sceneCsp()
    expect(csp).toBe(
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: blob:; frame-src 'none'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'none'",
    )
    expect(csp).not.toMatch(/\bhttps?:/)
    expect(csp).not.toContain('*')
    expect(csp).not.toContain("'unsafe-eval'")
  })

  test('withCspHeader clones headers and sets content-security-policy without mutating original response', async () => {
    const original = new Response('hello', {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
    })
    const csp = sceneCsp()
    const wrapped = withCspHeader(original, csp)

    expect(original.headers.get('content-security-policy')).toBeNull()
    expect(wrapped.status).toBe(200)
    expect(wrapped.statusText).toBe('OK')
    expect(wrapped.headers.get('content-type')).toBe('text/plain')
    expect(wrapped.headers.get('cache-control')).toBe('no-store')
    expect(wrapped.headers.get('content-security-policy')).toBe(csp)
    expect(await wrapped.text()).toBe('hello')
  })
})

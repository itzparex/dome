import { describe, expect, test, vi } from 'vitest'
import { installTrustedUiGuard, isTrustedUiEvent, PRIVILEGED_SELECTOR } from './trusted-ui'

type Listener = (e: MockEvent) => void

type MockEvent = {
  type: string
  isTrusted: boolean
  target: MockElement | MockTextNode | null
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopImmediatePropagation(): void
}

class MockTextNode {
  nodeType = 3
  constructor(public parentElement: MockElement | null) {}
}

class MockElement {
  id = ''
  classList: Set<string>
  attrs = new Map<string, string>()
  parentElement: MockElement | null = null
  listeners = new Map<string, Listener[]>()

  constructor(
    public tagName: string,
    opts: { id?: string; classes?: string[]; attrs?: Record<string, string>; parent?: MockElement | null } = {},
  ) {
    this.id = opts.id ?? ''
    this.classList = new Set(opts.classes ?? [])
    for (const [k, v] of Object.entries(opts.attrs ?? {})) this.attrs.set(k, v)
    this.parentElement = opts.parent ?? null
  }

  addEventListener(type: string, fn: Listener) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => this.matchesSingle(part))
  }

  private matchesSingle(selector: string): boolean {
    const parts = selector.split(/\s+/).filter(Boolean)
    if (!parts.length) return false
    if (!this.matchesSimple(parts[parts.length - 1])) return false
    if (parts.length === 1) return true
    let cur = this.parentElement
    const ancestorParts = parts.slice(0, -1).join(' ')
    while (cur) {
      if (cur.matchesSingle(ancestorParts)) return true
      cur = cur.parentElement
    }
    return false
  }

  private matchesSimple(sel: string): boolean {
    let rest = sel
    const tagMatch = /^[a-zA-Z0-9-]+/.exec(rest)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    while (rest.length) {
      if (rest.startsWith('#')) {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rest)!
        if (this.id !== m[1]) return false
        rest = rest.slice(m[0].length)
      } else if (rest.startsWith('.')) {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest)!
        if (!this.classList.has(m[1])) return false
        rest = rest.slice(m[0].length)
      } else if (rest.startsWith('[')) {
        const m = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]/.exec(rest)!
        if (this.attrs.get(m[1]) !== m[2]) return false
        rest = rest.slice(m[0].length)
      } else {
        return false
      }
    }
    return true
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }
}

class MockDocument {
  capture = new Map<string, Listener[]>()
  bubble = new Map<string, Listener[]>()

  addEventListener(type: string, fn: Listener, options?: boolean | AddEventListenerOptions) {
    const cap = typeof options === 'boolean' ? options : !!options?.capture
    const map = cap ? this.capture : this.bubble
    const list = map.get(type) ?? []
    list.push(fn)
    map.set(type, list)
  }

  dispatch(target: MockElement | MockTextNode, type: 'click' | 'change' | 'submit', isTrusted: boolean): MockEvent {
    const ev: MockEvent = {
      type,
      isTrusted,
      target,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        ev.defaultPrevented = true
      },
      stopImmediatePropagation() {
        ev.propagationStopped = true
      },
    }
    for (const fn of this.capture.get(type) ?? []) {
      fn(ev)
      if (ev.propagationStopped) return ev
    }
    let cur: MockElement | null = target instanceof MockElement ? target : target.parentElement
    while (cur) {
      for (const fn of cur.listeners.get(type) ?? []) {
        fn(ev)
        if (ev.propagationStopped) return ev
      }
      cur = cur.parentElement
    }
    for (const fn of this.bubble.get(type) ?? []) {
      fn(ev)
      if (ev.propagationStopped) return ev
    }
    return ev
  }
}

describe('trusted-ui', () => {
  test('isTrustedUiEvent returns true only when isTrusted is strictly true', () => {
    expect(isTrustedUiEvent({ isTrusted: true })).toBe(true)
    expect(isTrustedUiEvent({ isTrusted: false })).toBe(false)
    expect(isTrustedUiEvent({})).toBe(false)
    expect(isTrustedUiEvent(null)).toBe(false)
    expect(isTrustedUiEvent(undefined)).toBe(false)
    expect(isTrustedUiEvent({ isTrusted: 'true' as unknown as boolean })).toBe(false)
  })

  test('installTrustedUiGuard blocks untrusted click/change/submit on every privileged selector and child node', () => {
    const doc = new MockDocument()
    installTrustedUiGuard(doc as unknown as Document)

    const handoffMenu = new MockElement('details', { classes: ['handoff-menu'] })
    const skillRow = new MockElement('li', { attrs: { 'data-check': 'skill' } })
    const whisperRow = new MockElement('li', { attrs: { 'data-check': 'whisper' } })

    const privilegedTargets: Array<{ el: MockElement; type: 'click' | 'change' | 'submit' }> = [
      { el: new MockElement('button', { classes: ['run'] }), type: 'click' },
      { el: new MockElement('button', { classes: ['handoff'] }), type: 'click' },
      { el: new MockElement('button', { attrs: { role: 'menuitem' }, parent: handoffMenu }), type: 'click' },
      { el: new MockElement('summary', { parent: handoffMenu }), type: 'click' },
      { el: new MockElement('button', { id: 'update-action' }), type: 'click' },
      { el: new MockElement('button', { id: 'whisper-action' }), type: 'click' },
      { el: new MockElement('button', { parent: skillRow }), type: 'click' },
      { el: new MockElement('button', { parent: whisperRow }), type: 'click' },
      { el: new MockElement('button', { id: 'setup-recheck' }), type: 'click' },
      { el: new MockElement('button', { id: 'setup-prompt' }), type: 'click' },
      { el: new MockElement('select', { classes: ['agent-pick'] }), type: 'change' },
      { el: new MockElement('select', { id: 'handoff-agent' }), type: 'change' },
      { el: new MockElement('input', { id: 'idle-minutes' }), type: 'change' },
      { el: new MockElement('input', { id: 'idle-minutes' }), type: 'submit' },
      { el: new MockElement('input', { attrs: { name: 'theme' } }), type: 'change' },
      { el: new MockElement('input', { attrs: { name: 'theme' } }), type: 'click' },
    ]

    for (const { el, type } of privilegedTargets) {
      expect(el.matches(PRIVILEGED_SELECTOR), `${el.tagName}#${el.id}.${[...el.classList].join('.')}`).toBe(true)
      const spy = vi.fn()
      el.addEventListener(type, spy)

      const untrusted = doc.dispatch(el, type, false)
      expect(untrusted.defaultPrevented).toBe(true)
      expect(untrusted.propagationStopped).toBe(true)
      expect(spy).not.toHaveBeenCalled()

      const trusted = doc.dispatch(el, type, true)
      expect(trusted.defaultPrevented).toBe(false)
      expect(trusted.propagationStopped).toBe(false)
      expect(spy).toHaveBeenCalledTimes(1)
    }

    // Child element & Text node inside a privileged control are also blocked when untrusted.
    const handoffBtn = new MockElement('button', { classes: ['handoff'] })
    const innerSpan = new MockElement('span', { parent: handoffBtn })
    const innerText = new MockTextNode(innerSpan)
    const btnSpy = vi.fn()
    handoffBtn.addEventListener('click', btnSpy)

    const evSpan = doc.dispatch(innerSpan, 'click', false)
    expect(evSpan.defaultPrevented).toBe(true)
    expect(evSpan.propagationStopped).toBe(true)

    const evText = doc.dispatch(innerText, 'click', false)
    expect(evText.defaultPrevented).toBe(true)
    expect(evText.propagationStopped).toBe(true)
    expect(btnSpy).not.toHaveBeenCalled()
  })

  test('installTrustedUiGuard allows untrusted non-privileged UI controls needed by existing tests', () => {
    const doc = new MockDocument()
    installTrustedUiGuard(doc as unknown as Document)

    const nonPrivileged = [
      new MockElement('button', { id: 'export' }),
      new MockElement('button', { id: 'play' }),
      new MockElement('button', { id: 'copy-prompt' }),
      new MockElement('button', { classes: ['del'] }),
      new MockElement('input', { id: 'scrub' }),
      new MockElement('button', { id: 'open-folder' }),
      new MockElement('button', { id: 'hide-done' }),
      new MockElement('button', { classes: ['edit'] }),
      new MockElement('button', { id: 'note-cancel' }),
    ]

    for (const el of nonPrivileged) {
      expect(el.matches(PRIVILEGED_SELECTOR)).toBe(false)
      const spy = vi.fn()
      el.addEventListener('click', spy)
      const ev = doc.dispatch(el, 'click', false)
      expect(ev.defaultPrevented).toBe(false)
      expect(ev.propagationStopped).toBe(false)
      expect(spy).toHaveBeenCalledTimes(1)
    }
  })

  test('installTrustedUiGuard is idempotent on repeated calls for the same document', () => {
    const doc = new MockDocument()
    installTrustedUiGuard(doc as unknown as Document)
    installTrustedUiGuard(doc as unknown as Document)

    expect(doc.capture.get('click')).toHaveLength(1)
    expect(doc.capture.get('change')).toHaveLength(1)
    expect(doc.capture.get('submit')).toHaveLength(1)
  })
})

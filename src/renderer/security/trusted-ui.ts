/** Privileged shell-spawning, install, handoff, update, and app-settings controls requiring trusted user input. */
export const PRIVILEGED_SELECTOR =
  '.run, .handoff, .handoff-menu [role="menuitem"], .handoff-menu summary, #update-action, [data-check="skill"] button, [data-check="whisper"] button, #whisper-action, #setup-recheck, #setup-prompt, .agent-pick, #handoff-agent, #idle-minutes, input[name="theme"]'

const GUARDED_EVENTS = ['click', 'change', 'submit'] as const
const guardedDocs = new WeakSet<object>()

/** True only for real browser user events (never synthetic `.click()` or `dispatchEvent`). */
export function isTrustedUiEvent(e: { isTrusted?: boolean } | null | undefined): boolean {
  return e?.isTrusted === true
}

function targetElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null
  if ('closest' in target && typeof (target as { closest?: unknown }).closest === 'function') {
    return target as Element
  }
  if ('parentElement' in target) {
    return (target as { parentElement?: Element | null }).parentElement ?? null
  }
  return null
}

/**
 * Installs an idempotent capture-phase guard on `doc` canceling untrusted click/change/submit events
 * targeting privileged controls before any Scene-reachable bubble/target listeners can execute.
 */
export function installTrustedUiGuard(doc: Document): void {
  if (guardedDocs.has(doc)) return
  guardedDocs.add(doc)
  const blockUntrusted = (e: Event) => {
    if (isTrustedUiEvent(e)) return
    const el = targetElement(e.target)
    if (!el || typeof el.closest !== 'function' || !el.closest(PRIVILEGED_SELECTOR)) return
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  for (const type of GUARDED_EVENTS) {
    doc.addEventListener(type, blockUntrusted, true)
  }
}

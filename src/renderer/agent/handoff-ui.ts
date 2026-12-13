import type { HandoffResult, HandoffTarget } from '../../main/handoff'
import type { Agent } from '../../main/setup-checks'
import { dome } from '../bridge'
import { errorText, toast } from '../dom'
import { icon } from '../icons'
import { installTrustedUiGuard, isTrustedUiEvent } from '../security/trusted-ui'
import { AGENT_NAMES } from '../setup/setup'

/** All AI agent targets shown in handoff menus, in clean user-facing order (Claude & Antigravity first). */
export const HANDOFF_ORDER: readonly Agent[] = ['claude', 'agy', 'codex', 'opencode', 'grok', 'cursor-agent']

let preferred: HandoffTarget = 'auto'
let installed: Agent[] = []
const listeners = new Set<() => void>()

export const getHandoffAgent = () => preferred
export const getInstalledAgents = () => installed

export function setInstalledAgents(list: Agent[]) {
  installed = list.filter((a): a is Agent => (HANDOFF_ORDER as readonly string[]).includes(a))
  listeners.forEach((fn) => fn())
}

export function setPreferredHandoffAgent(target: HandoffTarget) {
  preferred = target
  listeners.forEach((fn) => fn())
}

export function onHandoffChange(fn: () => void) {
  listeners.add(fn)
  fn()
}

/** Human-readable name for any handoff target. */
export function targetLabel(target: HandoffTarget): string {
  if (target === 'clipboard') return 'Any AI (copy)'
  if (target === 'auto') {
    const first = installed[0]
    return first ? AGENT_NAMES[first] : 'Any AI'
  }
  return AGENT_NAMES[target]
}

/**
 * Hands off `prompt` to `target` (Claude, Antigravity, Codex, OpenCode, Grok, Cursor Agent, or clipboard),
 * announcing the result in the toast and reporting errors via `onError`.
 */
export async function handoffPrompt(
  target: HandoffTarget,
  prompt: string,
  onError: (msg: string) => void,
  opts?: { allowNoProject?: boolean; onSuccess?: (res: HandoffResult) => void },
): Promise<boolean> {
  try {
    const res = opts?.allowNoProject
      ? await dome.agent.handoff(target, prompt, { allowNoProject: true })
      : await dome.agent.handoff(target, prompt)
    if (res.launched && res.agent !== 'clipboard') {
      toast(`Handed off to ${AGENT_NAMES[res.agent]}`)
    } else if (res.reason === 'not-installed' && res.agent !== 'clipboard') {
      toast(`Prompt copied · ${AGENT_NAMES[res.agent]} not installed`)
    } else {
      toast('Prompt copied')
    }
    opts?.onSuccess?.(res)
    return true
  } catch (e) {
    onError(`Could not hand off task: ${errorText(e)}`)
    return false
  }
}

/**
 * Populates a `<details class="handoff-menu">` dropdown with Claude Code, Antigravity CLI, Codex, OpenCode, Grok CLI,
 * Cursor Agent, and Copy only (any AI), showing which ones are installed on this computer.
 */
export function wireHandoffMenu(details: HTMLDetailsElement, onPick: (target: HandoffTarget) => void | Promise<unknown>) {
  installTrustedUiGuard(document)
  const menu = details.querySelector<HTMLElement>('.menu')!
  const render = () => {
    const items: HTMLElement[] = []
    const active = preferred === 'auto' ? (installed[0] ?? 'clipboard') : preferred
    const addBtn = (target: HandoffTarget, name: string, tag?: string, dim = false) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.setAttribute('role', 'menuitem')
      if (target === active) btn.dataset.selected = 'true'
      if (dim) btn.classList.add('missing')
      const lead = target === 'clipboard' ? icon('copy') : icon('send')
      btn.innerHTML = `${lead}<span class="agent-name"></span>${tag ? `<span class="agent-tag"></span>` : ''}`
      btn.querySelector('.agent-name')!.textContent = name
      if (tag) btn.querySelector('.agent-tag')!.textContent = tag
      btn.addEventListener('click', (e) => {
        if (!isTrustedUiEvent(e)) return
        details.open = false
        void dome.settings.setHandoffAgent(target).then(setPreferredHandoffAgent, () => {})
        void onPick(target)
      })
      items.push(btn)
    }
    for (const agent of HANDOFF_ORDER) {
      const has = installed.includes(agent)
      addBtn(agent, AGENT_NAMES[agent], has ? 'Ready' : 'Copy', !has)
    }
    const sep = document.createElement('div')
    sep.className = 'sep'
    items.push(sep)
    addBtn('clipboard', 'Copy prompt (any AI)', 'Clipboard')
    menu.replaceChildren(...items)
  }
  onHandoffChange(render)
  document.addEventListener('click', (e) => {
    if (details.open && !details.contains(e.target as Node)) details.open = false
  })
  details.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && details.open) {
      e.stopPropagation()
      details.open = false
      details.querySelector('summary')?.focus()
    }
  })
}

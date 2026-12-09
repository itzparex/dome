import type { Agent, Checks } from '../../main/setup-checks'
import { HANDOFF_ORDER, setInstalledAgents } from '../agent/handoff-ui'
import { dome } from '../bridge'
import { $, errorText, HOLD, toast } from '../dom'
import { icon } from '../icons'
import { installTrustedUiGuard, isTrustedUiEvent } from '../security/trusted-ui'
import { AGENT_INSTALL, AGENT_NAMES, osOf, passes, setupPrompt, setupRows, type Row } from './setup'

// A row's icon and label by its class: passing, failing but optional (never blocks), or failing.
const STATES = { ok: ['checkmark-circle', 'OK'], opt: ['add', 'Optional'], no: ['dismiss-circle', 'Missing'] } as const

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}) => Object.assign(document.createElement(tag), props)

/**
 * The Setup window (#89): in the editor's place (app.css hides it) until every check passes. Resolves as they pass; after
 * a fix the window stays a moment longer to show them all passing.
 */
export function wireSetup(): Promise<void> {
  installTrustedUiGuard(document)
  const box = $('setup')
  const list = $('setup-list')
  const status = $('setup-status')
  const recheck = $('setup-recheck') as HTMLButtonElement
  const copyPrompt = $('setup-prompt') as HTMLButtonElement
  let prompt: string | null = null
  // This window's first page has checked: a reload (Project switch) never checks again. Survives reloads, not restarts.
  const seen = !!sessionStorage.getItem('dome-setup-seen')
  sessionStorage.setItem('dome-setup-seen', '1')
  let toldStale = seen
  const say = (text: string) => (status.textContent = text)
  const os = osOf(navigator.platform)

  return new Promise((done) => {
    const open = () => {
      if (!box.hidden) return
      box.hidden = false
      recheck.focus()
    }
    // Each step disables the buttons until main answers, so two copies or checks never race.
    // A button marked off (a Run that ran, a brew Run waiting on Homebrew) stays off when the step ends.
    const busy = (on: boolean) => [...list.querySelectorAll('button'), copyPrompt].forEach((b) => (b.disabled = on || 'off' in b.dataset))
    const ask = (work: Promise<Checks>) => {
      recheck.disabled = true
      busy(true)
      say('Checking')
      work.then(show, (e) => (say(errorText(e)), open())).finally(() => ((recheck.disabled = false), busy(false)))
    }
    const show = (c: Checks) => {
      setInstalledAgents(c.agents ?? (c.agent ? [c.agent] : []))
      const rows = setupRows(c, os)
      const pass = passes(rows)
      // An outdated skill never blocks, but Claude Code would load old instructions: said once per launch.
      const stale = rows.some((r) => r.skill === 'outdated') && !toldStale
      if (pass && box.hidden && !stale) return done()
      const brewFirst = rows.some((r) => r.id === 'brew')
      list.replaceChildren(...rows.map((r) => row(r, brewFirst && !!r.command?.startsWith('brew '))))
      prompt = setupPrompt(rows, os)
      copyPrompt.hidden = !prompt
      open()
      if (!pass) return say('')
      if (stale) return (toldStale = true), done(), say('Your DOME skill differs from this DOME. Update it, or Re-check to go on')
      say('All set')
      recheck.hidden = true
      done() // in at once (a drop now opens); the window stays a moment to show it
      setTimeout(() => (box.hidden = true), HOLD)
    }
    const row = (r: Row, waitsOnBrew: boolean) => {
      const cls = r.ok ? 'ok' : r.optional ? 'opt' : 'no'
      const [mark, label] = STATES[cls]
      const li = el('li', { className: cls })
      li.dataset.check = r.id
      const title = el('b', { textContent: r.name })
      let selectedCommand = r.command
      let selectedRunId = r.id
      let head: HTMLElement = title
      if (!r.ok && r.id === 'agent') {
        const wrap = el('div', { className: 'agent-head' })
        const pick = document.createElement('select')
        pick.className = 'agent-pick'
        pick.setAttribute('aria-label', 'Choose AI agent to install')
        for (const a of HANDOFF_ORDER) {
          const opt = document.createElement('option')
          opt.value = a
          opt.textContent = AGENT_NAMES[a]
          pick.append(opt)
        }
        pick.value = 'claude'
        wrap.append(title, pick)
        head = wrap
        li.append(el('span', { className: 'eyebrow state', innerHTML: icon(mark) + label }), head, el('p', { textContent: r.detail }))
        if (r.command) {
          const code = el('code', { textContent: r.command })
          const copy = el('button', { innerHTML: icon('copy') + 'Copy', title: 'Copy the command, then run it in a terminal' })
          copy.setAttribute('aria-label', `Copy the ${r.name} command`)
          copy.addEventListener('click', () => dome.clipboard.write(selectedCommand!).then(() => toast('Command copied'), (e) => say(errorText(e))))
          const run = el('button', { className: 'run', innerHTML: icon('play') + 'Run', title: 'Open a terminal running this command' })
          run.setAttribute('aria-label', `Run the ${r.name} command`)
          const off = (on: boolean) => ((run.disabled = on), on ? (run.dataset.off = '') : delete run.dataset.off)
          run.addEventListener('click', (e) => {
            if (!isTrustedUiEvent(e)) return
            off(true)
            const mine = (text: string) => run.isConnected && say(text)
            dome.runInstall(selectedRunId).then(() => mine('Running in a terminal. Re-check when it is done'), (err) => (off(false), mine(errorText(err))))
          })
          pick.addEventListener('change', (e) => {
            if (!isTrustedUiEvent(e)) return
            const a = pick.value as Agent
            const labelName = AGENT_NAMES[a]
            title.textContent = labelName
            selectedCommand = AGENT_INSTALL[a][os]
            selectedRunId = a === 'claude' ? 'agent' : `agent:${a}`
            code.textContent = selectedCommand
            copy.setAttribute('aria-label', `Copy the ${labelName} command`)
            run.setAttribute('aria-label', `Run the ${labelName} command`)
            off(false)
          })
          li.append(code, copy, run)
        }
        return li
      }
      li.append(el('span', { className: 'eyebrow state', innerHTML: icon(mark) + label }), head, el('p', { textContent: r.detail }))
      if (r.command) {
        const copy = el('button', { innerHTML: icon('copy') + 'Copy', title: 'Copy the command, then run it in a terminal' })
        copy.setAttribute('aria-label', `Copy the ${r.name} command`)
        copy.addEventListener('click', () => dome.clipboard.write(r.command!).then(() => toast('Command copied'), (e) => say(errorText(e))))
        // The terminal shows the command running, for the user to answer a password or licence prompt.
        const run = el('button', { className: 'run', innerHTML: icon('play') + 'Run', title: 'Open a terminal running this command' })
        run.setAttribute('aria-label', `Run the ${r.name} command`)
        // One terminal per click: Run stays off once it opened one, until Re-check draws the rows again.
        const off = (on: boolean) => ((run.disabled = on), on ? (run.dataset.off = '') : delete run.dataset.off)
        if (waitsOnBrew) off(true), (run.title = 'Install Homebrew first, then Re-check')
        run.addEventListener('click', (e) => {
          if (!isTrustedUiEvent(e)) return
          off(true)
          // A Re-check since may have drawn new rows: only this row's own list gets its answer.
          const mine = (text: string) => run.isConnected && say(text)
          dome.runInstall(r.id).then(() => mine('Running in a terminal. Re-check when it is done'), (err) => (off(false), mine(errorText(err))))
        })
        li.append(el('code', { textContent: r.command }), copy, run)
      }
      if (r.skill) {
        // Update asks before it replaces the user's copy; main does the asking.
        const install = el('button', { className: 'skill', innerHTML: icon('arrow-sync') + (r.skill === 'missing' ? 'Install skill' : 'Update skill') })
        install.addEventListener('click', (e) => {
          if (!isTrustedUiEvent(e)) return
          ask(dome.installSkill())
        })
        li.append(install)
      }
      return li
    }
    recheck.addEventListener('click', (e) => {
      if (!isTrustedUiEvent(e)) return
      ask(dome.recheckTools())
    })
    copyPrompt.addEventListener('click', () => prompt && dome.clipboard.write(prompt).then(() => toast('Prompt copied'), (e) => say(errorText(e))))
    // Once in, in for this run: a reload (Project switch, project.json saved) never shuts the open Project again.
    dome
      .setupPassed()
      .then((passed) => (passed && seen ? done() : dome.tools().then(show)))
      .catch((e) => (say(`Could not check: ${errorText(e)}`), open()))
  })
}

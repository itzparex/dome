import type { HandoffTarget } from '../../main/handoff'
import type { Settings, Theme } from '../../main/settings'
import type { Checks } from '../../main/setup-checks'
import type { WhisperProgressState } from '../../main/whisper/whisper-ipc'
import { dome } from '../bridge'
import { getHandoffAgent, handoffPrompt, onHandoffChange, setInstalledAgents, setPreferredHandoffAgent, wireHandoffMenu } from '../agent/handoff-ui'
import { setIdleMinutes } from '../agent/status-ui'
import { $, errorText, toast } from '../dom'
import { icon } from '../icons'
import { probeH264 } from '../viewer/probe'
import { installTrustedUiGuard, isTrustedUiEvent } from '../security/trusted-ui'
import { AGENT_NAMES, optionalToolsInstallPrompt, osOf, setupRows, type Os } from '../setup/setup'
import { updateView, type Run } from './updates'

export type WhisperAction = 'install' | 'cancel' | 'run-mac'

/** Maps current Whisper check + download progress + OS to Settings > Setup status text and button state. */
export function whisperView(
  tools: Checks | null,
  progress: WhisperProgressState,
  os: Os,
): { text: string; button: string | null; action: WhisperAction | null } {
  if (progress.state === 'downloading') {
    const what = progress.target === 'binary' ? 'Whisper binary' : '141 MB model'
    const amt = progress.percent !== null ? `${Math.round(progress.percent)}%` : `${Math.round(progress.downloadedBytes / 1024)} KB`
    return { text: `Downloading ${what}... ${amt}`, button: 'Cancel', action: 'cancel' }
  }
  if (progress.state === 'verifying') {
    return { text: 'Verifying SHA-256...', button: 'Cancel', action: 'cancel' }
  }
  if (tools === null) {
    if (progress.state === 'error') return { text: progress.message, button: null, action: null }
    if (progress.state === 'cancelled') return { text: 'Download cancelled', button: null, action: null }
    return { text: 'Checking Whisper', button: null, action: null }
  }
  const w = tools.whisper ?? { ready: false, binary: false, model: false, modelBytes: 147964211 }
  if (w.ready) {
    return { text: 'Ready offline (whisper-cli + SHA-256 verified model)', button: null, action: null }
  }

  let text: string
  let button: string | null = null
  let action: WhisperAction | null = null
  if (!w.binary) {
    if (os === 'win') {
      text = 'Whisper binary and 141 MB English model download once (SHA-256 verified) and work offline afterward.'
      button = 'Install Whisper'
      action = 'install'
    } else if (os === 'mac') {
      text = tools.brew
        ? 'Install Whisper via Homebrew (brew install whisper-cpp), then download the 141 MB model.'
        : 'Install Homebrew first (brew install whisper-cpp), then download the 141 MB model.'
      button = tools.brew ? 'Install Whisper' : null
      action = tools.brew ? 'run-mac' : null
    } else {
      text = 'Install whisper-cli on PATH, then download the 141 MB offline model.'
    }
  } else {
    text = '141 MB English model downloads once (SHA-256 verified) and works offline afterward.'
    button = 'Download model (141 MB)'
    action = 'install'
  }

  if (progress.state === 'error') text = progress.message
  else if (progress.state === 'cancelled') text = 'Download cancelled'
  return { text, button, action }
}

/** Maps current Sculta 3D readiness to Settings > Setup status text and action button label. */
export function scultaView(tools: Checks | null): { text: string; button: string | null } {
  if (tools === null) return { text: 'Checking Sculta 3D', button: null }
  if (tools.sculta) {
    return { text: 'Ready (sculta CLI on PATH for 3D CAD models, cutouts, and blueprints)', button: null }
  }
  return {
    text: 'Optional 3D product, hardware, and blueprint engine (npm install -g sculta-3d). Requires Node.js/npm.',
    button: 'Install Sculta 3D',
  }
}

/** Summarizes missing optional tools for Settings > Setup, or null when both Whisper and Sculta 3D are ready. */
export function optionalToolsSummary(tools: Checks | null): string | null {
  if (tools === null) return null
  const missing: string[] = []
  if (!tools.whisper?.ready) missing.push('Whisper captions')
  if (!tools.sculta) missing.push('Sculta 3D CAD')
  return missing.length ? `Missing optional upgrades: ${missing.join(', ')}.` : null
}

/** Draws Settings' copy of the recent Projects (General), again whenever one leaves the list (#18). */
export const showSettingsRecent = (recent: HTMLElement[]) =>
  $('settings-recent').replaceChildren(...(recent.length ? recent : [Object.assign(document.createElement('span'), { textContent: 'None yet' })]))

/**
 * The Settings row at the foot of the left column and its modal panel (#114): General (idle minutes, recent Projects,
 * buttons the caller built), Appearance (the theme), Setup (the encoder and tool checks) and Updates (the version, the
 * launch check's result and its one button). Values are saved in settings.json by main, which checks them.
 */
export function wireSettings(recent: HTMLElement[], settings: Settings) {
  installTrustedUiGuard(document)
  let { idleMinutes, theme, handoffAgent } = settings
  const button = $('settings') as HTMLButtonElement
  const panel = $('settings-panel') as HTMLDialogElement
  const input = $('idle-minutes') as HTMLInputElement
  const handoffSelect = $('handoff-agent') as HTMLSelectElement
  const handoffHint = $('handoff-hint')
  const say = (text: string) => ($('settings-status').textContent = text)
  let applyTools = (_tools: Checks) => {}
  button.addEventListener('click', () => {
    say('') // an old refusal is not news
    panel.showModal()
    button.setAttribute('aria-expanded', 'true')
    void dome.recheckTools().then(
      (tools) => applyTools(tools),
      () => {},
    )
  })
  button.disabled = false // disabled in index.html: a click before this listener was lost (#150)
  // However it closes (Escape, a click outside, Close, a recent Project), focus goes back to the row. A click outside
  // (closedby="any") blurs the idle minutes, which saves what was typed, like any field.
  panel.addEventListener('close', () => {
    button.setAttribute('aria-expanded', 'false')
    button.focus()
  })
  $('settings-close').addEventListener('click', () => panel.close())
  // Escape wherever focus is; capture, so it runs first and is the only thing Escape does (a Note being added stays).
  // It drops what was typed, so the blur saves nothing.
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || !panel.open) return
      e.stopPropagation()
      e.preventDefault()
      input.value = String(idleMinutes)
      panel.close()
    },
    true,
  )
  // Typing in the panel is not the transport's or the Notes' keys (the panel takes focus from a click on its text).
  panel.addEventListener('keydown', (e) => e.stopPropagation())

  const nav = [...panel.querySelectorAll<HTMLButtonElement>('nav button')]
  for (const b of nav)
    b.addEventListener('click', () => {
      for (const n of nav) {
        if (n === b) n.setAttribute('aria-current', 'true')
        else n.removeAttribute('aria-current')
        panel.querySelector<HTMLElement>(`section[data-section="${n.dataset.section}"]`)!.hidden = n !== b
      }
      $('settings-title').textContent = b.textContent
    })

  showSettingsRecent(recent)
  $('settings-recent').addEventListener('click', (e) => e.target instanceof HTMLButtonElement && panel.close()) // the opening says how it went

  setPreferredHandoffAgent(handoffAgent)
  onHandoffChange(() => {
    handoffAgent = getHandoffAgent()
    handoffSelect.value = handoffAgent
  })
  handoffSelect.value = handoffAgent
  handoffSelect.addEventListener('change', async (e) => {
    if (!isTrustedUiEvent(e)) {
      handoffSelect.value = handoffAgent
      return
    }
    try {
      handoffAgent = await dome.settings.setHandoffAgent(handoffSelect.value as HandoffTarget)
      setPreferredHandoffAgent(handoffAgent)
      say('')
    } catch (err) {
      handoffSelect.value = handoffAgent
      say(errorText(err))
    }
  })

  input.value = String(idleMinutes)
  setIdleMinutes(idleMinutes)
  input.addEventListener('change', async (e) => {
    if (!isTrustedUiEvent(e)) {
      input.value = String(idleMinutes)
      return
    }
    try {
      idleMinutes = await dome.settings.setIdleMinutes(input.valueAsNumber) // main refuses all but 1 to 120
      setIdleMinutes(idleMinutes)
      say('')
    } catch (err) {
      input.value = String(idleMinutes)
      say(errorText(err))
    }
  })

  const radios = panel.querySelectorAll<HTMLInputElement>('input[name="theme"]')
  const showTheme = () => radios.forEach((r) => (r.checked = r.value === theme))
  showTheme()
  for (const r of radios)
    r.addEventListener('change', async (e) => {
      if (!isTrustedUiEvent(e)) {
        showTheme()
        return
      }
      try {
        theme = await dome.settings.setTheme(r.value as Theme) // repaints the page; main refuses an unknown theme
        say('')
      } catch (err) {
        showTheme()
        say(errorText(err))
      }
    })

  // Updates (#138): the version, the launch check's result, and one button for the next step.
  const update = $('update-action') as HTMLButtonElement
  let run: Run | null = null // a bridge method's name: tsc fails if the two drift apart
  update.addEventListener('click', (e) => {
    if (!isTrustedUiEvent(e)) return
    return run && dome.updates[run]().then(() => say(''), (err) => say(errorText(err)))
  })
  dome.updates.onStatus((s) => {
    const view = updateView(s)
    $('update-text').textContent = view.text
    update.hidden = !view.button
    update.textContent = view.button
    update.disabled = !view.run
    run = view.run
  })
  void dome.updates.version().then((v) => ($('app-version').textContent = `v${v}`))

  const os = osOf(navigator.platform)
  const encoder = $('encoder')
  const whisperText = $('whisper-text')
  const whisperAction = $('whisper-action') as HTMLButtonElement
  const scultaText = $('sculta-text')
  const scultaAction = $('sculta-action') as HTMLButtonElement
  const optionalAgentHeading = $('optional-agent-heading')
  const optionalAgentCard = $('optional-agent-card')
  const optionalAgentText = $('optional-agent-text')
  const optionalCopyPrompt = $('optional-copy-prompt') as HTMLButtonElement
  const optionalHandoff = $('optional-handoff') as HTMLDetailsElement
  let latestH264: Awaited<ReturnType<typeof probeH264>> | null = null
  let latestTools: Checks | null = null
  let whisperProgress: WhisperProgressState = { state: 'idle' }
  let whisperBusy = false
  let scultaBusy = false
  let currentWhisperAction: WhisperAction | null = null

  const refreshEncoder = (tools: Checks) => {
    if (!latestH264) return
    // An optional row (the skill, Whisper, Sculta) that fails is a plain no, never the accent of a missing requirement.
    const item = (label: string, ok: boolean, optional = false) =>
      `<span>${label} <b class="${ok || optional ? '' : 'no'}">${icon(ok ? 'checkmark-circle' : 'dismiss-circle')}${ok ? 'yes' : 'no'}</b></span>`
    encoder.innerHTML =
      item('H.264 hardware', latestH264.hardware) +
      item('H.264 software', latestH264.software) +
      item('ffmpeg 4.4+', tools.ffmpeg) +
      item('ffprobe', tools.ffprobe) +
      // the rest of the Setup window's rows (its ffmpeg row is the two above)
      setupRows(tools, os)
        .filter((r) => r.id !== 'ffmpeg')
        .map((r) => item(r.name, r.ok, r.optional))
        .join('')
  }

  const renderWhisper = () => {
    const view = whisperView(latestTools, whisperProgress, os)
    whisperText.textContent = view.text
    whisperAction.hidden = !view.button
    whisperAction.textContent = view.button ?? ''
    whisperAction.disabled = whisperBusy || !view.action
    currentWhisperAction = view.action
  }

  const renderSculta = () => {
    const view = scultaView(latestTools)
    scultaText.textContent = view.text
    scultaAction.hidden = !view.button
    scultaAction.textContent = view.button ?? ''
    scultaAction.disabled = scultaBusy || !view.button
  }

  const renderOptionalAgent = () => {
    const prompt = optionalToolsInstallPrompt(latestTools, os)
    const summary = optionalToolsSummary(latestTools)
    const show = Boolean(prompt && summary)
    optionalAgentHeading.hidden = !show
    optionalAgentCard.hidden = !show
    optionalAgentText.textContent = summary ?? ''
    optionalCopyPrompt.disabled = !prompt
    optionalHandoff.dataset.disabled = prompt ? 'false' : 'true'
    if (!show) optionalHandoff.open = false
  }

  applyTools = (tools: Checks) => {
    latestTools = tools
    const found = tools.agents ?? (tools.agent ? [tools.agent] : [])
    setInstalledAgents(found)
    handoffHint.textContent = found.length
      ? `Installed on this computer: ${found.map((a) => AGENT_NAMES[a]).join(', ')}. Choose which AI opens when you hand off a task.`
      : 'No AI CLI detected on PATH yet. Handoff copies the prompt to your clipboard for any AI.'
    refreshEncoder(tools)
    renderWhisper()
    renderSculta()
    renderOptionalAgent()
  }

  renderWhisper()
  renderSculta()
  renderOptionalAgent()

  whisperAction.addEventListener('click', (e) => {
    if (!isTrustedUiEvent(e) || !currentWhisperAction) return
    const act = currentWhisperAction
    if (act === 'cancel') {
      whisperBusy = true
      renderWhisper()
      void dome.whisper.cancel().then(
        () => {
          whisperBusy = false
          renderWhisper()
        },
        (err) => {
          whisperBusy = false
          whisperProgress = { state: 'error', message: errorText(err) }
          renderWhisper()
        },
      )
      return
    }
    if (act === 'run-mac') {
      whisperBusy = true
      renderWhisper()
      void dome.runInstall('whisper').then(
        () => {
          whisperBusy = false
          renderWhisper()
          whisperText.textContent = 'Running in a terminal. Re-check or reopen Settings when finished.'
        },
        (err) => {
          whisperBusy = false
          whisperProgress = { state: 'error', message: errorText(err) }
          renderWhisper()
        },
      )
      return
    }
    void dome.whisper.install().then(
      (updatedTools) => {
        applyTools(updatedTools)
      },
      (err) => {
        if (whisperProgress.state !== 'error' && whisperProgress.state !== 'cancelled') {
          whisperProgress = { state: 'error', message: errorText(err) }
        }
        renderWhisper()
      },
    )
  })

  scultaAction.addEventListener('click', (e) => {
    if (!isTrustedUiEvent(e) || scultaBusy) return
    scultaBusy = true
    renderSculta()
    void dome.runInstall('sculta').then(
      () => {
        scultaBusy = false
        renderSculta()
        scultaText.textContent = 'Running in a terminal. Reopen Settings when finished.'
        say('')
      },
      (err) => {
        scultaBusy = false
        renderSculta()
        const msg = errorText(err)
        scultaText.textContent = msg
        say(msg)
      },
    )
  })

  optionalCopyPrompt.addEventListener('click', (e) => {
    if (!isTrustedUiEvent(e)) return
    const prompt = optionalToolsInstallPrompt(latestTools, os)
    if (!prompt) return
    void dome.clipboard.write(prompt).then(
      () => {
        toast('Install prompt copied')
        say('Install prompt copied')
      },
      (err) => say(errorText(err)),
    )
  })

  wireHandoffMenu(optionalHandoff, async (target) => {
    const prompt = optionalToolsInstallPrompt(latestTools, os)
    if (!prompt) return
    await handoffPrompt(target, prompt, say, {
      allowNoProject: true,
      onSuccess: (res) =>
        say(res.launched && res.agent !== 'clipboard' ? `Handed off to ${AGENT_NAMES[res.agent]}` : 'Install prompt copied'),
    })
  })

  dome.whisper.onProgress((p) => {
    whisperProgress = p
    renderWhisper()
    if (p.state === 'done' && !latestTools?.whisper?.ready) {
      void dome.tools().then(
        (tools) => {
          applyTools(tools)
        },
        () => {},
      )
    }
  })

  Promise.all([probeH264(), dome.tools()]).then(
    ([h264, tools]) => {
      latestH264 = h264
      applyTools(tools)
      console.log('[dome] probe', JSON.stringify({ h264, tools }))
    },
    (e) => {
      encoder.textContent = `Startup check failed: ${e}`
      whisperText.textContent = `Startup check failed: ${errorText(e)}`
      whisperAction.hidden = true
      scultaText.textContent = `Startup check failed: ${errorText(e)}`
      scultaAction.hidden = true
      optionalAgentHeading.hidden = true
      optionalAgentCard.hidden = true
    },
  )
}

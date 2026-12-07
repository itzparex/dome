// DOME UI icons (24 x 24 geometric outline SVGs), authored for DOME under the MIT License (see LICENSE).

/** Each icon's inner SVG markup, drawn on a 24 x 24 grid in currentColor. */
export const ICONS = {
  'add': '<path d="M12 5v14M5 12h14" />',
  'arrow-clockwise': '<path d="M20 12a8 8 0 1 1-2.4-5.7L20 8.5M20 4v4.5h-4.5" />',
  'arrow-sync': '<path d="M4.5 11a7.5 7.5 0 0 1 13-5l2 2M19.5 4v4h-4" /><path d="M19.5 13a7.5 7.5 0 0 1-13 5l-2-2M4.5 20v-4h4" />',
  'arrow-undo': '<path d="M9 14L4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />',
  'checkmark': '<path d="M4.5 12.5l5 5L19.5 7" />',
  'checkmark-circle': '<circle cx="12" cy="12" r="9" /><path d="M8.5 12.5l2.5 2.5 5-5.5" />',
  'chevron-down': '<path d="M6 9l6 6 6-6" />',
  'code': '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5.5l-3 13" />',
  'copy': '<rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />',
  'copy-checkmark': '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /><path d="M20 12.5V11a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h1.5" /><path d="M14.5 18l2 2 4.5-4.5" />',
  'delete': '<path d="M4 6h16M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 6l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13M10 11v6M14 11v6" />',
  'dismiss': '<path d="M6 6l12 12M18 6L6 18" />',
  'dismiss-circle': '<circle cx="12" cy="12" r="9" /><path d="M9 9l6 6M15 9l-6 6" />',
  'document': '<path d="M6 3h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" /><path d="M14 3v5h5" />',
  'edit': '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z" /><path d="M14 6l4 4" />',
  'error-circle': '<circle cx="12" cy="12" r="9" /><path d="M12 8v5" /><circle cx="12" cy="16.5" r="1" fill="currentColor" stroke="none" />',
  'export': '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9" />',
  'eye-off': '<path d="M3 3l18 18" /><path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" /><path d="M9.9 5.2A9.8 9.8 0 0 1 12 5c5 0 8.6 3.7 10 7a11.7 11.7 0 0 1-3.1 4.2M6.2 6.2A11.7 11.7 0 0 0 2 12c1.4 3.3 5 7 10 7a9.7 9.7 0 0 0 4.3-1" />',
  'folder-open': '<path d="M3 18V7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2" /><path d="M3 18l2.2-6.6A2 2 0 0 1 7.1 10h12.2a1.5 1.5 0 0 1 1.4 2L19 18a2 2 0 0 1-1.9 1.5H4.5A1.5 1.5 0 0 1 3 18z" />',
  'history': '<path d="M4 12a8 8 0 1 0 2.3-5.6L4 8.5M4 4v4.5h4.5" /><path d="M12 7.5V12l3 2" />',
  'image': '<rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="9" cy="9.5" r="1.5" /><path d="M21 15.5l-4.5-4.5-6 6L8 14.5 3 19" />',
  'location': '<path d="M12 21s-6.5-5.6-6.5-10.5a6.5 6.5 0 1 1 13 0C18.5 15.4 12 21 12 21z" /><circle cx="12" cy="10.5" r="2.2" />',
  'music-note-2': '<path d="M9 17.5V6l11-2v11.5M9 10l11-2" /><circle cx="6.5" cy="17.5" r="2.5" /><circle cx="17.5" cy="15.5" r="2.5" />',
  'next-frame': '<path d="M5 5v14" /><path d="M10 6.5L19 12l-9 5.5z" />',
  'pause': '<rect x="6" y="4.5" width="4" height="15" rx="1.2" /><rect x="14" y="4.5" width="4" height="15" rx="1.2" />',
  'pen': '<path d="M12 19l7-7 2.5 2.5L14.5 21.5 12 19z" /><path d="M18 13l-1.5-7.5L4 3l2.5 12.5L14 17l4-4zM4 3l6.5 6.5" /><circle cx="11.5" cy="10.5" r="1.2" fill="currentColor" stroke="none" />',
  'play': '<path d="M6.5 4.8L19.2 12 6.5 19.2z" />',
  'plug-connected': '<path d="M3.5 20.5L6.5 17.5M17.5 6.5L20.5 3.5" /><path d="M6.5 10.5l7 7-1.8 1.8a3.5 3.5 0 0 1-5 0l-2-2a3.5 3.5 0 0 1 0-5z" /><path d="M10.5 6.5l7 7 1.8-1.8a3.5 3.5 0 0 0 0-5l-2-2a3.5 3.5 0 0 0-5 0z" /><circle cx="10.8" cy="10.8" r="1.1" fill="currentColor" stroke="none" /><circle cx="13.2" cy="13.2" r="1.1" fill="currentColor" stroke="none" />',
  'plug-disconnected': '<path d="M3 21l2.5-2.5M18.5 5.5L21 3" /><path d="M5.5 12.5l6 6-1.3 1.3a3 3 0 0 1-4.2 0l-1.8-1.8a3 3 0 0 1 0-4.2z" /><path d="M12.5 5.5l6 6 1.3-1.3a3 3 0 0 0 0-4.2l-1.8-1.8a3 3 0 0 0-4.2 0z" /><path d="M7.5 14.5l2-2M9.5 16.5l2-2" />',
  'previous-frame': '<path d="M19 5v14" /><path d="M14 6.5L5 12l9 5.5z" />',
  'question-circle': '<circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.6 2.6 0 0 1 5 .8c0 1.7-2.5 2-2.5 3.5" /><circle cx="12" cy="17" r="1" fill="currentColor" stroke="none" />',
  'send': '<path d="M21 3L10 14" /><path d="M21 3l-6.5 18-4-7-7-4z" />',
  'settings': '<circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />',
  'speaker-0': '<path d="M11 6L6.5 9.5H3.5v5h3L11 18V6z" />',
  'speaker-1': '<path d="M11 6L6.5 9.5H3.5v5h3L11 18V6z" /><path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />',
  'speaker-mute': '<path d="M11 6L6.5 9.5H3.5v5h3L11 18V6z" /><path d="M15.5 9.5l5 5M20.5 9.5l-5 5" />',
  'square': '<rect x="4.5" y="4.5" width="15" height="15" rx="2.5" />',
  'square-multiple': '<rect x="7.5" y="7.5" width="12" height="12" rx="2" /><path d="M4.5 14.5v-8a2 2 0 0 1 2-2h8" />',
  'subtract': '<path d="M4.5 12h15" />',
  'video': '<rect x="3" y="6" width="12.5" height="12" rx="2.5" /><path d="M15.5 10.5l5.5-3v9l-5.5-3z" />',
  'zoom-fit': '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" /><rect x="9" y="9" width="6" height="6" rx="1" />',
  'zoom-in': '<circle cx="10.5" cy="10.5" r="6.5" /><path d="M15.5 15.5L20.5 20.5M10.5 7.5v6M7.5 10.5h6" />',
  'zoom-out': '<circle cx="10.5" cy="10.5" r="6.5" /><path d="M15.5 15.5L20.5 20.5M7.5 10.5h6" />',
}

export type IconName = keyof typeof ICONS

/** An icon by name, or as `name.class`: one of a button's stacked states, drawn in a group CSS toggles by that class. */
export type IconState = IconName | `${IconName}.${string}`

/**
 * An icon's `<svg>`: one icon, or several states stacked (['play.play', 'pause.pause']) for CSS to show one of.
 * Its size and stroke come from app.css (.ico). A page's `<svg data-icon="...">` placeholders are filled by fillIcons().
 */
export function icon(states: IconState | IconState[], cls = '') {
  const inner = [states]
    .flat()
    .map((s) => {
      const [name, state] = s.split('.')
      const paths = ICONS[name as IconName]
      if (paths === undefined) throw new Error(`No icon ${name}`)
      return state ? `<g class="${state}">${paths}</g>` : paths
    })
    .join('')
  return `<svg class="${cls ? `ico ${cls}` : 'ico'}" viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`
}

/** Swaps every `<svg data-icon="states">` in the page (space-separated IconStates) for that icon, keeping its classes. */
export function fillIcons() {
  for (const el of document.querySelectorAll<SVGElement>('svg[data-icon]'))
    el.outerHTML = icon(el.dataset.icon!.split(' ') as IconState[], el.getAttribute('class') ?? '')
}

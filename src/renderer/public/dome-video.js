// A Scene loads this with <script src="/dome-video.js"> to draw a Video file from its Project (ADR 0007).
// Inside the cross-origin dome-scene://scene sandbox, bootstrap.js defines window.__domeVideoBridge which proxies
// frames over MessageChannel to openVideo in src/renderer/video/dome-video.ts on the host page.
window.domeVideo = (src) => {
  const href = new URL(src, location.href).href
  let video
  if (typeof window.__domeVideoBridge === 'function') {
    video = window.__domeVideoBridge(href)
  } else {
    let open
    try {
      if (top !== window && typeof top.domeOpenVideo === 'function') open = top.domeOpenVideo
    } catch {}
    if (typeof open !== 'function') throw new Error('domeVideo works only in a Scene that DOME opened')
    video = open(href)
  }
  addEventListener('pagehide', () => video.close())
  return video
}

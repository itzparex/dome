// A Scene loads this with <script src="/dome-video.js"> to draw a Video file from its Project (ADR 0007).
// domeVideo(src) -> { ready, duration, width, height, frameAt(t) }. The decoding is openVideo in src/renderer/video/dome-video.ts,
// which src/renderer/main.ts puts on the DOME page around the Scene as window.domeOpenVideo.
window.domeVideo = (src) => {
  if (typeof top.domeOpenVideo !== 'function') throw new Error('domeVideo works only in a Scene that DOME opened')
  const video = top.domeOpenVideo(new URL(src, location.href).href)
  addEventListener('pagehide', () => video.close())
  return video
}

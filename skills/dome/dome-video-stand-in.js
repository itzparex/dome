// For the still and final checks only, in a plain browser where DOME's /dome-video.js does not load:
// await page.addInitScript({ path: '<this skill folder>/dome-video-stand-in.js' })
// Same shape as domeVideo in DOME, built on <video> seeking. Good for a still; DOME's own decoder draws the Export.
window.domeVideo = (src) => {
  const v = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', src })
  const video = {
    ready: new Promise((ok, fail) => {
      v.onloadeddata = ok
      v.onerror = () => fail(new Error('domeVideo stand-in: cannot load ' + src))
    }).then(() => void Object.assign(video, { duration: v.duration, width: v.videoWidth, height: v.videoHeight })),
  }
  let queue = video.ready // one seek at a time, after the load, or a second call would take the first one's seeked
  video.frameAt = (t) =>
    (queue = queue.then(
      () =>
        new Promise((ok, fail) => {
          v.onseeked = () => ok(v)
          v.onerror = () => fail(new Error('domeVideo stand-in: cannot seek ' + src))
          v.currentTime = Math.min(Math.max(0, t), v.duration)
        }),
    ))
  return video
}

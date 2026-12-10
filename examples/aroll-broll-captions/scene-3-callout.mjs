export const duration = 3.0

const WORDS = [
  { text: 'SHIP', start: 0.0, end: 0.75 },
  { text: 'CLEAN', start: 0.75, end: 1.5 },
  { text: 'VIDEOS', start: 1.5, end: 2.25 },
  { text: 'FASTER.', start: 2.25, end: 3.0 },
]

export function renderFrame(ctx, state) {
  const { t } = state

  // Transparent RGBA backdrop outside safe-zone badges/pills so footage aroll.mp4 shows through.
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'

  // Top-left callout badge inside 9:16 safe zone (x 90..890, y 260..1420)
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(90, 270, 320, 68)
  ctx.fillStyle = '#12100e'
  ctx.font = '800 32px Geist, system-ui, sans-serif'
  ctx.fillText('KEY TAKEAWAY', 118, 286)

  // Bottom active-word caption pill inside 9:16 safe zone
  ctx.fillStyle = 'rgba(21, 18, 15, 0.90)'
  ctx.fillRect(90, 1180, 800, 184)
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(90, 1180, 12, 184)

  ctx.font = '800 46px Geist, system-ui, sans-serif'
  let cursorX = 128
  const textY = 1246
  for (const w of WORDS) {
    const active = t >= w.start && (t < w.end || (t >= 3.0 && w.end === 3.0))
    const width = ctx.measureText(w.text).width
    if (active) {
      ctx.fillStyle = 'rgba(240, 167, 38, 0.22)'
      ctx.fillRect(cursorX - 10, textY - 12, width + 20, 72)
      ctx.fillStyle = '#f0a726'
      ctx.fillRect(cursorX - 10, textY + 60, width + 20, 8)
    } else {
      ctx.fillStyle = '#f4efe6'
    }
    ctx.fillText(w.text, cursorX, textY)
    cursorX += width + 24
  }
}

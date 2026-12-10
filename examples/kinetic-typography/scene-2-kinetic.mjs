export const duration = 3.0

const WORDS = [
  { text: 'ZERO', start: 0.0, accent: '#f4efe6' },
  { text: 'SLOP.', start: 0.65, accent: '#f0a726' },
  { text: 'PURE', start: 1.35, accent: '#f4efe6' },
  { text: 'CANVAS.', start: 2.0, accent: '#f0a726' },
]

export function renderFrame(ctx, state) {
  const { t, width, height, progress } = state

  ctx.fillStyle = '#12100e'
  ctx.fillRect(0, 0, width, height)

  // Subtle rhythm grid lines inside 9:16 safe zone
  ctx.strokeStyle = 'rgba(244, 239, 230, 0.08)'
  ctx.lineWidth = 2
  for (let y = 320; y <= 1360; y += 260) {
    ctx.beginPath()
    ctx.moveTo(110, y)
    ctx.lineTo(870, y)
    ctx.stroke()
  }

  // Beat indicator bar inside safe zone (x 110..870, y 300)
  ctx.fillStyle = '#26201a'
  ctx.fillRect(110, 300, 760, 14)
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(110, 300, 760 * progress, 14)

  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'

  WORDS.forEach((word, idx) => {
    const local = t - word.start
    if (local < 0) return
    const pop = Math.min(1, local / 0.22)
    const ease = 1 - Math.pow(1 - pop, 3)
    const y = 390 + idx * 225
    const x = 110 + (1 - ease) * 70
    const scale = 0.88 + 0.12 * ease

    ctx.save()
    ctx.translate(x, y)
    ctx.scale(scale, scale)
    ctx.globalAlpha = ease
    if (idx === WORDS.length - 1 && t >= 2.0) {
      ctx.fillStyle = '#f0a726'
      ctx.fillRect(0, -14, 590, 152)
      ctx.fillStyle = '#12100e'
      ctx.font = '800 120px Geist, system-ui, sans-serif'
      ctx.fillText(word.text, 22, 6)
    } else {
      ctx.fillStyle = word.accent
      ctx.font = '800 124px Geist, system-ui, sans-serif'
      ctx.fillText(word.text, 0, 0)
    }
    ctx.restore()
  })

  // Subcaption footer inside safe zone (y 1320 < 1420)
  ctx.fillStyle = '#a89f94'
  ctx.font = '700 34px Geist, system-ui, sans-serif'
  ctx.fillText('AUDIO-LOCKED KINETIC TYPE', 110, 1340)
}

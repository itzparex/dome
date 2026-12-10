export const duration = 3.0

const WORDS = [
  { text: 'MATTER', start: 0.0, accent: '#f4efe6' },
  { text: 'OF', start: 0.55, accent: '#f0a726' },
  { text: 'LIFE', start: 1.25, accent: '#f4efe6' },
  { text: 'AND DEATH.', start: 1.95, accent: '#f0a726' },
]

export function renderFrame(ctx, state) {
  const { t, width, height, progress } = state

  ctx.fillStyle = '#12100e'
  ctx.fillRect(0, 0, width, height)

  ctx.strokeStyle = 'rgba(244, 239, 230, 0.08)'
  ctx.lineWidth = 2
  for (let y = 320; y <= 1360; y += 260) {
    ctx.beginPath()
    ctx.moveTo(110, y)
    ctx.lineTo(870, y)
    ctx.stroke()
  }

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
    if (idx === WORDS.length - 1 && t >= 1.95) {
      ctx.fillStyle = '#f0a726'
      ctx.fillRect(0, -14, 700, 152)
      ctx.fillStyle = '#12100e'
      ctx.font = '800 104px Geist, system-ui, sans-serif'
      ctx.fillText(word.text, 22, 14)
    } else {
      ctx.fillStyle = word.accent
      ctx.font = '800 124px Geist, system-ui, sans-serif'
      ctx.fillText(word.text, 0, 0)
    }
    ctx.restore()
  })

  ctx.fillStyle = '#a89f94'
  ctx.font = '700 32px Geist, system-ui, sans-serif'
  ctx.fillText('VOICEOVER-SYNCED KINETIC TYPE', 110, 1340)
}

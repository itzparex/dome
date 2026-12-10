export const duration = 3.5

export async function setup(init) {
  const video = init.openVideo('screen-demo.mp4')
  await video.ready
  const card = await init.loadImage('dashboard-card.png')
  return { video, card }
}

export async function renderFrame(ctx, state) {
  const { t, width, height, data } = state
  const ease = 1 - Math.pow(1 - Math.min(1, t / 0.7), 3)
  const sampleT = Math.min(t, Math.max(0, (data.video.duration || duration) - 0.04))
  const frame = await data.video.frameAt(sampleT)

  ctx.fillStyle = '#12100e'
  ctx.fillRect(0, 0, width, height)

  // Top label bar
  ctx.fillStyle = '#1c1814'
  ctx.fillRect(80, 56, width - 160, 74)
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(104, 83, 18, 18)
  ctx.fillStyle = '#f4efe6'
  ctx.font = '700 30px Geist, system-ui, sans-serif'
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  ctx.fillText('WALKTHROUGH · RECORDED CAPTURE', 140, 76)

  // Main framed video window with subtle entrance slide + zoom callout
  const boxX = 80
  const boxY = 160 + (1 - ease) * 32
  const boxW = 1220
  const boxH = 686
  ctx.fillStyle = '#2a2219'
  ctx.fillRect(boxX - 8, boxY - 8, boxW + 16, boxH + 16)
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(boxX - 8, boxY - 8, boxW + 16, 6)

  ctx.save()
  ctx.beginPath()
  ctx.rect(boxX, boxY, boxW, boxH)
  ctx.clip()
  const zoom = t > 1.2 ? 1 + 0.08 * Math.min(1, (t - 1.2) / 0.8) : 1
  const zw = boxW * zoom
  const zh = boxH * zoom
  ctx.drawImage(frame, boxX - (zw - boxW) * 0.25, boxY - (zh - boxH) * 0.25, zw, zh)
  ctx.restore()

  // Right callout panel + still thumbnail
  const sideX = 1340
  const sideW = 500
  ctx.fillStyle = '#1c1814'
  ctx.fillRect(sideX, 160, sideW, 686)
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(sideX, 160, 8, 686)
  ctx.drawImage(data.card, sideX + 32, 196, 436, 245)

  const stepLabel = t < 1.75 ? '01  CAPTURE REAL UI' : '02  ZOOM ON CALLOUT'
  ctx.fillStyle = '#f0a726'
  ctx.font = '700 28px Geist, system-ui, sans-serif'
  ctx.fillText(stepLabel, sideX + 32, 480)
  ctx.fillStyle = '#f4efe6'
  ctx.font = '700 42px Geist, system-ui, sans-serif'
  ctx.fillText('Frame-synced', sideX + 32, 534)
  ctx.fillText('screen promo', sideX + 32, 588)

  // Bottom amber callout pill
  ctx.fillStyle = '#241e18'
  ctx.fillRect(80, 886, width - 160, 114)
  ctx.fillStyle = '#f0a726'
  ctx.fillRect(80, 886, Math.max(24, (width - 160) * state.progress), 8)
  ctx.fillStyle = '#f4efe6'
  ctx.font = '700 36px Geist, system-ui, sans-serif'
  ctx.fillText('Real screen recording gated in assets.json before Export', 116, 926)
}

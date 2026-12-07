// Renders the window / taskbar icons from the mark SVG with Playwright's Chromium (or local Chrome when run standalone):
// one PNG per size, and dome.ico holding 16-256 so Windows shows the hand-checked small sizes instead of shrinking 256.
// Usage: node scripts/render-icons.mjs   (needs `npx playwright install chromium` once, or Chrome on macOS). Commit what it writes.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = fileURLToPath(new URL('../resources/logo/', import.meta.url))
const svg = readFileSync(`${dir}dome-mark.svg`, 'utf8')
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256, 512] // 20 and 40: the small and big icon at 125% scaling
const pngs = new Map()

let usedPlaywright = false
try {
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch()
  usedPlaywright = true
  try {
    const page = await browser.newPage()
    for (const px of sizes) {
      await page.setViewportSize({ width: px, height: px })
      await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${px}px;height:${px}px}</style>${svg}`)
      pngs.set(px, await page.screenshot({ path: `${dir}dome-${px}.png`, omitBackground: true }))
      console.log(`${dir}dome-${px}.png`)
    }
  } finally {
    await browser.close()
  }
} catch (err) {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (usedPlaywright || !existsSync(chrome)) throw err
  const work = mkdtempSync(join(tmpdir(), 'dome-icons-'))
  try {
    const html = join(work, '512.html')
    const master = `${dir}dome-512.png`
    writeFileSync(html, `<!doctype html><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;width:512px;height:512px}</style>${svg}`)
    execFileSync(chrome, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--virtual-time-budget=1000',
      '--default-background-color=00000000',
      '--force-device-scale-factor=1',
      '--window-size=512,512',
      `--user-data-dir=${join(work, 'p-512')}`,
      `--screenshot=${master}`,
      `file://${html}`,
    ], { stdio: 'pipe' })
    for (const px of sizes) {
      const out = `${dir}dome-${px}.png`
      if (px !== 512) execFileSync('sips', ['-z', String(px), String(px), master, '--out', out], { stdio: 'pipe' })
      pngs.set(px, readFileSync(out))
      console.log(out)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// ICO with PNG entries (Windows Vista and later): 6-byte header, a 16-byte entry per image, then the PNGs. 256 is the
// format's largest size and is written as 0.
const inIco = sizes.filter((px) => px <= 256)
const head = Buffer.alloc(6 + 16 * inIco.length)
head.writeUInt16LE(1, 2)
head.writeUInt16LE(inIco.length, 4)
let offset = head.length
inIco.forEach((px, i) => {
  const at = 6 + 16 * i
  head.writeUInt8(px % 256, at)
  head.writeUInt8(px % 256, at + 1)
  head.writeUInt16LE(1, at + 4) // planes
  head.writeUInt16LE(32, at + 6) // bits per pixel
  head.writeUInt32LE(pngs.get(px).length, at + 8)
  head.writeUInt32LE(offset, at + 12)
  offset += pngs.get(px).length
})
writeFileSync(`${dir}dome.ico`, Buffer.concat([head, ...inIco.map((px) => pngs.get(px))]))
console.log(`${dir}dome.ico`)

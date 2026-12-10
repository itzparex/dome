import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { startDomeServer } from './app'

function parseArgs(argv: string[]) {
  let port = Number(process.env.PORT || 4173)
  let strictPort = Boolean(process.env.PORT)
  let project: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      port = Number(argv[++i])
      strictPort = true
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length))
      strictPort = true
    } else if (!arg.startsWith('-')) {
      project = resolve(arg)
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) port = 4173
  return { port, strictPort, project }
}

async function main() {
  // out/main/server.js sits beside out/renderer/ and two levels under repo root.
  const rootDir = resolve(__dirname, '../..')
  const rendererDir = resolve(__dirname, '../renderer')
  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { version?: string }
  const { port, strictPort, project } = parseArgs(process.argv.slice(2))

  const handle = await startDomeServer(
    {
      rendererDir,
      skillFrom: join(rootDir, 'skills/dome'),
      sampleFrom: join(rootDir, 'resources/sample-project'),
      logoDir: join(rootDir, 'resources/logo'),
      version: pkg.version ?? '0.0.0',
      initialProject: project,
    },
    port,
    strictPort,
  )

  console.log(`\n  DOME localhost server is running!\n  Open in your browser: ${handle.url}\n  Press Ctrl+C to stop.\n`)

  let closing = false
  const shutdown = () => {
    if (closing) return
    closing = true
    void handle.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main().catch((err) => {
  console.error('[dome] Could not start localhost server:', err)
  process.exit(1)
})

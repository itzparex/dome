import { execFile, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'

/** App data folder shared with the desktop app (overrideable via DOME_DATA_DIR for tests). */
export function userDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.DOME_DATA_DIR) return env.DOME_DATA_DIR
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'DOME')
  if (platform === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'DOME')
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'DOME')
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Writes plain text to the native OS clipboard without requiring browser focus. */
export function copyToClipboard(text: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'darwin') {
    const res = spawnSync('/usr/bin/pbcopy', [], { input: text, encoding: 'utf8' })
    if (res.status !== 0) throw new Error(res.stderr?.trim() || 'Could not write to macOS clipboard')
    return
  }
  if (platform === 'win32') {
    const res = spawnSync('clip', [], { input: text, encoding: 'utf8', windowsHide: true })
    if (res.status !== 0) throw new Error(res.stderr?.trim() || 'Could not write to Windows clipboard')
    return
  }
  for (const [cmd, args] of [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ] as const) {
    const res = spawnSync(cmd, [...args], { input: text, encoding: 'utf8' })
    if (!res.error && res.status === 0) return
  }
  throw new Error('No system clipboard tool found (install wl-copy, xclip, or xsel)')
}

const asStr = (s: string) => `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
const psStr = (s: string) => `'${s.replaceAll("'", "''")}'`

function execAsync(file: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((done) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return done({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '', code: 0 })
      const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null
      done({ ok: false, stdout: stdout ?? '', stderr: (stderr || err.message || '').toString(), code })
    })
  })
}

export type PickFolderResult = { path: string | null; supported: boolean }
export type PickFilesResult = { paths: string[]; supported: boolean }

/** Opens the OS folder picker. When user cancels, returns { path: null, supported: true }. */
export async function pickFolderDialog(title = 'Open a Project folder', platform: NodeJS.Platform = process.platform): Promise<PickFolderResult> {
  if (platform === 'darwin') {
    const script = `POSIX path of (choose folder with prompt ${asStr(title)})`
    const res = await execAsync('/usr/bin/osascript', ['-e', script])
    if (res.ok) return { path: res.stdout.trim().replace(/\/+$/, '') || '/', supported: true }
    if (res.stderr.includes('-128')) return { path: null, supported: true } // User canceled
    return { path: null, supported: false }
  }
  if (platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$d.Description = ${psStr(title)}`,
      'if ($d.ShowDialog() -eq "OK") { Write-Output $d.SelectedPath }',
    ].join('; ')
    const res = await execAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps])
    if (!res.ok) return { path: null, supported: false }
    const out = res.stdout.trim()
    return { path: out || null, supported: true }
  }
  const zen = await execAsync('zenity', ['--file-selection', '--directory', `--title=${title}`])
  if (zen.ok) return { path: zen.stdout.trim() || null, supported: true }
  if (zen.code === 1) return { path: null, supported: true } // cancelled
  return { path: null, supported: false }
}

/** Opens the OS multi-file picker. */
export async function pickFilesDialog(title = 'Add files to the Project', platform: NodeJS.Platform = process.platform): Promise<PickFilesResult> {
  if (platform === 'darwin') {
    const script = [
      `set chosen to choose file with prompt ${asStr(title)} with multiple selections allowed`,
      'set out to ""',
      'repeat with f in chosen',
      'set out to out & (POSIX path of f) & linefeed',
      'end repeat',
      'return out',
    ]
    const res = await execAsync('/usr/bin/osascript', script.flatMap((l) => ['-e', l]))
    if (res.ok) return { paths: res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), supported: true }
    if (res.stderr.includes('-128')) return { paths: [], supported: true }
    return { paths: [], supported: false }
  }
  if (platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.OpenFileDialog',
      `$d.Title = ${psStr(title)}`,
      '$d.Multiselect = $true',
      'if ($d.ShowDialog() -eq "OK") { $d.FileNames | ForEach-Object { Write-Output $_ } }',
    ].join('; ')
    const res = await execAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps])
    if (!res.ok) return { paths: [], supported: false }
    return { paths: res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), supported: true }
  }
  const zen = await execAsync('zenity', ['--file-selection', '--multiple', '--separator=\n', `--title=${title}`])
  if (zen.ok) return { paths: zen.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), supported: true }
  if (zen.code === 1) return { paths: [], supported: true }
  return { paths: [], supported: false }
}

/** Opens the OS save-file dialog for exporting an MP4 video. */
export async function pickSaveFileDialog(defaultName: string, defaultDir?: string, platform: NodeJS.Platform = process.platform): Promise<PickFolderResult> {
  const safeName = basename(defaultName) || 'video.mp4'
  const ensureMp4 = (p: string) => (extname(p).toLowerCase() === '.mp4' ? p : `${p}.mp4`)
  if (platform === 'darwin') {
    const loc = defaultDir ? ` default location (POSIX file ${asStr(defaultDir)})` : ''
    const script = `POSIX path of (choose file name with prompt "Export MP4 video" default name ${asStr(safeName)}${loc})`
    const res = await execAsync('/usr/bin/osascript', ['-e', script])
    if (res.ok) {
      const picked = res.stdout.trim()
      return { path: picked ? ensureMp4(picked) : null, supported: true }
    }
    if (res.stderr.includes('-128')) return { path: null, supported: true }
    return { path: null, supported: false }
  }
  if (platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.SaveFileDialog',
      '$d.Filter = "MP4 video (*.mp4)|*.mp4"',
      `$d.FileName = ${psStr(safeName)}`,
      ...(defaultDir ? [`$d.InitialDirectory = ${psStr(defaultDir)}`] : []),
      'if ($d.ShowDialog() -eq "OK") { Write-Output $d.FileName }',
    ].join('; ')
    const res = await execAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps])
    if (!res.ok) return { path: null, supported: false }
    const out = res.stdout.trim()
    return { path: out ? ensureMp4(out) : null, supported: true }
  }
  const initial = defaultDir ? join(defaultDir, safeName) : safeName
  const zen = await execAsync('zenity', ['--file-selection', '--save', '--confirm-overwrite', `--filename=${initial}`])
  if (zen.ok) {
    const out = zen.stdout.trim()
    return { path: out ? ensureMp4(out) : null, supported: true }
  }
  if (zen.code === 1) return { path: null, supported: true }
  return { path: null, supported: false }
}

/** Moves a file to the OS Trash / Recycle Bin (never permanently deleting). */
export async function trashFile(filePath: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform === 'darwin') {
    const res = await execAsync('/usr/bin/osascript', ['-e', `tell application "Finder" to delete POSIX file ${asStr(filePath)}`])
    if (!res.ok) throw new Error(res.stderr.trim() || 'Could not move file to Trash')
    return
  }
  if (platform === 'win32') {
    const ps = [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(${psStr(filePath)}, 'OnlyErrorDialogs', 'SendToRecycleBin')`,
    ].join('; ')
    const res = await execAsync('powershell.exe', ['-NoProfile', '-Command', ps])
    if (!res.ok) throw new Error(res.stderr.trim() || 'Could not move file to Recycle Bin')
    return
  }
  const gio = await execAsync('gio', ['trash', filePath])
  if (gio.ok) return
  const tp = await execAsync('trash-put', [filePath])
  if (tp.ok) return
  throw new Error('Could not move file to Trash (install gio or trash-cli)')
}

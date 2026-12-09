/** Where the updater is, as main sends it to Settings (#138). `out` is the Mac's: notify and link, no install. */
export type UpdateStatus =
  | { state: 'idle' | 'off' | 'checking' | 'latest' }
  | { state: 'available' | 'out' | 'ready'; version: string }
  | { state: 'downloading'; version: string; percent: number }
  | { state: 'error'; message: string }

/** Default GitHub repository (owner/repo) used for Release page links when DOME_RELEASE_REPO is unset. */
export const DEFAULT_RELEASE_REPO = 'itzparex/Dome'

/** The Release page of a version on a configured GitHub repo (owner/repo), or null when unset or invalid. */
export const releasePage = (version: string, repo = process.env.DOME_RELEASE_REPO ?? DEFAULT_RELEASE_REPO) =>
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)
    ? `https://github.com/${repo}/releases/tag/v${version}`
    : null

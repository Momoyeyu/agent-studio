import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const byVersionDesc = (a: string, b: string): number => {
  const pa = a.slice(1).split('.').map(Number)
  const pb = b.slice(1).split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
  }
  return 0
}

export const findNvmNodeBins = (home: string): string[] => {
  const versionsDir = join(home, '.nvm', 'versions', 'node')
  try {
    return readdirSync(versionsDir)
      .filter((entry) => /^v\d+\.\d+\.\d+$/.test(entry))
      .sort(byVersionDesc)
      .map((entry) => join(versionsDir, entry, 'bin'))
  } catch {
    return []
  }
}

export const findWindowsNodeBins = (home: string, env: NodeJS.ProcessEnv): string[] => {
  const dirs: string[] = []
  const push = (value: string | undefined) => {
    if (value?.trim()) dirs.push(value.trim())
  }
  push(env.NVM_SYMLINK)
  push(env.NVM_HOME)
  push(env.PNPM_HOME)
  push(env.VOLTA_HOME ? join(env.VOLTA_HOME, 'bin') : undefined)
  push(join(env.ProgramFiles || 'C:\\Program Files', 'nodejs'))
  const nvmHome = env.NVM_HOME || join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'nvm')
  try {
    const versions = readdirSync(nvmHome)
      .filter((entry) => /^v\d+\.\d+\.\d+$/.test(entry))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const version of versions) dirs.push(join(nvmHome, version))
  } catch {
    // nvm-windows not installed
  }
  return dirs
}

// Well-known per-user bin directories written by built-in CLI installers (native scripts and npm
// global prefixes). Merged after login-shell PATH so freshly installed CLIs are found even when
// the desktop app was launched from Finder/Explorer with a minimal environment.
export const listCommonCliBinDirs = (input: {
  platform: NodeJS.Platform
  home: string
  env?: NodeJS.ProcessEnv
}): string[] => {
  const { platform, home } = input
  const env = input.env ?? process.env
  const userBins = [
    join(home, '.local', 'bin'),
    join(home, '.kimi-code', 'bin'),
    join(home, '.opencode', 'bin'),
  ]
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      ...findWindowsNodeBins(home, env),
      join(appData, 'npm'),
      join(localAppData, 'Programs'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      join(localAppData, 'Microsoft', 'WindowsApps'),
      join(localAppData, 'pnpm'),
      ...userBins,
      join(home, 'scoop', 'shims'),
      join(home, '.volta', 'bin'),
      join(home, '.local', 'share', 'mise', 'shims'),
    ]
  }
  return [
    ...userBins,
    join(home, '.volta', 'bin'),
    join(home, '.local', 'share', 'mise', 'shims'),
    ...findNvmNodeBins(home),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
}

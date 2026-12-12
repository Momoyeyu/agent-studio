import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

const candidateNodePaths = (): string[] => {
  const home = homedir()
  const candidates: string[] = []
  if (process.env.AGENT_STUDIO_NODE) candidates.push(process.env.AGENT_STUDIO_NODE)
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    candidates.push(join(dir, process.platform === 'win32' ? 'node.exe' : 'node'))
  }
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)']
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
    candidates.push(
      join(programFiles, 'nodejs', 'node.exe'),
      ...(programFilesX86 ? [join(programFilesX86, 'nodejs', 'node.exe')] : []),
      join(localAppData, 'Programs', 'nodejs', 'node.exe'),
      join(localAppData, 'Volta', 'bin', 'node.exe'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links', 'node.exe'),
      join(appData, 'nvm', 'current', 'node.exe'),
      join(home, 'scoop', 'shims', 'node.exe'),
      join(home, 'scoop', 'apps', 'nodejs', 'current', 'node.exe'),
      join(home, '.fnm', 'aliases', 'default', 'node.exe')
    )
    if (process.env.NVM_SYMLINK) candidates.push(join(process.env.NVM_SYMLINK, 'node.exe'))
    if (process.env.NVM_HOME) candidates.push(join(process.env.NVM_HOME, 'current', 'node.exe'))
    candidates.push('node.exe', 'node')
    return candidates
  }
  const nvmRoot = join(home, '.nvm', 'versions', 'node')
  if (existsSync(nvmRoot)) {
    const versions = readdirSync(nvmRoot)
      .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const v of versions) candidates.push(join(nvmRoot, v, 'bin', 'node'))
  }
  candidates.push(
    join(home, '.local', 'bin', 'node'),
    join(home, '.local', 'share', 'mise', 'shims', 'node'),
    join(home, '.asdf', 'shims', 'node'),
    join(home, '.volta', 'bin', 'node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node'
  )
  return candidates
}

const whereNodeWindows = (): Promise<string[]> =>
  new Promise((resolvePaths) => {
    execFile('where.exe', ['node'], { timeout: 3000, windowsHide: true }, (error, stdout) => {
      if (error || !stdout) {
        resolvePaths([])
        return
      }
      resolvePaths(
        stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      )
    })
  })

const nodeMajorVersion = (nodePath: string): Promise<number> =>
  new Promise((resolveVersion) => {
    execFile(
      nodePath,
      ['-p', 'process.versions.node.split(".")[0]'],
      { timeout: 3000, windowsHide: true },
      (error, stdout) => {
        if (error) resolveVersion(0)
        else resolveVersion(Number(stdout.trim()) || 0)
      }
    )
  })

export const findNode24 = async (): Promise<string> => {
  const isWindows = process.platform === 'win32'
  const candidates = candidateNodePaths()
  if (isWindows) {
    candidates.push(...(await whereNodeWindows()))
  }
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const key = isWindows ? candidate.toLowerCase() : candidate
    if (seen.has(key)) continue
    seen.add(key)
    if ((isAbsolute(candidate) || /[\\/]/.test(candidate)) && !existsSync(candidate)) continue
    const major = await nodeMajorVersion(candidate)
    if (major >= 24) return candidate
  }
  throw new Error(
    'Agent Studio requires Node.js 24+ to run its local kernel. Install Node 24 or set AGENT_STUDIO_NODE.'
  )
}

export const killProcessTreeWindows = (pid: number): Promise<void> =>
  new Promise((resolveKill) => {
    execFile(
      'taskkill',
      ['/pid', String(pid), '/T', '/F'],
      { timeout: 5000, windowsHide: true },
      () => resolveKill()
    )
  })

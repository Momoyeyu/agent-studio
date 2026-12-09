import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const studioHome = (): string =>
  process.env.AGENT_STUDIO_HOME?.trim() || join(homedir(), '.agent-studio')

export const defaultDbPath = (): string =>
  process.env.AGENT_STUDIO_DB?.trim() || join(studioHome(), 'studio.db')

export const cliBinDir = (): string => join(studioHome(), 'bin')

export const resolveTaskDir = (projectRootDir: string, taskId: string): string =>
  join(projectRootDir, '.agent-studio', 'tasks', taskId)

export interface TaskManifestNode {
  id: string
  parent_id: string | null
  name: string
  role: string
  sort_order: number
  preset_id: string
  model: string | null
  mode: string
  startup_command: string | null
  session_id: string | null
  cwd: string
}

export const writeTaskManifest = (
  projectRootDir: string,
  task: {
    id: string
    project_id: string
    name: string
    root_node_id: string
    created_at: number
    updated_at: number
  },
  nodes: TaskManifestNode[]
): string => {
  const taskDir = resolveTaskDir(projectRootDir, task.id)
  mkdirSync(taskDir, { recursive: true })
  const manifestPath = join(taskDir, 'task.json')
  const payload = {
    id: task.id,
    project_id: task.project_id,
    name: task.name,
    root_node_id: task.root_node_id,
    created_at: task.created_at,
    updated_at: task.updated_at,
    nodes: nodes.map((n) => ({
      id: n.id,
      parent_id: n.parent_id,
      name: n.name,
      role: n.role,
      sort_order: n.sort_order,
      preset_id: n.preset_id,
      model: n.model,
      mode: n.mode,
      startup_command: n.startup_command,
      session_id: n.session_id,
      cwd: n.cwd,
    })),
  }
  writeFileSync(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return manifestPath
}

export const ensureTaskWorkspace = (
  projectRootDir: string,
  task: {
    id: string
    project_id: string
    name: string
    root_node_id: string
    created_at: number
    updated_at: number
  },
  nodes: TaskManifestNode[] = []
): string => {
  const studioDir = join(projectRootDir, '.agent-studio')
  const taskDir = resolveTaskDir(projectRootDir, task.id)
  mkdirSync(join(taskDir, 'logs'), { recursive: true })
  mkdirSync(join(taskDir, 'worktrees'), { recursive: true })
  const gitignorePath = join(studioDir, '.gitignore')
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, '*\n', 'utf8')
  }
  writeTaskManifest(projectRootDir, task, nodes)
  return taskDir
}

const findEnvPathKey = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string => {
  if (platform === 'win32') {
    const existing = Object.keys(env).find((key) => key.toLowerCase() === 'path')
    if (existing) return existing
  }
  return 'PATH'
}

export const mergeEnvPath = (
  env: NodeJS.ProcessEnv,
  prependDirs: string[],
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv => {
  const pathSep = platform === 'win32' ? ';' : ':'
  const pathKey = findEnvPathKey(env, platform)
  const nextEnv: NodeJS.ProcessEnv = { ...env }
  const existing: string[] = []
  for (const key of Object.keys(nextEnv)) {
    if (platform === 'win32' ? key.toLowerCase() === 'path' : key === pathKey) {
      existing.push(...(nextEnv[key] ?? '').split(pathSep).filter(Boolean))
      if (key !== pathKey) delete nextEnv[key]
    }
  }
  const normalize = (dir: string) => (platform === 'win32' ? dir.toLowerCase() : dir)
  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [...prependDirs, ...existing]) {
    const trimmed = dir.trim()
    if (!trimmed) continue
    const key = normalize(trimmed)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(trimmed)
  }
  nextEnv[pathKey] = merged.join(pathSep)
  return nextEnv
}

const quoteCmd = (value: string): string => `"${value.replaceAll('%', '%%')}"`
const quotePs1 = (value: string): string => `'${value.replaceAll("'", "''")}'`

export const ensureCliShims = (
  cliEntryPath: string,
  platform: NodeJS.Platform = process.platform
): string => {
  const binDir = cliBinDir()
  mkdirSync(binDir, { recursive: true })
  const nodePath = process.execPath
  const isWindows = platform === 'win32'
  const quoteSh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
  const shScript = `#!/bin/sh\nexec ${quoteSh(nodePath)} ${quoteSh(cliEntryPath)} "$@"\n`
  const cmdScript = `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${quoteCmd(nodePath)} ${quoteCmd(cliEntryPath)} %*\r\nexit /b %ERRORLEVEL%\r\n`
  const ps1Script = `& ${quotePs1(nodePath)} ${quotePs1(cliEntryPath)} @args\r\nexit $LASTEXITCODE\r\n`
  for (const name of ['studio', 'agent-studio']) {
    if (isWindows) {
      writeFileSync(join(binDir, `${name}.cmd`), cmdScript, 'utf8')
      writeFileSync(join(binDir, `${name}.ps1`), ps1Script, 'utf8')
    }
    const shimPath = join(binDir, name)
    writeFileSync(shimPath, shScript, 'utf8')
    if (!isWindows) chmodSync(shimPath, 0o755)
  }
  return binDir
}

const findNvmNodeBins = (): string[] => {
  const versionsDir = join(homedir(), '.nvm', 'versions', 'node')
  try {
    return readdirSync(versionsDir)
      .filter((entry) => /^v\d+\.\d+\.\d+$/.test(entry))
      .sort((a, b) => {
        const pa = a.slice(1).split('.').map(Number)
        const pb = b.slice(1).split('.').map(Number)
        for (let i = 0; i < 3; i++) {
          if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
        }
        return 0
      })
      .map((entry) => join(versionsDir, entry, 'bin'))
  } catch {
    return []
  }
}

const findWindowsNodeBins = (home: string): string[] => {
  const dirs: string[] = []
  const push = (value: string | undefined) => {
    if (value?.trim()) dirs.push(value.trim())
  }
  push(process.env.NVM_SYMLINK)
  push(process.env.NVM_HOME)
  push(process.env.PNPM_HOME)
  push(process.env.VOLTA_HOME ? join(process.env.VOLTA_HOME, 'bin') : undefined)
  push(join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'))
  const nvmHome =
    process.env.NVM_HOME || join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'nvm')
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

let cachedLoginPath: string | null = null

export const discoverUserPath = async (): Promise<string> => {
  if (cachedLoginPath) return cachedLoginPath
  const isWindows = process.platform === 'win32'
  const home = (isWindows ? process.env.USERPROFILE : undefined) || homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const candidates = isWindows
    ? [
        ...findWindowsNodeBins(home),
        join(appData, 'npm'),
        join(localAppData, 'Programs'),
        join(localAppData, 'Microsoft', 'WinGet', 'Links'),
        join(localAppData, 'Microsoft', 'WindowsApps'),
        join(localAppData, 'pnpm'),
        join(home, '.local', 'bin'),
        join(home, '.kimi-code', 'bin'),
        join(home, 'scoop', 'shims'),
        join(home, '.volta', 'bin'),
        join(home, '.local', 'share', 'mise', 'shims'),
      ]
    : [
        join(home, '.local', 'bin'),
        join(home, '.kimi-code', 'bin'),
        join(home, '.volta', 'bin'),
        join(home, '.local', 'share', 'mise', 'shims'),
        ...findNvmNodeBins(),
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
      ]
  const pathKey = findEnvPathKey(process.env, process.platform)
  const current = (process.env[pathKey] ?? '').split(delimiter).filter(Boolean)
  let loginEntries: string[] = []
  if (!isWindows) {
    const shell = process.env.SHELL || '/bin/zsh'
    try {
      const { stdout } = await execFileAsync(shell, ['-ilc', 'printf "%s" "$PATH"'], {
        timeout: 2500,
        env: { ...process.env, HOME: home },
      })
      loginEntries = stdout.split(delimiter).filter(Boolean)
    } catch {
      loginEntries = []
    }
  }
  const merged: string[] = []
  const seen = new Set<string>()
  for (const dir of [...loginEntries, ...current, ...candidates]) {
    const normalized = resolve(dir)
    const key = isWindows ? normalized.toLowerCase() : normalized
    if (!seen.has(key) && existsSync(normalized)) {
      seen.add(key)
      merged.push(dir)
    }
  }
  cachedLoginPath = merged.join(delimiter)
  return cachedLoginPath
}

const PROXY_ENV_KEYS = new Set(['http_proxy', 'https_proxy', 'all_proxy'])

const LOOPBACK_PROBE_TIMEOUT_MS = 250
const LOOPBACK_PROBE_CACHE_MS = 5000
const LOOPBACK_PROBE_MISS_CACHE_MS = 1000
const loopbackProbeCache = new Map<
  string,
  { alive: boolean; expiresAt: number; pending?: Promise<boolean> }
>()

const parseLoopbackEndpoint = (raw: string): { host: string; port: number } | null => {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`)
    const hostname = url.hostname.toLowerCase()
    const isLoopback =
      hostname === 'localhost' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname)
    if (!isLoopback) return null
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    return { host: hostname === '[::1]' ? '::1' : hostname, port }
  } catch {
    return null
  }
}

const probeLoopbackPort = (host: string, port: number): Promise<boolean> => {
  const key = `${host}:${port}`
  const now = Date.now()
  const cached = loopbackProbeCache.get(key)
  if (cached) {
    if (cached.pending) return cached.pending
    if (cached.expiresAt > now) return Promise.resolve(cached.alive)
  }
  const pending = new Promise<boolean>((resolve) => {
    let settled = false
    const socket = connect({ host, port })
    const finish = (alive: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      loopbackProbeCache.set(key, {
        alive,
        expiresAt: Date.now() + (alive ? LOOPBACK_PROBE_CACHE_MS : LOOPBACK_PROBE_MISS_CACHE_MS),
      })
      resolve(alive)
    }
    socket.setTimeout(LOOPBACK_PROBE_TIMEOUT_MS)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
  loopbackProbeCache.set(key, { alive: false, expiresAt: 0, pending })
  return pending
}

export const sanitizeStaleLoopbackProxyEnv = async (
  env: Record<string, string>,
  explicitKeys?: Set<string>
): Promise<Record<string, string>> => {
  const explicitLower = new Set([...(explicitKeys ?? [])].map((key) => key.toLowerCase()))
  const candidates: Array<{ key: string; endpoint: { host: string; port: number } }> = []
  for (const key of Object.keys(env)) {
    if (!PROXY_ENV_KEYS.has(key.toLowerCase())) continue
    if (explicitLower.has(key.toLowerCase())) continue
    const endpoint = parseLoopbackEndpoint(env[key] ?? '')
    if (endpoint) candidates.push({ key, endpoint })
  }
  if (candidates.length === 0) return env

  const uniqueEndpoints = new Map<string, { host: string; port: number }>()
  for (const { endpoint } of candidates) {
    uniqueEndpoints.set(`${endpoint.host}:${endpoint.port}`, endpoint)
  }
  const reachability = new Map<string, boolean>()
  await Promise.all(
    [...uniqueEndpoints.entries()].map(async ([id, endpoint]) => {
      reachability.set(id, await probeLoopbackPort(endpoint.host, endpoint.port))
    })
  )

  const next = { ...env }
  for (const { key, endpoint } of candidates) {
    if (!reachability.get(`${endpoint.host}:${endpoint.port}`)) {
      delete next[key]
    }
  }
  return next
}

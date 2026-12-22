import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { BUILD_IDENTITY } from '../shared/release-channel.ts'
import type { CliShimStatus, RuntimeSyncFailure, Task } from '../shared/types.ts'
import { auxiliaryProcessEnv } from './auxiliary-env.ts'
import { listCommonCliBinDirs } from './cli-bin-dirs.ts'

const execFileAsync = promisify(execFile)
const moduleDir = dirname(fileURLToPath(import.meta.url))

export const studioHome = (): string =>
  process.env.AGENT_STUDIO_HOME?.trim() || join(homedir(), BUILD_IDENTITY.homeDirName)

export const defaultDbPath = (): string =>
  process.env.AGENT_STUDIO_DB?.trim() || join(studioHome(), 'studio.db')

export const cliBinDir = (): string => join(studioHome(), 'bin')

export const resolveCliEntry = (): string => {
  const override = process.env.AGENT_STUDIO_CLI_ENTRY?.trim()
  if (override) return override
  const compiled = resolve(moduleDir, '../cli/studio.js')
  if (existsSync(compiled)) return compiled
  return resolve(moduleDir, '../cli/studio.ts')
}

export const resolveTaskStorageDir = (task: Pick<Task, 'id' | 'storage_dir'>): string =>
  task.storage_dir || resolve(studioHome(), 'tasks', task.id)

export const resolveDirectory = (dir: string, base = process.cwd()): string => {
  if (!dir.trim()) throw new Error('Directory is required')
  const target = resolve(base, dir)
  try {
    const canonical = realpathSync(target)
    if (statSync(canonical).isDirectory()) return canonical
  } catch {
    // Missing or inaccessible path.
  }
  throw new Error(`Directory does not exist or is not accessible: ${target}`)
}

export const ensureTaskStorageDir = (task: Pick<Task, 'id' | 'storage_dir'>): string => {
  const taskDir = resolveTaskStorageDir(task)
  mkdirSync(taskDir, { recursive: true })
  const tasksDir = dirname(taskDir)
  const legacyStudioDir = dirname(tasksDir)
  if (
    taskDir !== resolve(studioHome(), 'tasks', task.id) &&
    basename(taskDir) === task.id &&
    basename(tasksDir) === 'tasks' &&
    basename(legacyStudioDir) === '.agent-studio'
  ) {
    const gitignorePath = join(legacyStudioDir, '.gitignore')
    if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, '*\n', 'utf8')
  }
  return taskDir
}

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

export const writeTaskManifest = (task: Task, nodes: TaskManifestNode[]): string => {
  const taskDir = ensureTaskStorageDir(task)
  const manifestPath = join(taskDir, 'task.json')
  const payload = {
    id: task.id,
    project_id: task.project_id,
    storage_dir: taskDir,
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

export const ensureTaskWorkspace = (task: Task, nodes: TaskManifestNode[] = []): string => {
  const taskDir = ensureTaskStorageDir(task)
  for (const name of ['logs', 'handoffs', 'clipboard', 'worktrees', 'workspace']) {
    mkdirSync(join(taskDir, name), { recursive: true })
  }
  writeTaskManifest(task, nodes)
  return taskDir
}

export const readEnvPathKey = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string => {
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
  const pathKey = readEnvPathKey(env, platform)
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

const ATOMIC_RENAME_BACKOFF_MS = [50, 100, 200, 400] as const
const waitArray = new Int32Array(new SharedArrayBuffer(4))
let tempFileSeq = 0

export const formatSyncError = (err: unknown): string => {
  const code = (err as NodeJS.ErrnoException | null)?.code
  const message = err instanceof Error ? err.message : String(err)
  return code && !message.includes(code) ? `${code}: ${message}` : message
}

const isRetryableReplaceError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

// Retries transient Windows AV/indexer locks (EPERM/EBUSY/EACCES) on rename within one directory.
export const renameWithRetrySync = (fromPath: string, toPath: string): void => {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(fromPath, toPath)
      return
    } catch (err) {
      const delay = ATOMIC_RENAME_BACKOFF_MS[attempt]
      if (delay === undefined || !isRetryableReplaceError(err)) throw err
      Atomics.wait(waitArray, 0, 0, delay)
    }
  }
}

const hasExecutableBit = (mode: number): boolean => (mode & 0o111) !== 0

export const isFileUpToDate = (
  targetPath: string,
  content: Buffer,
  executable = false
): boolean => {
  try {
    const stat = statSync(targetPath)
    if (!stat.isFile()) return false
    if (executable && process.platform !== 'win32' && !hasExecutableBit(stat.mode)) return false
    return readFileSync(targetPath).equals(content)
  } catch {
    return false
  }
}

export const writeFileAtomicSync = (
  targetPath: string,
  content: Buffer | string,
  executable = false
): void => {
  const dir = dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  tempFileSeq += 1
  const tmpPath = join(
    dir,
    `.${basename(targetPath)}.${process.pid}.${tempFileSeq.toString(36)}-${randomBytes(4).toString('hex')}.tmp`
  )
  try {
    writeFileSync(tmpPath, content)
    if (executable && process.platform !== 'win32') chmodSync(tmpPath, 0o755)
    renameWithRetrySync(tmpPath, targetPath)
  } finally {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      // best-effort cleanup of temporary file
    }
  }
}

export interface CliShimArtifact {
  path: string
  content: Buffer
  executable: boolean
}

export const buildCliShimArtifacts = (
  cliEntryPath: string,
  platform: NodeJS.Platform = process.platform,
  binDir: string = cliBinDir()
): CliShimArtifact[] => {
  const nodePath = process.execPath
  const isWindows = platform === 'win32'
  const quoteSh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
  const shScript = `#!/bin/sh\nexec ${quoteSh(nodePath)} ${quoteSh(cliEntryPath)} "$@"\n`
  const cmdScript = `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${quoteCmd(nodePath)} ${quoteCmd(cliEntryPath)} %*\r\nexit /b %ERRORLEVEL%\r\n`
  const ps1Script = `& ${quotePs1(nodePath)} ${quotePs1(cliEntryPath)} @args\r\nexit $LASTEXITCODE\r\n`
  const artifacts: CliShimArtifact[] = []
  for (const name of ['studio', 'agent-studio']) {
    if (isWindows) {
      artifacts.push(
        {
          path: join(binDir, `${name}.cmd`),
          content: Buffer.from(cmdScript, 'utf8'),
          executable: false,
        },
        {
          path: join(binDir, `${name}.ps1`),
          content: Buffer.from(ps1Script, 'utf8'),
          executable: false,
        }
      )
    }
    artifacts.push({
      path: join(binDir, name),
      content: Buffer.from(shScript, 'utf8'),
      executable: !isWindows,
    })
  }
  return artifacts
}

export const getCliShimStatus = (
  cliEntryPath: string,
  binDir: string = cliBinDir(),
  platform: NodeJS.Platform = process.platform,
  syncFailures: RuntimeSyncFailure[] = []
): CliShimStatus => {
  const artifacts = buildCliShimArtifacts(cliEntryPath, platform, binDir)
  const installedPaths: string[] = []
  const failures: RuntimeSyncFailure[] = []
  for (const item of artifacts) {
    if (!existsSync(item.path)) {
      failures.push({ path: item.path, error: 'missing' })
      continue
    }
    installedPaths.push(item.path)
    if (!isFileUpToDate(item.path, item.content, item.executable)) {
      failures.push({ path: item.path, error: 'outdated' })
    }
  }
  for (const failure of syncFailures) {
    const existing = failures.find((f) => f.path === failure.path)
    if (existing) existing.error = failure.error
    else if (artifacts.some((a) => a.path === failure.path)) failures.push(failure)
  }
  return {
    bin_dir: binDir,
    up_to_date: failures.length === 0,
    installed_paths: installedPaths,
    targets: artifacts.map((item) => item.path),
    failures,
  }
}

let cachedLoginPath: string | null = null
let inflightLoginPath: Promise<string> | null = null

export const discoverUserPath = (options: { force?: boolean } = {}): Promise<string> => {
  if (!options.force) {
    if (inflightLoginPath) return inflightLoginPath
    if (cachedLoginPath !== null) return Promise.resolve(cachedLoginPath)
  }
  // Only the newest discovery may publish PATH. Earlier callers follow its result.
  const discovery: Promise<string> = discoverUserPathUncached()
    .then((userPath) => {
      if (inflightLoginPath !== discovery) return inflightLoginPath ?? cachedLoginPath ?? userPath
      cachedLoginPath = userPath
      return userPath
    })
    .finally(() => {
      if (inflightLoginPath === discovery) inflightLoginPath = null
    })
  inflightLoginPath = discovery
  return discovery
}

const discoverUserPathUncached = async (): Promise<string> => {
  const isWindows = process.platform === 'win32'
  const home = (isWindows ? process.env.USERPROFILE : undefined) || homedir()
  const candidates = listCommonCliBinDirs({ platform: process.platform, home, env: process.env })
  const pathKey = readEnvPathKey(process.env, process.platform)
  const current = (process.env[pathKey] ?? '').split(delimiter).filter(Boolean)
  let loginEntries: string[] = []
  if (!isWindows) {
    const shell = process.env.SHELL || '/bin/zsh'
    try {
      const { stdout } = await execFileAsync(shell, ['-ilc', 'printf "%s" "$PATH"'], {
        timeout: 2500,
        // An interactive login shell sources user rc files: no Studio tokens in its environment.
        env: { ...auxiliaryProcessEnv(process.env), HOME: home },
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
  return merged.join(delimiter)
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
    const rawHost = url.hostname.toLowerCase()
    const host = rawHost === '[::1]' ? '::1' : rawHost
    const isLoopback = host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)
    if (!isLoopback) return null
    const defaultPort = url.protocol === 'https:' ? 443 : 80
    const port = url.port ? Number(url.port) : defaultPort
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    return { host, port }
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

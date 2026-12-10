import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { sanitizeInheritedEnv } from '../kernel/inherited-env.ts'
import type { RecoverySettings, RecoveryStatus, StudioEvent } from '../shared/types.ts'

const moduleDir = resolve(fileURLToPath(new URL('.', import.meta.url)))

const LOOPBACK_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1', '[::1]']
const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]

const withLoopbackNoProxy = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const next = { ...env }
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const raw = next[key] ?? env.NO_PROXY ?? env.no_proxy ?? ''
    const entries = raw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    const seen = new Set(entries.map((entry) => entry.toLowerCase()))
    if (!seen.has('*')) {
      for (const host of LOOPBACK_NO_PROXY_ENTRIES) {
        if (!seen.has(host)) {
          entries.push(host)
          seen.add(host)
        }
      }
    }
    next[key] = entries.join(',')
  }
  return next
}

const parseLoopbackProxy = (raw: string | undefined): { host: string; port: number } | null => {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`)
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const isIpv4Loopback = /^127(?:\.\d{1,3}){3}$/.test(host)
    if (!isIpv4Loopback && host !== 'localhost' && host !== '::1') return null
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  } catch {
    return null
  }
}

const isTcpPortOpen = (host: string, port: number, timeoutMs = 250): Promise<boolean> =>
  new Promise((resolveOpen) => {
    const socket = createConnection({ host, port })
    let settled = false
    const finish = (open: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolveOpen(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })

// Keep external proxies intact for agent CLIs, but never route loopback RPC through a proxy
// and drop loopback proxy vars whose local port is no longer listening (e.g. a stopped VPN).
const sanitizeKernelProxyEnv = async (env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> => {
  const next = withLoopbackNoProxy(env)
  const probes = new Map<string, Promise<boolean>>()
  const dropped: string[] = []
  await Promise.all(
    PROXY_ENV_KEYS.map(async (key) => {
      const target = parseLoopbackProxy(next[key])
      if (!target) return
      const cacheKey = `${target.host}:${target.port}`
      let probe = probes.get(cacheKey)
      if (!probe) {
        probe = isTcpPortOpen(target.host, target.port)
        probes.set(cacheKey, probe)
      }
      if (!(await probe)) {
        delete next[key]
        dropped.push(`${key}=${env[key]}`)
      }
    })
  )
  if (dropped.length > 0) {
    console.warn(`[kernel] ignoring unreachable loopback proxy: ${dropped.join(', ')}`)
  }
  return next
}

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

const killProcessTreeWindows = (pid: number): Promise<void> =>
  new Promise((resolveKill) => {
    execFile(
      'taskkill',
      ['/pid', String(pid), '/T', '/F'],
      { timeout: 5000, windowsHide: true },
      () => resolveKill()
    )
  })

const resolveKernelEntry = (): string => {
  const entry = process.env.AGENT_STUDIO_KERNEL_ENTRY
    ? resolve(process.env.AGENT_STUDIO_KERNEL_ENTRY)
    : resolve(moduleDir, 'kernel/index.js')
  const unpacked = entry.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
  if (unpacked !== entry && existsSync(unpacked)) return unpacked
  return entry
}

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

export class KernelClient {
  private child: ChildProcess | null = null
  private ws: WebSocket | null = null
  private baseUrl = ''
  private token = randomBytes(32).toString('hex')
  private stopping = false
  private readyPromise: Promise<void> | null = null
  private activeTerminalId: string | null = null
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly dbPath: string,
    private readonly onEvent: (event: StudioEvent) => void
  ) {}

  start(): Promise<void> {
    if (!this.readyPromise) this.readyPromise = this.boot()
    return this.readyPromise
  }

  private async boot(): Promise<void> {
    const nodePath = await findNode24()
    const kernelEntry = resolveKernelEntry()

    const token = this.token
    const env = await sanitizeKernelProxyEnv(process.env)
    process.env.NO_PROXY = env.NO_PROXY
    process.env.no_proxy = env.no_proxy
    const child = spawn(nodePath, [kernelEntry], {
      env: {
        ...sanitizeInheritedEnv(env),
        AGENT_STUDIO_MASTER_TOKEN: token,
        AGENT_STUDIO_DB: this.dbPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child

    const ready = new Promise<string>((resolveReady, rejectReady) => {
      let stdoutBuffer = ''
      let settled = false
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true
          rejectReady(new Error('Timed out waiting for local kernel to start'))
        }
      }, 15000)

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuffer += chunk.toString('utf8')
        let newline = stdoutBuffer.indexOf('\n')
        while (newline !== -1) {
          const line = stdoutBuffer.slice(0, newline).trim()
          stdoutBuffer = stdoutBuffer.slice(newline + 1)
          newline = stdoutBuffer.indexOf('\n')
          if (!line) continue
          try {
            const msg = JSON.parse(line) as { type?: string; url?: string }
            if (msg.type === 'studio-kernel-ready' && msg.url && !settled) {
              settled = true
              clearTimeout(timeout)
              resolveReady(msg.url)
            }
          } catch {
            // Ignore non-JSON diagnostic lines.
          }
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        console.error('[kernel]', chunk.toString('utf8').trim())
      })
      child.once('exit', (code) => {
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          rejectReady(new Error(`Local kernel exited during startup (code ${code})`))
        }
        if (!this.stopping) {
          console.error(`[kernel] unexpected exit (code ${code})`)
        }
      })
    })

    this.baseUrl = await ready
    this.connectWs()
  }

  private connectWs() {
    const subscribe = encodeURIComponent(this.activeTerminalId ?? '__none__')
    const wsUrl = `${this.baseUrl.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.token)}&subscribe=${subscribe}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    ws.on('open', () => {
      if (this.ws === ws) {
        this.sendWs({ type: 'subscribe_terminal', node_id: this.activeTerminalId })
      }
    })
    ws.on('message', (raw) => {
      try {
        this.onEvent(JSON.parse(raw.toString('utf8')) as StudioEvent)
      } catch {
        // Ignore malformed frames.
      }
    })
    ws.on('close', () => {
      if (!this.stopping && this.ws === ws && !this.wsReconnectTimer) {
        this.wsReconnectTimer = setTimeout(() => {
          this.wsReconnectTimer = null
          if (!this.stopping) this.connectWs()
        }, 500)
      }
    })
    ws.on('error', () => ws.close())
  }

  private sendWs(payload: Record<string, unknown>): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    try {
      this.ws.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  setActiveTerminal(nodeId: string | null): void {
    if (this.activeTerminalId === nodeId) return
    this.activeTerminalId = nodeId
    this.sendWs({ type: 'subscribe_terminal', node_id: nodeId })
  }

  async terminalInput(nodeId: string, data: string): Promise<void> {
    if (this.sendWs({ type: 'terminal_input', node_id: nodeId, data })) return
    await this.call('terminal.input', { node_id: nodeId, data })
  }

  async setTerminalComposing(nodeId: string, composing: boolean): Promise<void> {
    if (this.sendWs({ type: 'terminal_composing', node_id: nodeId, composing })) return
    await this.call('terminal.composing', { node_id: nodeId, composing })
  }

  async call<T = unknown>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    if (this.readyPromise) await this.readyPromise
    if (!this.baseUrl) throw new Error('Local kernel is not running')
    const res = await fetch(`${this.baseUrl}/rpc/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify(body),
    })
    const payload = (await res.json()) as { ok: boolean; data?: T; error?: string }
    if (!res.ok || !payload.ok) throw new Error(payload.error ?? `Kernel error (${res.status})`)
    return payload.data as T
  }

  getSettings(): Promise<RecoverySettings> {
    return this.call<RecoverySettings>('getSettings')
  }

  updateSettings(input: Partial<RecoverySettings>): Promise<RecoverySettings> {
    return this.call<RecoverySettings>('updateSettings', input as Record<string, unknown>)
  }

  getRecoveryStatus(): Promise<RecoveryStatus> {
    return this.call<RecoveryStatus>('getRecoveryStatus')
  }

  cancelRecovery(): Promise<RecoveryStatus> {
    return this.call<RecoveryStatus>('cancelRecovery')
  }

  retryFailedRecovery(): Promise<RecoveryStatus> {
    return this.call<RecoveryStatus>('retryFailedRecovery')
  }

  dismissRecovery(): Promise<RecoveryStatus> {
    return this.call<RecoveryStatus>('dismissRecovery')
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer)
      this.wsReconnectTimer = null
    }
    this.ws?.close()
    const child = this.child
    if (!child) return
    try {
      child.stdin?.end()
    } catch {
      // Ignore stdin close errors during shutdown.
    }
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolveExit) => {
      let settled = false
      let finalTimer: ReturnType<typeof setTimeout> | null = null
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (finalTimer) clearTimeout(finalTimer)
        resolveExit()
      }
      const forceKill = () => {
        if (process.platform === 'win32') {
          // Run taskkill while the kernel is still alive so /T can walk and kill its child tree.
          const fallback = () => {
            try {
              if (child.exitCode === null && child.signalCode === null) child.kill()
            } catch {
              // Process may already be gone.
            }
            finalTimer = setTimeout(finish, 1000)
          }
          if (child.pid) {
            void killProcessTreeWindows(child.pid).then(fallback)
          } else {
            fallback()
          }
          return
        }
        child.kill('SIGKILL')
        finish()
      }
      const timer = setTimeout(forceKill, 9000)
      child.once('exit', finish)
      if (process.platform !== 'win32') {
        child.kill('SIGTERM')
      }
    })
  }
}

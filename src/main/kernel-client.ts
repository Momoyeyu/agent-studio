import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import WebSocket from 'ws'
import { sanitizeInheritedEnv } from '../shared/inherited-env.ts'
import type { StudioEvent } from '../shared/types.ts'
import {
  DaemonBusyError,
  discoverRunningDaemon,
  isPidAlive,
  waitForRegisteredDaemon,
} from './daemon-discovery.ts'
import { findNode24, killProcessTreeWindows } from './node-runtime.ts'
import { sanitizeKernelProxyEnv } from './proxy-env.ts'

const moduleDir = resolve(fileURLToPath(new URL('.', import.meta.url)))
const KERNEL_LOCKED_MARKER = 'studio-kernel-locked'

const resolveKernelEntry = (): string => {
  const entry = process.env.AGENT_STUDIO_KERNEL_ENTRY
    ? resolve(process.env.AGENT_STUDIO_KERNEL_ENTRY)
    : resolve(moduleDir, 'kernel/index.js')
  const unpacked = entry.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
  if (unpacked !== entry && existsSync(unpacked)) return unpacked
  return entry
}

const waitForKernelUrl = (child: ChildProcess, onUnexpectedExit: (code: number | null) => void) =>
  new Promise<string>((resolveReady, rejectReady) => {
    let stdoutBuffer = ''
    let settled = false
    const finish = (url: string | null, error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (url !== null) resolveReady(url)
      else rejectReady(error ?? new Error('Local kernel failed to start'))
    }
    const timeout = setTimeout(() => {
      finish(null, new Error('Timed out waiting for local kernel to start'))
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
          if (msg.type === 'studio-kernel-ready' && msg.url) {
            finish(msg.url)
          } else if (msg.type === KERNEL_LOCKED_MARKER) {
            finish(null, new Error(KERNEL_LOCKED_MARKER))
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
      finish(null, new Error(`Local kernel exited during startup (code ${code})`))
      onUnexpectedExit(code)
    })
  })

export class KernelClient {
  private child: ChildProcess | null = null
  private ws: WebSocket | null = null
  private baseUrl = ''
  private token = randomBytes(32).toString('hex')
  private daemonPid: number | null = null
  private stopping = false
  private readyPromise: Promise<void> | null = null
  private activeTerminalId: string | null = null
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
  private wsConnectedOnce = false

  constructor(
    private readonly dbPath: string,
    private readonly onEvent: (event: StudioEvent) => void,
    private readonly onReconnect?: () => void
  ) {}

  start(): Promise<void> {
    if (!this.readyPromise) this.readyPromise = this.boot()
    return this.readyPromise
  }

  private async boot(): Promise<void> {
    let existing: Awaited<ReturnType<typeof discoverRunningDaemon>>
    try {
      existing = await discoverRunningDaemon(this.dbPath)
    } catch (error) {
      if (!(error instanceof DaemonBusyError)) throw error
      const owner = await waitForRegisteredDaemon(this.dbPath, 10_000)
      if (!owner) throw new Error('Local kernel is busy and did not become ready in time')
      existing = owner
    }
    const [nodePath, env] = await Promise.all([findNode24(), sanitizeKernelProxyEnv(process.env)])
    process.env.NO_PROXY = env.NO_PROXY
    process.env.no_proxy = env.no_proxy
    if (existing) {
      await this.attachTo(existing.url, existing.token, existing.pid)
      return
    }

    const kernelEntry = resolveKernelEntry()
    const child = spawn(nodePath, [kernelEntry, '--daemon'], {
      env: {
        ...sanitizeInheritedEnv(env),
        AGENT_STUDIO_MASTER_TOKEN: this.token,
        AGENT_STUDIO_DB: this.dbPath,
        AGENT_STUDIO_DAEMON: '1',
        AGENT_STUDIO_APP_VERSION: app.getVersion(),
      },
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.daemonPid = child.pid ?? null

    let url: string
    try {
      url = await waitForKernelUrl(child, (code) => {
        if (!this.stopping && !String(code).includes(KERNEL_LOCKED_MARKER)) {
          console.error(`[kernel] unexpected exit (code ${code})`)
        }
      })
    } catch (error) {
      if (!String((error as Error)?.message ?? error).includes(KERNEL_LOCKED_MARKER)) throw error
      // Another kernel already holds the DB lock (e.g. still finishing startup); attach to it.
      this.child = null
      child.stdout?.destroy()
      child.stderr?.destroy()
      const owner = await waitForRegisteredDaemon(this.dbPath, 10_000)
      if (!owner) throw new Error('Local kernel is busy and did not become ready in time')
      await this.attachTo(owner.url, owner.token, owner.pid)
      return
    }
    this.baseUrl = url
    child.unref()
    this.connectWs()
    await this.rpc('daemon.attach')
  }

  private async attachTo(url: string, token: string, pid: number): Promise<void> {
    this.baseUrl = url
    this.token = token
    this.daemonPid = pid
    this.connectWs()
    await this.rpc('daemon.attach')
  }

  private connectWs() {
    const subscribe = encodeURIComponent(this.activeTerminalId ?? '__none__')
    const wsUrl = `${this.baseUrl.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.token)}&subscribe=${subscribe}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    ws.on('open', () => {
      if (this.ws === ws) {
        this.sendWs({ type: 'subscribe_terminal', node_id: this.activeTerminalId })
        if (this.wsConnectedOnce) this.onReconnect?.()
        this.wsConnectedOnce = true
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
    return this.rpc<T>(method, body)
  }

  private async rpc<T = unknown>(method: string, body: Record<string, unknown> = {}): Promise<T> {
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

  private terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise<void>((resolveExit) => {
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

  private terminatePid(pid: number): Promise<void> {
    if (!isPidAlive(pid)) return Promise.resolve()
    return new Promise<void>((resolveExit) => {
      const deadline = Date.now() + 9000
      const poll = setInterval(() => {
        if (!isPidAlive(pid)) {
          clearInterval(poll)
          resolveExit()
          return
        }
        if (Date.now() < deadline) return
        clearInterval(poll)
        if (process.platform === 'win32') {
          void killProcessTreeWindows(pid).then(() => resolveExit())
          return
        }
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone.
        }
        const killDeadline = Date.now() + 2000
        const waitKill = setInterval(() => {
          if (!isPidAlive(pid) || Date.now() >= killDeadline) {
            clearInterval(waitKill)
            resolveExit()
          }
        }, 100)
      }, 100)
    })
  }

  private closeWs(): void {
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer)
      this.wsReconnectTimer = null
    }
    this.ws?.close()
  }

  async detach(): Promise<void> {
    this.stopping = true
    try {
      if (this.baseUrl) await this.call('daemon.detach')
    } catch {
      // Best-effort detach; a live daemon remains discoverable via its registration file.
    }
    this.closeWs()
    const child = this.child
    this.child = null
    if (!child) return
    child.unref()
    try {
      child.stdin?.end()
    } catch {
      // Ignore stdin close errors while detaching.
    }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.closeWs()
    const child = this.child
    const pid = child?.pid ?? this.daemonPid
    if (!child && !pid) return
    try {
      if (this.baseUrl) await this.call('shutdown')
    } catch {
      // Fall back to signal-based teardown if the daemon is already unreachable.
    }
    if (child) {
      try {
        child.stdin?.end()
      } catch {
        // Ignore stdin close errors during shutdown.
      }
      await this.terminateChild(child)
    } else if (pid) {
      await this.terminatePid(pid)
    }
  }
}

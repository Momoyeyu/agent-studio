import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { sanitizeInheritedEnv } from '../shared/inherited-env.ts'
import type { StudioEvent } from '../shared/types.ts'
import { cleanupLegacyKernelDaemon } from './legacy-kernel-cleanup.ts'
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

const forwardStdout = (chunk: Buffer) => {
  try {
    process.stdout.write(chunk)
  } catch {
    // Main stdout may be closed during teardown.
  }
}

const waitForKernelUrl = (child: ChildProcess): Promise<string> =>
  new Promise<string>((resolveReady, rejectReady) => {
    let buffer = ''
    let settled = false
    const finish = (url?: string, error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      child.off('exit', onExit)
      child.stdout?.off('data', onData)
      if (url) {
        // Keep draining kernel stdout after ready so its pipe never fills up.
        child.stdout?.on('data', forwardStdout)
        resolveReady(url)
      } else {
        rejectReady(error ?? new Error('Local kernel failed to start'))
      }
    }
    const timeout = setTimeout(() => {
      finish(undefined, new Error('Timed out waiting for local kernel to start'))
    }, 15000)
    const onExit = (code: number | null) => {
      finish(undefined, new Error(`Local kernel exited during startup (code ${code})`))
    }
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (!line) continue
        try {
          const msg = JSON.parse(line) as { type?: string; url?: string }
          if (msg.type === 'studio-kernel-ready' && msg.url) {
            finish(msg.url)
            return
          }
          if (msg.type === KERNEL_LOCKED_MARKER) {
            finish(undefined, new Error(KERNEL_LOCKED_MARKER))
            return
          }
        } catch {
          // Forward non-JSON diagnostic lines below.
        }
        forwardStdout(Buffer.from(`${line}\n`))
      }
    }
    child.stdout?.on('data', onData)
    child.stdout?.on('error', () => undefined)
    child.stderr?.on('data', (chunk: Buffer) => {
      console.error('[kernel]', chunk.toString('utf8').trim())
    })
    child.stderr?.on('error', () => undefined)
    child.once('exit', onExit)
  })

export class KernelClient {
  private child: ChildProcess | null = null
  private ws: WebSocket | null = null
  private baseUrl = ''
  private readonly token = randomBytes(32).toString('hex')
  private stopping = false
  private readyPromise: Promise<void> | null = null
  private activeTerminalId: string | null = null
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
  private wsConnectedOnce = false

  constructor(
    private readonly dbPath: string,
    private readonly onEvent: (event: StudioEvent) => void,
    private readonly onReconnect?: () => void,
    private readonly studioHome?: string
  ) {}

  start(): Promise<void> {
    if (!this.readyPromise) this.readyPromise = this.boot()
    return this.readyPromise
  }

  private async boot(): Promise<void> {
    await cleanupLegacyKernelDaemon(this.dbPath)
    const [nodePath, env] = await Promise.all([findNode24(), sanitizeKernelProxyEnv(process.env)])
    process.env.NO_PROXY = env.NO_PROXY
    process.env.no_proxy = env.no_proxy

    const kernelEntry = resolveKernelEntry()
    const lockDeadline = Date.now() + 10_000
    for (let attempt = 0; ; attempt += 1) {
      try {
        this.baseUrl = await this.spawnKernel(nodePath, kernelEntry, env)
        this.connectWs()
        return
      } catch (error) {
        if (!String((error as Error)?.message ?? error).includes(KERNEL_LOCKED_MARKER)) throw error
        const remainingMs = lockDeadline - Date.now()
        if (attempt >= 2 || remainingMs <= 0) throw error
        await new Promise((r) => setTimeout(r, Math.min(500, remainingMs)))
      }
    }
  }

  private spawnKernel(
    nodePath: string,
    kernelEntry: string,
    env: NodeJS.ProcessEnv
  ): Promise<string> {
    const child = spawn(nodePath, [kernelEntry], {
      env: {
        ...sanitizeInheritedEnv(env),
        AGENT_STUDIO_MASTER_TOKEN: this.token,
        AGENT_STUDIO_DB: this.dbPath,
        ...(this.studioHome ? { AGENT_STUDIO_HOME: this.studioHome } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.on('exit', (code) => {
      if (!this.stopping) console.error(`[kernel] unexpected exit (code ${code})`)
    })
    return waitForKernelUrl(child).catch((error: unknown) => {
      if (this.child === child) this.child = null
      child.removeAllListeners('exit')
      child.stdout?.removeAllListeners('data')
      child.stderr?.removeAllListeners('data')
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
      try {
        child.kill('SIGKILL')
      } catch {
        // Child already exited (e.g. KERNEL_LOCKED_MARKER exit 0).
      }
      throw error
    })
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

  private closeWs(): void {
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer)
      this.wsReconnectTimer = null
    }
    this.ws?.close()
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.closeWs()
    const child = this.child
    if (!child) return
    try {
      if (this.baseUrl) {
        await fetch(`${this.baseUrl}/rpc/shutdown`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.token}`,
          },
          body: '{}',
          signal: AbortSignal.timeout(5000),
        })
      }
    } catch {
      // Fall back to stdin/signal teardown if the kernel is already unreachable.
    }
    try {
      child.stdin?.end()
    } catch {
      // Ignore stdin close errors during shutdown.
    }
    await this.terminateChild(child)
  }
}

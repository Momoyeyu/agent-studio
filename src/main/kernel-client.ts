import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import type { StudioEvent } from '../shared/types.ts'

const moduleDir = resolve(fileURLToPath(new URL('.', import.meta.url)))

const candidateNodePaths = (): string[] => {
  const home = homedir()
  const candidates: string[] = []
  if (process.env.AGENT_STUDIO_NODE) candidates.push(process.env.AGENT_STUDIO_NODE)
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    candidates.push(join(dir, process.platform === 'win32' ? 'node.exe' : 'node'))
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
      { timeout: 3000 },
      (error, stdout) => {
        if (error) resolveVersion(0)
        else resolveVersion(Number(stdout.trim()) || 0)
      }
    )
  })

export const findNode24 = async (): Promise<string> => {
  const seen = new Set<string>()
  for (const candidate of candidateNodePaths()) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (candidate.includes('/') && !existsSync(candidate)) continue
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
    const child = spawn(nodePath, [kernelEntry], {
      env: {
        ...process.env,
        AGENT_STUDIO_MASTER_TOKEN: token,
        AGENT_STUDIO_DB: this.dbPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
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
    const wsUrl = `${this.baseUrl.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.token)}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    ws.on('message', (raw) => {
      try {
        this.onEvent(JSON.parse(raw.toString('utf8')) as StudioEvent)
      } catch {
        // Ignore malformed frames.
      }
    })
    ws.on('close', () => {
      if (!this.stopping && this.ws === ws) {
        setTimeout(() => {
          if (!this.stopping) this.connectWs()
        }, 500)
      }
    })
    ws.on('error', () => ws.close())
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

  async stop(): Promise<void> {
    this.stopping = true
    this.ws?.close()
    const child = this.child
    if (!child || child.exitCode !== null) return
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolveExit()
      }, 4000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolveExit()
      })
      child.kill('SIGTERM')
    })
  }
}

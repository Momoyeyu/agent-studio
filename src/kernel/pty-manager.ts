import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import type { AgentNode, PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'
import type { StudioDb } from './db.ts'
import { isPromptReady, NodeInputWriter } from './input-writer.ts'
import { resolveTaskDir } from './paths.ts'
import { buildNodeLaunch, inferPresetFromStartupCommand, resolvePreset } from './presets.ts'
import {
  extractSessionIdFromCommand,
  type SessionCaptureHandle,
  startSessionCapture,
} from './session-capture.ts'

const require = createRequire(import.meta.url)
const { spawn: ptySpawn } = require('@lydell/node-pty') as typeof import('@lydell/node-pty')

const BUFFER_LIMIT = 256 * 1024
const LOG_READ_LIMIT = 96 * 1024

interface LiveNode {
  nodeId: string
  taskId: string
  proc: IPty
  writer: NodeInputWriter
  capabilities: PresetCapabilities | null
  buffer: string
  totalChars: number
  logPath: string
  userStopped: boolean
  quietTimer: NodeJS.Timeout | null
  abortCapture: AbortController
  sessionCapture: SessionCaptureHandle | null
  lastStatusWrite: number
}

export interface PtyManagerEvents {
  onTerminal: (nodeId: string, data: string, endOffset: number) => void
  onNodesChanged: (taskId: string) => void
}

export class PtyManager {
  private live = new Map<string, LiveNode>()
  private offsets = new Map<string, number>()

  constructor(
    private readonly db: StudioDb,
    private readonly events: PtyManagerEvents,
    private readonly getEnvForNode: (node: AgentNode) => Record<string, string>
  ) {}

  isLive(nodeId: string): boolean {
    return this.live.has(nodeId)
  }

  private logPathFor(node: AgentNode): string {
    const task = this.db.getTask(node.task_id)
    if (!task) throw new Error(`Task not found: ${node.task_id}`)
    const project = this.db.getProject(task.project_id)
    if (!project) throw new Error(`Project not found: ${task.project_id}`)
    return join(resolveTaskDir(project.root_dir, task.id), 'logs', `${node.id}.log`)
  }

  getHistory(node: AgentNode): string {
    const entry = this.live.get(node.id)
    if (entry) return entry.buffer
    const logPath = this.logPathFor(node)
    if (!existsSync(logPath)) return ''
    try {
      const size = statSync(logPath).size
      if (size <= LOG_READ_LIMIT) return readFileSync(logPath, 'utf8')
      const fd = require('node:fs').openSync(logPath, 'r') as number
      try {
        const buf = Buffer.alloc(LOG_READ_LIMIT)
        require('node:fs').readSync(fd, buf, 0, LOG_READ_LIMIT, size - LOG_READ_LIMIT)
        return buf.toString('utf8')
      } finally {
        require('node:fs').closeSync(fd)
      }
    } catch {
      return ''
    }
  }

  getSnapshotWithOffset(node: AgentNode): { data: string; total_chars: number } {
    const entry = this.live.get(node.id)
    if (entry) return { data: entry.buffer, total_chars: entry.totalChars }
    const data = this.getHistory(node)
    const base = Math.max(this.offsets.get(node.id) ?? 0, data.length)
    this.offsets.set(node.id, base)
    return { data, total_chars: base }
  }

  peek(node: AgentNode, lines: number): string {
    return summarizeTerminalTail(this.getHistory(node), { lines, maxBytes: 4096 })
  }

  private setStatus(nodeId: string, status: AgentNode['status'], exitCode?: number | null) {
    const node = this.db.getNode(nodeId)
    if (!node || (node.status === status && exitCode === undefined)) return
    this.db.updateNode(nodeId, {
      status,
      ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
      last_active_at: Date.now(),
    })
    this.events.onNodesChanged(node.task_id)
  }

  private isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'EPERM'
    }
  }

  async start(nodeId: string): Promise<void> {
    const node = this.db.getNode(nodeId)
    if (!node) throw new Error(`Node not found: ${nodeId}`)

    const existing = this.live.get(nodeId)
    if (existing) {
      if (this.isPidAlive(existing.proc.pid)) {
        const liveStatus = isPromptReady(existing.buffer.slice(-16384), existing.capabilities)
          ? 'idle'
          : 'running'
        this.db.updateNode(nodeId, {
          status: liveStatus,
          exit_code: null,
          last_active_at: Date.now(),
        })
        this.events.onNodesChanged(node.task_id)
        return
      }
      // Clean up stale entry whose process already vanished without firing onExit.
      if (existing.quietTimer) clearTimeout(existing.quietTimer)
      existing.sessionCapture?.stop()
      existing.abortCapture.abort()
      this.live.delete(nodeId)
    }

    if (!existsSync(node.cwd)) {
      this.db.updateNode(nodeId, { status: 'exited', exit_code: -1 })
      this.events.onNodesChanged(node.task_id)
      throw new Error(`工作目录不存在：${node.cwd}`)
    }

    const launch = buildNodeLaunch(this.db, node, { resume: true })
    const logPath = this.logPathFor(node)
    mkdirSync(dirname(logPath), { recursive: true })

    // Resolve preset object (if any) so session capture can discover wrapper-isolated homes
    let resolvedPreset = null
    if (node.startup_command?.trim()) {
      resolvedPreset = inferPresetFromStartupCommand(
        this.db.listPresets(),
        node.startup_command
      ).preset
    }
    if (!resolvedPreset && node.preset_id && node.preset_id !== 'custom') {
      try {
        resolvedPreset = resolvePreset(this.db, node.preset_id).preset
      } catch {
        resolvedPreset = null
      }
    }

    const startedAt = Date.now()
    const abortCapture = new AbortController()
    let liveBuffer = ''
    let sessionCapture: SessionCaptureHandle | null = null

    // Snapshot pre-existing session files BEFORE spawning the PTY to eliminate startup races.
    const initialFromCmd = extractSessionIdFromCommand(node.startup_command)
    if (!node.session_id && initialFromCmd) {
      this.db.updateNode(nodeId, { session_id: initialFromCmd })
      this.events.onNodesChanged(node.task_id)
    } else if (!node.session_id) {
      sessionCapture = startSessionCapture({
        spec: launch.capabilities?.session_capture,
        brand: launch.brand,
        preset: resolvedPreset,
        cwd: node.cwd,
        startedAt,
        getOutput: () => liveBuffer,
        signal: abortCapture.signal,
        onCapture: (sessionId) => {
          this.db.updateNode(nodeId, { session_id: sessionId })
          this.events.onNodesChanged(node.task_id)
        },
      })
    }

    const env = {
      ...process.env,
      ...this.getEnvForNode(node),
      ...launch.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    } as Record<string, string>

    let proc: IPty
    try {
      proc = ptySpawn(launch.command, launch.args, {
        name: 'xterm-256color',
        cols: 120,
        rows: 32,
        cwd: node.cwd,
        env,
      })
    } catch (error) {
      abortCapture.abort()
      sessionCapture?.stop()
      this.db.updateNode(nodeId, { status: 'exited', exit_code: -1 })
      this.events.onNodesChanged(node.task_id)
      throw error
    }

    const entry: LiveNode = {
      nodeId,
      taskId: node.task_id,
      proc,
      capabilities: launch.capabilities,
      buffer: '',
      totalChars: this.offsets.get(nodeId) ?? 0,
      logPath,
      userStopped: false,
      quietTimer: null,
      abortCapture,
      sessionCapture,
      lastStatusWrite: 0,
      writer: null as unknown as NodeInputWriter,
    }

    entry.writer = new NodeInputWriter(
      {
        isAlive: () => this.live.get(nodeId) === entry,
        write: (data) => proc.write(data),
        getOutputLength: () => entry.totalChars,
        getOutputSince: (offset) => {
          const start = Math.max(0, offset - (entry.totalChars - entry.buffer.length))
          return entry.buffer.slice(start)
        },
        getTail: () => entry.buffer.slice(-16384),
      },
      launch.capabilities
    )

    this.live.set(nodeId, entry)
    appendFileSync(
      logPath,
      `\r\n\x1b[2m── agent-studio started ${new Date(startedAt).toISOString()} ──\x1b[0m\r\n`
    )
    this.setStatus(nodeId, 'starting', null)

    proc.onData((data) => {
      if (this.live.get(nodeId) !== entry) return
      entry.buffer =
        entry.buffer.length + data.length > BUFFER_LIMIT
          ? entry.buffer.slice(-Math.floor(BUFFER_LIMIT / 2)) + data
          : entry.buffer + data
      liveBuffer = entry.buffer
      entry.totalChars += data.length
      this.offsets.set(nodeId, entry.totalChars)
      try {
        appendFileSync(logPath, data)
      } catch {
        // Best-effort disk log; ring buffer still serves live viewers.
      }
      this.events.onTerminal(nodeId, data, entry.totalChars)

      const now = Date.now()
      const liveNode = this.db.getNode(nodeId)
      if (liveNode && (liveNode.status === 'stopped' || liveNode.status === 'exited')) {
        this.setStatus(nodeId, 'running', null)
      } else if (now - entry.lastStatusWrite > 1000) {
        entry.lastStatusWrite = now
        this.db.updateNode(nodeId, { last_active_at: now })
      }

      if (entry.quietTimer) clearTimeout(entry.quietTimer)
      entry.quietTimer = setTimeout(() => {
        if (this.live.get(nodeId) !== entry) return
        const current = this.db.getNode(nodeId)
        if (!current) return
        const ready = isPromptReady(entry.buffer.slice(-16384), entry.capabilities)
        if (
          current.status === 'starting' ||
          current.status === 'stopped' ||
          current.status === 'exited'
        ) {
          this.setStatus(nodeId, ready ? 'idle' : 'running', null)
        } else if (current.status === 'running' && ready) {
          this.setStatus(nodeId, 'idle')
        }
      }, 450)
    })

    proc.onExit(({ exitCode }) => {
      if (this.live.get(nodeId) !== entry) return
      if (entry.quietTimer) clearTimeout(entry.quietTimer)
      entry.sessionCapture?.stop()
      entry.abortCapture.abort()
      this.live.delete(nodeId)
      appendFileSync(logPath, `\r\n\x1b[2m── exited (${exitCode}) ──\x1b[0m\r\n`)
      this.setStatus(nodeId, entry.userStopped ? 'stopped' : 'exited', exitCode)
    })
  }

  async waitUntilReady(nodeId: string, timeoutMs = 10000): Promise<void> {
    const entry = this.live.get(nodeId)
    if (!entry) throw new Error('Agent is not running; start it first')
    await entry.writer.waitForPrompt(timeoutMs)
  }

  async submitPrompt(nodeId: string, text: string, options: { interrupt?: boolean } = {}) {
    const entry = this.live.get(nodeId)
    if (!entry) throw new Error('Agent is not running; start it first')
    await entry.writer.enqueue(async () => {
      if (options.interrupt) {
        entry.writer.writeRaw('\u001b')
        await new Promise((r) => setTimeout(r, 300))
      }
      await entry.writer.waitForPrompt(8000)
      await entry.writer.submitPromptNow(text)
      this.setStatus(nodeId, 'running')
    })
  }

  async interrupt(nodeId: string) {
    const entry = this.live.get(nodeId)
    if (!entry) return
    await entry.writer.interrupt()
    this.setStatus(nodeId, 'idle')
  }

  writeInput(nodeId: string, data: string) {
    const entry = this.live.get(nodeId)
    if (!entry) throw new Error('Agent is not running')
    entry.writer.writeRaw(data)
    if (data.includes('\r') || data.includes('\n')) {
      this.setStatus(nodeId, 'running')
    } else if (data === '\u0003' || data === '\u001b') {
      this.setStatus(nodeId, 'idle')
    }
  }

  resize(nodeId: string, cols: number, rows: number) {
    const entry = this.live.get(nodeId)
    if (!entry || cols < 2 || rows < 2) return
    try {
      entry.proc.resize(Math.floor(cols), Math.floor(rows))
    } catch {
      // Process may have exited between isLive and resize.
    }
  }

  async stop(nodeId: string) {
    const entry = this.live.get(nodeId)
    if (!entry) {
      const node = this.db.getNode(nodeId)
      if (node && node.status !== 'stopped') {
        this.db.updateNode(nodeId, { status: 'stopped' })
        this.events.onNodesChanged(node.task_id)
      }
      return
    }
    entry.userStopped = true
    entry.sessionCapture?.stop()
    entry.abortCapture.abort()
    if (entry.quietTimer) clearTimeout(entry.quietTimer)
    this.live.delete(nodeId)
    try {
      if (process.platform !== 'win32' && entry.proc.pid > 0) {
        try {
          process.kill(-entry.proc.pid, 'SIGHUP')
        } catch {
          entry.proc.kill()
        }
      } else {
        entry.proc.kill()
      }
    } catch {
      // Already gone.
    }
    setTimeout(() => {
      try {
        entry.proc.kill('SIGKILL')
      } catch {
        // Already reaped.
      }
    }, 1500).unref()
    this.setStatus(nodeId, 'stopped', null)
  }

  async stopAll() {
    await Promise.all([...this.live.keys()].map((id) => this.stop(id)))
  }
}

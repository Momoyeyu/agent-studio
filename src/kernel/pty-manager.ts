import { appendFileSync } from 'node:fs'
import { normalizePtyExitCode } from '../shared/node-status.ts'
import { TERMINAL_MODE_RESET, TERMINAL_SESSION_RESET } from '../shared/terminal.ts'
import type { AgentNode, RecoveryEntry, ResolvedLaunch, TerminalSnapshot } from '../shared/types.ts'
import { stripTerminalQueries, summarizeTerminalTail } from './ansi.ts'
import type { CliAvailability } from './cli-availability.ts'
import type { StudioDb } from './db.ts'
import { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessLines } from './headless-text.ts'
import { isPromptReady } from './input-writer.ts'
import { NodeDraftStore } from './node-drafts.ts'
import { PtyInputController, type SubmitPromptOptions } from './pty-input.ts'
import { createSpawnFaultHandler, type IncarnationGuard, PtyLifecycle } from './pty-lifecycle.ts'
import { createLiveNode, waitForLiveExit } from './pty-live-node.ts'
import { PtyOutputPipeline } from './pty-output.ts'
import { isPidAlive, PtyProcessSupervisor } from './pty-process.ts'
import { PtyReadinessMonitor } from './pty-readiness.ts'
import { assertCliInstalledForStart, preparePreSpawn } from './pty-start-preflight.ts'
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  isCurrentLiveNode,
  type LiveNode,
  type PtyManagerEvents,
  QUIET_SETTLE_MS,
} from './pty-types.ts'
import { SessionBindingArbiter } from './session-binding.ts'
import { blockSessionLaunchIfNeeded, clearSpawnFaultAfterSpawn } from './session-issue.ts'
import { buildLaunchWithTranscriptGuard } from './session-resume-guard.ts'
import { SpawnScheduler, type SpawnSchedulerOptions } from './spawn-scheduler.ts'
import {
  applyLivePtySize,
  convergeLiveViewportCols,
  createViewportWidthSync,
  normalizeGridSize,
} from './viewport-width-sync.ts'
import { DisconnectRecovery, WakeDelivery } from './wake-delivery.ts'

export type { RecentPromptRecord } from '../shared/session-prompts.ts'
export { shouldAutoContinueNode } from './pty-readiness.ts'
export type { PtyManagerEvents } from './pty-types.ts'
export type { SessionPeerState } from './session-arbitration.ts'
export { shouldDeferSameCwdSessionCandidate } from './session-arbitration.ts'

export class PtyManager {
  readonly liveNodes = new Map<string, LiveNode>()
  readonly output: PtyOutputPipeline
  readonly screen: HeadlessScreenManager
  readonly sessions: SessionBindingArbiter
  readonly readiness: PtyReadinessMonitor
  private readonly input: PtyInputController
  private readonly drafts: NodeDraftStore
  private readonly processes: PtyProcessSupervisor
  readonly lifecycle = new PtyLifecycle()
  readonly spawnScheduler: SpawnScheduler
  readonly disconnects: DisconnectRecovery
  readonly wakes: WakeDelivery
  private nodeSizes = new Map<string, { cols: number; rows: number }>()
  private lastKnownSize = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS }
  private readonly syncViewportWidth = createViewportWidthSync(this)
  private readonly cliAvailability?: CliAvailability

  constructor(
    private readonly db: StudioDb,
    private readonly events: PtyManagerEvents,
    private readonly getEnvForNode: (
      node: AgentNode
    ) => Record<string, string> | Promise<Record<string, string>>,
    options: { spawnScheduler?: SpawnSchedulerOptions; cliAvailability?: CliAvailability } = {}
  ) {
    this.cliAvailability = options.cliAvailability
    this.processes = new PtyProcessSupervisor({
      onSpawnFault: createSpawnFaultHandler(db, this.lifecycle, events.onNodesChanged),
    })
    this.spawnScheduler = new SpawnScheduler(options.spawnScheduler)
    const recoveryDeps = { db, liveNodes: this.liveNodes, lifecycle: this.lifecycle, manager: this }
    this.disconnects = new DisconnectRecovery(recoveryDeps)
    this.wakes = new WakeDelivery({
      db,
      pty: this,
      emitNodes: events.onNodesChanged,
      onInputRejected: events.onInputRejected,
      onSessionIssue: (id, issue, holder) => events.onSessionIssue?.(id, issue, holder),
    })
    this.output = new PtyOutputPipeline(db, events.onTerminal, (id) => this.liveNodes.get(id))
    const bufferText = (entry: LiveNode) => this.output.bufferText(entry)
    this.screen = new HeadlessScreenManager(this.liveNodes, bufferText, stripTerminalQueries)
    this.sessions = new SessionBindingArbiter(
      db,
      this.liveNodes,
      bufferText,
      events.onNodesChanged,
      (node, text) => this.output.appendNotice(node, text),
      this.lifecycle
    )
    this.readiness = new PtyReadinessMonitor(
      db,
      this.liveNodes,
      this.screen,
      events,
      this.lifecycle
    )
    this.drafts = new NodeDraftStore(db, this.liveNodes, this.screen, (nodeId, taskId, chars) => {
      const entry = this.liveNodes.get(nodeId)
      if (entry) this.readiness.scheduleQuietCheck(entry, QUIET_SETTLE_MS)
      events.onDraftRestored?.(nodeId, taskId, chars)
    })
    this.input = new PtyInputController(
      this.liveNodes,
      this.screen,
      this.sessions,
      this.readiness,
      (entry, kind) => this.drafts.onDraftChange(entry, kind)
    )
    this.readiness.setStatus = this.disconnects.wrapSetStatus(
      this.readiness.setStatus.bind(this.readiness)
    )
  }

  isLive(nodeId: string): boolean {
    const liveNode = this.liveNodes.get(nodeId)
    return Boolean(liveNode && !liveNode.userStopped)
  }

  isStopping(nodeId: string): boolean {
    return Boolean(this.liveNodes.get(nodeId)?.userStopped)
  }

  get kernelBootId(): string {
    return this.output.bootId
  }

  flushSessionCapture(nodeId: string): string | null {
    return this.liveNodes.get(nodeId)?.sessionCapture?.flushNow() ?? null
  }

  setFocusedNodes(ids: ReadonlySet<string>): void {
    this.screen.setFocusedNodes(ids)
  }

  clearFocusedNode(): void {
    this.screen.clearFocusedNode()
  }

  async flushPendingLogs(nodeId?: string): Promise<void> {
    await this.output.flushPendingLogs(nodeId, this.liveNodes.values())
  }

  getLogFileInfo(node: AgentNode): { path: string; bytes: number } {
    return this.output.getLogFileInfo(node)
  }

  appendNotice(node: AgentNode, text: string): void {
    this.output.appendNotice(node, text)
  }

  getHistory(node: AgentNode): string {
    return this.output.getHistory(node)
  }

  getSnapshotWithOffset(node: AgentNode): { data: string; total_chars: number } {
    return this.output.getSnapshotWithOffset(node)
  }

  async getSnapshotAsync(node: AgentNode): Promise<TerminalSnapshot> {
    const liveNode = this.liveNodes.get(node.id)
    if (liveNode) {
      // Capture offset BEFORE scheduling the write barrier so every chunk up to snapOffset is
      // reflected in headless while any chunk arriving after snapOffset stays in renderer pending.
      this.output.flushTerminalEmit(liveNode)
      this.screen.flushWrite(liveNode)
      const snapOffset = liveNode.totalCharOffset
      if (!liveNode.hasPtyOutput) return this.output.diskTailSnapshot(node, snapOffset)
      const serialized = await this.screen.serializeSnapshot(liveNode)
      if (serialized.ok) {
        return {
          data: serialized.data,
          total_chars: snapOffset,
          cols: serialized.cols,
          rows: serialized.rows,
          serialized: true,
          kitty_flags: serialized.kittyFlags,
          kitty_state: serialized.kittyState,
          boot_id: this.output.bootId,
        }
      }
    }
    return this.output.diskSnapshot(node)
  }

  getRenderedScreen(nodeId: string, lines = 32): string {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) {
      const node = this.db.getNode(nodeId)
      if (!node) return ''
      return summarizeTerminalTail(this.output.getHistory(node), { lines, maxBytes: 4096 })
    }
    this.screen.flushWrite(liveNode)
    const rendered = extractHeadlessLines(liveNode.headless, lines)
    if (rendered.trim()) return rendered
    return summarizeTerminalTail(this.output.bufferTail(liveNode, 32768), {
      lines,
      maxBytes: 4096,
    })
  }

  peek(node: AgentNode, lines: number, rootDir?: string | null): string {
    if (this.liveNodes.has(node.id)) return this.getRenderedScreen(node.id, lines)
    return this.output.peekLog(node, lines, rootDir)
  }

  sendKeys(
    nodeId: string,
    input: { keys?: string[]; text?: string; submit?: boolean; delayMs?: number }
  ): Promise<{ sent_steps: number; screen_after: string }> {
    return this.input.sendKeys(nodeId, input)
  }

  isUserTyping(nodeId: string): boolean {
    return this.input.isUserTyping(nodeId)
  }

  getDeferredPromptCount(nodeId: string): number {
    return this.input.getDeferredPromptCount(nodeId)
  }

  setUserComposing(nodeId: string, composing: boolean): void {
    this.input.setUserComposing(nodeId, composing)
  }

  async waitUntilReady(nodeId: string, timeoutMs = 10000): Promise<void> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) throw new Error('Agent is not running; start it first')
    await liveNode.writer.waitForPrompt(timeoutMs)
  }

  submitPrompt(
    nodeId: string,
    text: string,
    options: SubmitPromptOptions = {}
  ): Promise<'delivered' | 'queued'> {
    return this.input.submitPrompt(nodeId, text, options)
  }

  interrupt(nodeId: string): ReturnType<PtyInputController['interrupt']> {
    return this.input.interrupt(nodeId)
  }

  writeInput(nodeId: string, data: string): void {
    this.input.writeInput(nodeId, data)
  }

  resize(nodeId: string, cols: number, rows: number, settled = true): void {
    const size = normalizeGridSize(cols, rows)
    if (!size) return
    this.nodeSizes.set(nodeId, size)
    this.lastKnownSize = size
    this.events.onTerminalResize?.(nodeId, size.cols, size.rows)
    const liveNode = this.liveNodes.get(nodeId)
    if (liveNode) applyLivePtySize(liveNode, size.cols, size.rows, this.screen)
    this.syncViewportWidth(size.cols, settled)
  }

  // Background-only width convergence: never overwrites lastKnownSize rows, re-enters
  // syncViewportWidth, or fires onTerminalResize.
  convergeViewportCols(nodeId: string, cols: number): void {
    convergeLiveViewportCols(this.liveNodes.get(nodeId), cols, this.nodeSizes, this.screen)
  }

  captureShutdownRecoverySnapshot(): RecoveryEntry[] {
    return this.readiness.captureShutdownRecoverySnapshot()
  }

  async waitUntilReadyForRecovery(
    nodeId: string,
    timeoutMs = 25000
  ): Promise<{
    ready: boolean
    incarnation: number
    reason?: 'stopped' | 'interaction' | 'user_input' | 'already_busy' | 'timeout'
  }> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped)
      return { ready: false, reason: 'stopped', incarnation: 0 }
    const result = await this.readiness.waitUntilReadyForRecovery(liveNode, timeoutMs)
    return { ...result, incarnation: liveNode.incarnation }
  }

  async waitForProcessExit(nodeId: string, timeoutMs: number): Promise<'exited' | 'survived'> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) return 'exited'
    const result = await waitForLiveExit(liveNode, timeoutMs)
    if (liveNode.userStopped) return 'survived'
    return this.liveNodes.get(nodeId) === liveNode && result === 'survived' ? 'survived' : 'exited'
  }

  async sendRecoveryContinue(nodeId: string, expectedIncarnation?: number): Promise<boolean> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode || liveNode.userStopped) return false
    if (expectedIncarnation !== undefined && liveNode.incarnation !== expectedIncarnation) {
      return false
    }
    return liveNode.writer.enqueue(async () => {
      if (!isCurrentLiveNode(this.liveNodes, liveNode) || liveNode.userStopped) return false
      const result = await liveNode.writer.submitPromptNow('continue', {
        verifySubmit: true,
        autoRecovery: true,
      })
      if (
        result.blockedBy ||
        !isCurrentLiveNode(this.liveNodes, liveNode) ||
        liveNode.userStopped
      ) {
        return false
      }
      liveNode.lastSubmitAt = Date.now()
      liveNode.activeOutputChars = 0
      this.readiness.setStatus(nodeId, 'running')
      return true
    })
  }

  async start(
    nodeId: string,
    options?: { excludeSessionIds?: string[]; applyModelOverride?: boolean }
  ): Promise<void> {
    if (this.lifecycle.isShuttingDown) throw new Error('Kernel is shutting down')
    return this.spawnScheduler.run(nodeId, async () => {
      const stopping = this.liveNodes.get(nodeId)?.stopPromise
      if (stopping) await stopping
      if (this.lifecycle.isShuttingDown) throw new Error('Kernel is shutting down')
      const node = this.db.getNode(nodeId)
      if (!node) throw new Error(`Node not found: ${nodeId}`)
      const guard = this.lifecycle.beginStart(nodeId)
      const launchOptions = { resume: true, applyModelOverride: options?.applyModelOverride }
      const launchAndStart = () => {
        if (!guard.isCurrent()) return Promise.resolve()
        const current = this.db.getNode(nodeId)
        if (!current) throw new Error(`Node not found: ${nodeId}`)
        const launch = buildLaunchWithTranscriptGuard(this.db, current, launchOptions)
        if (blockSessionLaunchIfNeeded(this.db, current, launch, this.events)) {
          this.lifecycle.clear(nodeId, guard.incarnation)
          return Promise.resolve()
        }
        return this.startNodeProcess(current, launch, guard, options)
      }
      const launch = buildLaunchWithTranscriptGuard(this.db, node, launchOptions)
      const needsLock =
        Boolean(launch.capabilities?.resume_args) &&
        !launch.freshSessionId &&
        this.sessions.needsSameCwdStartupLock(node, launch)
      return this.lifecycle.trackStart(
        needsLock
          ? this.sessions.withSameCwdStartupLock(nodeId, node.cwd, launchAndStart)
          : launchAndStart()
      )
    })
  }

  private async startNodeProcess(
    node: AgentNode,
    launch: ResolvedLaunch,
    guard: IncarnationGuard,
    options?: { excludeSessionIds?: string[] }
  ): Promise<void> {
    const nodeId = node.id
    if (this.reuseRunningProcess(node)) return
    await assertCliInstalledForStart(this.lifecycle, this.cliAvailability, node, launch, guard)
    let abortPrepared: (() => void) | null = null

    try {
      const preSpawn = await preparePreSpawn(
        {
          db: this.db,
          sessions: this.sessions,
          liveNodes: this.liveNodes,
          onNodesChanged: this.events.onNodesChanged,
          getEnvForNode: this.getEnvForNode,
          logPathFor: (target) => this.output.logPathFor(target),
          clearGuard: () => this.lifecycle.clear(nodeId, guard.incarnation),
        },
        node,
        launch,
        guard,
        options
      )
      if (!preSpawn) return
      const { logPath, liveRef, prepared, abortPreSpawn, env } = preSpawn
      abortPrepared = prepared.abort
      const initialSize = this.nodeSizes.get(nodeId) ?? this.lastKnownSize
      const proc = await this.processes.spawn({
        nodeId: node.id,
        launch,
        startupCommand: node.startup_command,
        cwd: node.cwd,
        env,
        cols: initialSize.cols,
        rows: initialSize.rows,
      })
      if (!guard.isCurrent()) {
        abortPreSpawn()
        await this.processes.killOrphan(proc)
        return
      }
      const peerState = prepared.provisionalPeer
      liveRef.current = createLiveNode(this.screen, {
        node,
        incarnation: guard.incarnation,
        capabilities: launch.capabilities,
        freshSessionId: launch.freshSessionId ?? null,
        proc,
        initialSize,
        initialOffset: this.output.offsets.get(nodeId) ?? 0,
        logPath,
        startedAt: prepared.startedAt,
        abortCapture: prepared.abortCapture,
        sessionCapture: prepared.sessionCapture,
        initialSessionId: peerState.boundSessionId,
        initialBoundFile: peerState.boundFile ?? prepared.initialBoundFile,
        boundAt: peerState.boundAt,
        hasCapturedSessionSinceStart: peerState.hasCapturedSessionSinceStart,
        pinnedInitialSession: prepared.pinnedInitialSession,
      })
      prepared.releaseProvisional()
      this.registerSpawnedNode(liveRef.current, prepared.startedAt, prepared.launchNotice)
      clearSpawnFaultAfterSpawn(this.db, nodeId, this.events)
    } catch (error) {
      abortPrepared?.()
      this.lifecycle.clear(nodeId, guard.incarnation)
      if (!this.lifecycle.isShuttingDown) {
        this.db.updateNode(nodeId, { status: 'exited', exit_code: -1 })
        this.events.onNodesChanged(node.task_id)
      }
      throw error
    }
  }

  private syncLatestSize(nodeId: string, expected: LiveNode): void {
    const latest = this.liveNodes.get(nodeId) === expected ? this.nodeSizes.get(nodeId) : null
    if (latest) this.resize(nodeId, latest.cols, latest.rows)
  }

  private registerSpawnedNode(liveNode: LiveNode, startedAt: number, notice?: string | null): void {
    const { nodeId, logPath } = liveNode
    this.screen.attach(liveNode)
    this.input.attachWriter(liveNode, this.output)
    this.liveNodes.set(nodeId, liveNode)
    const stamp = new Date(startedAt).toISOString()
    appendFileSync(logPath, `\r\n\x1b[2m── agent-studio started ${stamp} ──\x1b[0m\r\n`)
    if (notice) this.output.emitLiveNotice(liveNode, notice)
    liveNode.emittedReset = true
    this.screen.queueWrite(liveNode, TERMINAL_SESSION_RESET)
    this.screen.flushWrite(liveNode)
    this.output.appendBuffer(liveNode, TERMINAL_SESSION_RESET)
    liveNode.totalCharOffset += TERMINAL_SESSION_RESET.length
    this.output.recordOffset(nodeId, liveNode.totalCharOffset)
    this.events.onTerminal(nodeId, TERMINAL_SESSION_RESET, liveNode.totalCharOffset)
    this.readiness.setStatus(nodeId, 'starting', null)
    this.disconnects.attach(liveNode)
    this.attachPtyListeners(liveNode)
    this.drafts.scheduleRestore(liveNode)
    this.syncLatestSize(nodeId, liveNode)
  }

  private reuseRunningProcess(node: AgentNode): boolean {
    const existing = this.liveNodes.get(node.id)
    if (!existing) return false
    if (!existing.userStopped && isPidAlive(existing.proc.pid)) {
      const liveStatus = isPromptReady(
        this.output.bufferTail(existing, 16384),
        existing.capabilities
      )
        ? 'idle'
        : 'running'
      existing.status = liveStatus
      this.db.updateNode(node.id, {
        status: liveStatus,
        exit_code: null,
        last_active_at: Date.now(),
      })
      this.events.onNodesChanged(node.task_id)
      this.syncLatestSize(node.id, existing)
      return true
    }
    // Take over from a stale or user-stopping liveNode; only clear the stale incarnation so the
    // in-flight start() guard registered by beginStart() stays valid for the replacement PTY.
    const staleIncarnation = existing.incarnation
    this.sessions.stop(existing, false)
    if (isCurrentLiveNode(this.liveNodes, existing)) {
      this.liveNodes.delete(node.id)
      this.lifecycle.clear(node.id, staleIncarnation)
    }
    this.readiness.clearInteraction(node.id, existing)
    this.cleanupEntry(existing)
    this.input.failDeferredPrompts(existing, new Error('Agent process exited'))
    return false
  }

  private attachPtyListeners(liveNode: LiveNode): void {
    const { nodeId, proc } = liveNode
    proc.onData((data) => {
      if (!isCurrentLiveNode(this.liveNodes, liveNode)) return
      liveNode.hasPtyOutput = true
      liveNode.lastOutputAt = Date.now()
      const out = liveNode.emittedReset ? data : `${TERMINAL_MODE_RESET}${data}`
      liveNode.emittedReset = true
      this.screen.queueWrite(liveNode, out)
      this.output.appendBuffer(liveNode, out)
      liveNode.totalCharOffset += out.length
      this.output.recordOffset(nodeId, liveNode.totalCharOffset)
      this.output.queueLogWrite(liveNode, data)
      this.output.queueTerminalEmit(liveNode, out)
      if (liveNode.userStopped) return
      liveNode.sessionCapture?.noteOutput()
      this.disconnects.noteOutput(nodeId, data)
      this.readiness.noteOutput(nodeId, liveNode, data)
    })

    proc.onExit(({ exitCode: rawExitCode, signal }) => {
      const exitCode = normalizePtyExitCode(rawExitCode, signal as number | string | undefined)
      liveNode.exitCode = exitCode
      liveNode.resolveExit()
      this.output.flushTerminalEmit(liveNode)
      if (!isCurrentLiveNode(this.liveNodes, liveNode)) {
        if (liveNode.userStopped && !this.liveNodes.has(nodeId) && !this.lifecycle.isClosed) {
          const current = this.db.getNode(nodeId)
          if (current?.status === 'stopped' && current.exit_code === null) {
            this.db.updateNode(nodeId, { exit_code: exitCode })
          }
        }
        this.cleanupEntry(liveNode)
        return
      }
      this.output.queueLogWrite(
        liveNode,
        `${TERMINAL_MODE_RESET}\r\n\x1b[2m── exited (${exitCode}) ──\x1b[0m\r\n`
      )
      // Shutdown snapshots are captured synchronously right after beginShutdown(), so any exit
      // during teardown is an expected app-close stop rather than a crash.
      if (liveNode.userStopped || this.lifecycle.isShuttingDown) {
        if (!liveNode.stopPromise) this.finalizeStoppedEntry(nodeId, liveNode)
        return
      }
      // Final session flush while still registered so late transcript writes bind before peers
      // see the slot vacated.
      this.sessions.stop(liveNode, true)
      this.liveNodes.delete(nodeId)
      this.lifecycle.clear(nodeId)
      this.readiness.clearInteraction(nodeId, liveNode)
      this.cleanupEntry(liveNode)
      this.input.failDeferredPrompts(liveNode, new Error(`Agent exited (${exitCode})`))
      this.readiness.setStatus(nodeId, 'exited', exitCode)
    })
  }

  private cleanupEntry(liveNode: LiveNode): void {
    this.disconnects.release(liveNode)
    this.drafts.cancelRestore(liveNode)
    this.drafts.flush(liveNode)
    this.output.flushTerminalEmit(liveNode)
    this.output.flushLog(liveNode)
    this.screen.flushWrite(liveNode)
    this.readiness.clearTimers(liveNode)
    this.sessions.stop(liveNode, false)
    this.screen.dispose(liveNode)
  }

  private finalizeStoppedEntry(nodeId: string, liveNode: LiveNode): void {
    this.output.flushTerminalEmit(liveNode)
    this.screen.flushWrite(liveNode)
    if (!isCurrentLiveNode(this.liveNodes, liveNode)) {
      this.cleanupEntry(liveNode)
      return
    }
    this.sessions.stop(liveNode, false)
    this.liveNodes.delete(nodeId)
    this.lifecycle.clear(nodeId)
    this.readiness.clearInteraction(nodeId, liveNode)
    this.cleanupEntry(liveNode)
    const resetOffset =
      (this.output.offsets.get(nodeId) ?? liveNode.totalCharOffset) + TERMINAL_MODE_RESET.length
    this.output.recordOffset(nodeId, resetOffset)
    this.events.onTerminal(nodeId, TERMINAL_MODE_RESET, resetOffset)
    this.readiness.setStatus(nodeId, 'stopped', liveNode.exitCode ?? null)
  }

  async stop(
    nodeId: string,
    options?: { graceful?: boolean; waitMs?: number; preserveRecoveryStatus?: boolean }
  ): Promise<void> {
    const liveNode = this.liveNodes.get(nodeId)
    if (!liveNode) {
      this.lifecycle.clear(nodeId)
      this.sessions.cancelProvisionalPeer(nodeId)
      const node = this.db.getNode(nodeId)
      if (node && node.status !== 'stopped' && !options?.preserveRecoveryStatus) {
        this.db.updateNode(nodeId, { status: 'stopped' })
        this.events.onNodesChanged(node.task_id)
      }
      return
    }
    if (liveNode.stopPromise) return liveNode.stopPromise
    // Settle a just-submitted /clear before freezing capture while peer arbitration is still
    // intact; shutdown snapshots already flushed every node prior to stopAll().
    if (!this.lifecycle.isShuttingDown && liveNode.pendingSwitchAt > 0) {
      liveNode.sessionCapture?.flushNow()
    }
    liveNode.userStopped = true
    this.readiness.clearTimers(liveNode)
    this.readiness.clearInteraction(nodeId, liveNode)
    this.input.failDeferredPrompts(liveNode, new Error('Agent stopped'))
    const run = this.processes
      .stop(liveNode, options)
      .then(() => this.finalizeStoppedEntry(nodeId, liveNode))
      .finally(() => {
        liveNode.stopPromise = null
      })
    liveNode.stopPromise = run
    return run
  }

  async stopAll(options?: {
    graceful?: boolean
    waitMs?: number
    permanent?: boolean
  }): Promise<void> {
    this.lifecycle.beginShutdown()
    try {
      const ids = new Set([...this.liveNodes.keys(), ...this.lifecycle.startingNodeIds()])
      await Promise.all(
        [...ids].map((id) =>
          // In-flight starts keep an active status so a mid-teardown crash still recovers them.
          this.stop(id, { ...options, preserveRecoveryStatus: !this.liveNodes.has(id) })
        )
      )
      await this.lifecycle.drainStarts()
      await Promise.all([...this.liveNodes.keys()].map((id) => this.stop(id, options)))
      await this.flushPendingLogs()
    } finally {
      if (!options?.permanent) this.lifecycle.endStopAll()
    }
  }
}

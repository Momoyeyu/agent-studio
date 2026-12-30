import { randomUUID } from 'node:crypto'
import { CLI_NOT_INSTALLED_CODE } from '../shared/cli-installation.ts'
import type {
  AgentNode,
  CommandPreset,
  CommandPresetInput,
  CreateProjectInput,
  CreateTaskInput,
  HandoffNodeInput,
  HandoffNodeResult,
  MessageDeliveryResult,
  MoveTaskInput,
  NativeLaunchOptions,
  NodeHandoffState,
  NodeInteractionState,
  NodeInterruptResult,
  NodeKeyInput,
  NodeKeyResult,
  Project,
  ProjectGitInfo,
  ProjectTaskListResult,
  RecoverySettings,
  RecoveryStatus,
  RecruitInput,
  SendMessageInput,
  SessionIssue,
  StudioMessage,
  StudioSnapshot,
  Task,
  UpdateProjectInput,
  UserReport,
  WorktreeInspectResult,
} from '../shared/types.ts'
import type { CliAvailability } from './cli-availability.ts'
import type { CliInstaller } from './cli-installer.ts'
import type { StudioDb } from './db.ts'
import { reconcileChatDraftPresence, setChatDraftPresence } from './db-drafts.ts'
import { claimNodeSession } from './db-session-guard.ts'
import { getProjectGitInfo as probeProjectGitInfo } from './git-info.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import type { InteractivePromptMatch } from './input-writer.ts'
import { backfillStaticNodeModels, staticModelFields } from './model-discovery.ts'
import { nodeLaunchFields } from './native-launch.ts'
import { NodeInteractions } from './node-interactions.ts'
import { resolveTaskStorageDir } from './paths.ts'
import { resolvePreset } from './preset-resolution.ts'
import { inferPresetFromStartupCommand } from './presets.ts'
import {
  ensureTaskWorkspace,
  newTask,
  newTaskRoot,
  normalizeProjectDirectories,
  resolveNewTaskCwd,
  writeTaskManifest,
} from './project-task-workspace.ts'
import type { PtyManager } from './pty-manager.ts'
import { RecoveryManager } from './recovery.ts'
import { StudioRpcError } from './rpc-error.ts'
import * as presetAvailability from './service-cli-availability.ts'
import { escalateToUser, sendInteractionKeys } from './service-interactions.ts'
import { interruptNodes, sendMessages } from './service-messages.ts'
import { recruitAgent } from './service-recruit.ts'
import { TaskRemoval } from './service-task-removal.ts'
import { releaseNodeSessionConflict } from './session-conflict-release.ts'
import {
  clearNodeSessionForFreshStart,
  getFreshStartupCommand,
  notifyParentSessionIssue,
} from './session-issue.ts'
import { syncStartupCommandSessionId } from './session-startup-lock.ts'
import { listProjectTaskSummaries as queryProjectTaskSummaries } from './task-summary.ts'
import { finalizeNodeDeletion, planNodeDeletion } from './topology-roles.ts'
import {
  createUserReport,
  deleteUserReport,
  listUserReports,
  MAX_USER_REPORT_BODY_BYTES,
  MAX_USER_REPORT_TITLE_LENGTH,
  markReportsRead,
} from './user-reports.ts'
import { VoicePolishService } from './voice-polish/voice-polish-service.ts'
import type { WakeDelivery } from './wake-delivery.ts'
import { cleanupManagedWorktrees } from './worktree-lifecycle.ts'
import { inspectManagedWorktrees } from './worktree-manager.ts'

export const stripMentionPrefix = (target: string): string => target.trim().replace(/^@+/, '')

export { MAX_USER_REPORT_BODY_BYTES, MAX_USER_REPORT_TITLE_LENGTH }

export class StudioService {
  private readonly interactions: NodeInteractions
  private readonly staticModelProbed = new Set<string>()
  private fallbackRecovery: RecoveryManager | null = null
  private fallbackHandoffs: HandoffCoordinator | null = null
  private fallbackVoicePolish: VoicePolishService | null = null
  private readonly removals: TaskRemoval

  constructor(
    readonly db: StudioDb,
    readonly pty: PtyManager,
    readonly emit: {
      projects: () => void
      tasks: (projectId: string | null) => void
      nodes: (taskId: string, nodes?: AgentNode[] | null) => void
      presets: () => void
      // Lightweight `presets` broadcast for availability-only changes (skips skill/shim sync).
      presetsAvailability?: () => void
      handoff?: (state: NodeHandoffState) => void
      handoffCleared?: (nodeId: string) => void
      interaction?: (state: NodeInteractionState) => void
      interactionCleared?: (nodeId: string, taskId?: string) => void
      recovery?: (status: RecoveryStatus) => void
    },
    private readonly recoveryManager?: RecoveryManager,
    readonly cliAvailability?: CliAvailability,
    readonly cliInstaller?: CliInstaller
  ) {
    this.interactions = new NodeInteractions(emit)
    this.removals = new TaskRemoval(
      db,
      emit,
      (id) => this.stopRemovedNode(id),
      (task) => this.syncTaskManifest(task)
    )
  }

  get recovery(): RecoveryManager {
    if (this.recoveryManager) return this.recoveryManager
    if (!this.fallbackRecovery) {
      this.fallbackRecovery = new RecoveryManager(this.db, this.pty, (status) =>
        this.emit.recovery?.(status)
      )
    }
    return this.fallbackRecovery
  }

  private get wakeDelivery(): WakeDelivery {
    return this.pty.wakes
  }

  get voicePolish(): VoicePolishService {
    if (!this.fallbackVoicePolish) {
      this.fallbackVoicePolish = new VoicePolishService({ db: this.db })
    }
    return this.fallbackVoicePolish
  }

  private get handoffCoordinator(): HandoffCoordinator {
    if (!this.fallbackHandoffs) {
      this.fallbackHandoffs = new HandoffCoordinator(this)
    }
    return this.fallbackHandoffs
  }

  getSettings(): RecoverySettings {
    return this.db.getRecoverySettings()
  }

  updateSettings(patch: Partial<RecoverySettings>): RecoverySettings {
    return this.db.updateRecoverySettings(patch)
  }

  getRecoveryStatus(): RecoveryStatus {
    return this.recovery.getStatus()
  }

  cancelRecovery(): RecoveryStatus {
    return this.recovery.cancel()
  }

  retryFailedRecovery(): RecoveryStatus {
    return this.recovery.retryFailed()
  }

  dismissRecovery(): RecoveryStatus {
    return this.recovery.dismiss()
  }

  assertNodeInCallerScope(nodeId: string, callerId?: string | null): AgentNode {
    const node = this.db.getNode(nodeId)
    if (!node) throw new Error('Node not found in scope')
    if (callerId) {
      const caller = this.db.getNode(callerId)
      if (caller && node.task_id !== caller.task_id) throw new Error('Node not found in scope')
    }
    return node
  }

  terminalInput(nodeId: string, data: string, callerId?: string | null): Promise<{ ok: true }> {
    this.assertNodeInCallerScope(nodeId, callerId)
    return this.wakeDelivery.sendTerminalInput(nodeId, data)
  }

  setTerminalComposing(nodeId: string, composing: boolean, callerId?: string | null): { ok: true } {
    this.assertNodeInCallerScope(nodeId, callerId)
    this.pty.setUserComposing(nodeId, composing)
    return { ok: true }
  }

  resolvePresetId(
    presets: CommandPreset[],
    presetRef: string | null | undefined,
    startupCommand: string | null
  ): string {
    if (startupCommand) {
      const inferred = inferPresetFromStartupCommand(presets, startupCommand).preset
      if (inferred) return inferred.id
      return presetRef?.trim() ? resolvePreset(this.db, presetRef, presets).preset.id : 'custom'
    }
    return resolvePreset(this.db, presetRef?.trim() ?? '', presets).preset.id
  }

  staticModelFields(
    presetId: string,
    model: string | null,
    startupCommand: string | null,
    presets: CommandPreset[],
    launch?: NativeLaunchOptions
  ) {
    const node = { preset_id: presetId, startup_command: startupCommand }
    const options = launch ? nodeLaunchFields(presets, presetId, startupCommand, launch, model) : {}
    return { ...staticModelFields(this.db, node, presets), ...options }
  }

  snapshot(): StudioSnapshot {
    const rawPresets = this.db.listPresets()
    const nodes = this.db.listNodes()
    backfillStaticNodeModels(this.db, this.staticModelProbed, nodes, rawPresets)
    return {
      projects: this.db.listProjects(),
      tasks: this.db.listTasks(),
      nodes: nodes.map((node) => this.pty.presentNode(node, rawPresets)),
      presets: presetAvailability.decoratePresets(this.cliAvailability, rawPresets),
      handoffs: this.handoffCoordinator.list(),
      interactions: [...this.interactions.values()],
      kernel_boot_id: this.pty.kernelBootId,
    }
  }

  private cliAvailabilityHost() {
    return presetAvailability.createCliAvailabilityHost(
      this.db,
      this.cliAvailability,
      this.pty.lifecycle,
      () => (this.emit.presetsAvailability ?? this.emit.presets)()
    )
  }

  listPresetsWithAvailability(options: { refresh?: boolean } = {}): Promise<CommandPreset[]> {
    return presetAvailability.listPresetsWithAvailability(this.cliAvailabilityHost(), options)
  }

  refreshPresetAvailability(): Promise<boolean> {
    return presetAvailability.refreshPresetAvailability(this.cliAvailabilityHost())
  }

  assertCliLaunchable(input: presetAvailability.CliLaunchableProbe): Promise<void> {
    return presetAvailability.assertCliLaunchable(this.cliAvailability, this.db, input)
  }

  getInteraction(nodeId: string): NodeInteractionState | null {
    return this.interactions.get(nodeId)
  }

  dismissInteraction(nodeId: string) {
    this.interactions.dismiss(nodeId)
  }

  handleInteractionChange(
    nodeId: string,
    detected: InteractivePromptMatch | null,
    previous?: InteractivePromptMatch | null
  ) {
    if (!detected) return this.interactions.clear(nodeId, previous)
    const node = this.db.getNode(nodeId)
    if (node) this.interactions.detect(node, detected)
  }

  assertInteractionTargetAccess(
    callerId: string | null | undefined,
    target: AgentNode,
    action: 'send keys to' | 'escalate' | 'switch' | 'start' | 'restart',
    options: { allowSelf?: boolean } = {}
  ) {
    if (!callerId) return
    if (target.id === callerId) {
      if (options.allowSelf) return
      throw new Error(`Cannot ${action} yourself; target a descendant node`)
    }
    const visited = new Set<string>([target.id])
    let cursor: AgentNode | null = target
    while (cursor?.parent_id && !visited.has(cursor.parent_id)) {
      if (cursor.parent_id === callerId) return
      visited.add(cursor.parent_id)
      cursor = this.db.getNode(cursor.parent_id) ?? null
    }
    throw new Error(
      options.allowSelf
        ? `Permission denied: agents can only ${action} themselves or their own descendant nodes`
        : `Permission denied: agents can only ${action} their own descendant nodes`
    )
  }

  async sendNodeKeys(
    taskId: string,
    target: string,
    input: Omit<NodeKeyInput, 'task_id' | 'target'>,
    callerId?: string | null
  ): Promise<NodeKeyResult> {
    return sendInteractionKeys(this, this.interactions, taskId, target, input, callerId)
  }

  escalateInteraction(
    taskId: string,
    target: string,
    reason: string,
    callerId?: string | null
  ): NodeInteractionState {
    return escalateToUser(this, this.interactions, taskId, target, reason, callerId)
  }

  dismissHandoff(nodeId: string) {
    this.handoffCoordinator.dismiss(nodeId)
  }

  async retryHandoff(taskId: string, target: string): Promise<NodeHandoffState> {
    return this.handoffCoordinator.retry(taskId, target)
  }

  requireProject(id: string): Project {
    const project = this.db.getProject(id)
    if (!project) throw new Error(`Project not found: ${id}`)
    return project
  }

  requireTask(id: string): Task {
    const task = this.db.getTask(id)
    if (!task) throw new Error(`Task not found: ${id}`)
    return task
  }

  requireNode(id: string): AgentNode {
    const node = this.db.getNode(id)
    if (!node) throw new Error(`Node not found: ${id}`)
    return node
  }

  resolveNode(taskId: string, target: string, callerId?: string | null): AgentNode {
    const trimmed = target.trim()
    const key = stripMentionPrefix(trimmed)
    if (key === 'parent') {
      if (!callerId) throw new Error('"parent" requires a caller node')
      const caller = this.requireNode(callerId)
      if (!caller.parent_id) throw new Error('Root leader has no parent')
      return this.requireNode(caller.parent_id)
    }
    if (key === 'self') {
      if (!callerId) throw new Error('"self" requires an agent caller')
      return this.requireNode(callerId)
    }
    const direct = this.db.getNode(key)
    if (direct && direct.task_id === taskId) return direct
    const byName = this.db.getNodeByName(taskId, key)
    if (byName) return byName
    throw new Error(`Unknown node "${target}" in task ${taskId}`)
  }

  resolveTargets(taskId: string, target: string, callerId?: string | null): AgentNode[] {
    const key = stripMentionPrefix(target)
    if (key === 'children') {
      if (!callerId) throw new Error('"children" requires a caller node')
      return this.db.listChildren(callerId)
    }
    if (key === 'all' || target.trim() === '*') {
      return this.db.listNodes(taskId).filter((n) => n.id !== callerId)
    }
    return [this.resolveNode(taskId, target, callerId)]
  }

  createProject(input: CreateProjectInput): Project {
    if (!input.name.trim()) throw new Error('Project name cannot be empty')
    const project = this.db.createProject({
      ...input,
      directories: normalizeProjectDirectories(
        input.directories ?? (input.root_dir?.trim() ? [input.root_dir] : [])
      ),
    })
    this.emit.projects()
    return project
  }

  renameProject(id: string, name: string) {
    this.updateProject({ id, name })
  }

  updateProject(input: UpdateProjectInput): Project {
    this.requireProject(input.id)
    if (input.name !== undefined && !input.name.trim())
      throw new Error('Project name cannot be empty')
    const project = this.db.updateProject({
      ...input,
      directories: input.directories ? normalizeProjectDirectories(input.directories) : undefined,
    })
    this.emit.projects()
    return project
  }

  private async stopRemovedNode(nodeId: string): Promise<void> {
    this.wakeDelivery.cancel(nodeId)
    await this.pty.stop(nodeId)
    await this.pty.flushPendingLogs(nodeId)
    this.fallbackHandoffs?.forget(nodeId)
    this.staticModelProbed.delete(nodeId)
    this.interactions.clear(nodeId)
  }

  private requireWritableProject(projectId: string | null): Project | null {
    this.removals.assertProjectWritable(projectId)
    if (projectId === null) return null
    return this.requireProject(projectId)
  }

  assertTaskWritable(taskId: string): void {
    this.removals.assertTaskWritable(this.requireTask(taskId))
  }

  async deleteProject(id: string, deleteTasks = false) {
    this.requireProject(id)
    await this.removals.deleteProject(id, deleteTasks)
  }

  moveTask(input: MoveTaskInput): Task {
    const task = this.requireTask(input.id)
    this.removals.assertTaskWritable(task)
    this.requireWritableProject(input.project_id)
    if (task.project_id === input.project_id) return task
    const moved = this.db.moveTask(task.id, input.project_id)
    this.syncTaskManifest(moved)
    this.emit.tasks(moved.project_id)
    this.emit.tasks(task.project_id)
    return moved
  }

  async createTask(input: CreateTaskInput): Promise<{ task: Task; root: AgentNode }> {
    const project = this.requireWritableProject(input.project_id ?? null)
    const startupCommand = input.startup_command?.trim() || null
    const presets = this.db.listPresets()
    const presetId = this.resolvePresetId(presets, input.preset_id, startupCommand)
    const task = newTask(input, project?.id ?? null)
    const cwd = resolveNewTaskCwd(input, project, task)
    await this.assertCliLaunchable({ presetId, startupCommand, presets, cwd })
    this.requireWritableProject(task.project_id)
    const rootModel = startupCommand ? null : input.model?.trim() || null
    const root = newTaskRoot(
      task,
      input,
      cwd,
      presetId,
      startupCommand,
      rootModel,
      this.staticModelFields(presetId, rootModel, startupCommand, presets, input)
    )
    ensureTaskWorkspace(task, [root])
    this.db.insertTaskWithRoot(task, root, randomUUID() + randomUUID())
    this.emit.tasks(task.project_id)
    await this.pty.start(root.id)
    return { task: this.requireTask(task.id), root: this.requireNode(root.id) }
  }

  syncTaskManifest(task: Task): AgentNode[] | null {
    const current = this.db.getTask(task.id)
    if (!current) return null
    const nodes = this.db.listNodes(task.id)
    try {
      writeTaskManifest(current, nodes)
    } catch {
      // Best-effort workspace metadata sync; SQLite remains source of truth.
    }
    return nodes
  }

  renameTask(id: string, name: string) {
    const task = this.requireTask(id)
    if (!name.trim()) throw new Error('Task name cannot be empty')
    this.db.renameTask(id, name)
    const updated = this.db.getTask(id)
    if (updated) this.syncTaskManifest(updated)
    this.emit.tasks(task.project_id)
  }

  async deleteTask(id: string, options: { cleanupWorktrees?: boolean } = {}) {
    await this.removals.deleteTask(this.requireTask(id), options.cleanupWorktrees === true)
  }

  async recruit(input: RecruitInput, callerId?: string | null): Promise<AgentNode> {
    const task = this.requireTask(input.task_id)
    this.removals.assertTaskWritable(task)
    if (input.root === true && input.parent_id) {
      throw new Error('Cannot combine --root with a parent node')
    }
    let parent: AgentNode | null = null
    if (input.root !== true) {
      parent =
        input.parent_id !== undefined && input.parent_id !== null
          ? this.resolveNode(task.id, input.parent_id, callerId)
          : this.requireNode(callerId ?? task.root_node_id)
      if (parent.task_id !== task.id) throw new Error('Parent node belongs to a different task')
    }
    const reference = parent ?? this.requireNode(task.root_node_id)
    const project = this.requireWritableProject(task.project_id)
    return recruitAgent(this, input, {
      task,
      parent,
      reference,
      primaryDir: project?.directories[0],
      callerId,
    })
  }

  renameNode(
    taskId: string,
    target: string,
    nextName: string,
    callerId?: string | null
  ): AgentNode {
    const node = this.resolveNode(taskId, target, callerId)
    const trimmed = nextName.trim()
    if (!trimmed) throw new Error('Node name cannot be empty')
    if (this.db.hasNodeByName(taskId, trimmed, node.id)) {
      throw new Error(`Node name "${trimmed}" already exists in this task`)
    }
    this.db.updateNode(node.id, { name: trimmed })
    const task = this.db.getTask(taskId)
    this.emit.nodes(taskId, task ? this.syncTaskManifest(task) : null)
    return this.requireNode(node.id)
  }

  moveNode(
    taskId: string,
    target: string,
    destination: string | null,
    callerId?: string | null
  ): { task: Task; node: AgentNode; promoted_root: boolean } {
    const source = this.resolveNode(taskId, target, callerId)
    const dest = destination ? this.resolveNode(taskId, destination, callerId) : null
    const { task, node, promotedRoot, anchorChanged } = this.db.reparentNode(
      taskId,
      source.id,
      dest?.id ?? null
    )
    this.emit.nodes(taskId, this.syncTaskManifest(task))
    if (anchorChanged) this.emit.tasks(task.project_id)
    return { task, node, promoted_root: promotedRoot }
  }

  async startNode(taskId: string, target: string, callerId?: string | null): Promise<AgentNode> {
    this.assertTaskWritable(taskId)
    const node = this.resolveNode(taskId, target, callerId)
    this.assertInteractionTargetAccess(callerId, node, 'start')
    const woke = await this.wakeDelivery.wake(node.id, {
      allowSessionIssue: true,
      waitReady: false,
    })
    const updated = this.requireNode(node.id)
    if (!woke.ok && (woke.code === CLI_NOT_INSTALLED_CODE || !updated.session_issue)) {
      throw new StudioRpcError(woke.reason, {
        code: woke.code ?? 'start_failed',
        installHint: woke.install_hint,
      })
    }
    if (woke.ok && (updated.status === 'stopped' || updated.status === 'exited'))
      this.pty.reuseRunningProcess(updated, true)
    this.emit.nodes(node.task_id)
    return this.pty.presentNode(this.requireNode(node.id))
  }

  async restartNode(taskId: string, target: string, callerId?: string | null): Promise<AgentNode> {
    this.assertTaskWritable(taskId)
    const node = this.resolveNode(taskId, target, callerId)
    this.assertInteractionTargetAccess(callerId, node, 'restart')
    await presetAvailability.assertExistingNodeCliLaunchable(this.cliAvailability, this.db, node)
    this.assertTaskWritable(taskId)
    this.wakeDelivery.cancel(node.id)
    await this.pty.stop(node.id)
    this.assertTaskWritable(taskId)
    await this.pty.start(node.id)
    return this.requireNode(node.id)
  }

  handleSessionIssue(nodeId: string, issue: SessionIssue, holderName?: string): void {
    const node = this.db.getNode(nodeId)
    if (!node) return
    notifyParentSessionIssue(this.db, node, issue, holderName)
    this.emit.nodes(node.task_id)
  }

  async releaseSessionConflict(taskId: string, target: string): Promise<AgentNode> {
    return releaseNodeSessionConflict(this, taskId, target)
  }

  async setNodeSession(
    taskId: string,
    target: string,
    sessionId: string | null,
    restart = false
  ): Promise<AgentNode> {
    this.assertTaskWritable(taskId)
    const node = this.resolveNode(taskId, target)
    const nextSessionId = sessionId?.trim() || null
    const startupCommand = nextSessionId
      ? node.startup_command
      : getFreshStartupCommand(this.db, node.startup_command)
    const wasLive = this.pty.isLive(node.id)
    if (restart || wasLive) {
      await presetAvailability.assertExistingNodeCliLaunchable(this.cliAvailability, this.db, node)
    }
    // Stop first so the final flush of the outgoing process cannot overwrite the explicit choice.
    if (restart || wasLive) await this.pty.stop(node.id)
    this.assertTaskWritable(taskId)
    const claim = nextSessionId
      ? claimNodeSession(this.db, node.id, nextSessionId, { transfer: true })
      : { ok: true as const, changed: false }
    if (!claim.ok) {
      if (claim.reason === 'claimed') {
        this.pty.appendNotice(node, `该会话正被节点 ${claim.holder.name} 使用，已保留原归属`)
      }
      if (restart || wasLive) await this.pty.start(node.id)
      return this.requireNode(node.id)
    }
    const patch: Parameters<StudioDb['updateNode']>[1] = {}
    if (!nextSessionId) {
      clearNodeSessionForFreshStart(this.db, this.requireNode(node.id), startupCommand)
    } else {
      const synced = syncStartupCommandSessionId(this.db, node, nextSessionId)
      if (synced) patch.startup_command = synced
      if (node.session_id !== nextSessionId && node.detected_model_source === 'session') {
        Object.assign(patch, staticModelFields(this.db, node))
      }
    }
    if (Object.keys(patch).length > 0) this.db.updateNode(node.id, patch)
    const task = this.db.getTask(taskId)
    this.emit.nodes(taskId, task ? this.syncTaskManifest(task) : null)
    if (restart || wasLive) await this.pty.start(node.id)
    return this.requireNode(node.id)
  }

  async handoffNode(input: HandoffNodeInput, callerId?: string | null): Promise<HandoffNodeResult> {
    return this.handoffCoordinator.run(input, callerId)
  }

  async deleteNode(
    taskId: string,
    target: string,
    options: { recursive?: boolean; callerId?: string | null; cleanupWorktrees?: boolean } = {}
  ): Promise<{ deleted_ids: string[]; preserved_messages: number }> {
    const task = this.requireTask(taskId)
    const node = this.resolveNode(taskId, target, options.callerId)
    const plan = planNodeDeletion(task, node, this.db.listNodes(taskId), options.recursive)
    for (const item of plan.toDelete) {
      await this.stopRemovedNode(item.id)
    }
    finalizeNodeDeletion(this.db, task, plan)
    const preservedMessages = this.db.countMessagesForNodes(taskId, plan.orderedIds)
    this.emit.nodes(taskId, this.syncTaskManifest(task))
    if (plan.anchorRemoved) this.emit.tasks(this.requireTask(taskId).project_id)
    if (options.cleanupWorktrees) cleanupManagedWorktrees(plan.toDelete)
    return { deleted_ids: plan.orderedIds, preserved_messages: preservedMessages }
  }

  status(taskId: string, target?: string, callerId?: string | null) {
    const callerNode = !target && callerId ? [this.requireNode(callerId)] : null
    const selected = target ? this.resolveTargets(taskId, target, callerId) : callerNode
    const nodes = selected ?? this.db.listNodes(taskId)
    let childCounts: Map<string, number> | null = null
    if (!selected) {
      childCounts = new Map<string, number>()
      for (const node of nodes) {
        if (node.parent_id) {
          childCounts.set(node.parent_id, (childCounts.get(node.parent_id) ?? 0) + 1)
        }
      }
    }
    return nodes.map((n) => ({
      ...this.pty.presentNode(n),
      children_count: childCounts ? (childCounts.get(n.id) ?? 0) : this.db.countChildren(n.id),
      live: this.pty.isLive(n.id),
      pending_interaction: this.interactions.get(n.id, callerId),
    }))
  }

  peek(taskId: string, target: string, lines = 60, callerId?: string | null) {
    const nodes = this.resolveTargets(taskId, target, callerId)
    const storageDir = nodes.length > 0 ? resolveTaskStorageDir(this.requireTask(taskId)) : null
    return nodes.map((node) => ({
      node_id: node.id,
      name: node.name,
      status: this.pty.presentNode(node).status,
      output: this.pty.peek(node, lines, storageDir),
    }))
  }

  async interrupt(
    taskId: string,
    target: string,
    message?: string,
    callerId?: string | null
  ): Promise<NodeInterruptResult[]> {
    return interruptNodes(this, taskId, target, message, callerId)
  }

  async send(
    input: SendMessageInput,
    options: { autoStart?: boolean } = {}
  ): Promise<MessageDeliveryResult[]> {
    return sendMessages(this, input, options)
  }

  inbox(taskId: string, nodeId: string): StudioMessage[] {
    this.requireNode(nodeId)
    const messages = this.db.listMessages(taskId, nodeId)
    this.db.markNodeRead(nodeId)
    this.emit.nodes(taskId)
    return messages
  }

  markRead(taskId: string, nodeId: string) {
    this.db.markNodeRead(nodeId)
    this.emit.nodes(taskId)
  }

  syncChatDraft(nodeId: string, hasDraft: boolean): void {
    const node = this.requireNode(nodeId)
    setChatDraftPresence(this.db.db, node.id, node.task_id, hasDraft)
  }

  reconcileChatDrafts(nodeIds: readonly string[]): void {
    const present = new Map<string, string>()
    for (const nodeId of nodeIds) {
      const node = this.db.getNode(nodeId)
      if (node) present.set(node.id, node.task_id)
    }
    reconcileChatDraftPresence(this.db.db, present)
  }

  listProjectTaskSummaries(
    projectId: string | null,
    currentTaskId: string | null
  ): ProjectTaskListResult {
    return queryProjectTaskSummaries(this.db, projectId, currentTaskId, this.interactions.values())
  }

  getProjectGitInfo(projectId: string): ProjectGitInfo {
    return probeProjectGitInfo(this.requireProject(projectId).root_dir)
  }

  getDirGitInfo(dir: string): ProjectGitInfo {
    if (!dir.trim()) throw new Error('Directory is required')
    return probeProjectGitInfo(dir)
  }

  inspectWorktrees(taskId: string, nodeIds?: readonly string[]): WorktreeInspectResult {
    this.requireTask(taskId)
    return inspectManagedWorktrees(this.db, taskId, nodeIds)
  }

  createUserReport(input: { node_id: string; title?: string | null; body: string }): UserReport {
    return createUserReport(this.db, input)
  }

  listUserReports(taskId: string): { items: UserReport[]; lastReadAt: number | null } {
    return listUserReports(this.db, taskId)
  }

  deleteUserReport(reportId: string): UserReport | null {
    return deleteUserReport(this.db, reportId)
  }

  markReportsRead(taskId: string, readAt?: number): void {
    markReportsRead(this.db, taskId, readAt)
  }

  private emitPresetChange(id: string) {
    this.emit.presets()
    // Existing nodes gain or lose resolved_brand even when their own row did not change.
    for (const taskId of this.db.taskIdsUsingPreset(id)) this.emit.nodes(taskId)
  }

  upsertPreset(input: CommandPresetInput) {
    const preset = this.db.upsertPreset(input)
    this.cliAvailability?.invalidate(preset.id, { keepPresetStatus: true })
    this.emitPresetChange(preset.id)
    presetAvailability.reprobePresetsInBackground(this.cliAvailabilityHost())
    return preset
  }

  deletePreset(id: string) {
    this.db.deletePreset(id)
    this.cliAvailability?.invalidate(id)
    this.emitPresetChange(id)
  }
}

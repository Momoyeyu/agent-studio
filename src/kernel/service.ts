import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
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
  MessageKind,
  NodeHandoffState,
  NodeInteractionState,
  NodeInterruptResult,
  NodeKeyInput,
  NodeKeyResult,
  PermissionMode,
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
  UserReport,
  WorktreeInspectResult,
} from '../shared/types.ts'
import type { CliAvailability } from './cli-availability.ts'
import type { CliInstaller } from './cli-installer.ts'
import { type StudioDb, shortNodeId } from './db.ts'
import { reconcileChatDraftPresence, setChatDraftPresence } from './db-drafts.ts'
import { claimNodeSession } from './db-session-guard.ts'
import { getProjectGitInfo as probeProjectGitInfo } from './git-info.ts'
import { HandoffCoordinator } from './handoff-coordinator.ts'
import { detectInteractivePrompt, type InteractivePromptMatch } from './input-writer.ts'
import {
  backfillStaticNodeModels,
  detectStaticNodeModel,
  staticModelFields,
} from './model-discovery.ts'
import { ensureTaskWorkspace, writeTaskManifest } from './paths.ts'
import { inferPresetFromStartupCommand, resolvePreset } from './presets.ts'
import type { PtyManager } from './pty-manager.ts'
import { RecoveryManager } from './recovery.ts'
import { StudioRpcError } from './rpc-error.ts'
import * as presetAvailability from './service-cli-availability.ts'
import { releaseNodeSessionConflict } from './session-conflict-release.ts'
import {
  clearNodeSessionForFreshStart,
  getFreshStartupCommand,
  notifyParentSessionIssue,
} from './session-issue.ts'
import { syncStartupCommandSessionId } from './session-startup-lock.ts'
import { listProjectTaskSummaries as queryProjectTaskSummaries } from './task-summary.ts'
import { allocateUniqueNodeName, finalizeNodeDeletion, planNodeDeletion } from './topology-roles.ts'
import {
  createUserReport,
  deleteUserReport,
  listUserReports,
  MAX_USER_REPORT_BODY_BYTES,
  MAX_USER_REPORT_TITLE_LENGTH,
  markReportsRead,
} from './user-reports.ts'
import type { WakeDelivery } from './wake-delivery.ts'
import {
  cleanupManagedWorktrees,
  resolveRecruitCwd,
  resolveRecruitWorkspace,
} from './worktree-lifecycle.ts'
import { inspectManagedWorktrees } from './worktree-manager.ts'

export const stripMentionPrefix = (target: string): string => target.trim().replace(/^@+/, '')

export { MAX_USER_REPORT_BODY_BYTES, MAX_USER_REPORT_TITLE_LENGTH }

const stableInteractionKey = (
  match: Pick<NodeInteractionState, 'kind' | 'label' | 'excerpt'>
): string => {
  const normalized = match.excerpt
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*[│┃]\s*/, '')
        .replace(/\s*[│┃]\s*$/, '')
        .replace(/^\s*[❯›➤●○◉▸▶>]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((line) => line.length > 0 && !/^[╭╮╰╯┌┐└┘─━\s]+$/.test(line))
    .join('\n')
  return `${match.kind}\n${match.label}\n${normalized}`
}

export class StudioService {
  private readonly interactions = new Map<string, NodeInteractionState>()
  private readonly activeInteractionKeys = new Map<string, string>()
  private readonly dismissedInteractionKeys = new Map<string, string>()
  private readonly staticModelProbed = new Set<string>()
  private fallbackRecovery: RecoveryManager | null = null
  private fallbackHandoffs: HandoffCoordinator | null = null

  constructor(
    readonly db: StudioDb,
    readonly pty: PtyManager,
    readonly emit: {
      projects: () => void
      tasks: (projectId: string) => void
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
  ) {}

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
    startupCommand: string | null,
    fallbackRef = ''
  ): string {
    if (startupCommand) {
      const inferred = inferPresetFromStartupCommand(presets, startupCommand).preset
      if (inferred) return inferred.id
      return presetRef?.trim() ? resolvePreset(this.db, presetRef, presets).preset.id : 'custom'
    }
    return resolvePreset(this.db, presetRef?.trim() || fallbackRef, presets).preset.id
  }

  staticModelFields(
    presetId: string,
    _model: string | null,
    startupCommand: string | null,
    presets: CommandPreset[]
  ) {
    const detected = detectStaticNodeModel(
      this.db,
      { preset_id: presetId, startup_command: startupCommand },
      presets
    )
    return {
      detected_model: detected,
      detected_model_source: detected ? ('config' as const) : null,
    }
  }

  snapshot(): StudioSnapshot {
    const rawPresets = this.db.listPresets()
    const nodes = this.db.listNodes()
    backfillStaticNodeModels(this.db, this.staticModelProbed, nodes, rawPresets)
    return {
      projects: this.db.listProjects(),
      tasks: this.db.listTasks(),
      nodes,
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

  assertCliLaunchable(input: {
    presetId: string
    startupCommand: string | null
    presets: CommandPreset[]
    cwd?: string
  }): Promise<void> {
    return presetAvailability.assertCliLaunchable(this.cliAvailability, this.db, input)
  }

  getInteraction(nodeId: string): NodeInteractionState | null {
    return this.interactions.get(nodeId) ?? null
  }
  private clearInteractionState(nodeId: string) {
    this.activeInteractionKeys.delete(nodeId)
    this.dismissedInteractionKeys.delete(nodeId)
    const existing = this.interactions.get(nodeId)
    if (existing && this.interactions.delete(nodeId)) {
      this.emit.interactionCleared?.(nodeId, existing.task_id)
    }
  }

  dismissInteraction(nodeId: string) {
    const activeKey = this.activeInteractionKeys.get(nodeId)
    if (activeKey) this.dismissedInteractionKeys.set(nodeId, activeKey)
    const existing = this.interactions.get(nodeId)
    if (existing && this.interactions.delete(nodeId)) {
      this.emit.interactionCleared?.(nodeId, existing.task_id)
    }
  }

  handleInteractionChange(nodeId: string, detected: InteractivePromptMatch | null) {
    if (!detected) {
      this.clearInteractionState(nodeId)
      return
    }
    const node = this.db.getNode(nodeId)
    if (!node) return
    const key = stableInteractionKey(detected)
    if (this.dismissedInteractionKeys.get(nodeId) === key) return
    this.dismissedInteractionKeys.delete(nodeId)

    const existing = this.interactions.get(nodeId)
    const samePrompt = this.activeInteractionKeys.get(nodeId) === key && Boolean(existing)
    const now = Date.now()
    const next: NodeInteractionState = {
      id: samePrompt && existing ? existing.id : randomUUID(),
      task_id: node.task_id,
      node_id: node.id,
      kind: detected.kind,
      label: detected.label,
      excerpt: detected.excerpt,
      detected_at: samePrompt && existing ? existing.detected_at : now,
      updated_at: now,
      // Never auto-inject interaction alerts into a parent PTY; parents inspect via status/peek.
      notified_parent_at: null,
      escalated_to_user: samePrompt && existing ? existing.escalated_to_user : false,
      escalation_note: samePrompt && existing ? existing.escalation_note : null,
    }
    this.activeInteractionKeys.set(nodeId, key)
    this.interactions.set(nodeId, next)
    this.emit.interaction?.(next)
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
    this.requireTask(taskId)
    const node = this.resolveNode(taskId, target, callerId)
    this.assertInteractionTargetAccess(callerId, node, 'send keys to')
    const result = await this.pty.sendKeys(node.id, {
      keys: input.keys,
      text: input.text,
      submit: input.submit,
      delayMs: input.delay_ms,
    })
    if (input.note?.trim()) {
      const caller = callerId ? this.db.getNode(callerId) : null
      const parts: string[] = []
      if (input.keys?.length) parts.push(`keys=[${input.keys.join(', ')}]`)
      if (input.text) parts.push(`text=${JSON.stringify(input.text.slice(0, 120))}`)
      this.db.insertMessage({
        task_id: taskId,
        from_node_id: callerId ?? null,
        to_node_id: node.id,
        kind: 'system',
        body: `[代处理交互] ${caller ? `@${caller.name}` : 'desktop'} -> @${node.name} (${parts.join(' ')})：${input.note.trim()}`,
      })
      this.emit.nodes(taskId)
    }
    return {
      node_id: node.id,
      sent_steps: result.sent_steps,
      screen_after: result.screen_after,
      interaction_after: this.interactions.get(node.id) ?? null,
    }
  }

  escalateInteraction(
    taskId: string,
    target: string,
    reason: string,
    callerId?: string | null
  ): NodeInteractionState {
    this.requireTask(taskId)
    const node = this.resolveNode(taskId, target, callerId)
    this.assertInteractionTargetAccess(callerId, node, 'escalate')
    const note = reason.trim() || null
    const now = Date.now()
    let current = this.interactions.get(node.id)
    if (!current) {
      const detected = this.pty.isLive(node.id)
        ? detectInteractivePrompt(this.pty.getRenderedScreen(node.id, 28), { preRendered: true })
        : null
      current = {
        id: randomUUID(),
        task_id: node.task_id,
        node_id: node.id,
        kind: detected?.kind ?? 'modal',
        label: detected?.label ?? '交互已上报用户',
        excerpt: detected?.excerpt ?? note ?? '',
        detected_at: now,
        updated_at: now,
        notified_parent_at: null,
        escalated_to_user: false,
        escalation_note: null,
      }
    }
    const next: NodeInteractionState = {
      ...current,
      escalated_to_user: true,
      escalation_note: note,
      updated_at: now,
    }
    this.activeInteractionKeys.set(node.id, stableInteractionKey(next))
    this.dismissedInteractionKeys.delete(node.id)
    this.interactions.set(node.id, next)
    this.emit.interaction?.(next)
    const caller = callerId ? this.db.getNode(callerId) : null
    this.db.insertMessage({
      task_id: node.task_id,
      from_node_id: callerId ?? null,
      to_node_id: node.id,
      kind: 'system',
      body: `[交互上报用户] ${caller ? `@${caller.name}` : 'desktop'} 将 @${node.name} 的「${next.label}」上报用户${note ? `：${note}` : ''}`,
    })
    this.emit.nodes(node.task_id)
    return next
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
    const rootDir = resolve(input.root_dir)
    if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true })
    const project = this.db.createProject({
      name: input.name,
      root_dir: realpathSync(rootDir),
      emoji: input.emoji,
    })
    this.emit.projects()
    return project
  }

  renameProject(id: string, name: string) {
    this.requireProject(id)
    if (!name.trim()) throw new Error('Project name cannot be empty')
    this.db.renameProject(id, name)
    this.emit.projects()
  }

  async deleteProject(id: string) {
    const tasks = this.db.listTasks(id)
    for (const task of tasks) {
      for (const node of this.db.listNodes(task.id)) {
        await this.pty.stop(node.id)
      }
    }
    this.db.deleteProject(id)
    this.emit.projects()
  }

  async createTask(input: CreateTaskInput): Promise<{ task: Task; root: AgentNode }> {
    const project = this.requireProject(input.project_id)
    const startupCommand = input.startup_command?.trim() || null
    const presets = this.db.listPresets()
    const presetId = this.resolvePresetId(presets, input.preset_id, startupCommand)
    await this.assertCliLaunchable({ presetId, startupCommand, presets, cwd: project.root_dir })
    const now = Date.now()
    const rootId = shortNodeId()
    const task: Task = {
      id: randomUUID(),
      project_id: project.id,
      name: input.name.trim() || 'untitled',
      root_node_id: rootId,
      created_at: now,
      updated_at: now,
    }
    const rootModel = startupCommand ? null : input.model?.trim() || null
    const root: AgentNode = {
      id: rootId,
      task_id: task.id,
      parent_id: null,
      name: input.root_name?.trim() || 'worker',
      role: 'worker',
      emoji: null,
      preset_id: presetId,
      model: rootModel,
      ...this.staticModelFields(presetId, rootModel, startupCommand, presets),
      mode: startupCommand ? 'default' : (input.mode ?? 'default'),
      startup_command: startupCommand,
      cwd: project.root_dir,
      status: 'stopped',
      session_id: startupCommand ? null : input.session_id?.trim() || null,
      sort_order: 0,
      unread_count: 0,
      last_active_at: null,
      exit_code: null,
      created_at: now,
      updated_at: now,
    }
    ensureTaskWorkspace(project.root_dir, task, [root])
    this.db.insertTaskWithRoot(task, root, randomUUID() + randomUUID())
    this.emit.tasks(project.id)
    await this.pty.start(root.id)
    return { task, root: this.requireNode(rootId) }
  }

  syncTaskManifest(task: Task): AgentNode[] | null {
    const rootDir = this.db.getTaskRootDir(task.id)
    if (!rootDir) return null
    const nodes = this.db.listNodes(task.id)
    try {
      writeTaskManifest(rootDir, task, nodes)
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
    const task = this.requireTask(id)
    const nodes = this.db.listNodes(id)
    for (const node of nodes) {
      await this.pty.stop(node.id)
    }
    this.db.deleteTask(id)
    if (options.cleanupWorktrees)
      cleanupManagedWorktrees(this.requireProject(task.project_id).root_dir, nodes)
    this.emit.tasks(task.project_id)
  }

  async recruit(input: RecruitInput, callerId?: string | null): Promise<AgentNode> {
    const task = this.requireTask(input.task_id)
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
    const project = this.requireProject(task.project_id)

    const startupCommand = input.startup_command?.trim() || null
    const presets = this.db.listPresets()
    const presetId = this.resolvePresetId(
      presets,
      input.preset_id,
      startupCommand,
      reference.preset_id !== 'custom' ? reference.preset_id : ''
    )
    const mode: PermissionMode = startupCommand
      ? 'default'
      : (input.mode ?? reference.mode ?? 'default')
    // A brief auto-starts even with `start: false`, so pre-check it too before creating the node.
    if (input.start !== false || input.brief?.trim()) {
      await this.assertCliLaunchable({
        presetId,
        startupCommand,
        presets,
        cwd: resolveRecruitCwd(project, parent?.cwd ?? project.root_dir, input),
      })
    }
    const name = allocateUniqueNodeName(this.db, task.id, input.name)
    const ws = resolveRecruitWorkspace(
      project,
      task,
      { cwd: parent?.cwd ?? project.root_dir },
      name,
      input
    )
    const nodeModel = startupCommand ? null : input.model?.trim() || null

    const { node } = this.db.createNode({
      task_id: task.id,
      parent_id: parent?.id ?? null,
      name,
      role: 'worker',
      emoji: null,
      preset_id: presetId,
      model: nodeModel,
      ...this.staticModelFields(presetId, nodeModel, startupCommand, presets),
      mode,
      startup_command: startupCommand,
      ...ws,
      status: 'stopped',
      session_id: startupCommand ? null : input.session_id?.trim() || null,
      last_active_at: null,
      exit_code: null,
    })
    this.emit.nodes(task.id, this.syncTaskManifest(task))

    if (input.start !== false) {
      await this.pty.start(node.id)
    }
    if (input.brief?.trim()) {
      await this.send(
        {
          task_id: task.id,
          from_node_id: callerId ?? parent?.id ?? null,
          targets: [node.id],
          body: input.brief.trim(),
          kind: 'send',
        },
        { autoStart: true }
      )
    }
    return input.start === false && !input.brief?.trim() ? node : this.requireNode(node.id)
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
    const node = this.resolveNode(taskId, target, callerId)
    this.assertInteractionTargetAccess(callerId, node, 'start')
    const woke = await this.wakeDelivery.wake(node.id, {
      allowSessionIssue: true,
      waitReady: false,
    })
    if (!woke.ok && woke.code === CLI_NOT_INSTALLED_CODE) {
      throw new StudioRpcError(woke.reason, { code: woke.code, installHint: woke.install_hint })
    }
    const updated = this.requireNode(node.id)
    this.emit.nodes(node.task_id)
    return updated
  }

  async restartNode(
    taskId: string,
    target: string,
    callerId?: string | null,
    options?: { applyModelOverride?: boolean }
  ): Promise<AgentNode> {
    const node = this.resolveNode(taskId, target, callerId)
    this.assertInteractionTargetAccess(callerId, node, 'restart')
    await presetAvailability.assertExistingNodeCliLaunchable(this.cliAvailability, this.db, node)
    this.wakeDelivery.cancel(node.id)
    await this.pty.stop(node.id)
    await this.pty.start(node.id, options)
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
  ): Promise<{ deleted_ids: string[] }> {
    const task = this.requireTask(taskId)
    const node = this.resolveNode(taskId, target, options.callerId)
    const plan = planNodeDeletion(task, node, this.db.listNodes(taskId), options.recursive)
    for (const item of plan.toDelete) {
      await this.pty.stop(item.id)
      this.handoffCoordinator.forget(item.id)
      this.staticModelProbed.delete(item.id)
      this.clearInteractionState(item.id)
    }
    finalizeNodeDeletion(this.db, task, plan)
    this.emit.nodes(taskId, this.syncTaskManifest(task))
    if (plan.anchorRemoved) this.emit.tasks(task.project_id)
    if (options.cleanupWorktrees)
      cleanupManagedWorktrees(this.requireProject(task.project_id).root_dir, plan.toDelete)
    return { deleted_ids: plan.orderedIds }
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
      ...n,
      children_count: childCounts ? (childCounts.get(n.id) ?? 0) : this.db.countChildren(n.id),
      live: this.pty.isLive(n.id),
      pending_interaction: this.interactions.get(n.id) ?? null,
    }))
  }

  peek(taskId: string, target: string, lines = 60, callerId?: string | null) {
    const nodes = this.resolveTargets(taskId, target, callerId)
    const rootDir = nodes.length > 0 ? this.db.getTaskRootDir(taskId) : null
    return nodes.map((node) => ({
      node_id: node.id,
      name: node.name,
      status: node.status,
      output: this.pty.peek(node, lines, rootDir),
    }))
  }

  async interrupt(
    taskId: string,
    target: string,
    message?: string,
    callerId?: string | null
  ): Promise<NodeInterruptResult[]> {
    const nodes = this.resolveTargets(taskId, target, callerId)
    const body = message?.trim()
    const results: NodeInterruptResult[] = []
    for (const node of nodes) {
      if (!body) {
        results.push({
          node_id: node.id,
          name: node.name,
          interrupt: await this.pty.interrupt(node.id),
        })
        continue
      }
      const [delivery] = await this.send(
        {
          task_id: taskId,
          from_node_id: callerId ?? null,
          targets: [node.id],
          body,
          kind: 'send',
          interrupt: true,
        },
        { autoStart: false }
      )
      results.push({
        node_id: node.id,
        name: node.name,
        interrupt:
          delivery?.interrupt ?? (delivery?.delivery === 'failed' ? 'not_running' : 'queued'),
        ...(delivery?.delivery ? { delivery: delivery.delivery } : {}),
        ...(delivery?.reason ? { reason: delivery.reason } : {}),
      })
    }
    return results
  }

  private formatEnvelope(fromNode: AgentNode | null, kind: MessageKind, body: string): string {
    if (!fromNode) return body
    const safeBody = body.replaceAll('</studio-message>', '<\\/studio-message>')
    const replyCmd = fromNode.parent_id
      ? `studio send ${fromNode.id} "..." | Report to leader: studio report "..."`
      : `studio send ${fromNode.id} "..."`
    const hint =
      kind === 'report'
        ? `From ${fromNode.name} (${fromNode.id}). No reply needed unless action is required.`
        : `From ${fromNode.name} (${fromNode.id}). Reply only if action is needed (no ACKs): ${replyCmd} (load /agent-studio skill for team commands)`
    return [
      `<studio-message from="${fromNode.name}" from_id="${fromNode.id}" kind="${kind}">`,
      safeBody,
      `</studio-message>`,
      `[studio] ${hint}`,
    ].join('\n')
  }

  async send(
    input: SendMessageInput,
    options: { autoStart?: boolean } = {}
  ): Promise<MessageDeliveryResult[]> {
    this.requireTask(input.task_id)
    const fromNode = input.from_node_id ? this.requireNode(input.from_node_id) : null
    const targets = input.targets.flatMap((t) =>
      this.resolveTargets(input.task_id, t, input.from_node_id)
    )
    if (targets.length === 0) return []
    const kind: MessageKind = input.kind ?? 'send'
    const payload = this.formatEnvelope(fromNode, kind, input.body)
    const results: MessageDeliveryResult[] = []

    for (const target of targets) {
      const msg = this.db.insertMessage({
        task_id: input.task_id,
        from_node_id: fromNode?.id ?? null,
        to_node_id: target.id,
        kind,
        body: input.body,
      })
      const countedUnread = Boolean(fromNode || kind === 'system')
      if (countedUnread) this.db.incrementUnread(target.id, 1)
      const delivered = await this.wakeDelivery.deliverMessage({
        target,
        messageId: msg.id,
        payload,
        fromNode,
        kind,
        interrupt: input.interrupt === true,
        autoStart: options.autoStart,
      })
      if (countedUnread && delivered.delivery === 'failed') this.db.incrementUnread(target.id, -1)
      results.push(delivered)
    }
    this.emit.nodes(input.task_id)
    return results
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

  listProjectTaskSummaries(projectId: string, currentTaskId: string | null): ProjectTaskListResult {
    return queryProjectTaskSummaries(this.db, projectId, currentTaskId, this.interactions.values())
  }

  getProjectGitInfo(projectId: string): ProjectGitInfo {
    return probeProjectGitInfo(this.requireProject(projectId).root_dir)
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

  markReportsRead(taskId: string): void {
    markReportsRead(this.db, taskId)
  }

  upsertPreset(input: CommandPresetInput) {
    const preset = this.db.upsertPreset(input)
    this.cliAvailability?.invalidate(preset.id, { keepPresetStatus: true })
    this.emit.presets()
    presetAvailability.reprobePresetsInBackground(this.cliAvailabilityHost())
    return preset
  }

  deletePreset(id: string) {
    this.db.deletePreset(id)
    this.cliAvailability?.invalidate(id)
    this.emit.presets()
  }
}

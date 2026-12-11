import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { stripSessionResumeArgs } from '../shared/handoff-command.ts'
import { formatShortSessionId } from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  CommandPresetInput,
  CreateProjectInput,
  CreateTaskInput,
  MessageKind,
  NodeHandoffState,
  NodeInteractionState,
  NodeKeyInput,
  NodeKeyResult,
  NodeMovePosition,
  NodeRole,
  PermissionMode,
  Project,
  RecoverySettings,
  RecoveryStatus,
  RecruitInput,
  SendMessageInput,
  StudioMessage,
  StudioSnapshot,
  SwitchNodeInput,
  SwitchNodeResult,
  Task,
  UserReport,
} from '../shared/types.ts'
import { type StudioDb, shortNodeId } from './db.ts'
import {
  buildHandoffPrompt,
  createHandoffArtifact,
  toHandoffPromptPath,
  validateSwitchRequest,
} from './handoff.ts'
import { detectInteractivePrompt, type InteractivePromptMatch } from './input-writer.ts'
import { detectStaticNodeModel } from './model-discovery.ts'
import { ensureTaskWorkspace, writeTaskManifest } from './paths.ts'
import { inferPresetFromStartupCommand, resolvePreset } from './presets.ts'
import type { PtyManager } from './pty-manager.ts'
import { RecoveryManager } from './recovery.ts'
import { extractSessionIdFromCommand, locateSessionTranscripts } from './session-capture.ts'

export const stripMentionPrefix = (target: string): string => target.trim().replace(/^@+/, '')

const AGENT_HANDOFF_COOLDOWN_MS = 30_000

export const MAX_USER_REPORT_BODY_BYTES = 64 * 1024
export const MAX_USER_REPORT_TITLE_LENGTH = 200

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
  private readonly handoffs = new Map<string, NodeHandoffState>()
  private readonly agentHandoffCooldowns = new Map<string, number>()
  private readonly interactions = new Map<string, NodeInteractionState>()
  private readonly activeInteractionKeys = new Map<string, string>()
  private readonly dismissedInteractionKeys = new Map<string, string>()
  private readonly staticModelProbed = new Set<string>()
  private fallbackRecovery: RecoveryManager | null = null

  constructor(
    readonly db: StudioDb,
    readonly pty: PtyManager,
    private readonly emit: {
      projects: () => void
      tasks: (projectId: string) => void
      nodes: (taskId: string) => void
      presets: () => void
      handoff?: (state: NodeHandoffState) => void
      handoffCleared?: (nodeId: string) => void
      interaction?: (state: NodeInteractionState) => void
      interactionCleared?: (nodeId: string, taskId?: string) => void
      recovery?: (status: RecoveryStatus) => void
    },
    private readonly recoveryManager?: RecoveryManager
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

  private assertNodeInCallerScope(nodeId: string, callerId?: string | null): AgentNode {
    const node = this.db.getNode(nodeId)
    if (!node) throw new Error('Node not found in scope')
    if (callerId) {
      const caller = this.db.getNode(callerId)
      if (caller && node.task_id !== caller.task_id) throw new Error('Node not found in scope')
    }
    return node
  }

  terminalInput(nodeId: string, data: string, callerId?: string | null): { ok: true } {
    this.assertNodeInCallerScope(nodeId, callerId)
    this.pty.writeInput(nodeId, data)
    return { ok: true }
  }

  setTerminalComposing(nodeId: string, composing: boolean, callerId?: string | null): { ok: true } {
    this.assertNodeInCallerScope(nodeId, callerId)
    this.pty.setUserComposing(nodeId, composing)
    return { ok: true }
  }

  private staticModelFields(
    node: Pick<AgentNode, 'preset_id' | 'model' | 'startup_command'>,
    presets?: CommandPreset[]
  ) {
    const detected = node.model?.trim()
      ? null
      : detectStaticNodeModel(this.db, node, presets ?? this.db.listPresets())
    return {
      detected_model: detected,
      detected_model_source: detected ? ('config' as const) : null,
    }
  }

  private backfillStaticModels(nodes: AgentNode[], presets: CommandPreset[]) {
    for (const node of nodes) {
      if (this.staticModelProbed.has(node.id)) continue
      this.staticModelProbed.add(node.id)
      if (node.model?.trim() || node.detected_model || node.detected_model_source) continue
      const detected = detectStaticNodeModel(this.db, node, presets)
      if (detected) {
        this.db.updateNode(node.id, {
          detected_model: detected,
          detected_model_source: 'config',
        })
        node.detected_model = detected
        node.detected_model_source = 'config'
      }
    }
  }

  snapshot(): StudioSnapshot {
    const presets = this.db.listPresets()
    const nodes = this.db.listNodes()
    this.backfillStaticModels(nodes, presets)
    return {
      projects: this.db.listProjects(),
      tasks: this.db.listTasks(),
      nodes,
      presets,
      handoffs: [...this.handoffs.values()],
      interactions: [...this.interactions.values()],
    }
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
    const shouldNotifyParent =
      Boolean(node.parent_id) && !(samePrompt && existing?.notified_parent_at)
    const next: NodeInteractionState = {
      id: samePrompt && existing ? existing.id : randomUUID(),
      task_id: node.task_id,
      node_id: node.id,
      kind: detected.kind,
      label: detected.label,
      excerpt: detected.excerpt,
      detected_at: samePrompt && existing ? existing.detected_at : now,
      updated_at: now,
      notified_parent_at:
        samePrompt && existing ? existing.notified_parent_at : shouldNotifyParent ? now : null,
      escalated_to_user: samePrompt && existing ? existing.escalated_to_user : false,
      escalation_note: samePrompt && existing ? existing.escalation_note : null,
    }
    this.activeInteractionKeys.set(nodeId, key)
    this.interactions.set(nodeId, next)
    this.emit.interaction?.(next)

    if (shouldNotifyParent && node.parent_id) {
      const summary = detected.excerpt.split('\n').slice(0, 3).join(' / ').slice(0, 220)
      const body = [
        `[Agent Studio 交互待处理] 下级节点 @${node.name} (${node.id}) 正在等待交互：${detected.label}。`,
        `画面摘要：${summary}`,
        `请先运行 \`studio peek @${node.name}\` 查看完整画面，再按任务上下文自主判断：`,
        `- 若可安全代为确认/回答：使用 \`studio keys @${node.name} <key...>\` 或 \`studio respond @${node.name} "<回答>"\`（可加 --keys "down,enter" 先导航）。`,
        `- 若涉及登录认证、目录信任、敏感权限或需要用户拍板：运行 \`studio escalate @${node.name} "<原因>"\` 上报用户。`,
      ].join('\n')
      void this.send(
        {
          task_id: node.task_id,
          from_node_id: null,
          targets: [node.parent_id],
          body,
          kind: 'system',
        },
        { autoStart: false }
      ).catch(() => {})
    }
  }

  private assertInteractionTargetAccess(
    callerId: string | null | undefined,
    target: AgentNode,
    action: 'send keys to' | 'escalate' | 'switch',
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

  private setHandoffState(state: NodeHandoffState) {
    this.handoffs.set(state.node_id, state)
    this.emit.handoff?.(state)
  }

  dismissHandoff(nodeId: string) {
    if (this.handoffs.delete(nodeId)) {
      this.emit.handoffCleared?.(nodeId)
    }
  }

  private scheduleHandoffDelivery(state: NodeHandoffState, messageId: string) {
    const updateIfCurrent = (patch: Partial<NodeHandoffState>) => {
      const current = this.handoffs.get(state.node_id)
      if (!current || current.id !== state.id) return
      const next: NodeHandoffState = {
        ...current,
        ...patch,
        updated_at: Date.now(),
      }
      this.setHandoffState(next)
    }

    const markDelivered = () => {
      try {
        this.db.setMessageDelivery(messageId, 'delivered')
        this.emit.nodes(state.task_id)
      } catch {
        // Ignore teardown DB errors.
      }
      updateIfCurrent({ status: 'delivered', reason: null })
    }

    const markFailed = (error: unknown) => {
      try {
        this.db.setMessageDelivery(messageId, 'failed')
        this.emit.nodes(state.task_id)
      } catch {
        // Ignore teardown DB errors.
      }
      const message =
        error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : '接力提示发送失败'
      updateIfCurrent({ status: 'failed', reason: message })
    }

    void this.pty
      .submitPrompt(state.node_id, state.prompt, {
        readyTimeoutMs: 60000,
        strictReady: true,
        settleMs: 1000,
        verifySubmit: true,
        onBlockerChange: (reason) => {
          if (reason) {
            updateIfCurrent({ status: 'waiting_user', reason })
          } else {
            const current = this.handoffs.get(state.node_id)
            if (current && current.id === state.id && current.status === 'waiting_user') {
              updateIfCurrent({ status: 'starting', reason: null })
            }
          }
        },
        onSending: () => {
          updateIfCurrent({ status: 'sending', reason: null })
        },
        onDelivered: markDelivered,
        onFailed: markFailed,
      })
      .then((delivery) => {
        if (delivery === 'delivered') {
          markDelivered()
        }
      })
      .catch((error) => {
        markFailed(error)
      })
  }

  async retryHandoff(taskId: string, target: string): Promise<NodeHandoffState> {
    const task = this.requireTask(taskId)
    const node = this.resolveNode(task.id, target)
    const existing = this.handoffs.get(node.id)
    if (!existing) {
      throw new Error('当前节点没有可重试的接力记录')
    }
    if (!this.pty.isLive(node.id)) {
      await this.pty.start(node.id)
    }
    const msg = this.db.insertMessage({
      task_id: task.id,
      from_node_id: null,
      to_node_id: node.id,
      kind: 'system',
      body: existing.prompt,
    })
    const nextState: NodeHandoffState = {
      ...existing,
      id: randomUUID(),
      status: 'starting',
      reason: null,
      updated_at: Date.now(),
    }
    this.setHandoffState(nextState)
    this.scheduleHandoffDelivery(nextState, msg.id)
    return nextState
  }

  private requireProject(id: string): Project {
    const project = this.db.getProject(id)
    if (!project) throw new Error(`Project not found: ${id}`)
    return project
  }

  private requireTask(id: string): Task {
    const task = this.db.getTask(id)
    if (!task) throw new Error(`Task not found: ${id}`)
    return task
  }

  private requireNode(id: string): AgentNode {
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
    let presetId = 'custom'
    if (startupCommand) {
      const inferred = inferPresetFromStartupCommand(this.db.listPresets(), startupCommand)
      if (inferred.preset) {
        presetId = inferred.preset.id
      } else if (input.preset_id?.trim()) {
        presetId = resolvePreset(this.db, input.preset_id).preset.id
      }
    } else {
      presetId = resolvePreset(this.db, input.preset_id ?? '').preset.id
    }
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
      name: input.root_name?.trim() || 'boss',
      role: 'leader',
      emoji: null,
      preset_id: presetId,
      model: rootModel,
      ...this.staticModelFields({
        preset_id: presetId,
        model: rootModel,
        startup_command: startupCommand,
      }),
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

  private syncTaskManifest(task: Task) {
    const rootDir = this.db.getTaskRootDir(task.id)
    if (!rootDir) return
    try {
      writeTaskManifest(rootDir, task, this.db.listNodes(task.id))
    } catch {
      // Best-effort workspace metadata sync; SQLite remains source of truth.
    }
  }

  renameTask(id: string, name: string) {
    const task = this.requireTask(id)
    if (!name.trim()) throw new Error('Task name cannot be empty')
    this.db.renameTask(id, name)
    const updated = this.db.getTask(id)
    if (updated) this.syncTaskManifest(updated)
    this.emit.tasks(task.project_id)
  }

  async deleteTask(id: string) {
    const task = this.requireTask(id)
    for (const node of this.db.listNodes(id)) {
      await this.pty.stop(node.id)
    }
    this.db.deleteTask(id)
    this.emit.tasks(task.project_id)
  }

  private uniqueNodeName(taskId: string, desired: string): string {
    const base = desired.trim().replace(/\s+/g, '-') || 'worker'
    if (!this.db.hasNodeByName(taskId, base)) return base
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}`
      if (!this.db.hasNodeByName(taskId, candidate)) return candidate
    }
    throw new Error(`Cannot allocate unique node name for ${base}`)
  }

  async recruit(input: RecruitInput, callerId?: string | null): Promise<AgentNode> {
    const task = this.requireTask(input.task_id)
    const parent =
      input.parent_id !== undefined && input.parent_id !== null
        ? this.resolveNode(task.id, input.parent_id, callerId)
        : this.requireNode(callerId ?? task.root_node_id)
    if (parent.task_id !== task.id) throw new Error('Parent node belongs to a different task')

    const startupCommand = input.startup_command?.trim() || null
    let presetId = 'custom'
    if (startupCommand) {
      const inferred = inferPresetFromStartupCommand(this.db.listPresets(), startupCommand)
      if (inferred.preset) {
        presetId = inferred.preset.id
      } else if (input.preset_id?.trim()) {
        presetId = resolvePreset(this.db, input.preset_id).preset.id
      }
    } else {
      const fallbackRef =
        input.preset_id?.trim() || (parent.preset_id !== 'custom' ? parent.preset_id : '')
      presetId = resolvePreset(this.db, fallbackRef).preset.id
    }
    const cwd = input.cwd?.trim()
      ? realpathSync(
          resolve(
            isAbsolute(input.cwd)
              ? input.cwd
              : resolve(this.requireProject(task.project_id).root_dir, input.cwd)
          )
        )
      : parent.cwd

    const role: NodeRole = input.role ?? 'worker'
    const mode: PermissionMode = startupCommand
      ? 'default'
      : (input.mode ?? parent.mode ?? 'default')
    const name = this.uniqueNodeName(task.id, input.name)
    const nodeModel = startupCommand ? null : input.model?.trim() || null

    const { node } = this.db.createNode({
      task_id: task.id,
      parent_id: parent.id,
      name,
      role,
      emoji: null,
      preset_id: presetId,
      model: nodeModel,
      ...this.staticModelFields({
        preset_id: presetId,
        model: nodeModel,
        startup_command: startupCommand,
      }),
      mode,
      startup_command: startupCommand,
      cwd,
      status: 'stopped',
      session_id: startupCommand ? null : input.session_id?.trim() || null,
      last_active_at: null,
      exit_code: null,
    })
    this.syncTaskManifest(task)
    this.emit.nodes(task.id)

    if (input.start !== false) {
      await this.pty.start(node.id)
    }
    if (input.brief?.trim()) {
      await this.send(
        {
          task_id: task.id,
          from_node_id: callerId ?? parent.id,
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
    if (task) this.syncTaskManifest(task)
    this.emit.nodes(taskId)
    return this.requireNode(node.id)
  }

  moveNode(
    taskId: string,
    target: string,
    destination: string,
    callerId?: string | null,
    position: NodeMovePosition = 'inside'
  ): { task: Task; node: AgentNode; promoted_root: boolean; reordered_only: boolean } {
    const source = this.resolveNode(taskId, target, callerId)
    const dest = this.resolveNode(taskId, destination, callerId)
    const { task, node, promotedRoot, reorderedOnly } = this.db.reparentNode(
      taskId,
      source.id,
      dest.id,
      position
    )
    this.syncTaskManifest(task)
    if (promotedRoot) this.emit.tasks(task.project_id)
    this.emit.nodes(taskId)
    return { task, node, promoted_root: promotedRoot, reordered_only: reorderedOnly }
  }

  async startNode(taskId: string, target: string, callerId?: string | null): Promise<AgentNode> {
    const node = this.resolveNode(taskId, target, callerId)
    await this.pty.start(node.id)
    const updated = this.requireNode(node.id)
    this.emit.nodes(node.task_id)
    return updated
  }

  async restartNode(taskId: string, target: string, callerId?: string | null): Promise<AgentNode> {
    const node = this.resolveNode(taskId, target, callerId)
    await this.pty.stop(node.id)
    await this.pty.start(node.id)
    return this.requireNode(node.id)
  }

  async stopNode(taskId: string, target: string, callerId?: string | null): Promise<AgentNode> {
    const node = this.resolveNode(taskId, target, callerId)
    await this.pty.stop(node.id)
    this.clearInteractionState(node.id)
    return this.requireNode(node.id)
  }

  async setNodeSession(
    taskId: string,
    target: string,
    sessionId: string | null,
    restart = false
  ): Promise<AgentNode> {
    const node = this.resolveNode(taskId, target)
    this.db.updateNode(node.id, { session_id: sessionId?.trim() || null })
    const task = this.db.getTask(taskId)
    if (task) this.syncTaskManifest(task)
    this.emit.nodes(taskId)
    if (restart) {
      await this.pty.stop(node.id)
      await this.pty.start(node.id)
    }
    return this.requireNode(node.id)
  }

  private resolvePresetMetadata(
    presetId: string,
    startupCommand: string | null
  ): { preset: CommandPreset | null; brand: string; label: string } {
    const presets = this.db.listPresets()
    if (startupCommand?.trim()) {
      const inferred = inferPresetFromStartupCommand(presets, startupCommand)
      if (inferred.preset) {
        return {
          preset: inferred.preset,
          brand: inferred.brand,
          label: `${inferred.preset.display_name} (${startupCommand.trim()})`,
        }
      }
      return {
        preset: null,
        brand: inferred.brand,
        label: startupCommand.trim(),
      }
    }
    if (presetId && presetId !== 'custom') {
      try {
        const resolved = resolvePreset(this.db, presetId)
        return {
          preset: resolved.preset,
          brand: resolved.capabilities?.brand ?? resolved.preset.id,
          label: resolved.preset.display_name,
        }
      } catch {
        // Fallback when preset was removed after node creation.
      }
    }
    return { preset: null, brand: presetId || 'custom', label: presetId || 'custom' }
  }

  async switchNode(input: SwitchNodeInput, callerId?: string | null): Promise<SwitchNodeResult> {
    const task = this.requireTask(input.task_id)
    if (callerId) {
      const caller = this.requireNode(callerId)
      if (caller.task_id !== task.id) throw new Error('Node not found in scope')
    }
    const handoff = callerId ? input.handoff !== false : input.handoff === true
    const initialNode = this.resolveNode(task.id, input.target, callerId)
    this.assertNodeInCallerScope(initialNode.id, callerId)
    this.assertInteractionTargetAccess(callerId, initialNode, 'switch', { allowSelf: true })
    if (callerId && initialNode.id === callerId && !handoff) {
      throw new Error(
        'Permission denied: agents cannot switch themselves without handoff; use "studio handoff" to preserve context'
      )
    }
    if (callerId && handoff) {
      const lastHandoffAt = this.agentHandoffCooldowns.get(initialNode.id)
      if (lastHandoffAt !== undefined) {
        const elapsed = Date.now() - lastHandoffAt
        if (elapsed < AGENT_HANDOFF_COOLDOWN_MS) {
          const retrySec = Math.ceil((AGENT_HANDOFF_COOLDOWN_MS - elapsed) / 1000)
          throw new Error(
            `Handoff cooldown: @${initialNode.name} started a handoff less than 30s ago. Retry in ~${retrySec}s (prevents repeated handoffs on startup).`
          )
        }
      }
    }

    // Probe session capture one last time before stopping the predecessor process.
    this.pty.flushSessionCapture(initialNode.id)
    const prevNode = this.requireNode(initialNode.id)

    const prevMeta = this.resolvePresetMetadata(prevNode.preset_id, prevNode.startup_command)
    const prevEffectiveSessionId =
      prevNode.session_id?.trim() || extractSessionIdFromCommand(prevNode.startup_command)
    const prevLog = this.pty.getLogFileInfo(prevNode)
    const prevMessages = this.db.listMessages(task.id, prevNode.id)
    const prevHasMessages = prevMessages.length > 0
    const prevTerminalHistory = handoff ? this.pty.getHistory(prevNode) : ''

    const rawStartupCmd = input.startup_command?.trim() || null
    const nextStartupCmd =
      handoff && rawStartupCmd
        ? stripSessionResumeArgs(rawStartupCmd).command.trim() || null
        : rawStartupCmd
    let nextPresetId = prevNode.preset_id
    if (nextStartupCmd) {
      const inferred = inferPresetFromStartupCommand(this.db.listPresets(), nextStartupCmd)
      if (inferred.preset) {
        nextPresetId = inferred.preset.id
      } else if (input.preset_id?.trim()) {
        nextPresetId = resolvePreset(this.db, input.preset_id).preset.id
      } else {
        nextPresetId = 'custom'
      }
    } else if (input.preset_id?.trim()) {
      nextPresetId = resolvePreset(this.db, input.preset_id).preset.id
    } else if (prevNode.preset_id === 'custom') {
      throw new Error('请选择目标 CLI 预设或填写自定义启动指令')
    }

    const nextMeta = this.resolvePresetMetadata(nextPresetId, nextStartupCmd)
    const nextModel = nextStartupCmd
      ? null
      : input.model !== undefined
        ? input.model?.trim() || null
        : prevNode.preset_id === nextPresetId
          ? prevNode.model
          : null
    const nextMode: PermissionMode = nextStartupCmd
      ? 'default'
      : (input.mode ?? prevNode.mode ?? 'default')
    const nextSessionId = nextStartupCmd
      ? (extractSessionIdFromCommand(nextStartupCmd) ?? (input.session_id?.trim() || null))
      : input.session_id !== undefined
        ? input.session_id?.trim() || null
        : null

    validateSwitchRequest({
      handoff,
      previousPresetId: prevNode.preset_id,
      previousBrand: prevMeta.brand,
      previousStartupCommand: prevNode.startup_command,
      previousSessionId: prevEffectiveSessionId,
      previousHasLog: prevLog.bytes > 0,
      previousHasMessages: prevHasMessages,
      nextPresetId,
      nextBrand: nextMeta.brand,
      nextStartupCommand: nextStartupCmd,
      nextSessionId,
    })

    if (callerId && handoff) {
      this.agentHandoffCooldowns.set(prevNode.id, Date.now())
    }

    const transcriptPaths = handoff
      ? locateSessionTranscripts({
          brand: prevMeta.brand,
          preset: prevMeta.preset,
          cwd: prevNode.cwd,
          sessionId: prevEffectiveSessionId,
        })
      : []

    const project = this.requireProject(task.project_id)
    const prevLabel = prevNode.model ? `${prevMeta.label} (${prevNode.model})` : prevMeta.label
    const nextLabel = nextModel ? `${nextMeta.label} (${nextModel})` : nextMeta.label

    const shouldStart = handoff || input.restart !== false
    if (shouldStart || this.pty.isLive(prevNode.id)) {
      await this.pty.stop(prevNode.id)
    }

    // Re-probe transcript paths after the predecessor process exits (CLIs like Kimi/Claude/Codex
    // may flush final session turns on SIGTERM/SIGHUP).
    const finalPrevSessionId =
      this.db.getNode(prevNode.id)?.session_id?.trim() || prevEffectiveSessionId
    const finalTranscriptPaths = handoff
      ? locateSessionTranscripts({
          brand: prevMeta.brand,
          preset: prevMeta.preset,
          cwd: prevNode.cwd,
          sessionId: finalPrevSessionId,
        })
      : []

    let handoffFilePath: string | null = null
    let handoffPromptFilePath: string | null = null
    let frozenTerminalPath: string | null = null
    if (handoff) {
      const nodeNamesById = new Map(this.db.listNodes(task.id).map((n) => [n.id, n.name]))
      const artifact = createHandoffArtifact({
        projectRootDir: project.root_dir,
        taskId: task.id,
        taskName: task.name,
        nodeId: prevNode.id,
        nodeName: prevNode.name,
        nodeRole: prevNode.role,
        previousCliLabel: prevLabel,
        previousBrand: prevMeta.brand,
        previousSessionId: finalPrevSessionId,
        nextCliLabel: nextLabel,
        transcriptPaths: finalTranscriptPaths.length > 0 ? finalTranscriptPaths : transcriptPaths,
        terminalRawHistory: prevTerminalHistory || this.pty.getHistory(prevNode),
        handoffNote: input.handoff_note?.trim() || null,
        recentStudioMessages: prevMessages.slice(-5).map((m) => ({
          from: m.from_node_id ? (nodeNamesById.get(m.from_node_id) ?? m.from_node_id) : 'system',
          kind: m.kind,
          body: m.body,
        })),
      })
      handoffFilePath = artifact.handoffFilePath
      // Use workspace-relative path in the prompt when the node runs in project root (shorter &
      // works naturally in sandboxed CLIs); fall back to absolute path for worktree/custom cwd.
      // Forward slashes work in cmd, PowerShell, and POSIX shells (Git Bash) on Windows alike.
      const promptPath =
        resolve(prevNode.cwd) === resolve(project.root_dir)
          ? artifact.handoffRelativePath
          : artifact.handoffFilePath
      handoffPromptFilePath = toHandoffPromptPath(promptPath)
      frozenTerminalPath = artifact.frozenTerminalPath
    }

    const sameLaunchTarget =
      prevNode.preset_id === nextPresetId && (prevNode.startup_command ?? null) === nextStartupCmd
    const nextDetected =
      !nextModel && sameLaunchTarget && prevNode.detected_model_source === 'session'
        ? {
            detected_model: prevNode.detected_model ?? null,
            detected_model_source: prevNode.detected_model_source,
          }
        : this.staticModelFields({
            preset_id: nextPresetId,
            model: nextModel,
            startup_command: nextStartupCmd,
          })

    this.db.updateNode(prevNode.id, {
      preset_id: nextPresetId,
      model: nextModel,
      ...nextDetected,
      mode: nextMode,
      startup_command: nextStartupCmd,
      session_id: nextSessionId,
    })
    this.syncTaskManifest(task)
    this.emit.nodes(task.id)

    const updatedNode = this.requireNode(prevNode.id)
    if (shouldStart) {
      this.pty.appendNotice(
        updatedNode,
        handoff
          ? `已接力至 ${nextLabel}（原会话 ${finalPrevSessionId ? formatShortSessionId(finalPrevSessionId) : '日志'}）`
          : `已切换至 ${nextLabel}`
      )
      await this.pty.start(updatedNode.id, {
        excludeSessionIds: finalPrevSessionId ? [finalPrevSessionId] : undefined,
      })
    }

    let handoffState: NodeHandoffState | null = null
    const resolvedTranscripts =
      finalTranscriptPaths.length > 0 ? finalTranscriptPaths : transcriptPaths

    if (handoff) {
      const taskNodes = this.db.listNodes(task.id)
      const handoffPrompt = buildHandoffPrompt({
        nodeId: updatedNode.id,
        nodeName: updatedNode.name,
        nodeRole: updatedNode.role,
        taskName: task.name,
        isTeamTask: taskNodes.length > 1,
        previousCliLabel: prevLabel,
        previousBrand: prevMeta.brand,
        previousSessionId: prevEffectiveSessionId,
        transcriptPaths: resolvedTranscripts,
        terminalLogPath: prevLog.bytes > 0 ? prevLog.path : null,
        terminalLogBytes: prevLog.bytes,
        handoffNote: input.handoff_note?.trim() || null,
        handoffFilePath: handoffPromptFilePath,
        frozenTerminalPath,
      })
      const msg = this.db.insertMessage({
        task_id: task.id,
        from_node_id: null,
        to_node_id: updatedNode.id,
        kind: 'system',
        body: handoffPrompt,
      })
      handoffState = {
        id: randomUUID(),
        task_id: task.id,
        node_id: updatedNode.id,
        status: 'starting',
        from_label: prevLabel,
        to_label: nextLabel,
        previous_session_id: prevEffectiveSessionId,
        handoff_file: handoffFilePath,
        transcript_paths: resolvedTranscripts,
        prompt: handoffPrompt,
        reason: null,
        updated_at: Date.now(),
      }
      this.setHandoffState(handoffState)
      this.scheduleHandoffDelivery(handoffState, msg.id)
    } else {
      this.dismissHandoff(updatedNode.id)
    }

    return {
      node: this.requireNode(updatedNode.id),
      handoff_queued: handoff,
      previous_session_id: prevEffectiveSessionId,
      transcript_paths: resolvedTranscripts,
      handoff_file: handoffFilePath,
      handoff_state: handoffState,
    }
  }

  async deleteNode(
    taskId: string,
    target: string,
    options: { recursive?: boolean; callerId?: string | null } = {}
  ): Promise<{ deleted_ids: string[] }> {
    const task = this.requireTask(taskId)
    const node = this.resolveNode(taskId, target, options.callerId)
    if (node.id === task.root_node_id) {
      throw new Error('Cannot delete the root leader; delete the task instead')
    }
    const all = this.db.listNodes(taskId)
    const childrenByParent = new Map<string, AgentNode[]>()
    for (const n of all) {
      if (!n.parent_id) continue
      const siblings = childrenByParent.get(n.parent_id)
      if (siblings) siblings.push(n)
      else childrenByParent.set(n.parent_id, [n])
    }
    const toDelete: AgentNode[] = []
    const collect = (current: AgentNode) => {
      toDelete.push(current)
      for (const child of childrenByParent.get(current.id) ?? []) collect(child)
    }
    collect(node)
    if (toDelete.length > 1 && !options.recursive) {
      const children = toDelete
        .slice(1)
        .map((n) => n.name)
        .join(', ')
      throw new Error(
        `Node "${node.name}" has child nodes (${children}); pass --recursive to delete the subtree`
      )
    }
    const deletedIds = new Set<string>()
    for (const item of toDelete) {
      await this.pty.stop(item.id)
      this.dismissHandoff(item.id)
      this.agentHandoffCooldowns.delete(item.id)
      this.staticModelProbed.delete(item.id)
      this.clearInteractionState(item.id)
      deletedIds.add(item.id)
    }
    const orderedIds = toDelete.map((n) => n.id).reverse()
    this.db.deleteNodes(taskId, orderedIds)
    if (
      node.parent_id &&
      node.parent_id !== task.root_node_id &&
      (childrenByParent.get(node.parent_id) ?? []).every((n) => deletedIds.has(n.id))
    ) {
      this.db.updateNode(node.parent_id, { role: 'worker' })
    }
    this.syncTaskManifest(task)
    this.emit.nodes(taskId)
    return { deleted_ids: orderedIds }
  }

  status(taskId: string, target?: string, callerId?: string | null) {
    const selected = target
      ? this.resolveTargets(taskId, target, callerId)
      : callerId
        ? [this.requireNode(callerId)]
        : null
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
    return this.resolveTargets(taskId, target, callerId).map((node) => ({
      node_id: node.id,
      name: node.name,
      status: node.status,
      output: this.pty.peek(node, lines),
    }))
  }

  async interrupt(
    taskId: string,
    target: string,
    message?: string,
    callerId?: string | null
  ): Promise<AgentNode[]> {
    const nodes = this.resolveTargets(taskId, target, callerId)
    for (const node of nodes) {
      await this.pty.interrupt(node.id)
      if (message?.trim()) {
        await this.send(
          {
            task_id: taskId,
            from_node_id: callerId ?? null,
            targets: [node.id],
            body: message.trim(),
            kind: 'send',
            interrupt: false,
          },
          { autoStart: false }
        )
      }
    }
    return nodes.map((n) => this.requireNode(n.id))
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
  ): Promise<Array<{ node_id: string; name: string; delivery: string; reason?: string }>> {
    this.requireTask(input.task_id)
    const fromNode = input.from_node_id ? this.requireNode(input.from_node_id) : null
    const targets = input.targets.flatMap((t) =>
      this.resolveTargets(input.task_id, t, input.from_node_id)
    )
    if (targets.length === 0) return []
    const kind: MessageKind = input.kind ?? 'send'
    const payload = this.formatEnvelope(fromNode, kind, input.body)
    const results: Array<{ node_id: string; name: string; delivery: string; reason?: string }> = []

    for (const target of targets) {
      const msg = this.db.insertMessage({
        task_id: input.task_id,
        from_node_id: fromNode?.id ?? null,
        to_node_id: target.id,
        kind,
        body: input.body,
      })
      this.db.incrementUnread(target.id, 1)
      if (input.interrupt && this.pty.isLive(target.id)) {
        await this.pty.interrupt(target.id)
      }
      if (!this.pty.isLive(target.id) && options.autoStart) {
        await this.pty.start(target.id)
      }
      if (!this.pty.isLive(target.id)) {
        results.push({
          node_id: target.id,
          name: target.name,
          delivery: 'queued',
          reason: 'node_not_running',
        })
        continue
      }
      try {
        const delivery = await this.pty.submitPrompt(target.id, payload, {
          interrupt: input.interrupt === true,
          onDelivered: () => {
            this.db.setMessageDelivery(msg.id, 'delivered')
            this.emit.nodes(input.task_id)
          },
          onFailed: () => {
            this.db.setMessageDelivery(msg.id, 'failed')
            this.emit.nodes(input.task_id)
          },
        })
        if (delivery === 'delivered') {
          this.db.setMessageDelivery(msg.id, 'delivered')
          results.push({ node_id: target.id, name: target.name, delivery: 'delivered' })
        } else {
          results.push({
            node_id: target.id,
            name: target.name,
            delivery: 'queued',
            reason: 'user_typing',
          })
        }
      } catch (error) {
        this.db.setMessageDelivery(msg.id, 'failed')
        results.push({
          node_id: target.id,
          name: target.name,
          delivery: 'failed',
          reason: error instanceof Error ? error.message : String(error),
        })
      }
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

  createUserReport(input: { node_id: string; title?: string | null; body: string }): UserReport {
    const node = this.requireNode(input.node_id)
    const body = input.body.trim()
    if (!body) throw new Error('Report body is required')
    const bodyBytes = Buffer.byteLength(body, 'utf8')
    if (bodyBytes > MAX_USER_REPORT_BODY_BYTES) {
      throw new Error(
        `Report body is too large (${bodyBytes} bytes; max ${MAX_USER_REPORT_BODY_BYTES} bytes). Summarize the key result instead of pasting raw logs.`
      )
    }
    const normalizedTitle =
      typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : ''
    const title = normalizedTitle
      ? Array.from(normalizedTitle).slice(0, MAX_USER_REPORT_TITLE_LENGTH).join('')
      : null
    return this.db.insertUserReport({
      task_id: node.task_id,
      node_id: node.id,
      node_name: node.name,
      preset_id: node.preset_id,
      emoji: node.emoji,
      title,
      body,
      node_role: node.role,
    })
  }

  listUserReports(taskId: string): { items: UserReport[]; lastReadAt: number | null } {
    this.requireTask(taskId)
    return {
      items: this.db.listUserReports(taskId),
      lastReadAt: this.db.getReportsLastReadAt(taskId),
    }
  }

  deleteUserReport(reportId: string): UserReport | null {
    const existing = this.db.getUserReport(reportId)
    if (!existing) return null
    this.db.deleteUserReport(reportId)
    return existing
  }

  markReportsRead(taskId: string): void {
    this.requireTask(taskId)
    this.db.markReportsRead(taskId)
  }

  upsertPreset(input: CommandPresetInput) {
    const preset = this.db.upsertPreset(input)
    this.emit.presets()
    return preset
  }

  deletePreset(id: string) {
    this.db.deletePreset(id)
    this.emit.presets()
  }
}

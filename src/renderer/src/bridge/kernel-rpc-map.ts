import type {
  AgentNode,
  ChatHistoryPage,
  ChatSubscribeResult,
  CliInstallAction,
  CliInstallJob,
  CommandPreset,
  CommandPresetInput,
  CreateProjectInput,
  CreateTaskInput,
  DiffMode,
  HandoffNodeInput,
  HandoffNodeResult,
  HandoffReturnInput,
  HandoffReturnResult,
  LlmConfigPatch,
  LlmConfigView,
  LlmTestInput,
  LlmTestResult,
  MessageDeliveryResult,
  MoveTaskInput,
  NativeCatalog,
  NativeCatalogInput,
  NativeCommandInput,
  NativeCommandResult,
  NodeDiffFilePatch,
  NodeDiffSummary,
  NodeFileListResult,
  NodeHandoffState,
  NodeInterruptResult,
  NodeViewKind,
  NodeViewMap,
  PresetModelsResult,
  Project,
  ProjectGitInfo,
  RecoverySettings,
  RecoveryStatus,
  RecruitInput,
  SessionHistoryInput,
  SessionHistoryPage,
  SessionSources,
  SessionSourcesInput,
  SetTaskArchivedInput,
  SetTaskPinnedInput,
  SkillStatus,
  StudioSnapshot,
  Task,
  TerminalSnapshot,
  UiSettings,
  UnconfirmedUserMessage,
  UpdateNodeSettingsInput,
  UpdateProjectInput,
  UserReport,
  VoicePolishInput,
  VoicePolishResult,
  VoiceSettingsPatch,
  VoiceSettingsView,
  WorktreeInspectResult,
} from '../../../shared/types.ts'
import type { SteerQueuedResult } from '../components/chat/steer-queued.ts'

export type KernelRpcCall = <T>(
  method: string,
  body?: Record<string, unknown>,
  options?: { signal?: AbortSignal }
) => Promise<T>

/** Only these 3 validated recovery fields reach Kernel via `settings.update`. */
export const pickRecoverySettings = (
  settings: Partial<RecoverySettings> | null | undefined
): Partial<RecoverySettings> => {
  const out: Partial<RecoverySettings> = {}
  if (!settings || typeof settings !== 'object') return out
  if (typeof settings.auto_restore_on_startup === 'boolean') {
    out.auto_restore_on_startup = settings.auto_restore_on_startup
  }
  if (typeof settings.auto_continue_interrupted === 'boolean') {
    out.auto_continue_interrupted = settings.auto_continue_interrupted
  }
  const idle = settings.auto_sleep_idle_minutes
  if (typeof idle === 'number' && Number.isFinite(idle) && idle >= 0) {
    out.auto_sleep_idle_minutes = idle
  }
  return out
}

export interface KernelHttpApiDeps {
  call: KernelRpcCall
  onUiSettingsChanged: (settings: UiSettings) => void
}

const createProjectTaskApi = (call: KernelRpcCall) => ({
  getSnapshot: () => call<StudioSnapshot>('snapshot', {}),
  createProject: (input: CreateProjectInput) => call<Project>('project.create', { ...input }),
  renameProject: (id: string, name: string) => call<void>('project.rename', { id, name }),
  updateProject: (input: UpdateProjectInput) => call<Project>('project.update', { ...input }),
  deleteProject: (id: string, deleteTasks?: boolean) =>
    call<void>(
      'project.delete',
      deleteTasks === undefined ? { id } : { id, delete_tasks: deleteTasks }
    ),
  getProjectGitInfo: (project_id: string) =>
    call<ProjectGitInfo>('project.gitInfo', { project_id }),
  getDirGitInfo: (dir: string) => call<ProjectGitInfo>('dir.gitInfo', { dir }),
  inspectWorktrees: (task_id: string, node_ids?: string[]) =>
    call<WorktreeInspectResult>('worktree.inspect', { task_id, node_ids }),
  createTask: (input: CreateTaskInput) =>
    call<{ task: Task; root: AgentNode }>('task.create', { ...input }),
  renameTask: (id: string, name: string) => call<void>('task.rename', { id, name }),
  moveTask: (input: MoveTaskInput) => call<Task>('task.move', { ...input }),
  setTaskPinned: (input: SetTaskPinnedInput) => call<Task>('task.setPinned', { ...input }),
  setTaskArchived: (input: SetTaskArchivedInput) => call<Task>('task.setArchived', { ...input }),
  deleteTask: (id: string, cleanupWorktrees = false) =>
    call<void>('task.delete', { id, cleanup_worktrees: cleanupWorktrees }),
})

const createNodeApi = (call: KernelRpcCall) => ({
  recruit: (input: RecruitInput) => call<AgentNode>('node.recruit', { ...input }),
  renameNode: (task_id: string, target: string, name: string) =>
    call<AgentNode>('node.rename', { task_id, target, name }),
  updateNodeSettings: (input: UpdateNodeSettingsInput) =>
    call<AgentNode>('node.updateSettings', { ...input }),
  moveNode: (task_id: string, target: string, parent: string | null) =>
    call<{ task: Task; node: AgentNode; promoted_root: boolean }>('node.move', {
      task_id,
      target,
      parent,
    }),
  startNode: (task_id: string, target: string) =>
    call<AgentNode>('node.start', { task_id, target }),
  restartNode: (task_id: string, target: string) =>
    call<AgentNode>('node.restart', { task_id, target }),
  deleteNode: (task_id: string, target: string, recursive = false, cleanupWorktrees = false) =>
    call<{ deleted_ids: string[] }>('node.delete', {
      task_id,
      target,
      recursive,
      cleanup_worktrees: cleanupWorktrees,
    }),
  setNodeSession: (task_id: string, target: string, session_id: string | null, restart = false) =>
    call<AgentNode>('node.setSession', { task_id, target, session_id, restart }),
  releaseSessionConflict: (task_id: string, target: string) =>
    call<AgentNode>('node.releaseSessionConflict', { task_id, target }),
  handoffNode: (input: HandoffNodeInput) => call<HandoffNodeResult>('node.handoff', { ...input }),
  retryHandoff: (task_id: string, target: string) =>
    call<NodeHandoffState>('node.retryHandoff', { task_id, target }),
  dismissHandoff: (node_id: string) => call<void>('node.dismissHandoff', { node_id }),
  getSessionHistory: (input: SessionHistoryInput) =>
    call<SessionHistoryPage>('node.sessionHistory', { ...input }),
  getSessionSources: (input: SessionSourcesInput) =>
    call<SessionSources>('node.sessionSources', { ...input }),
  returnHandoff: (input: HandoffReturnInput) =>
    call<HandoffReturnResult>('node.returnHandoff', { ...input }),
  getNativeCommands: (input: NativeCatalogInput) =>
    call<NativeCatalog>('node.nativeCommands', { ...input }),
  sendNativeCommand: (input: NativeCommandInput) =>
    call<NativeCommandResult>('node.nativeCommand', { ...input }),
  dismissInteraction: (node_id: string) => call<void>('node.dismissInteraction', { node_id }),
  markNodeRead: (task_id: string, node_id: string) =>
    call<void>('node.markRead', { task_id, node_id }),
  sendMessage: (input: Record<string, unknown>) =>
    call<MessageDeliveryResult[]>('message.send', input),
  listUnconfirmedMessages: (input: { nodeId?: string; taskId?: string }) =>
    call<UnconfirmedUserMessage[]>('message.unconfirmed', { ...input }),
  resendMessage: (messageId: string) =>
    call<MessageDeliveryResult>('message.resend', { messageId }),
  dismissMessage: (messageId: string) => call<{ ok: true }>('message.dismiss', { messageId }),
  steerQueuedMessage: (input: { messageId: string }) =>
    call<SteerQueuedResult>('message.steerQueued', { ...input }),
  interruptNode: (task_id: string, target: string) =>
    call<NodeInterruptResult[]>('node.interrupt', { task_id, target }),
  sendModelCommand: (task_id: string, node_id: string, model: string) =>
    call<void>('node.sendModelCommand', { task_id, node_id, model }),
})

const createTerminalPresetApi = (call: KernelRpcCall) => ({
  terminalResize: (node_id: string, cols: number, rows: number, settled = true) =>
    call<unknown>('terminal.resize', { node_id, cols, rows, settled }),
  terminalHistory: (node_id: string) => call<TerminalSnapshot>('terminal.history', { node_id }),
  upsertPreset: (input: CommandPresetInput) => call<CommandPreset>('preset.upsert', { ...input }),
  deletePreset: (id: string) => call<void>('preset.delete', { id }),
  listPresets: (input?: { refresh?: boolean }) =>
    call<CommandPreset[]>('preset.list', input?.refresh ? { refresh: true } : {}),
  installPreset: (id: string, action?: CliInstallAction) =>
    call<CliInstallJob>('preset.install', action ? { id, action } : { id }),
  listPresetInstalls: () => call<CliInstallJob[]>('preset.installStatus', {}),
  listModels: (id: string) => call<PresetModelsResult>('preset.models', { id }),
  getSkillStatus: () => call<SkillStatus>('skill.status', {}),
  installSkill: () => call<SkillStatus>('skill.install', {}),
})

const createSettingsApi = ({ call, onUiSettingsChanged }: KernelHttpApiDeps) => ({
  getSettings: () => call<RecoverySettings>('settings.get', {}),
  updateSettings: (settings: Partial<RecoverySettings>) =>
    call<RecoverySettings>('settings.update', { ...pickRecoverySettings(settings) }),
  getUiSettings: () => call<UiSettings>('uiSettings.get', {}),
  updateUiSettings: async (settings: Partial<UiSettings>) => {
    const result = await call<UiSettings>('uiSettings.update', { ...settings })
    if (result && typeof result === 'object') onUiSettingsChanged(result)
    return result
  },
  getNodeViews: () => call<NodeViewMap>('nodeViews.get', {}),
  setNodeView: (node_id: string, view: NodeViewKind | null) =>
    call<NodeViewMap>('nodeViews.update', { node_id, view }),
})

const createChatDiffApi = (call: KernelRpcCall) => ({
  subscribeChat: (node_id: string) => call<ChatSubscribeResult>('chat.subscribe', { node_id }),
  unsubscribeChat: (node_id: string) => call<{ ok: boolean }>('chat.unsubscribe', { node_id }),
  getChatHistory: (node_id: string, before_seq?: number, limit?: number) =>
    call<ChatHistoryPage>('chat.history', { node_id, before_seq, limit }),
  syncChatDraft: (node_id: string, has_draft: boolean) =>
    call<{ ok: boolean }>('chat.draftSync', { node_id, has_draft }),
  reconcileChatDrafts: (node_ids: string[]) =>
    call<{ ok: boolean }>('chat.draftReconcile', { node_ids }),
  getNodeDiffSummary: (node_id: string, mode?: DiffMode, force?: boolean) =>
    call<NodeDiffSummary>('node.diffSummary', { node_id, mode, force }),
  getNodeDiffFile: (node_id: string, path: string, mode?: DiffMode) =>
    call<NodeDiffFilePatch>('node.diffFile', { node_id, path, mode }),
  listNodeFiles: (node_id: string) => call<NodeFileListResult>('node.listFiles', { node_id }),
})

const createRecoveryReportApi = (call: KernelRpcCall) => ({
  getRecoveryStatus: () => call<RecoveryStatus>('recovery.status', {}),
  cancelRecovery: () => call<RecoveryStatus>('recovery.cancel', {}),
  retryFailedRecovery: () => call<RecoveryStatus>('recovery.retryFailed', {}),
  dismissRecovery: () => call<RecoveryStatus>('recovery.dismiss', {}),
  listReports: (taskId: string) =>
    call<{ items: UserReport[]; lastReadAt: number | null }>('report.list', { taskId }),
  deleteReport: (reportId: string) => call<void>('report.delete', { reportId }),
  markReportsRead: (taskId: string, readAt?: number) =>
    call<void>('report.markRead', readAt === undefined ? { taskId } : { taskId, readAt }),
})

const createLlmVoiceApi = (call: KernelRpcCall) => ({
  getLlmConfig: () => call<LlmConfigView>('llm.getConfig', {}),
  updateLlmConfig: (patch: LlmConfigPatch) => call<LlmConfigView>('llm.updateConfig', { ...patch }),
  testLlmConnection: (input?: LlmTestInput) =>
    call<LlmTestResult>('llm.testConnection', { ...input }),
  getVoiceSettings: () => call<VoiceSettingsView>('voice.getSettings', {}),
  updateVoiceSettings: (patch: VoiceSettingsPatch) =>
    call<VoiceSettingsView>('voice.updateSettings', { ...patch }),
  polishVoiceTranscript: (input: VoicePolishInput, signal?: AbortSignal) =>
    call<VoicePolishResult>('voice.polish', { ...input }, signal ? { signal } : undefined),
  cancelVoicePolish: (requestId: string) =>
    call<{ cancelled: boolean }>('voice.cancelPolish', { request_id: requestId }),
})

/**
 * The 78 Kernel HTTP RPC members of `AgentStudioBridge` (77 pass-through routes + whitelisted
 * `settings.update`). Route names, payload keys, and camelCase→snake_case conversions match the
 * Kernel control RPC contract exactly; reports and user-message action routes keep camelCase keys.
 */
export const createKernelHttpApi = (deps: KernelHttpApiDeps) => ({
  ...createProjectTaskApi(deps.call),
  ...createNodeApi(deps.call),
  ...createTerminalPresetApi(deps.call),
  ...createSettingsApi(deps),
  ...createChatDiffApi(deps.call),
  ...createRecoveryReportApi(deps.call),
  ...createLlmVoiceApi(deps.call),
})

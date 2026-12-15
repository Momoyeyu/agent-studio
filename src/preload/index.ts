import { contextBridge, type IpcRendererEvent, ipcRenderer } from 'electron'
import { IPC } from '../shared/ipc.ts'
import type {
  AgentNode,
  ChatHistoryPage,
  ChatSubscribeResult,
  ClipboardImageResult,
  CommandPreset,
  CommandPresetInput,
  CreateProjectInput,
  CreateTaskInput,
  DaemonStatus,
  DiffMode,
  HandoffNodeInput,
  HandoffNodeResult,
  NodeDiffFilePatch,
  NodeDiffSummary,
  NodeHandoffState,
  NodeMovePosition,
  NodeViewKind,
  NodeViewMap,
  NotificationNavigatePayload,
  PresetModelsResult,
  Project,
  ProjectGitInfo,
  RecoverySettings,
  RecoveryStatus,
  RecruitInput,
  SkillStatus,
  StudioEvent,
  StudioSnapshot,
  Task,
  TerminalSnapshot,
  UiSettings,
  UpdateNodeSettingsInput,
  UserReport,
  WorktreeInspectResult,
} from '../shared/types.ts'

const invoke = <T>(channel: string, payload?: unknown): Promise<T> =>
  ipcRenderer.invoke(channel, payload) as Promise<T>

const api = {
  platform: process.platform,
  getSnapshot: () => invoke<StudioSnapshot>(IPC.SNAPSHOT),
  createProject: (input: CreateProjectInput) => invoke<Project>(IPC.PROJECT_CREATE, input),
  renameProject: (id: string, name: string) => invoke<void>(IPC.PROJECT_RENAME, { id, name }),
  deleteProject: (id: string) => invoke<void>(IPC.PROJECT_DELETE, { id }),
  getProjectGitInfo: (project_id: string) =>
    invoke<ProjectGitInfo>(IPC.PROJECT_GIT_INFO, { project_id }),
  inspectWorktrees: (task_id: string, node_ids?: string[]) =>
    invoke<WorktreeInspectResult>(IPC.WORKTREE_INSPECT, { task_id, node_ids }),
  createTask: (input: CreateTaskInput) =>
    invoke<{ task: Task; root: AgentNode }>(IPC.TASK_CREATE, input),
  renameTask: (id: string, name: string) => invoke<void>(IPC.TASK_RENAME, { id, name }),
  deleteTask: (id: string, cleanupWorktrees = false) =>
    invoke<void>(IPC.TASK_DELETE, { id, cleanup_worktrees: cleanupWorktrees }),
  recruit: (input: RecruitInput) => invoke<AgentNode>(IPC.NODE_RECRUIT, input),
  renameNode: (task_id: string, target: string, name: string) =>
    invoke<AgentNode>(IPC.NODE_RENAME, { task_id, target, name }),
  updateNodeSettings: (input: UpdateNodeSettingsInput) =>
    invoke<AgentNode>(IPC.NODE_UPDATE_SETTINGS, input),
  moveNode: (
    task_id: string,
    target: string,
    parent: string | null,
    position: NodeMovePosition = 'inside'
  ) =>
    invoke<{ task: Task; node: AgentNode; promoted_root: boolean; reordered_only: boolean }>(
      IPC.NODE_MOVE,
      {
        task_id,
        target,
        parent,
        position,
      }
    ),
  startNode: (task_id: string, target: string) =>
    invoke<AgentNode>(IPC.NODE_START, { task_id, target }),
  restartNode: (task_id: string, target: string, applyModelOverride = false) =>
    invoke<AgentNode>(IPC.NODE_RESTART, {
      task_id,
      target,
      apply_model_override: applyModelOverride,
    }),
  stopNode: (task_id: string, target: string) =>
    invoke<AgentNode>(IPC.NODE_STOP, { task_id, target }),
  deleteNode: (task_id: string, target: string, recursive = false, cleanupWorktrees = false) =>
    invoke<{ deleted_ids: string[] }>(IPC.NODE_DELETE, {
      task_id,
      target,
      recursive,
      cleanup_worktrees: cleanupWorktrees,
    }),
  setNodeSession: (task_id: string, target: string, session_id: string | null, restart = false) =>
    invoke<AgentNode>(IPC.NODE_SET_SESSION, { task_id, target, session_id, restart }),
  handoffNode: (input: HandoffNodeInput) => invoke<HandoffNodeResult>(IPC.NODE_SWITCH, input),
  retryHandoff: (task_id: string, target: string) =>
    invoke<NodeHandoffState>(IPC.NODE_RETRY_HANDOFF, { task_id, target }),
  dismissHandoff: (node_id: string) => invoke<void>(IPC.NODE_DISMISS_HANDOFF, { node_id }),
  dismissInteraction: (node_id: string) => invoke<void>(IPC.NODE_DISMISS_INTERACTION, { node_id }),
  markNodeRead: (task_id: string, node_id: string) =>
    invoke<void>(IPC.NODE_MARK_READ, { task_id, node_id }),
  sendMessage: (input: Record<string, unknown>) => invoke(IPC.MESSAGE_SEND, input),
  terminalInput: (node_id: string, data: string): Promise<void> => {
    ipcRenderer.send(IPC.TERMINAL_INPUT, { node_id, data })
    return Promise.resolve()
  },
  terminalComposing: (node_id: string, composing: boolean): Promise<void> => {
    ipcRenderer.send(IPC.TERMINAL_COMPOSING, { node_id, composing })
    return Promise.resolve()
  },
  terminalResize: (node_id: string, cols: number, rows: number) =>
    invoke(IPC.TERMINAL_RESIZE, { node_id, cols, rows }),
  terminalHistory: (node_id: string) => invoke<TerminalSnapshot>(IPC.TERMINAL_HISTORY, { node_id }),
  setActiveTerminal: (node_id: string | null) => invoke<void>(IPC.TERMINAL_SUBSCRIBE, { node_id }),
  upsertPreset: (input: CommandPresetInput) => invoke<CommandPreset>(IPC.PRESET_UPSERT, input),
  deletePreset: (id: string) => invoke<void>(IPC.PRESET_DELETE, { id }),
  listModels: (id: string) => invoke<PresetModelsResult>(IPC.PRESET_MODELS, { id }),
  getSkillStatus: () => invoke<SkillStatus>(IPC.SKILL_STATUS),
  installSkill: () => invoke<SkillStatus>(IPC.SKILL_INSTALL),
  getSettings: () => invoke<RecoverySettings>(IPC.SETTINGS_GET),
  updateSettings: (settings: Partial<RecoverySettings>) =>
    invoke<RecoverySettings>(IPC.SETTINGS_UPDATE, settings),
  getUiSettings: () => invoke<UiSettings>(IPC.UI_SETTINGS_GET),
  updateUiSettings: (settings: Partial<UiSettings>) =>
    invoke<UiSettings>(IPC.UI_SETTINGS_UPDATE, settings),
  getNodeViews: () => invoke<NodeViewMap>(IPC.NODE_VIEWS_GET),
  setNodeView: (node_id: string, view: NodeViewKind | null) =>
    invoke<NodeViewMap>(IPC.NODE_VIEWS_UPDATE, { node_id, view }),
  subscribeChat: (node_id: string) => invoke<ChatSubscribeResult>(IPC.CHAT_SUBSCRIBE, { node_id }),
  unsubscribeChat: (node_id: string) => invoke<{ ok: boolean }>(IPC.CHAT_UNSUBSCRIBE, { node_id }),
  getChatHistory: (node_id: string, before_seq?: number, limit?: number) =>
    invoke<ChatHistoryPage>(IPC.CHAT_HISTORY, { node_id, before_seq, limit }),
  getNodeDiffSummary: (node_id: string, mode?: DiffMode, force?: boolean) =>
    invoke<NodeDiffSummary>(IPC.NODE_DIFF_SUMMARY, { node_id, mode, force }),
  getNodeDiffFile: (node_id: string, path: string, mode?: DiffMode) =>
    invoke<NodeDiffFilePatch>(IPC.NODE_DIFF_FILE, { node_id, path, mode }),
  reportWindowFocus: (focused: boolean, visible: boolean): void => {
    ipcRenderer.send(IPC.WINDOW_FOCUS_STATE, { focused, visible })
  },
  onNotificationNavigate: (
    callback: (payload: NotificationNavigatePayload) => void
  ): (() => void) => {
    const listener = (_event: IpcRendererEvent, payload: NotificationNavigatePayload) =>
      callback(payload)
    ipcRenderer.on(IPC.NOTIFICATION_NAVIGATE, listener)
    return () => {
      ipcRenderer.removeListener(IPC.NOTIFICATION_NAVIGATE, listener)
    }
  },
  getAppInfo: () => invoke<{ version: string; platform: string }>(IPC.APP_INFO),
  onOpenSettings: (callback: () => void): (() => void) => {
    const listener = () => callback()
    ipcRenderer.on(IPC.SETTINGS_OPEN, listener)
    return () => {
      ipcRenderer.removeListener(IPC.SETTINGS_OPEN, listener)
    }
  },
  getRecoveryStatus: () => invoke<RecoveryStatus>(IPC.RECOVERY_GET_STATUS),
  cancelRecovery: () => invoke<RecoveryStatus>(IPC.RECOVERY_CANCEL),
  retryFailedRecovery: () => invoke<RecoveryStatus>(IPC.RECOVERY_RETRY_FAILED),
  dismissRecovery: () => invoke<RecoveryStatus>(IPC.RECOVERY_DISMISS),
  getDaemonStatus: () => invoke<DaemonStatus>(IPC.DAEMON_STATUS),
  stopAllBackgroundAgents: () => invoke<{ stopped: number }>(IPC.DAEMON_STOP_ALL),
  syncTheme: (theme: 'dark' | 'light') => invoke<void>(IPC.THEME_CHANGE, { theme }),
  pickDirectory: (input?: { title?: string; defaultPath?: string }) =>
    invoke<{ canceled: boolean; path?: string }>(IPC.DIALOG_PICK_DIR, input),
  openPath: (path: string) => invoke<string>(IPC.SHELL_OPEN_PATH, { path }),
  openExternal: (url: string) => invoke<boolean>(IPC.SHELL_OPEN_EXTERNAL, { url }),
  readClipboardImage: (input?: { taskId?: string | null }) =>
    invoke<ClipboardImageResult>(IPC.CLIPBOARD_READ_IMAGE, input),
  previewClipboardImage: (input: { filePath: string }) =>
    invoke<{ dataUrl: string | null }>(IPC.CLIPBOARD_PREVIEW_IMAGE, input),
  releaseClipboardImage: (input: { filePath: string }) =>
    invoke<boolean>(IPC.CLIPBOARD_RELEASE_IMAGE, input),
  listReports: (taskId: string) =>
    invoke<{ items: UserReport[]; lastReadAt: number | null }>(IPC.REPORT_LIST, { taskId }),
  deleteReport: (reportId: string) => invoke<void>(IPC.REPORT_DELETE, { reportId }),
  markReportsRead: (taskId: string) => invoke<void>(IPC.REPORT_MARK_READ, { taskId }),
  onEvent: (callback: (event: StudioEvent) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, payload: StudioEvent) => callback(payload)
    ipcRenderer.on(IPC.EVENT, listener)
    return () => {
      ipcRenderer.removeListener(IPC.EVENT, listener)
    }
  },
}

export type AgentStudioBridge = typeof api

contextBridge.exposeInMainWorld('agentStudio', api)

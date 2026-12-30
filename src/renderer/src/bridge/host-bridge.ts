import type { BadgePresentation } from '../../../shared/notifications/badge-presentation.ts'
import type {
  AgentNode,
  AppInfo,
  ChatHistoryPage,
  ChatSubscribeResult,
  CliInstallAction,
  CliInstallJob,
  ClipboardImageResult,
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
  NotificationNavigatePayload,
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
  StudioEvent,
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
import type { VoiceStartResult, VoiceStateEvent, VoiceTranscript } from '../../../shared/voice.ts'
import type { SteerQueuedResult } from '../components/chat/steer-queued.ts'

/** Sync host platform exposed to renderer code (matches `api.platform` on supported desktop OSes). */
export type HostPlatform = 'darwin' | 'win32' | 'linux'

/** Matches `NodeJS.Platform` without coupling renderer types to `@types/node`. */
export type AgentStudioPlatform =
  | 'aix'
  | 'android'
  | 'cygwin'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'netbsd'
  | 'openbsd'
  | 'sunos'
  | 'win32'

export type Unsubscribe = () => void

export const normalizeHostPlatform = (platform: string): HostPlatform => {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

export const detectHostPlatformFromUserAgent = (userAgent: string): HostPlatform => {
  if (/windows/i.test(userAgent)) return 'win32'
  if (/mac os x|macintosh|iphone|ipad|ipod/i.test(userAgent)) return 'darwin'
  return 'linux'
}

/** Renderer capability surface. */
export interface AgentStudioBridge {
  platform: AgentStudioPlatform
  getSnapshot: () => Promise<StudioSnapshot>
  createProject: (input: CreateProjectInput) => Promise<Project>
  renameProject: (id: string, name: string) => Promise<void>
  updateProject: (input: UpdateProjectInput) => Promise<Project>
  deleteProject: (id: string, deleteTasks?: boolean) => Promise<void>
  getProjectGitInfo: (project_id: string) => Promise<ProjectGitInfo>
  getDirGitInfo: (dir: string) => Promise<ProjectGitInfo>
  inspectWorktrees: (task_id: string, node_ids?: string[]) => Promise<WorktreeInspectResult>
  createTask: (input: CreateTaskInput) => Promise<{ task: Task; root: AgentNode }>
  renameTask: (id: string, name: string) => Promise<void>
  moveTask: (input: MoveTaskInput) => Promise<Task>
  setTaskPinned: (input: SetTaskPinnedInput) => Promise<Task>
  setTaskArchived: (input: SetTaskArchivedInput) => Promise<Task>
  deleteTask: (id: string, cleanupWorktrees?: boolean) => Promise<void>
  recruit: (input: RecruitInput) => Promise<AgentNode>
  renameNode: (task_id: string, target: string, name: string) => Promise<AgentNode>
  updateNodeSettings: (input: UpdateNodeSettingsInput) => Promise<AgentNode>
  moveNode: (
    task_id: string,
    target: string,
    parent: string | null
  ) => Promise<{ task: Task; node: AgentNode; promoted_root: boolean }>
  startNode: (task_id: string, target: string) => Promise<AgentNode>
  restartNode: (task_id: string, target: string) => Promise<AgentNode>
  deleteNode: (
    task_id: string,
    target: string,
    recursive?: boolean,
    cleanupWorktrees?: boolean
  ) => Promise<{ deleted_ids: string[] }>
  setNodeSession: (
    task_id: string,
    target: string,
    session_id: string | null,
    restart?: boolean
  ) => Promise<AgentNode>
  releaseSessionConflict: (task_id: string, target: string) => Promise<AgentNode>
  handoffNode: (input: HandoffNodeInput) => Promise<HandoffNodeResult>
  retryHandoff: (task_id: string, target: string) => Promise<NodeHandoffState>
  dismissHandoff: (node_id: string) => Promise<void>
  /** Newest-first keyset page of a node's session history (handoff, resume, clear, return). */
  getSessionHistory: (input: SessionHistoryInput) => Promise<SessionHistoryPage>
  /** Kernel-validated locations for one history entry; never file contents. */
  getSessionSources: (input: SessionSourcesInput) => Promise<SessionSources>
  /** Desktop-only one-step return to the latest handoff's previous session. */
  returnHandoff: (input: HandoffReturnInput) => Promise<HandoffReturnResult>
  /** Native launch options and commands of a node, each labelled by its source. */
  getNativeCommands: (input: NativeCatalogInput) => Promise<NativeCatalog>
  /** Types one guarded slash command into a node's live CLI; never auto-answers a picker. */
  sendNativeCommand: (input: NativeCommandInput) => Promise<NativeCommandResult>
  dismissInteraction: (node_id: string) => Promise<void>
  markNodeRead: (task_id: string, node_id: string) => Promise<void>
  sendMessage: (input: Record<string, unknown>) => Promise<MessageDeliveryResult[]>
  /** Failed direct user prompts from the last 24h, oldest-first (silent loss + write failures). */
  listUnconfirmedMessages: (input: {
    nodeId?: string
    taskId?: string
  }) => Promise<UnconfirmedUserMessage[]>
  /** Explicit user re-send of one failed user row; never called automatically. */
  resendMessage: (messageId: string) => Promise<MessageDeliveryResult>
  /** Clears a failed row's notice without claiming it was delivered. */
  dismissMessage: (messageId: string) => Promise<{ ok: true }>
  /** Explicit user promotion of one Studio-queued prompt to steer-now; never called automatically. */
  steerQueuedMessage: (input: { messageId: string }) => Promise<SteerQueuedResult>
  interruptNode: (task_id: string, target: string) => Promise<NodeInterruptResult[]>
  sendModelCommand: (task_id: string, node_id: string, model: string) => Promise<void>
  terminalInput: (node_id: string, data: string) => Promise<void>
  terminalComposing: (node_id: string, composing: boolean) => Promise<void>
  terminalResize: (
    node_id: string,
    cols: number,
    rows: number,
    settled?: boolean
  ) => Promise<unknown>
  terminalHistory: (node_id: string) => Promise<TerminalSnapshot>
  setActiveTerminal: (node_id: string | null) => Promise<void>
  upsertPreset: (input: CommandPresetInput) => Promise<CommandPreset>
  deletePreset: (id: string) => Promise<void>
  listPresets: (input?: { refresh?: boolean }) => Promise<CommandPreset[]>
  installPreset: (id: string, action?: CliInstallAction) => Promise<CliInstallJob>
  listPresetInstalls: () => Promise<CliInstallJob[]>
  listModels: (id: string) => Promise<PresetModelsResult>
  getSkillStatus: () => Promise<SkillStatus>
  installSkill: () => Promise<SkillStatus>
  getSettings: () => Promise<RecoverySettings>
  updateSettings: (settings: Partial<RecoverySettings>) => Promise<RecoverySettings>
  getUiSettings: () => Promise<UiSettings>
  updateUiSettings: (settings: Partial<UiSettings>) => Promise<UiSettings>
  getNodeViews: () => Promise<NodeViewMap>
  setNodeView: (node_id: string, view: NodeViewKind | null) => Promise<NodeViewMap>
  getLlmConfig: () => Promise<LlmConfigView>
  updateLlmConfig: (patch: LlmConfigPatch) => Promise<LlmConfigView>
  testLlmConnection: (input?: LlmTestInput) => Promise<LlmTestResult>
  getVoiceSettings: () => Promise<VoiceSettingsView>
  updateVoiceSettings: (patch: VoiceSettingsPatch) => Promise<VoiceSettingsView>
  polishVoiceTranscript: (
    input: VoicePolishInput,
    signal?: AbortSignal
  ) => Promise<VoicePolishResult>
  cancelVoicePolish: (requestId: string) => Promise<{ cancelled: boolean }>
  subscribeChat: (node_id: string) => Promise<ChatSubscribeResult>
  unsubscribeChat: (node_id: string) => Promise<{ ok: boolean }>
  getChatHistory: (node_id: string, before_seq?: number, limit?: number) => Promise<ChatHistoryPage>
  syncChatDraft: (node_id: string, has_draft: boolean) => Promise<{ ok: boolean }>
  reconcileChatDrafts: (node_ids: string[]) => Promise<{ ok: boolean }>
  getNodeDiffSummary: (
    node_id: string,
    mode?: DiffMode,
    force?: boolean
  ) => Promise<NodeDiffSummary>
  getNodeDiffFile: (node_id: string, path: string, mode?: DiffMode) => Promise<NodeDiffFilePatch>
  listNodeFiles: (node_id: string) => Promise<NodeFileListResult>
  reportWindowFocus: (focused: boolean, visible: boolean) => void
  onNotificationNavigate: (callback: (payload: NotificationNavigatePayload) => void) => Unsubscribe
  getAppInfo: () => Promise<AppInfo>
  onOpenSettings: (callback: () => void) => Unsubscribe
  getRecoveryStatus: () => Promise<RecoveryStatus>
  cancelRecovery: () => Promise<RecoveryStatus>
  retryFailedRecovery: () => Promise<RecoveryStatus>
  dismissRecovery: () => Promise<RecoveryStatus>
  syncTheme: (theme: 'dark' | 'light') => Promise<void>
  pickDirectory: (input?: {
    title?: string
    defaultPath?: string
  }) => Promise<{ canceled: boolean; path?: string }>
  openPath: (path: string) => Promise<string>
  openExternal: (url: string) => Promise<boolean>
  readClipboardImage: (input?: { taskId?: string | null }) => Promise<ClipboardImageResult>
  readClipboardText: () => Promise<string>
  previewClipboardImage: (input: { filePath: string }) => Promise<{ dataUrl: string | null }>
  releaseClipboardImage: (input: { filePath: string }) => Promise<boolean>
  listReports: (taskId: string) => Promise<{ items: UserReport[]; lastReadAt: number | null }>
  deleteReport: (reportId: string) => Promise<void>
  markReportsRead: (taskId: string, readAt?: number) => Promise<void>
  onEvent: (callback: (event: StudioEvent) => void) => Unsubscribe
  voiceGetState: () => Promise<VoiceStateEvent>
  voiceStart: () => Promise<VoiceStartResult>
  voiceStop: (sessionId: string) => Promise<VoiceTranscript>
  voiceCancel: (sessionId: string) => Promise<void>
  onVoiceState: (callback: (event: VoiceStateEvent) => void) => Unsubscribe
}

export interface HostNotificationRequest {
  batchId: string
  title: string
  body: string
  /** Best-known target at show time; Tauri persists it so clicks after WebView recreation still navigate. */
  payload?: NotificationNavigatePayload
}

/**
 * Click event from the native shell. Frozen contract (`00-index.md` §2.9): Tauri emits
 * `host://notification-navigate` with `NotificationNavigatePayload`; `batchId` is also accepted so
 * a host that only echoes `host_show_notification.batchId` still resolves the target at click time.
 */
export interface HostNotificationClick {
  payload?: NotificationNavigatePayload
  batchId?: string
}

/**
 * Native shell ports used by the Renderer-owned notification rules (on macOS close hides the WebView
 * instead of destroying it).
 * - `void` ports must swallow IPC rejections internally; `presentBadge` dedupes `flash` (`null` = no
 *   change), handles `badgeText === '99+'` (`badgeCount === 0`), and updates the native window title.
 * - Single UI navigation channel: payload clicks are delivered once via `api.onNotificationNavigate`
 *   (`host://notification-navigate` with `NotificationNavigatePayload`, §2.9); `onNotificationClick`
 *   only tells the controller to focus the window and sync focus state. Emit `{ batchId }` without
 *   `payload` only if the host cannot resolve the payload, in which case the controller resolves the
 *   target lazily at click time and emits it on `controller.onNavigate`.
 * - `onWindowFocusChange(true)` means focused AND visible (it cancels pending notification batches).
 * - `onUiSettingsChanged` must fire after `api.updateUiSettings` succeeds.
 */
export interface HostNotificationPorts {
  showNotification: (request: HostNotificationRequest) => void
  presentBadge: (presentation: BadgePresentation) => void
  focusMainWindow: () => void
  onNotificationClick: (callback: (click: HostNotificationClick) => void) => Unsubscribe
  onWindowFocusChange: (callback: (focusedAndVisible: boolean) => void) => Unsubscribe
  isUnfocused: () => boolean
  onUiSettingsChanged: (callback: (settings: UiSettings) => void) => Unsubscribe
}

export interface StudioHostBridge {
  readonly platform: HostPlatform
  readonly api: AgentStudioBridge
  readonly notifications: HostNotificationPorts
}

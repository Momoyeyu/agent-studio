import {
  AlertCircle,
  ArrowLeft,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  ChevronsUpDown,
  Copy,
  Ellipsis,
  FileText,
  FolderClosed,
  FolderOpen,
  Link2,
  Loader2,
  MessageCircleQuestion,
  MessageSquareWarning,
  Moon,
  Network,
  PanelRight,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Settings2,
  Square,
  Sun,
  Terminal,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button,
  ConfirmDialog,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  IconButton,
  Input,
  Modal,
  StatusDot,
  useToast,
} from '@/ui'
import { classifyExternalUrl } from '../../shared/ipc.ts'
import { formatShortSessionId, permissionModesForPreset } from '../../shared/presets.ts'
import type {
  AgentNode,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  SkillStatus,
} from '../../shared/types.ts'
import { api } from './api.ts'
import {
  HandoffDetailDialog,
  ProjectDialog,
  RecruitDialog,
  SwitchAgentDialog,
  TaskDialog,
} from './components/Dialogs.tsx'
import { BrandMark, CliIcon, RoleBadge } from './components/icons.tsx'
import { OrgTree } from './components/OrgTree.tsx'
import { RecoveryBanner } from './components/RecoveryBanner.tsx'
import { ReportsPanel } from './components/ReportsPanel.tsx'
import { SkillSyncBanner } from './components/SkillSyncBanner.tsx'
import { SettingsView } from './components/settings/SettingsView.tsx'
import {
  isSkillStartupPromptEnabled,
  isSkillSyncHealthy,
  type SettingsSectionId,
  SKILL_PROMPT_DISMISSED_KEY,
  serializeSkillStartupPromptEnabled,
} from './components/settings/settings-sections.ts'
import { TerminalView } from './components/TerminalView.tsx'
import {
  clampReportsPanelWidth,
  countUnreadReports,
  parseReportsPanelOpen,
  parseReportsPanelWidth,
  REPORTS_PANEL_DEFAULT_WIDTH,
  REPORTS_PANEL_OPEN_STORAGE_KEY,
  REPORTS_PANEL_WIDTH_STORAGE_KEY,
} from './reports-types.ts'
import { useStudioStore } from './store.ts'
import { useTheme } from './theme.ts'

const errorMessage = (err: unknown) => {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim()
}

const SIDEBAR_STORAGE_KEY = 'agent-studio-sidebar-width'
const RAIL_WIDTH = 56
const SETTINGS_SIDEBAR_WIDTH = 224
const SIDEBAR_DEFAULT_WIDTH = 276
const SIDEBAR_MIN_WIDTH = 220
const SIDEBAR_MAX_WIDTH = 440
const IS_MAC = api.platform === 'darwin'
const IS_WINDOWS = api.platform === 'win32'
const OPEN_IN_FILE_MANAGER_LABEL = IS_WINDOWS
  ? '在文件资源管理器中打开'
  : IS_MAC
    ? '在访达中打开'
    : '打开所在目录'

const clampSidebarWidth = (value: number) =>
  Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)))

const readStoredSidebarWidth = () => {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_STORAGE_KEY)
    if (!raw) return SIDEBAR_DEFAULT_WIDTH
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : SIDEBAR_DEFAULT_WIDTH
  } catch {
    return SIDEBAR_DEFAULT_WIDTH
  }
}

const readStoredReportsPanelWidth = () => {
  try {
    return parseReportsPanelWidth(window.localStorage.getItem(REPORTS_PANEL_WIDTH_STORAGE_KEY))
  } catch {
    return REPORTS_PANEL_DEFAULT_WIDTH
  }
}

const readStoredReportsPanelOpen = () => {
  try {
    return parseReportsPanelOpen(window.localStorage.getItem(REPORTS_PANEL_OPEN_STORAGE_KEY))
  } catch {
    return true
  }
}

const hasOpenOverlayLayer = () =>
  Boolean(
    document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]'
    )
  )

const focusWorkspaceTarget = (fallback: HTMLElement | null) => {
  const textareas = Array.from(document.querySelectorAll<HTMLElement>('.xterm-helper-textarea'))
  const visibleTextarea = textareas.find((el) => el.offsetParent !== null)
  ;(visibleTextarea ?? fallback)?.focus({ preventScroll: true })
}

const RenameValueDialog = ({
  title,
  initial,
  onClose,
  onSubmit,
}: {
  title: string
  initial: string
  onClose: () => void
  onSubmit: (value: string) => Promise<void>
}) => {
  const toast = useToast()
  const formId = useId()
  const inputId = useId()
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const composingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (composingRef.current || Date.now() - lastCompositionEndRef.current < 100) return
    if (!value.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(value.trim())
      toast.success(`${title}成功`)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!value.trim()}>
            保存
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit}>
        <Field label="名称" htmlFor={inputId} error={error}>
          <Input
            id={inputId}
            autoFocus
            placeholder="名称"
            value={value}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setValue(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
              lastCompositionEndRef.current = Date.now()
            }}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                (e.nativeEvent.isComposing ||
                  composingRef.current ||
                  e.keyCode === 229 ||
                  Date.now() - lastCompositionEndRef.current < 100)
              ) {
                e.preventDefault()
              }
            }}
          />
        </Field>
      </form>
    </Modal>
  )
}

const NodeActions = ({
  node,
  starting,
  onSwitchAgent,
  onStart,
  onDelete,
}: {
  node: AgentNode
  starting?: boolean
  onSwitchAgent: (node: AgentNode) => void
  onStart: (node: AgentNode) => void
  onDelete: (node: AgentNode) => void
}) => {
  const toast = useToast()
  const isLive = node.status === 'running' || node.status === 'idle' || node.status === 'starting'

  const run = (action: () => Promise<unknown>) => {
    void action().catch((err) => toast.error(errorMessage(err)))
  }

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(node.id)
      toast.success('已复制 Node ID')
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  return (
    <div className="titlebar-no-drag flex shrink-0 items-center gap-1">
      <IconButton size="md" tooltip="复制 Node ID" onClick={() => void copyId()}>
        <Copy />
      </IconButton>
      <IconButton
        size="md"
        tooltip={OPEN_IN_FILE_MANAGER_LABEL}
        onClick={() => run(() => api.openPath(node.cwd))}
      >
        <FolderOpen />
      </IconButton>
      <IconButton size="md" tooltip="接力" onClick={() => onSwitchAgent(node)}>
        <ArrowLeftRight />
      </IconButton>
      {isLive ? (
        <>
          <IconButton
            size="md"
            tooltip="重启"
            onClick={() => run(() => api.restartNode(node.task_id, node.id))}
          >
            <RotateCw />
          </IconButton>
          <IconButton
            size="md"
            tooltip="停止"
            onClick={() => run(() => api.stopNode(node.task_id, node.id))}
            className="hover:text-danger"
          >
            <Square />
          </IconButton>
        </>
      ) : (
        <IconButton size="md" tooltip="启动" disabled={starting} onClick={() => onStart(node)}>
          <Play />
        </IconButton>
      )}
      {node.parent_id !== null && (
        <>
          <div aria-hidden="true" className="mx-1 h-4 w-px bg-line" />
          <IconButton
            size="md"
            tooltip="删除节点"
            onClick={() => onDelete(node)}
            className="hover:text-danger"
          >
            <Trash2 />
          </IconButton>
        </>
      )}
    </div>
  )
}

const ProjectRailItem = ({
  project,
  active,
  onSelect,
  onRename,
  onDelete,
}: {
  project: Project
  active: boolean
  onSelect: () => void
  onRename: () => void
  onDelete: () => void
}) => (
  <ContextMenu>
    <ContextMenuTrigger asChild>
      <div className="relative flex items-center justify-center">
        <IconButton
          size="lg"
          active={active}
          tooltip={project.name}
          tooltipSide="right"
          aria-current={active ? 'page' : undefined}
          onClick={onSelect}
          className={cn(
            'h-10 w-10 rounded-xl text-[15px] font-semibold',
            active ? 'bg-selected text-ink' : 'bg-fill-1 text-muted hover:bg-fill-2 hover:text-ink'
          )}
        >
          {active && (
            <span
              aria-hidden="true"
              className="absolute top-1/2 -left-[14px] h-5 w-[3px] -translate-y-1/2 rounded-full bg-accent"
            />
          )}
          <span aria-hidden="true">{project.emoji ?? project.name.slice(0, 1).toUpperCase()}</span>
        </IconButton>
      </div>
    </ContextMenuTrigger>
    <ContextMenuContent>
      <ContextMenuItem icon={<Pencil />} onSelect={onRename}>
        重命名项目
      </ContextMenuItem>
      <ContextMenuItem icon={<Trash2 />} danger onSelect={onDelete}>
        删除项目
      </ContextMenuItem>
    </ContextMenuContent>
  </ContextMenu>
)

export const App = () => {
  const store = useStudioStore()
  const toast = useToast()
  const { theme, setTheme, toggleTheme } = useTheme()

  useEffect(() => {
    if (!IS_WINDOWS) return
    void api.syncTheme(theme).catch(() => undefined)
  }, [theme])
  const [showProject, setShowProject] = useState(false)
  const [showTask, setShowTask] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('general')
  const [settingsFormDirty, setSettingsFormDirty] = useState(false)
  const [pendingSettingsExit, setPendingSettingsExit] = useState<(() => void) | null>(null)
  const settingsGearRef = useRef<HTMLButtonElement | null>(null)
  const wasSettingsOpenRef = useRef(false)
  const [skillStatus, setSkillStatus] = useState<SkillStatus | null>(null)
  const [skillReminderEnabled, setSkillReminderEnabled] = useState(() => {
    try {
      return isSkillStartupPromptEnabled(window.localStorage.getItem(SKILL_PROMPT_DISMISSED_KEY))
    } catch {
      return true
    }
  })
  const [startingNodeId, setStartingNodeId] = useState<string | null>(null)
  const skillCheckedRef = useRef(false)
  const [recruitParent, setRecruitParent] = useState<AgentNode | null>(null)
  const [switchNode, setSwitchNode] = useState<AgentNode | null>(null)
  const [handoffDetailNodeId, setHandoffDetailNodeId] = useState<string | null>(null)
  const [retryingHandoffNodeId, setRetryingHandoffNodeId] = useState<string | null>(null)
  const [deleteNode, setDeleteNode] = useState<AgentNode | null>(null)
  const [renameProject, setRenameProject] = useState<Project | null>(null)
  const [deleteProject, setDeleteProject] = useState<Project | null>(null)
  const [renameTaskId, setRenameTaskId] = useState<string | null>(null)
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(readStoredSidebarWidth)
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const [reportsPanelWidth, setReportsPanelWidth] = useState(readStoredReportsPanelWidth)
  const [reportsPanelOpen, setReportsPanelOpen] = useState(readStoredReportsPanelOpen)
  const [resizingReportsPanel, setResizingReportsPanel] = useState(false)
  const stopResizeRef = useRef<(() => void) | null>(null)
  const stopReportsResizeRef = useRef<(() => void) | null>(null)
  const notifiedHandoffsRef = useRef(new Set<string>())
  const allNodesRef = useRef(store.nodes)
  allNodesRef.current = store.nodes

  useEffect(() => {
    return store.onHandoffEvent((handoff: NodeHandoffState) => {
      const key = `${handoff.id}:${handoff.status}`
      if (notifiedHandoffsRef.current.has(key)) return
      if (
        handoff.status !== 'delivered' &&
        handoff.status !== 'failed' &&
        handoff.status !== 'waiting_user'
      ) {
        return
      }
      notifiedHandoffsRef.current.add(key)
      const nodeName =
        allNodesRef.current.find((n) => n.id === handoff.node_id)?.name ?? handoff.node_id
      if (handoff.status === 'delivered') {
        toast.success(`接力提示已送达 ${nodeName}（${handoff.to_label}）`)
      } else if (handoff.status === 'waiting_user') {
        toast.info(
          `${nodeName} 正在等待终端确认${handoff.reason ? `（${handoff.reason}）` : ''}，确认后将自动发送接力`
        )
      } else if (handoff.status === 'failed') {
        toast.error(`${nodeName} 接力发送失败：${handoff.reason ?? '请重试'}`)
      }
    })
  }, [store.onHandoffEvent, toast])

  useEffect(() => {
    return store.onInteractionEscalated((interaction: NodeInteractionState) => {
      const nodeName =
        allNodesRef.current.find((n) => n.id === interaction.node_id)?.name ?? interaction.node_id
      const note = interaction.escalation_note?.replace(/\s+/g, ' ').trim()
      toast.info(`${nodeName} 需要你决策 · ${interaction.label}${note ? `：${note}` : ''}`, {
        duration: 6000,
      })
    })
  }, [store.onInteractionEscalated, toast])

  useEffect(() => {
    if (!store.ready || skillCheckedRef.current) return
    skillCheckedRef.current = true
    void api
      .getSkillStatus()
      .then(setSkillStatus)
      .catch(() => {
        // Non-fatal: Settings still allows manual installation.
      })
  }, [store.ready])

  const handleSkillReminderEnabledChange = useCallback((enabled: boolean) => {
    setSkillReminderEnabled(enabled)
    try {
      window.localStorage.setItem(
        SKILL_PROMPT_DISMISSED_KEY,
        serializeSkillStartupPromptEnabled(enabled)
      )
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [])

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(sidebarWidth))
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [sidebarWidth])

  useEffect(() => {
    try {
      window.localStorage.setItem(REPORTS_PANEL_WIDTH_STORAGE_KEY, String(reportsPanelWidth))
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [reportsPanelWidth])

  useEffect(() => {
    try {
      window.localStorage.setItem(REPORTS_PANEL_OPEN_STORAGE_KEY, reportsPanelOpen ? '1' : '0')
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [reportsPanelOpen])

  useEffect(
    () => () => {
      stopResizeRef.current?.()
      stopReportsResizeRef.current?.()
    },
    []
  )

  const startSidebarResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    stopResizeRef.current?.()
    const startX = e.clientX
    const startWidth = sidebarWidth
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    setResizingSidebar(true)

    const onMove = (event: PointerEvent) => {
      setSidebarWidth(clampSidebarWidth(startWidth + event.clientX - startX))
    }
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      setResizingSidebar(false)
      stopResizeRef.current = null
    }
    stopResizeRef.current = stop
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  const startReportsPanelResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    stopResizeRef.current?.()
    stopReportsResizeRef.current?.()
    const startX = e.clientX
    const startWidth = reportsPanelWidth
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    setResizingReportsPanel(true)

    const onMove = (event: PointerEvent) => {
      setReportsPanelWidth(clampReportsPanelWidth(startWidth - (event.clientX - startX)))
    }
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      setResizingReportsPanel(false)
      stopReportsResizeRef.current = null
    }
    stopReportsResizeRef.current = stop
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  const currentProject = store.projects.find((p) => p.id === store.selectedProjectId) ?? null
  const currentTask = store.tasks.find((t) => t.id === store.selectedTaskId) ?? null
  const currentNode = store.nodes.find((n) => n.id === store.selectedNodeId) ?? null
  const currentTaskId = currentTask?.id ?? null
  const unreadReportsCount = useMemo(
    () => countUnreadReports(store.reports, store.reportsLastReadAt),
    [store.reports, store.reportsLastReadAt]
  )
  const markReportsRead = store.markReportsRead
  const refreshReports = store.refreshReports

  const markCurrentReportsRead = useCallback(() => {
    if (!reportsPanelOpen || !currentTaskId) return
    if (countUnreadReports(store.reports, store.reportsLastReadAt) === 0) return
    void markReportsRead(currentTaskId)
  }, [reportsPanelOpen, currentTaskId, store.reports, store.reportsLastReadAt, markReportsRead])

  useEffect(() => {
    if (!reportsPanelOpen || !currentTaskId) return
    void refreshReports(currentTaskId)
  }, [reportsPanelOpen, currentTaskId, refreshReports])

  useEffect(() => {
    if (!reportsPanelOpen || !currentTaskId) return
    if (document.visibilityState === 'visible' && document.hasFocus()) {
      markCurrentReportsRead()
    }
  }, [reportsPanelOpen, currentTaskId, markCurrentReportsRead])

  useEffect(() => {
    if (!currentTaskId) return
    const onWindowFocus = () => {
      if (document.visibilityState !== 'visible') return
      void refreshReports(currentTaskId)
      if (reportsPanelOpen && document.hasFocus()) markCurrentReportsRead()
    }
    window.addEventListener('focus', onWindowFocus)
    document.addEventListener('visibilitychange', onWindowFocus)
    return () => {
      window.removeEventListener('focus', onWindowFocus)
      document.removeEventListener('visibilitychange', onWindowFocus)
    }
  }, [currentTaskId, reportsPanelOpen, refreshReports, markCurrentReportsRead])

  const handleOpenReportLink = useCallback((url: string) => {
    if (!classifyExternalUrl(url)) return
    void api.openExternal(url).catch(() => undefined)
  }, [])

  const openSettings = useCallback((section: SettingsSectionId = 'general') => {
    setPendingSettingsExit(null)
    setSettingsSection(section)
    setSettingsOpen(true)
  }, [])

  const closeSettings = useCallback(() => {
    setSettingsFormDirty(false)
    setSettingsOpen(false)
  }, [])

  const requestCloseSettings = useCallback(
    (afterClose?: () => void) => {
      if (settingsFormDirty) {
        setPendingSettingsExit(() => () => {
          closeSettings()
          afterClose?.()
        })
        return
      }
      closeSettings()
      afterClose?.()
    },
    [settingsFormDirty, closeSettings]
  )

  const toggleSettings = useCallback(() => {
    if (settingsOpen) requestCloseSettings()
    else openSettings('general')
  }, [settingsOpen, requestCloseSettings, openSettings])

  const handleResetLayout = useCallback(() => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    setReportsPanelWidth(REPORTS_PANEL_DEFAULT_WIDTH)
    toast.success('已恢复默认面板宽度')
  }, [toast])

  useEffect(() => {
    return api.onOpenSettings(() => toggleSettings())
  }, [toggleSettings])

  useEffect(() => {
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        (event.key !== ',' && event.code !== 'Comma')
      ) {
        return
      }
      if (!settingsOpen && hasOpenOverlayLayer()) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) toggleSettings()
    }
    window.addEventListener('keydown', onKeyDownCapture, true)
    return () => window.removeEventListener('keydown', onKeyDownCapture, true)
  }, [settingsOpen, toggleSettings])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!settingsOpen || event.key !== 'Escape' || event.defaultPrevented) return
      if (hasOpenOverlayLayer()) return
      event.preventDefault()
      requestCloseSettings()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen, requestCloseSettings])

  useEffect(() => {
    if (wasSettingsOpenRef.current && !settingsOpen) {
      focusWorkspaceTarget(settingsGearRef.current)
    }
    wasSettingsOpenRef.current = settingsOpen
  }, [settingsOpen])

  const reportsToggle = currentTask ? (
    <div className="relative shrink-0">
      <IconButton
        size="sm"
        active={reportsPanelOpen}
        tooltip={
          reportsPanelOpen
            ? '收起关键汇报'
            : unreadReportsCount > 0
              ? `展开关键汇报（${unreadReportsCount} 条未读）`
              : '展开关键汇报'
        }
        aria-label={unreadReportsCount > 0 ? `关键汇报，${unreadReportsCount} 条未读` : '关键汇报'}
        aria-expanded={reportsPanelOpen}
        aria-controls="task-reports-panel"
        onClick={() => setReportsPanelOpen((open) => !open)}
      >
        <PanelRight />
      </IconButton>
      {unreadReportsCount > 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] leading-none font-semibold text-accent-ink ring-2 ring-app"
        >
          {unreadReportsCount > 99 ? '99+' : unreadReportsCount}
        </span>
      )}
    </div>
  ) : null
  const rootNode = store.nodes.find((n) => n.id === currentTask?.root_node_id) ?? null

  const currentPreset = currentNode
    ? store.presets.find((p) => p.id === currentNode.preset_id)
    : undefined
  const currentModeLabel = currentNode
    ? (permissionModesForPreset(currentPreset).find((m) => m.id === currentNode.mode)?.label ??
      currentNode.mode)
    : ''

  const isNodeLive =
    currentNode &&
    (currentNode.status === 'running' ||
      currentNode.status === 'idle' ||
      currentNode.status === 'starting')

  const currentHandoff = currentNode ? store.handoffs[currentNode.id] : undefined
  const currentInteraction = currentNode ? store.interactionsByNode[currentNode.id] : undefined
  const showInteractionBanner =
    Boolean(currentInteraction) &&
    (currentInteraction?.escalated_to_user === true || currentHandoff?.status !== 'waiting_user')

  const reportError = useCallback((err: unknown) => toast.error(errorMessage(err)), [toast])

  const startNodeWithFeedback = async (node: AgentNode) => {
    if (startingNodeId === node.id) return
    setStartingNodeId(node.id)
    try {
      const updated = await api.startNode(node.task_id, node.id)
      store.upsertNode(updated)
      const live =
        updated.status === 'running' || updated.status === 'idle' || updated.status === 'starting'
      if (!live) {
        toast.error(
          `启动失败：${updated.name} 当前状态为 ${updated.status}${
            updated.exit_code !== null ? ` (code ${updated.exit_code})` : ''
          }`
        )
      }
    } catch (err) {
      reportError(err)
    } finally {
      setStartingNodeId((prev) => (prev === node.id ? null : prev))
    }
  }
  const showSkillDot = skillStatus !== null && !isSkillSyncHealthy(skillStatus)

  return (
    <div className="flex h-full flex-col bg-app text-ink">
      <header className="titlebar-drag flex h-[48px] shrink-0 items-center border-b border-line bg-panel">
        {settingsOpen ? (
          <>
            <div
              className={cn(
                'flex h-full shrink-0 items-center border-r border-line pr-3',
                IS_MAC ? 'pl-[86px]' : 'pl-3.5'
              )}
              style={{ width: RAIL_WIDTH + SETTINGS_SIDEBAR_WIDTH }}
            >
              <Button
                variant="ghost"
                size="sm"
                onClick={() => requestCloseSettings()}
                className="titlebar-no-drag -ml-1.5 gap-1.5 px-2.5 text-[14px] font-semibold text-ink hover:bg-fill-2"
              >
                <ArrowLeft />
                设置
              </Button>
            </div>
            <div
              className={cn(
                'flex h-full min-w-0 flex-1 items-center justify-end gap-3 bg-app pl-4',
                IS_WINDOWS ? 'pr-[140px]' : 'pr-4'
              )}
            >
              <Button
                variant="secondary"
                size="sm"
                onClick={() => requestCloseSettings()}
                className="titlebar-no-drag"
              >
                完成
              </Button>
            </div>
          </>
        ) : (
          <>
            <div
              className={cn(
                'flex h-full shrink-0 items-center gap-1.5 border-r border-line pr-2.5',
                IS_MAC ? 'pl-[86px]' : 'pl-3.5'
              )}
              style={{ width: RAIL_WIDTH + sidebarWidth }}
            >
              {currentProject ? (
                <>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label="切换任务"
                        title={`${currentProject.name} / ${currentTask?.name ?? '选择任务'}`}
                        className="titlebar-no-drag h-8 min-w-0 flex-1 justify-between gap-2 px-2.5 text-[13.5px] font-medium text-ink hover:bg-fill-2"
                      >
                        <span className="truncate">{currentTask?.name ?? '选择任务'}</span>
                        <ChevronsUpDown className="text-faint" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-[228px]">
                      <DropdownMenuLabel className="truncate">
                        {currentProject.name}
                      </DropdownMenuLabel>
                      {store.tasks.length === 0 && (
                        <DropdownMenuItem disabled>无任务</DropdownMenuItem>
                      )}
                      {store.tasks.map((t) => (
                        <DropdownMenuItem key={t.id} onSelect={() => store.setSelectedTaskId(t.id)}>
                          <span className="flex w-full items-center justify-between gap-2">
                            <span className="truncate">{t.name}</span>
                            {t.id === currentTask?.id && (
                              <Check className="h-4 w-4 shrink-0 text-accent" />
                            )}
                          </span>
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem icon={<Plus />} onSelect={() => setShowTask(true)}>
                        新建任务
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <IconButton
                    size="sm"
                    tooltip="新建任务"
                    tooltipSide="bottom"
                    onClick={() => setShowTask(true)}
                    className="titlebar-no-drag shrink-0"
                  >
                    <Plus />
                  </IconButton>
                  {currentTask && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <IconButton
                          aria-label="任务操作"
                          size="sm"
                          tooltip="任务操作"
                          tooltipSide="bottom"
                          className="titlebar-no-drag shrink-0"
                        >
                          <Ellipsis />
                        </IconButton>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        <DropdownMenuItem
                          icon={<Pencil />}
                          onSelect={() => setRenameTaskId(currentTask.id)}
                        >
                          重命名任务
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          icon={<Trash2 />}
                          danger
                          onSelect={() => setDeleteTaskId(currentTask.id)}
                        >
                          删除任务
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </>
              ) : (
                <span className="flex min-w-0 items-center gap-2 truncate text-[14.5px] font-semibold tracking-tight text-ink">
                  <BrandMark size={20} />
                  <span className="truncate">Agent Studio</span>
                </span>
              )}
            </div>

            <div
              className={cn(
                'flex h-full min-w-0 flex-1 items-center justify-between gap-3 bg-app pl-4',
                IS_WINDOWS ? 'pr-[140px]' : 'pr-4'
              )}
            >
              {currentNode ? (
                <>
                  <div className="flex min-w-0 items-center gap-2.5">
                    <CliIcon
                      presetId={currentNode.preset_id}
                      presets={store.presets}
                      startupCommand={currentNode.startup_command}
                      size={20}
                    />
                    <span className="max-w-[220px] truncate text-[14.5px] font-semibold tracking-tight text-ink">
                      {currentNode.name}
                    </span>
                    <RoleBadge role={currentNode.role} size={14} />
                    <div className="flex min-w-0 items-center gap-1.5">
                      {currentNode.startup_command ? (
                        <span
                          title={currentNode.startup_command}
                          className="inline-flex max-w-[300px] items-center gap-1.5 truncate rounded-full bg-fill-1 px-2.5 py-0.5 font-mono text-[11.5px] text-muted"
                        >
                          <Terminal size={12} strokeWidth={1.85} className="shrink-0 text-accent" />
                          <span className="truncate">{currentNode.startup_command}</span>
                        </span>
                      ) : (
                        <>
                          <span className="shrink-0 rounded-full bg-fill-1 px-2.5 py-0.5 text-[12px] font-medium text-muted">
                            {currentPreset?.display_name ?? currentNode.preset_id}
                          </span>
                          {currentNode.model && (
                            <span className="max-w-[180px] truncate rounded-full bg-fill-1 px-2.5 py-0.5 font-mono text-[11.5px] text-muted">
                              {currentNode.model}
                            </span>
                          )}
                          <span className="shrink-0 rounded-full bg-fill-1 px-2.5 py-0.5 text-[12px] text-muted">
                            {currentModeLabel}
                          </span>
                        </>
                      )}
                      {currentNode.session_id && (
                        <button
                          type="button"
                          title={`已绑定会话 ${currentNode.session_id}（重启自动接续，点击复制）`}
                          onClick={() => {
                            void navigator.clipboard
                              .writeText(currentNode.session_id ?? '')
                              .then(() => toast.success('已复制 Session ID'))
                              .catch(reportError)
                          }}
                          className="titlebar-no-drag inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[11px] text-accent transition-opacity hover:opacity-85"
                        >
                          <Link2 size={11} strokeWidth={2} />
                          <span>{formatShortSessionId(currentNode.session_id)}</span>
                        </button>
                      )}
                    </div>
                    <StatusDot status={currentNode.status} size="md" />
                  </div>
                  <div className="titlebar-no-drag flex shrink-0 items-center gap-1.5">
                    <NodeActions
                      node={currentNode}
                      starting={startingNodeId === currentNode.id}
                      onSwitchAgent={setSwitchNode}
                      onStart={(node) => void startNodeWithFeedback(node)}
                      onDelete={setDeleteNode}
                    />
                    {reportsToggle}
                  </div>
                </>
              ) : (
                <>
                  <div className="min-w-0 flex-1 truncate text-[13px] font-medium text-faint">
                    {currentProject ? currentProject.name : 'Agent Studio'}
                  </div>
                  {reportsToggle && (
                    <div className="titlebar-no-drag flex shrink-0 items-center gap-1.5">
                      {reportsToggle}
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </header>

      <RecoveryBanner
        status={store.recoveryStatus}
        onCancel={store.cancelRecovery}
        onRetryFailed={store.retryFailedRecovery}
        onDismiss={store.dismissRecovery}
        onError={reportError}
      />
      <SkillSyncBanner
        status={skillReminderEnabled ? skillStatus : null}
        onStatusChange={setSkillStatus}
        onOpenSettings={() => openSettings('general')}
      />

      <div className="flex min-h-0 flex-1">
        <nav
          aria-label="项目"
          className="flex shrink-0 flex-col items-center justify-between border-r border-line bg-app pt-2.5 pb-3"
          style={{ width: RAIL_WIDTH }}
        >
          <div className="as-scroll flex min-h-0 w-full flex-1 flex-col items-center gap-2 overflow-y-auto px-2 pb-2">
            {store.projects.map((project) => (
              <ProjectRailItem
                key={project.id}
                project={project}
                active={!settingsOpen && project.id === store.selectedProjectId}
                onSelect={() => {
                  if (settingsOpen) {
                    requestCloseSettings(() => store.setSelectedProjectId(project.id))
                  } else {
                    store.setSelectedProjectId(project.id)
                  }
                }}
                onRename={() => setRenameProject(project)}
                onDelete={() => setDeleteProject(project)}
              />
            ))}
          </div>
          <div className="flex shrink-0 flex-col items-center gap-1.5 pt-2">
            <IconButton
              size="lg"
              tooltip="新建项目"
              tooltipSide="right"
              onClick={() => setShowProject(true)}
            >
              <Plus />
            </IconButton>
            <div aria-hidden="true" className="my-0.5 h-px w-6 bg-line" />
            <IconButton
              size="lg"
              tooltip={theme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
              tooltipSide="right"
              onClick={toggleTheme}
            >
              {theme === 'dark' ? <Sun /> : <Moon />}
            </IconButton>
            <div className="relative">
              <IconButton
                ref={settingsGearRef}
                size="lg"
                active={settingsOpen}
                aria-expanded={settingsOpen}
                tooltip={
                  showSkillDot
                    ? '设置（Skill / CLI 自动更新需处理）'
                    : IS_MAC
                      ? '设置（⌘,）'
                      : '设置（Ctrl+,）'
                }
                tooltipSide="right"
                onClick={toggleSettings}
              >
                <Settings2 />
              </IconButton>
              {showSkillDot && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-warning ring-2 ring-app"
                />
              )}
            </div>
          </div>
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1" hidden={settingsOpen} inert={settingsOpen}>
          <aside
            className="relative flex shrink-0 flex-col border-r border-line bg-panel"
            style={{ width: sidebarWidth }}
          >
            <div className="as-scroll flex min-h-0 flex-1 flex-col overflow-y-auto pb-3">
              {currentTask ? (
                <>
                  <div className="flex shrink-0 items-center justify-between px-3 py-2.5">
                    <span className="flex items-center gap-1.5 text-[12px] font-medium text-muted select-none">
                      <Network size={14} strokeWidth={1.75} className="text-faint" />
                      Agents
                      <span className="rounded-full bg-fill-2 px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted">
                        {store.nodes.length}
                      </span>
                    </span>
                    {rootNode && (
                      <IconButton
                        size="sm"
                        tooltip="招聘子节点"
                        tooltipSide="bottom"
                        onClick={() => setRecruitParent(rootNode)}
                        className="-my-1"
                      >
                        <UserPlus />
                      </IconButton>
                    )}
                  </div>
                  <OrgTree
                    nodes={store.nodes}
                    presets={store.presets}
                    interactionsByNode={store.interactionsByNode}
                    rootNodeId={currentTask.root_node_id}
                    selectedNodeId={store.selectedNodeId}
                    onSelect={store.selectNodeAndMarkRead}
                    onRecruit={setRecruitParent}
                    onSwitchAgent={setSwitchNode}
                    onRename={async (node, name) => {
                      await api.renameNode(node.task_id, node.id, name)
                    }}
                    onMove={async (node, target, position) => {
                      const result = await api.moveNode(node.task_id, node.id, target.id, position)
                      if (result.reordered_only) {
                        toast.success(`已调整 ${node.name} 的顺序`)
                      } else if (result.promoted_root) {
                        toast.success(`已将 ${target.name} 设为顶层 Boss，${node.name} 移至其下`)
                      } else {
                        const parentName =
                          position === 'inside'
                            ? target.name
                            : (store.nodes.find((n) => n.id === target.parent_id)?.name ??
                              target.name)
                        toast.success(`已将 ${node.name} 移至 ${parentName} 下`)
                      }
                    }}
                    onStart={(node) => {
                      void startNodeWithFeedback(node)
                    }}
                    onRestart={(node) => {
                      void api.restartNode(node.task_id, node.id).catch(reportError)
                    }}
                    onStop={(node) => {
                      void api.stopNode(node.task_id, node.id).catch(reportError)
                    }}
                    onDelete={setDeleteNode}
                  />
                </>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-3.5 px-6 py-8 text-center">
                  <div className="flex h-11 w-11 items-center justify-center rounded-[var(--as-radius-md)] border border-line bg-elevated text-muted">
                    <FolderClosed size={20} strokeWidth={1.75} />
                  </div>
                  <div className="space-y-1.5">
                    <p className="text-[14px] font-medium text-ink">
                      {currentProject ? '还没有任务' : '还没有项目'}
                    </p>
                    <p className="text-[13px] leading-relaxed text-muted">
                      {currentProject ? '创建任务以组建 Agent 团队' : '关联本地目录开始协作'}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => (currentProject ? setShowTask(true) : setShowProject(true))}
                  >
                    <Plus />
                    {currentProject ? '新建任务' : '新建项目'}
                  </Button>
                </div>
              )}
            </div>

            {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA window splitter requires a focusable vertical separator */}
            <div
              role="separator"
              aria-label="调整侧栏宽度"
              aria-orientation="vertical"
              aria-valuemin={SIDEBAR_MIN_WIDTH}
              aria-valuemax={SIDEBAR_MAX_WIDTH}
              aria-valuenow={sidebarWidth}
              tabIndex={0}
              onPointerDown={startSidebarResize}
              onDoubleClick={() => setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft') {
                  e.preventDefault()
                  setSidebarWidth((w) => clampSidebarWidth(w - 16))
                } else if (e.key === 'ArrowRight') {
                  e.preventDefault()
                  setSidebarWidth((w) => clampSidebarWidth(w + 16))
                } else if (e.key === 'Home') {
                  e.preventDefault()
                  setSidebarWidth(SIDEBAR_MIN_WIDTH)
                } else if (e.key === 'End') {
                  e.preventDefault()
                  setSidebarWidth(SIDEBAR_MAX_WIDTH)
                }
              }}
              className={cn(
                'absolute top-0 -right-0.5 z-30 h-full w-1 cursor-col-resize touch-none outline-none',
                'after:absolute after:inset-y-0 after:left-0.5 after:w-0.5 after:bg-transparent after:transition-colors',
                'hover:after:bg-accent/60 focus-visible:after:bg-accent',
                resizingSidebar && 'after:bg-accent'
              )}
            />
          </aside>

          <main className="relative flex min-w-0 flex-1 flex-col bg-terminal">
            {currentNode &&
              store.handoffs[currentNode.id] &&
              (() => {
                const handoff = store.handoffs[currentNode.id]
                if (!handoff) return null
                const isWorking = handoff.status === 'starting' || handoff.status === 'sending'
                const isWaiting = handoff.status === 'waiting_user'
                const isDelivered = handoff.status === 'delivered'
                const isFailed = handoff.status === 'failed'
                const statusText =
                  handoff.status === 'starting'
                    ? '正在等待新会话就绪，完成后自动注入接力提示…'
                    : handoff.status === 'sending'
                      ? '新会话已就绪，正在发送接力提示…'
                      : handoff.status === 'waiting_user'
                        ? `等待你在下方终端确认（${handoff.reason ?? '交互提示'}），确认后将自动发送接力`
                        : handoff.status === 'delivered'
                          ? '接力提示已送达新会话，请查看终端确认接续状态'
                          : `接力未自动送达：${handoff.reason ?? '请重试或手动复制提示词'}`

                return (
                  <div
                    data-handoff-banner={handoff.status}
                    className={cn(
                      'flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2 text-[12.5px]',
                      isDelivered
                        ? 'bg-success-soft/70 text-ink'
                        : isFailed
                          ? 'bg-danger-soft/80 text-ink'
                          : isWaiting
                            ? 'bg-panel text-ink'
                            : 'bg-accent-soft/45 text-ink'
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {isWorking ? (
                        <Loader2 size={14} className="shrink-0 animate-spin text-accent" />
                      ) : isWaiting ? (
                        <AlertCircle size={14} className="shrink-0 text-warning" />
                      ) : isDelivered ? (
                        <CheckCircle2 size={14} className="shrink-0 text-success" />
                      ) : (
                        <AlertCircle size={14} className="shrink-0 text-danger" />
                      )}
                      <span className="shrink-0 font-medium text-ink">
                        {handoff.from_label} → {handoff.to_label}
                      </span>
                      <span className="truncate text-muted" title={statusText}>
                        {statusText}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2.5 text-[12px]"
                        onClick={() => setHandoffDetailNodeId(currentNode.id)}
                      >
                        <FileText />
                        查看交接
                      </Button>
                      {(isFailed || isWaiting) && (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-7 px-2.5 text-[12px]"
                          loading={retryingHandoffNodeId === currentNode.id}
                          onClick={() => {
                            setRetryingHandoffNodeId(currentNode.id)
                            void api
                              .retryHandoff(currentNode.task_id, currentNode.id)
                              .catch((err) => toast.error(errorMessage(err)))
                              .finally(() =>
                                setRetryingHandoffNodeId((prev) =>
                                  prev === currentNode.id ? null : prev
                                )
                              )
                          }}
                        >
                          <RotateCw />
                          重试发送
                        </Button>
                      )}
                      {(isDelivered || isFailed) && (
                        <IconButton
                          size="xs"
                          tooltip="关闭提示"
                          onClick={() =>
                            void api.dismissHandoff(currentNode.id).catch(() => undefined)
                          }
                        >
                          <X />
                        </IconButton>
                      )}
                    </div>
                  </div>
                )
              })()}
            {currentNode &&
              currentInteraction &&
              showInteractionBanner &&
              (() => {
                const escalated = currentInteraction.escalated_to_user
                const note = currentInteraction.escalation_note?.replace(/\s+/g, ' ').trim()
                const titleText = escalated
                  ? `需要你决策 · ${currentInteraction.label}`
                  : `等待交互 · ${currentInteraction.label}`
                const detailText = escalated
                  ? note
                    ? `${note}（请直接在下方终端确认/回答，或回复上级）`
                    : '请直接在下方终端确认/回答，或回复上级'
                  : '（上级可代为处理，也可直接在终端操作）'

                return (
                  <div
                    data-interaction-banner={currentInteraction.kind}
                    data-interaction-escalated={escalated}
                    className={cn(
                      'flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-[12.5px]',
                      escalated
                        ? 'border-warning/25 bg-warning/10 text-ink'
                        : 'border-line bg-panel text-ink'
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {escalated ? (
                        <MessageSquareWarning
                          size={14}
                          strokeWidth={1.85}
                          className="shrink-0 text-warning"
                        />
                      ) : (
                        <MessageCircleQuestion
                          size={14}
                          strokeWidth={1.75}
                          className="shrink-0 text-muted"
                        />
                      )}
                      <span className="min-w-0 truncate font-medium text-ink" title={titleText}>
                        {escalated ? (
                          <>
                            <span className="text-warning">需要你决策</span>
                            <span className="text-faint"> · </span>
                            {currentInteraction.label}
                          </>
                        ) : (
                          titleText
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-muted" title={detailText}>
                        {detailText}
                      </span>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 shrink-0 px-2.5 text-[12px]"
                      aria-label="关闭交互提示"
                      onClick={() =>
                        void api
                          .dismissInteraction(currentNode.id)
                          .catch((err) => toast.error(errorMessage(err)))
                      }
                    >
                      <X />
                      关闭
                    </Button>
                  </div>
                )
              })()}
            <div className="relative min-h-0 flex-1">
              {currentNode ? (
                <>
                  <TerminalView
                    nodeId={currentNode.id}
                    nodes={store.nodes}
                    presets={store.presets}
                    projectRootDir={currentProject?.root_dir ?? null}
                    onTerminalData={store.onTerminalData}
                  />
                  {!isNodeLive && (
                    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-terminal/45 p-6 backdrop-blur-[1px]">
                      <div className="pointer-events-auto relative z-10 flex flex-col items-center gap-4 rounded-[var(--as-radius-lg)] border border-line bg-panel/95 px-6 py-5 text-center shadow-popover">
                        <p className="text-[13.5px] text-muted">
                          {currentNode.status === 'exited'
                            ? `进程已退出 (code ${currentNode.exit_code ?? 0})`
                            : 'Agent 尚未运行'}
                        </p>
                        <Button
                          variant="secondary"
                          loading={startingNodeId === currentNode.id}
                          onClick={() => void startNodeWithFeedback(currentNode)}
                        >
                          <Play />
                          启动 Agent
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-5 px-8 text-center">
                  {store.error ? (
                    <div className="max-w-[420px] space-y-2">
                      <h1 className="text-[18px] font-semibold tracking-tight text-ink">
                        连接失败
                      </h1>
                      <p className="text-[14px] leading-relaxed break-words text-muted">
                        {store.error}
                      </p>
                    </div>
                  ) : !store.ready ? (
                    <div className="flex flex-col items-center gap-3">
                      <BrandMark size={52} className="drop-shadow-sm" />
                      <div className="space-y-1.5">
                        <h1 className="text-[18px] font-semibold tracking-tight text-ink">
                          正在启动
                        </h1>
                        <p className="text-[14px] text-muted">正在连接本地内核…</p>
                      </div>
                    </div>
                  ) : !currentProject ? (
                    <>
                      <BrandMark size={56} className="drop-shadow-sm" />
                      <div className="max-w-[360px] space-y-2">
                        <h1 className="text-[18px] font-semibold tracking-tight text-ink">
                          开始协作
                        </h1>
                        <p className="text-[14px] leading-relaxed text-muted">
                          关联一个本地项目目录，组建你的 Agent 团队。
                        </p>
                      </div>
                      <Button onClick={() => setShowProject(true)}>
                        <Plus />
                        新建项目
                      </Button>
                    </>
                  ) : !currentTask ? (
                    <>
                      <div className="max-w-[360px] space-y-2">
                        <h1 className="text-[18px] font-semibold tracking-tight text-ink">
                          创建任务
                        </h1>
                        <p className="text-[14px] leading-relaxed text-muted">
                          每个任务拥有独立的组织树与工作区，也支持直接导入已有 CLI 会话。
                        </p>
                      </div>
                      <Button onClick={() => setShowTask(true)}>
                        <Plus />
                        新建任务
                      </Button>
                    </>
                  ) : (
                    <>
                      <div className="max-w-[360px] space-y-2">
                        <h1 className="text-[18px] font-semibold tracking-tight text-ink">
                          选择一个 Agent
                        </h1>
                        <p className="text-[14px] leading-relaxed text-muted">
                          在左侧组织树中选择节点以查看终端。
                        </p>
                      </div>
                      {rootNode && (
                        <Button onClick={() => setRecruitParent(rootNode)}>
                          <UserPlus />
                          招聘子节点
                        </Button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </main>

          {currentTask && reportsPanelOpen && (
            <ReportsPanel
              taskId={currentTask.id}
              reports={store.reports}
              nodes={store.nodes}
              presets={store.presets}
              loading={store.reportsLoading && store.reports.length === 0}
              width={reportsPanelWidth}
              resizing={resizingReportsPanel}
              onResizeStart={startReportsPanelResize}
              onWidthChange={setReportsPanelWidth}
              onResetWidth={() => setReportsPanelWidth(REPORTS_PANEL_DEFAULT_WIDTH)}
              onCollapse={() => setReportsPanelOpen(false)}
              onDeleteReport={store.deleteReport}
              onOpenLink={handleOpenReportLink}
            />
          )}
        </div>

        {settingsOpen && (
          <SettingsView
            section={settingsSection}
            onSectionChange={setSettingsSection}
            presets={store.presets}
            theme={theme}
            onThemeChange={setTheme}
            skillStatus={skillStatus}
            onSkillStatusChange={setSkillStatus}
            skillReminderEnabled={skillReminderEnabled}
            onSkillReminderEnabledChange={handleSkillReminderEnabledChange}
            reportsPanelOpen={reportsPanelOpen}
            onReportsPanelOpenChange={setReportsPanelOpen}
            onResetLayout={handleResetLayout}
            recoveryStatus={store.recoveryStatus}
            onRetryFailedRecovery={store.retryFailedRecovery}
            kernelReady={store.ready}
            onDirtyChange={setSettingsFormDirty}
          />
        )}
      </div>

      <ProjectDialog open={showProject} onOpenChange={setShowProject} />
      <TaskDialog
        open={showTask}
        onOpenChange={setShowTask}
        presets={store.presets}
        onCreate={async (input) => {
          if (!store.selectedProjectId) return
          const { task, root } = await api.createTask({
            project_id: store.selectedProjectId,
            ...input,
          })
          store.selectCreatedTask(task, root)
          toast.success(`已创建任务 ${task.name}`)
        }}
      />
      {pendingSettingsExit && (
        <ConfirmDialog
          title="放弃未保存的修改？"
          description="当前别名表单中有尚未保存的修改，离开设置页将丢失这些内容。"
          confirmLabel="放弃修改"
          cancelLabel="继续编辑"
          danger
          onClose={() => setPendingSettingsExit(null)}
          onConfirm={() => {
            const action = pendingSettingsExit
            setPendingSettingsExit(null)
            action()
          }}
        />
      )}

      {recruitParent && (
        <RecruitDialog
          parentName={recruitParent.name}
          presets={store.presets}
          defaultPresetId={recruitParent.preset_id}
          onClose={() => setRecruitParent(null)}
          onSubmit={async (input) => {
            const child = await api.recruit({
              task_id: recruitParent.task_id,
              parent_id: recruitParent.id,
              ...input,
            })
            store.selectNode(child.id)
            toast.success(`已招聘 ${child.name}`)
          }}
        />
      )}

      {switchNode && (
        <SwitchAgentDialog
          node={switchNode}
          presets={store.presets}
          onClose={() => setSwitchNode(null)}
          onSubmit={async (input) => {
            const result = await api.switchNode({
              task_id: switchNode.task_id,
              target: switchNode.id,
              ...input,
            })
            store.upsertNode(result.node)
            const targetPreset = store.presets.find((p) => p.id === result.node.preset_id)
            const targetLabel = result.node.startup_command
              ? '自定义指令'
              : (targetPreset?.display_name ?? result.node.preset_id)
            if (result.handoff_queued) {
              toast.info(
                `已将 ${switchNode.name} 接力至 ${targetLabel}，正在等待新会话就绪后发送交接说明`
              )
            } else {
              toast.success(
                input.restart
                  ? `已将 ${switchNode.name} 切换至 ${targetLabel}`
                  : `已保存 ${switchNode.name} 的配置`
              )
            }
          }}
        />
      )}

      {handoffDetailNodeId && store.handoffs[handoffDetailNodeId] && (
        <HandoffDetailDialog
          nodeName={
            store.nodes.find((n) => n.id === handoffDetailNodeId)?.name ?? handoffDetailNodeId
          }
          handoff={store.handoffs[handoffDetailNodeId]}
          onClose={() => setHandoffDetailNodeId(null)}
          onRetry={async () => {
            const target = store.handoffs[handoffDetailNodeId]
            if (!target) return
            await api.retryHandoff(target.task_id, target.node_id)
          }}
        />
      )}

      {deleteNode && (
        <ConfirmDialog
          title={`删除 ${deleteNode.name}`}
          description="将停止该节点（含其所有下级节点）并移除记录，不会删除工作目录中的文件。"
          confirmLabel="删除"
          cancelLabel="取消"
          onClose={() => setDeleteNode(null)}
          onConfirm={async () => {
            await api.deleteNode(deleteNode.task_id, deleteNode.id, true)
            toast.success(`已删除 ${deleteNode.name}`)
          }}
        />
      )}

      {renameProject && (
        <RenameValueDialog
          title="重命名项目"
          initial={renameProject.name}
          onClose={() => setRenameProject(null)}
          onSubmit={async (name) => {
            await api.renameProject(renameProject.id, name)
          }}
        />
      )}

      {deleteProject && (
        <ConfirmDialog
          title={`删除项目 ${deleteProject.name}`}
          description="将停止该项目下所有任务的 Agent 并移除记录，不会删除磁盘上的项目目录。"
          confirmLabel="删除"
          cancelLabel="取消"
          onClose={() => setDeleteProject(null)}
          onConfirm={async () => {
            await api.deleteProject(deleteProject.id)
            toast.success(`已删除项目 ${deleteProject.name}`)
          }}
        />
      )}

      {renameTaskId && currentTask && (
        <RenameValueDialog
          title="重命名任务"
          initial={currentTask.name}
          onClose={() => setRenameTaskId(null)}
          onSubmit={async (name) => {
            await api.renameTask(renameTaskId, name)
          }}
        />
      )}

      {deleteTaskId && (
        <ConfirmDialog
          title="删除任务"
          description="将停止该任务组织树中的所有 Agent 并移除记录。"
          confirmLabel="删除"
          cancelLabel="取消"
          onClose={() => setDeleteTaskId(null)}
          onConfirm={async () => {
            await api.deleteTask(deleteTaskId)
            toast.success('已删除任务')
          }}
        />
      )}
    </div>
  )
}

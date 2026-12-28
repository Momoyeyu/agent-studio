import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  RecoveryStatus,
  StudioSnapshot,
  Task,
} from '../../shared/types.ts'
import { api } from './api.ts'
import { onKernelReconnect } from './bridge/runtime.ts'
import { reconcileStoredChatDrafts, syncChatDraftsAfterReconnect } from './chat-draft-storage.ts'
import { ensureNotificationPermission } from './notification-permission.ts'
import { forgetChatNode } from './store-chat.ts'
import {
  applyCliInstallEvent,
  hydrateCliInstallJobs,
  rememberCliInstallPresetNames,
} from './store-cli-install.ts'
import {
  createListenerSet,
  createStoreCollections,
  type DraftRestoredPayload,
  dispatchStudioEvent,
  isNodeLiveStatus,
  type StoreCollections,
  type StoreEventHandlers,
  upsertNodeInCollections,
} from './store-events.ts'
import { rememberNodeDirectory } from './store-node-directory.ts'
import { bindPresetRefreshSink } from './store-presets.ts'
import { useReportsStore } from './store-reports.ts'
import { captureSnapshotStartRevisions } from './store-revisions.ts'
import {
  useScopedCollection,
  useSelectionActions,
  useSelectionMemory,
  useSelectionSync,
  useTaskProjections,
} from './store-selection.ts'
import { applySnapshotPatch, reconcileStudioSnapshot } from './store-snapshot.ts'
import {
  ensureUiSettingsLoaded,
  markWorkspaceHasTasks,
  useUiSettings,
} from './ui-settings-store.ts'

export interface StudioHydrateCallbacks {
  onReady: () => void
  onError: (message: string | null) => void
  onBootId: (bootId: string) => void
  onReconnectHydrated?: (tasks: Task[]) => void
}

export const subscribeToStudio = (
  collections: StoreCollections,
  handlers: StoreEventHandlers,
  recoveryRevRef: RefObject<number>,
  callbacks: StudioHydrateCallbacks
): (() => void) => {
  const { onReady, onError, onBootId, onReconnectHydrated } = callbacks
  let disposed = false
  // Overlapping initial/reconnect hydrations: only the newest request may apply its results.
  let hydrateSeq = 0
  const unsubscribe = api.onEvent((event) => {
    dispatchStudioEvent(collections, event, handlers)
  })
  const hydrate = (isReconnect: boolean) => {
    const seq = ++hydrateSeq
    const isStale = () => disposed || seq !== hydrateSeq
    const startRecoveryRev = recoveryRevRef.current
    void api
      .getRecoveryStatus()
      .then((status) => {
        if (isStale() || recoveryRevRef.current !== startRecoveryRev || !status) return
        handlers.setRecoveryStatus(status)
      })
      .catch(() => undefined)
    void hydrateCliInstallJobs()

    const startRev = captureSnapshotStartRevisions(collections.revisions, collections)
    api
      .getSnapshot()
      .then((snapshot: StudioSnapshot) => {
        if (isStale()) return
        const previousTasks = collections.tasks
        const patch = reconcileStudioSnapshot(
          collections,
          snapshot,
          startRev,
          handlers.notifyNodeLifecycle
        )
        applySnapshotPatch(patch, handlers)
        const retained = new Set(collections.tasks.map(({ id }) => id))
        handlers.pruneReportsForTasks(
          new Set(previousTasks.filter(({ id }) => !retained.has(id)).map(({ id }) => id))
        )
        const bootId = (snapshot as { kernel_boot_id?: unknown }).kernel_boot_id
        if (typeof bootId === 'string' && bootId) onBootId(bootId)
        handlers.syncPrunedMemory(collections.projects, collections.tasks, collections.nodes)
        onError(null)
        if (isReconnect) {
          syncChatDraftsAfterReconnect()
          onReconnectHydrated?.(collections.tasks)
        }
        onReady()
      })
      .catch((err: unknown) => {
        if (!isStale()) onError(err instanceof Error ? err.message : String(err))
      })
  }
  hydrate(false)
  // Direct-WS reconnect re-pulls snapshot + recovery with the same revision guards.
  const unsubscribeReconnect = onKernelReconnect(() => hydrate(true))
  const unbindPresetRefresh = bindPresetRefreshSink({
    captureToken: () => collections.revisions.presets,
    apply: (next, token) => {
      if (collections.revisions.presets !== token) return
      collections.revisions.presets += 1
      handlers.setPresets(next)
    },
  })

  return () => {
    disposed = true
    unsubscribe()
    unsubscribeReconnect()
    unbindPresetRefresh()
  }
}

const useRecoveryActions = (recoveryRevRef: RefObject<number>) => {
  const [recoveryStatus, setRecoveryStatus] = useState<RecoveryStatus | null>(null)

  const applyRecoveryResult = useCallback(
    (status: RecoveryStatus | undefined) => {
      if (status && typeof status.phase === 'string') {
        recoveryRevRef.current += 1
        setRecoveryStatus(status)
      }
    },
    [recoveryRevRef]
  )

  const cancelRecovery = useCallback(async () => {
    applyRecoveryResult(await api.cancelRecovery())
  }, [applyRecoveryResult])

  const retryFailedRecovery = useCallback(async () => {
    applyRecoveryResult(await api.retryFailedRecovery())
  }, [applyRecoveryResult])

  const dismissRecovery = useCallback(async () => {
    applyRecoveryResult(await api.dismissRecovery())
  }, [applyRecoveryResult])

  return {
    recoveryStatus,
    setRecoveryStatus,
    cancelRecovery,
    retryFailedRecovery,
    dismissRecovery,
  }
}

interface StudioSubscriptionOptions {
  syncPrunedMemory: StoreEventHandlers['syncPrunedMemory']
  pruneReportsForTasks: StoreEventHandlers['pruneReportsForTasks']
  refreshReports: StoreEventHandlers['refreshReports']
  onReconnectHydrated?: (tasks: Task[]) => void
}

const createStudioListeners = () => ({
  terminal: createListenerSet<[nodeId: string, data: string, endOffset: number, bootId?: string]>(),
  handoff: createListenerSet<[handoff: NodeHandoffState]>(),
  escalated: createListenerSet<[interaction: NodeInteractionState]>(),
  nodeLifecycle: createListenerSet<[nodeId: string, live: boolean | null]>(),
  draftRestored: createListenerSet<[payload: DraftRestoredPayload]>(),
  inputRejected: createListenerSet<[nodeId: string, message: string]>(),
})

const syncChatMembership = (syncPrunedMemory: StoreEventHandlers['syncPrunedMemory']) => {
  let knownNodeIds = new Set<string>()
  return (projects: Project[], tasks: Task[], nodes: AgentNode[]) => {
    syncPrunedMemory(projects, tasks, nodes)
    const taskIds = new Set(tasks.map(({ id }) => id))
    const nextNodeIds = new Set(
      nodes.filter((node) => taskIds.has(node.task_id)).map(({ id }) => id)
    )
    for (const id of knownNodeIds) {
      if (!nextNodeIds.has(id)) forgetChatNode(id)
    }
    knownNodeIds = nextNodeIds
  }
}

const useStudioSubscription = ({
  syncPrunedMemory,
  pruneReportsForTasks,
  refreshReports,
  onReconnectHydrated,
}: StudioSubscriptionOptions) => {
  const [projects, setProjects] = useState<Project[]>([])
  const [tasks, setTasks] = useState<Task[]>([])
  const [nodes, setNodes] = useState<AgentNode[]>([])
  const [presets, setPresets] = useState<CommandPreset[]>([])
  const [handoffs, setHandoffs] = useState<Record<string, NodeHandoffState>>({})
  const [interactionsByNode, setInteractionsByNode] = useState<
    Record<string, NodeInteractionState>
  >({})
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [kernelBootId, setKernelBootId] = useState<string | null>(null)

  const collectionsRef = useRef<StoreCollections>(createStoreCollections())
  const recoveryRevRef = useRef(0)
  const [listeners] = useState(createStudioListeners)
  const applyNodes = useCallback((next: AgentNode[]) => {
    rememberNodeDirectory(next)
    setNodes(next)
  }, [])
  const { recoveryStatus, setRecoveryStatus, ...recoveryActions } =
    useRecoveryActions(recoveryRevRef)

  useEffect(() => {
    const handlers: StoreEventHandlers = {
      setProjects,
      setTasks,
      setNodes: applyNodes,
      setPresets: (next) => {
        rememberCliInstallPresetNames(next)
        setPresets(next)
      },
      setHandoffs,
      setInteractions: setInteractionsByNode,
      setRecoveryStatus,
      bumpRecoveryRevision: () => {
        recoveryRevRef.current += 1
      },
      notifyCliInstall: applyCliInstallEvent,
      notifyHandoff: listeners.handoff.notify,
      notifyInteractionEscalated: listeners.escalated.notify,
      notifyTerminal: (nodeId, data, endOffset, bootId) => {
        if (bootId) setKernelBootId((prev) => (prev === bootId ? prev : bootId))
        listeners.terminal.notify(nodeId, data, endOffset, bootId)
      },
      notifyNodeLifecycle: listeners.nodeLifecycle.notify,
      notifyDraftRestored: listeners.draftRestored.notify,
      notifyInputRejected: listeners.inputRejected.notify,
      refreshReports,
      pruneReportsForTasks,
      syncPrunedMemory: syncChatMembership(syncPrunedMemory),
    }
    return subscribeToStudio(collectionsRef.current, handlers, recoveryRevRef, {
      onReady: () => setReady(true),
      onError: setError,
      onBootId: setKernelBootId,
      onReconnectHydrated,
    })
  }, [
    listeners,
    applyNodes,
    setRecoveryStatus,
    syncPrunedMemory,
    pruneReportsForTasks,
    refreshReports,
    onReconnectHydrated,
  ])

  return {
    ready,
    error,
    projects,
    tasks,
    nodes,
    presets,
    handoffs,
    interactionsByNode,
    recoveryStatus,
    kernelBootId,
    ...recoveryActions,
    onTerminalData: listeners.terminal.subscribe,
    onHandoffEvent: listeners.handoff.subscribe,
    onInteractionEscalated: listeners.escalated.subscribe,
    onNodeLifecycle: listeners.nodeLifecycle.subscribe,
    onDraftRestored: listeners.draftRestored.subscribe,
    onInputRejected: listeners.inputRejected.subscribe,
    notifyNodeLifecycle: listeners.nodeLifecycle.notify,
    collectionsRef,
    setTasks,
    setNodes: applyNodes,
  }
}

const matchesProject = (task: Task, projectId: string | null) => task.project_id === projectId
const matchesTask = (node: AgentNode, taskId: string | null) => node.task_id === taskId

export const useStudioStore = () => {
  const memory = useSelectionMemory()
  const [projectSelection, setSelectedProjectId] = useState<string | null | undefined>(undefined)
  const [taskSelection, setSelectedTaskId] = useState<string | null>(null)
  const [nodeSelection, setSelectedNodeId] = useState<string | null>(null)
  const selectedTaskIdRef = useRef<string | null>(null)

  const { pruneReportsForTasks, refreshReports, syncReportsAfterReconnect, ...reports } =
    useReportsStore(taskSelection)
  const handleReconnectHydrated = useCallback(
    (tasks: Task[]) => {
      syncReportsAfterReconnect(new Set(tasks.map((task) => task.id)), selectedTaskIdRef.current)
    },
    [syncReportsAfterReconnect]
  )
  const { collectionsRef, setTasks, setNodes, notifyNodeLifecycle, ...studio } =
    useStudioSubscription({
      syncPrunedMemory: memory.syncPrunedMemory,
      pruneReportsForTasks,
      refreshReports,
      onReconnectHydrated: handleReconnectHydrated,
    })
  const { ready, projects, tasks, nodes } = studio
  const { activeTasks, archivedTasks } = useTaskProjections(tasks)
  const activeTask = activeTasks.find(({ id }) => id === taskSelection)
  const selectedTaskId = activeTask?.id ?? null
  const selectedNodeId = activeTask ? nodeSelection : null
  selectedTaskIdRef.current = selectedTaskId
  const selectedProjectId = activeTask ? activeTask.project_id : (projectSelection ?? null)

  const { uiSettings, uiSettingsLoaded } = useUiSettings()

  useEffect(() => {
    if (!ready) return
    void reconcileStoredChatDrafts()
    void ensureUiSettingsLoaded().then(() => {
      if (tasks.length > 0) markWorkspaceHasTasks()
    })
  }, [ready, tasks.length])

  useEffect(() => {
    if (!ready || !uiSettingsLoaded) return
    void ensureNotificationPermission(uiSettings.desktop_notifications).catch(() => undefined)
  }, [ready, uiSettingsLoaded, uiSettings.desktop_notifications])

  const projectTasks = useScopedCollection(activeTasks, selectedProjectId, matchesProject)
  const taskNodes = useScopedCollection(nodes, selectedTaskId, matchesTask)
  const liveAgentCount = useMemo(
    () => nodes.reduce((count, node) => count + (isNodeLiveStatus(node) ? 1 : 0), 0),
    [nodes]
  )
  const selection = {
    projectId: projectSelection,
    taskId: taskSelection,
    nodeId: nodeSelection,
    setProjectId: setSelectedProjectId,
    setTaskId: setSelectedTaskId,
    setNodeId: setSelectedNodeId,
  }

  useSelectionSync(ready, projects, activeTasks, nodes, selection, memory)

  const actions = useSelectionActions(
    collectionsRef,
    selectedTaskIdRef,
    {
      setProjectId: setSelectedProjectId,
      setTaskId: setSelectedTaskId,
      setNodeId: setSelectedNodeId,
      setTasks,
      setNodes,
    },
    memory
  )

  const upsertNode = useCallback(
    (updated: AgentNode) => {
      setNodes(upsertNodeInCollections(collectionsRef.current, updated, notifyNodeLifecycle))
    },
    [collectionsRef, setNodes, notifyNodeLifecycle]
  )
  return {
    ...studio,
    allTasks: tasks,
    activeTasks,
    archivedTasks,
    allNodes: nodes,
    tasks: projectTasks,
    nodes: taskNodes,
    liveAgentCount,
    ...reports,
    refreshReports,
    selectedProjectId,
    selectedTaskId,
    selectedNodeId,
    ...actions,
    upsertNode,
  }
}

export type StudioStore = ReturnType<typeof useStudioStore>

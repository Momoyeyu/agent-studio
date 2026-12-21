import { useSyncExternalStore } from 'react'
import type {
  DiffCommentDraft,
  DiffMode,
  NodeDiffFilePatch,
  NodeDiffSummary,
} from '../../shared/diff-types.ts'
import type { AgentNode } from '../../shared/types.ts'
import { api } from './api.ts'
import { parseDiffPatch, relocateComment } from './components/diff/diff-comments.ts'

type DiffFileState =
  | { status: 'loading' }
  | { status: 'loaded'; patch: NodeDiffFilePatch }
  | { status: 'failed' }

interface DiffNodeState {
  mode: DiffMode
  summaries: Partial<Record<DiffMode, NodeDiffSummary>>
  loadingSummary: boolean
  summaryError: string | null
  selectedPath: string | null
  filesByMode: Partial<Record<DiffMode, ReadonlyMap<string, DiffFileState>>>
  comments: DiffCommentDraft[]
  sending: boolean
}

interface DiffStoreSnapshot {
  open: boolean
  byNode: Record<string, DiffNodeState>
}

const EMPTY_NODE_STATE: DiffNodeState = {
  mode: 'workspace',
  summaries: {},
  loadingSummary: false,
  summaryError: null,
  selectedPath: null,
  filesByMode: {},
  comments: [],
  sending: false,
}

const SUMMARY_TIMEOUT_MS = 15_000

let snapshot: DiffStoreSnapshot = { open: false, byNode: {} }
const listeners = new Set<() => void>()
const summaryRequests = new Map<string, symbol>()

const emit = (next: DiffStoreSnapshot) => {
  if (next === snapshot) return
  snapshot = next
  for (const listener of listeners) listener()
}

const getNodeState = (nodeId: string): DiffNodeState => snapshot.byNode[nodeId] ?? EMPTY_NODE_STATE

const patchNodeState = (nodeId: string, patch: Partial<DiffNodeState>) => {
  const current = getNodeState(nodeId)
  emit({ ...snapshot, byNode: { ...snapshot.byNode, [nodeId]: { ...current, ...patch } } })
}

const withTimeout = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('刷新超时')), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const selectSummaryPath = (
  summary: NodeDiffSummary | undefined,
  path: string | null
): string | null =>
  summary?.files.some((file) => file.path === path) ? path : (summary?.files[0]?.path ?? null)

const applyDiffSummary = (nodeId: string, mode: DiffMode, summary: NodeDiffSummary): void => {
  const current = getNodeState(nodeId)
  if (summary.stale || summary.error) {
    const hasPrevious = Boolean(current.summaries[mode] || summary.stale)
    const retained = current.summaries[mode] ?? summary
    patchNodeState(nodeId, {
      summaries: { ...current.summaries, [mode]: { ...retained, stale: hasPrevious } },
      selectedPath: selectSummaryPath(retained, current.selectedPath),
      loadingSummary: false,
      summaryError: hasPrevious ? '刷新失败，已保留上次结果' : '读取工作区改动失败',
    })
    return
  }
  const paths = new Set(summary.files.map((file) => file.path))
  const commentedPaths = new Set<string>()
  const comments = current.comments.map((comment) => {
    if (paths.has(comment.path)) {
      commentedPaths.add(comment.path)
      return comment
    }
    return comment.stale ? comment : { ...comment, stale: true }
  })
  patchNodeState(nodeId, {
    summaries: { ...current.summaries, [mode]: summary },
    filesByMode: { ...current.filesByMode, [mode]: undefined },
    selectedPath: selectSummaryPath(summary, current.selectedPath),
    loadingSummary: false,
    comments,
  })
  for (const path of commentedPaths) void loadDiffFile(nodeId, path, mode)
}

export const refreshDiffSummary = async (
  nodeId: string,
  mode: DiffMode = getNodeState(nodeId).mode,
  force = false
): Promise<void> => {
  const request = Symbol()
  summaryRequests.set(nodeId, request)
  const current = getNodeState(nodeId)
  patchNodeState(nodeId, {
    mode,
    selectedPath: selectSummaryPath(current.summaries[mode], current.selectedPath),
    loadingSummary: true,
    summaryError: null,
  })
  try {
    const summary = await withTimeout(
      api.getNodeDiffSummary(nodeId, mode, force),
      SUMMARY_TIMEOUT_MS
    )
    if (summaryRequests.get(nodeId) === request) applyDiffSummary(nodeId, mode, summary)
  } catch (err) {
    if (summaryRequests.get(nodeId) !== request) return
    const reason = err instanceof Error && err.message === '刷新超时' ? '刷新超时' : '刷新失败'
    const retained = getNodeState(nodeId).summaries[mode]
    patchNodeState(nodeId, {
      loadingSummary: false,
      summaryError: retained ? `${reason}，已保留上次结果` : reason,
    })
  } finally {
    if (summaryRequests.get(nodeId) === request) summaryRequests.delete(nodeId)
  }
}

export const ensureDiffSummary = (nodeId: string): void => {
  const state = getNodeState(nodeId)
  if (state.summaries[state.mode] || state.loadingSummary) return
  void refreshDiffSummary(nodeId, state.mode, false)
}

export const setDiffMode = (nodeId: string, mode: DiffMode): void => {
  const state = getNodeState(nodeId)
  if (state.mode === mode) return
  const summary = state.summaries[mode]
  if (!summary) {
    void refreshDiffSummary(nodeId, mode)
    return
  }
  summaryRequests.delete(nodeId)
  patchNodeState(nodeId, {
    mode,
    selectedPath: selectSummaryPath(summary, state.selectedPath),
    loadingSummary: false,
    summaryError: null,
  })
}

export const selectDiffFile = (nodeId: string, path: string): void => {
  patchNodeState(nodeId, { selectedPath: path })
}

export const loadDiffFile = async (nodeId: string, path: string, mode: DiffMode): Promise<void> => {
  const current = getNodeState(nodeId)
  const files = current.filesByMode[mode]
  const status = files?.get(path)?.status
  if (status === 'loaded' || status === 'loading') return
  const request: DiffFileState = { status: 'loading' }
  patchNodeState(nodeId, {
    filesByMode: { ...current.filesByMode, [mode]: new Map(files).set(path, request) },
  })
  let result: DiffFileState
  try {
    result = { status: 'loaded', patch: await api.getNodeDiffFile(nodeId, path, mode) }
  } catch {
    result = { status: 'failed' }
  }
  const latest = getNodeState(nodeId)
  const latestFiles = latest.filesByMode[mode]
  if (latestFiles?.get(path) !== request) return
  let comments = latest.comments
  if (latest.mode === mode && result.status === 'loaded' && comments.some((c) => c.path === path)) {
    const hunks = parseDiffPatch(result.patch.patch)
    comments = comments.map((c) => (c.path === path ? relocateComment(c, hunks) : c))
  }
  patchNodeState(nodeId, {
    filesByMode: { ...latest.filesByMode, [mode]: new Map(latestFiles).set(path, result) },
    comments,
  })
}

export const openDiffDrawer = (nodeId: string): void => {
  emit({ ...snapshot, open: true })
  ensureDiffSummary(nodeId)
}

export const closeDiffDrawer = (): void => {
  if (snapshot.open) emit({ ...snapshot, open: false })
}

export const toggleDiffDrawer = (nodeId: string): void => {
  if (snapshot.open) {
    closeDiffDrawer()
  } else {
    openDiffDrawer(nodeId)
  }
}

const setDiffComments = (nodeId: string, comments: DiffCommentDraft[]): void => {
  patchNodeState(nodeId, { comments })
}

export const addDiffComment = (nodeId: string, draft: DiffCommentDraft): void => {
  setDiffComments(nodeId, [...getNodeState(nodeId).comments, draft])
}

export const updateDiffComment = (
  nodeId: string,
  id: string,
  patch: Partial<DiffCommentDraft>
): void => {
  const next = getNodeState(nodeId).comments.map((c) => (c.id === id ? { ...c, ...patch } : c))
  setDiffComments(nodeId, next)
}

export const removeDiffComment = (nodeId: string, id: string): void => {
  setDiffComments(
    nodeId,
    getNodeState(nodeId).comments.filter((c) => c.id !== id)
  )
}

export const sendDiffMessage = async (
  nodeId: string,
  target: Pick<AgentNode, 'id' | 'task_id'>,
  body: string,
  sentComments?: readonly DiffCommentDraft[]
) => {
  if (getNodeState(nodeId).sending) return
  patchNodeState(nodeId, { sending: true })
  try {
    const results = await api.sendMessage({
      task_id: target.task_id,
      from_node_id: null,
      targets: [target.id],
      body,
      kind: 'user',
    })
    const result = results.find((delivery) => delivery.node_id === target.id)
    if (result?.delivery === 'delivered' && sentComments) {
      const sent = new Set(sentComments)
      setDiffComments(
        nodeId,
        getNodeState(nodeId).comments.filter((comment) => !sent.has(comment))
      )
    }
    return { result }
  } finally {
    patchNodeState(nodeId, { sending: false })
  }
}

export const handleDiffNodeStatusChange = (
  nodeId: string,
  prevStatus: string | undefined,
  nextStatus: string
): void => {
  if (!snapshot.open || prevStatus !== 'running' || nextStatus === 'running') return
  void refreshDiffSummary(nodeId, getNodeState(nodeId).mode, true)
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useDiffDrawerOpen = (): boolean => useSyncExternalStore(subscribe, () => snapshot.open)

export const useDiffStore = (nodeId: string | null | undefined) => {
  const state = useSyncExternalStore(subscribe, () => snapshot)
  const nodeState = nodeId ? (state.byNode[nodeId] ?? EMPTY_NODE_STATE) : EMPTY_NODE_STATE
  const summary = nodeState.summaries[nodeState.mode] ?? null
  const selectedFile = nodeState.selectedPath
    ? nodeState.filesByMode[nodeState.mode]?.get(nodeState.selectedPath)
    : undefined
  return {
    open: state.open,
    mode: nodeState.mode,
    summary,
    loadingSummary: nodeState.loadingSummary,
    summaryError: nodeState.summaryError ?? (summary?.stale ? '刷新失败，已保留上次结果' : null),
    selectedPath: nodeState.selectedPath,
    selectedPatch: selectedFile?.status === 'loaded' ? selectedFile.patch : null,
    selectedLoading: selectedFile?.status === 'loading',
    selectedError: selectedFile?.status === 'failed' ? '加载文件 Diff 失败' : null,
    comments: nodeState.comments,
    sending: nodeState.sending,
  }
}

export const peekDiffSummary = (nodeId: string): NodeDiffSummary | null => {
  const state = snapshot.byNode[nodeId]
  if (!state) return null
  return state.summaries[state.mode] ?? state.summaries.workspace ?? state.summaries.base ?? null
}

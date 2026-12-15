import { useSyncExternalStore } from 'react'
import type {
  DiffCommentDraft,
  DiffMode,
  NodeDiffFilePatch,
  NodeDiffSummary,
} from '../../shared/diff-types.ts'
import { api } from './api.ts'
import { parseDiffPatch, relocateComments } from './components/diff/diff-comments.ts'

export interface DiffNodeState {
  mode: DiffMode
  summaries: Partial<Record<DiffMode, NodeDiffSummary>>
  loadingSummary: boolean
  summaryError: string | null
  selectedPath: string | null
  patches: Record<string, NodeDiffFilePatch>
  loadingPaths: Record<string, boolean>
  patchErrors: Record<string, string | null>
  comments: DiffCommentDraft[]
}

export interface DiffStoreSnapshot {
  open: boolean
  byNode: Record<string, DiffNodeState>
}

const EMPTY_NODE_STATE: DiffNodeState = {
  mode: 'workspace',
  summaries: {},
  loadingSummary: false,
  summaryError: null,
  selectedPath: null,
  patches: {},
  loadingPaths: {},
  patchErrors: {},
  comments: [],
}

const SUMMARY_TIMEOUT_MS = 15_000

let snapshot: DiffStoreSnapshot = { open: false, byNode: {} }
const listeners = new Set<() => void>()
const summaryRequestSeq = new Map<string, number>()
const patchRequestSeq = new Map<string, number>()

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

const relocateNodeComments = async (nodeId: string, mode: DiffMode, summary: NodeDiffSummary) => {
  const state = getNodeState(nodeId)
  if (state.comments.length === 0) return
  const pathsWithComments = [...new Set(state.comments.map((c) => c.path))]
  const existingPaths = new Set(summary.files.map((f) => f.path))
  const hunksByPath = new Map<string, ReturnType<typeof parseDiffPatch>>()
  const nextPatches = { ...state.patches }
  await Promise.all(
    pathsWithComments.map(async (path) => {
      if (!existingPaths.has(path)) return
      try {
        const patch = await api.getNodeDiffFile(nodeId, path, mode)
        nextPatches[`${mode}:${path}`] = patch
        hunksByPath.set(path, parseDiffPatch(patch.patch))
      } catch {
        const cached = nextPatches[`${mode}:${path}`]
        if (cached) hunksByPath.set(path, parseDiffPatch(cached.patch))
      }
    })
  )
  const latest = getNodeState(nodeId)
  patchNodeState(nodeId, {
    patches: nextPatches,
    comments: relocateComments(latest.comments, hunksByPath),
  })
}

export const refreshDiffSummary = async (
  nodeId: string,
  mode: DiffMode = getNodeState(nodeId).mode,
  force = false
): Promise<void> => {
  const key = `${nodeId}:${mode}`
  const seq = (summaryRequestSeq.get(key) ?? 0) + 1
  summaryRequestSeq.set(key, seq)
  patchNodeState(nodeId, { mode, loadingSummary: true, summaryError: null })
  try {
    const summary = await withTimeout(
      api.getNodeDiffSummary(nodeId, mode, force),
      SUMMARY_TIMEOUT_MS
    )
    if (summaryRequestSeq.get(key) !== seq) return
    const current = getNodeState(nodeId)
    const selectedPath =
      current.selectedPath && summary.files.some((f) => f.path === current.selectedPath)
        ? current.selectedPath
        : (summary.files[0]?.path ?? null)
    patchNodeState(nodeId, {
      summaries: { ...current.summaries, [mode]: summary },
      selectedPath,
      loadingSummary: false,
    })
    void relocateNodeComments(nodeId, mode, summary)
  } catch (err) {
    if (summaryRequestSeq.get(key) !== seq) return
    const message =
      err instanceof Error && err.message === '刷新超时' ? '刷新超时' : '刷新失败，已保留上次结果'
    patchNodeState(nodeId, { loadingSummary: false, summaryError: message })
  }
}

export const ensureDiffSummary = (nodeId: string): void => {
  const state = getNodeState(nodeId)
  if (state.summaries[state.mode] || state.loadingSummary) return
  void refreshDiffSummary(nodeId, state.mode, false)
}

export const setDiffMode = (nodeId: string, mode: DiffMode): void => {
  const state = getNodeState(nodeId)
  patchNodeState(nodeId, { mode })
  if (!state.summaries[mode]) void refreshDiffSummary(nodeId, mode, false)
}

export const selectDiffFile = (nodeId: string, path: string): void => {
  const state = getNodeState(nodeId)
  patchNodeState(nodeId, { selectedPath: path })
  void loadDiffFile(nodeId, path, state.mode)
}

export const loadDiffFile = async (nodeId: string, path: string, mode: DiffMode): Promise<void> => {
  const key = `${nodeId}:${mode}:${path}`
  const cacheKey = `${mode}:${path}`
  if (getNodeState(nodeId).patches[cacheKey]) return
  const seq = (patchRequestSeq.get(key) ?? 0) + 1
  patchRequestSeq.set(key, seq)
  const current = getNodeState(nodeId)
  patchNodeState(nodeId, {
    loadingPaths: { ...current.loadingPaths, [cacheKey]: true },
    patchErrors: { ...current.patchErrors, [cacheKey]: null },
  })
  try {
    const patch = await api.getNodeDiffFile(nodeId, path, mode)
    if (patchRequestSeq.get(key) !== seq) return
    const latest = getNodeState(nodeId)
    patchNodeState(nodeId, {
      patches: { ...latest.patches, [cacheKey]: patch },
      loadingPaths: { ...latest.loadingPaths, [cacheKey]: false },
    })
  } catch {
    if (patchRequestSeq.get(key) !== seq) return
    const latest = getNodeState(nodeId)
    patchNodeState(nodeId, {
      loadingPaths: { ...latest.loadingPaths, [cacheKey]: false },
      patchErrors: { ...latest.patchErrors, [cacheKey]: '加载文件 Diff 失败' },
    })
  }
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

export const setDiffComments = (nodeId: string, comments: DiffCommentDraft[]): void => {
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

export const useDiffStore = (nodeId: string | null | undefined) => {
  const state = useSyncExternalStore(subscribe, () => snapshot)
  const nodeState = nodeId ? (state.byNode[nodeId] ?? EMPTY_NODE_STATE) : EMPTY_NODE_STATE
  const summary = nodeState.summaries[nodeState.mode] ?? null
  const selectedPatch = nodeState.selectedPath
    ? (nodeState.patches[`${nodeState.mode}:${nodeState.selectedPath}`] ?? null)
    : null
  const selectedLoading = nodeState.selectedPath
    ? nodeState.loadingPaths[`${nodeState.mode}:${nodeState.selectedPath}`] === true
    : false
  const selectedError = nodeState.selectedPath
    ? (nodeState.patchErrors[`${nodeState.mode}:${nodeState.selectedPath}`] ?? null)
    : null
  return {
    open: state.open,
    mode: nodeState.mode,
    summary,
    loadingSummary: nodeState.loadingSummary,
    summaryError: nodeState.summaryError,
    selectedPath: nodeState.selectedPath,
    selectedPatch,
    selectedLoading,
    selectedError,
    comments: nodeState.comments,
  }
}

export const peekDiffSummary = (nodeId: string): NodeDiffSummary | null => {
  const state = snapshot.byNode[nodeId]
  if (!state) return null
  return state.summaries[state.mode] ?? state.summaries.workspace ?? state.summaries.base ?? null
}

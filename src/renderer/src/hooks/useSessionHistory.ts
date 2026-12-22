import { useCallback, useEffect, useRef, useState } from 'react'
import { formatErrorMessage } from '@/ui'
import type {
  HandoffReturnEligibility,
  SessionHistoryEntry,
  SessionSources,
} from '../../../shared/session-history.ts'
import type { NodeHandoffState } from '../../../shared/types.ts'
import { api } from '../api.ts'
import {
  appendHistoryEntries,
  type ReturnAvailability,
  resolveHandoffReturn,
} from '../session-history-view.ts'

export interface SessionHistoryState {
  entries: SessionHistoryEntry[]
  nextBeforeSeq: number | null
  eligibility: HandoffReturnEligibility | null
  loading: boolean
  loadingMore: boolean
  error: string | null
}

const INITIAL_HISTORY: SessionHistoryState = {
  entries: [],
  nextBeforeSeq: null,
  eligibility: null,
  loading: true,
  loadingMore: false,
  error: null,
}

const historyError = (error: unknown) => `加载会话历史失败：${formatErrorMessage(error)}`

/**
 * Newest-first keyset pages. `refreshKey` re-reads the first page (which alone carries the
 * return eligibility); responses from a superseded read are dropped.
 */
export const useSessionHistory = (taskId: string, nodeId: string, refreshKey: unknown) => {
  const [state, setState] = useState(INITIAL_HISTORY)
  const generation = useRef(0)
  const cursor = useRef({ before: null as number | null, busy: false })

  const reload = useCallback(() => {
    const current = ++generation.current
    cursor.current = { before: null, busy: false }
    setState((prev) => ({ ...prev, loading: true, loadingMore: false, error: null }))
    api.getSessionHistory({ task_id: taskId, target: nodeId }).then(
      (page) => {
        if (generation.current !== current) return
        cursor.current.before = page.next_before_seq
        setState({
          ...INITIAL_HISTORY,
          entries: page.entries,
          nextBeforeSeq: page.next_before_seq,
          eligibility: page.return_eligibility ?? null,
          loading: false,
        })
      },
      (error) => {
        if (generation.current === current)
          setState((prev) => ({ ...prev, loading: false, error: historyError(error) }))
      }
    )
  }, [taskId, nodeId])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey re-reads the first page after a return attempt or a session change
  useEffect(() => {
    reload()
  }, [reload, refreshKey])

  const loadMore = useCallback(() => {
    const { before, busy } = cursor.current
    if (before === null || busy) return
    const current = generation.current
    cursor.current.busy = true
    setState((prev) => ({ ...prev, loadingMore: true, error: null }))
    api.getSessionHistory({ task_id: taskId, target: nodeId, before_seq: before }).then(
      (page) => {
        if (generation.current !== current) return
        cursor.current = { before: page.next_before_seq, busy: false }
        setState((prev) => ({
          ...prev,
          entries: appendHistoryEntries(prev.entries, page.entries),
          nextBeforeSeq: page.next_before_seq,
          loadingMore: false,
        }))
      },
      (error) => {
        if (generation.current !== current) return
        cursor.current.busy = false
        setState((prev) => ({ ...prev, loadingMore: false, error: historyError(error) }))
      }
    )
  }, [taskId, nodeId])

  return { ...state, reload, loadMore }
}

/** Return state for the handoff shown by the details panel; `null` until known or on failure. */
export const useHandoffReturnAvailability = (
  handoff: Pick<NodeHandoffState, 'task_id' | 'node_id' | 'segment_id' | 'status'>,
  refreshKey: unknown
): ReturnAvailability | null => {
  const { task_id: taskId, node_id: nodeId, segment_id: segmentId, status } = handoff
  const [result, setResult] = useState<{
    segmentId: string | null | undefined
    availability: ReturnAvailability | null
  } | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-check as the handoff progresses and after a return attempt
  useEffect(() => {
    let active = true
    api.getSessionHistory({ task_id: taskId, target: nodeId, limit: 1 }).then(
      (page) => {
        if (active) setResult({ segmentId, availability: resolveHandoffReturn(segmentId, page) })
      },
      () => {
        if (active) setResult({ segmentId, availability: null })
      }
    )
    return () => {
      active = false
    }
  }, [taskId, nodeId, segmentId, status, refreshKey])

  // Never show a result computed for a different handoff.
  return result && result.segmentId === segmentId ? result.availability : null
}

export type SessionSourcesState =
  | { status: 'loading' }
  | { status: 'ready'; sources: SessionSources }
  | { status: 'error'; message: string }

/** Loads one entry's validated locations the first time it is expanded; `retry` after a failure. */
export const useSessionSources = (
  taskId: string,
  nodeId: string,
  segmentId: string,
  open: boolean
) => {
  const [state, setState] = useState<SessionSourcesState | null>(null)
  const requested = state !== null

  useEffect(() => {
    if (!open || requested) return
    setState({ status: 'loading' })
    api.getSessionSources({ task_id: taskId, target: nodeId, segment_id: segmentId }).then(
      (sources) => setState({ status: 'ready', sources }),
      (error) =>
        setState({ status: 'error', message: `加载来源失败：${formatErrorMessage(error)}` })
    )
  }, [open, requested, taskId, nodeId, segmentId])

  const retry = useCallback(() => setState(null), [])
  return { state, retry }
}

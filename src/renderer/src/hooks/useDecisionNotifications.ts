import { useCallback, useEffect, useRef, useState } from 'react'
import type { ToastApi } from '@/ui'
import { isTaskArchived } from '../../../shared/project-task-types.ts'
import type { NotificationNavigatePayload } from '../../../shared/ui-settings.ts'
import { api } from '../api.ts'
import { revealNodeInSidebar } from '../notification-navigation.ts'
import type { StudioStore } from '../store.ts'
import { OPEN_ONBOARDING_EVENT, setIntroPreviewOpen } from '../ui-settings-store.ts'

export const DRAFT_RESTORED_TOAST_MS = 4_500

export interface DraftRestoredNotice {
  id: number
  taskId: string
  nodeId: string
  nodeName: string
  chars: number
}

interface WorkspaceChrome {
  requestCloseSettings: (afterClose?: () => void) => void
  openArchivedTask: (taskId: string) => void
  exitReportsOverlay: () => void
}

const useReportWindowFocus = () => {
  useEffect(() => {
    const report = () => {
      api.reportWindowFocus(document.hasFocus(), document.visibilityState !== 'hidden')
    }
    report()
    window.addEventListener('focus', report)
    window.addEventListener('blur', report)
    document.addEventListener('visibilitychange', report)
    return () => {
      window.removeEventListener('focus', report)
      window.removeEventListener('blur', report)
      document.removeEventListener('visibilitychange', report)
    }
  }, [])
}

export const useDecisionNotifications = ({
  store,
  toast,
  settings,
  panels,
}: {
  store: StudioStore
  toast: ToastApi
  settings: Pick<WorkspaceChrome, 'requestCloseSettings' | 'openArchivedTask'>
  panels: Pick<WorkspaceChrome, 'exitReportsOverlay'>
}) => {
  const [draftNotice, setDraftNotice] = useState<DraftRestoredNotice | null>(null)
  const pendingNavRef = useRef<NotificationNavigatePayload | null>(null)
  const noticeSeqRef = useRef(0)
  const collectionsRef = useRef({ tasks: store.allTasks, nodes: store.allNodes })
  collectionsRef.current = { tasks: store.allTasks, nodes: store.allNodes }
  const { ready } = store
  useReportWindowFocus()

  const jumpToNode = useCallback(
    (target: NotificationNavigatePayload): boolean => {
      const { tasks, nodes } = collectionsRef.current
      const task = tasks.find((item) => item.id === target.task_id)
      if (task && isTaskArchived(task)) {
        setIntroPreviewOpen(false)
        panels.exitReportsOverlay()
        settings.openArchivedTask(task.id)
        return true
      }
      const node = nodes.find((item) => item.id === target.node_id && item.task_id === task?.id)
      if (!task || !node) {
        toast.info('该节点已不存在')
        return false
      }
      setIntroPreviewOpen(false)
      settings.requestCloseSettings()
      panels.exitReportsOverlay()
      revealNodeInSidebar(task.id, node.id, nodes)
      store.navigateToNode({ projectId: task.project_id, taskId: task.id, nodeId: node.id })
      return true
    },
    [panels, settings, store, toast]
  )

  useEffect(() => {
    const onOpenOnboarding = () => {
      settings.requestCloseSettings(() => setIntroPreviewOpen(true))
    }
    window.addEventListener(OPEN_ONBOARDING_EVENT, onOpenOnboarding)
    return () => window.removeEventListener(OPEN_ONBOARDING_EVENT, onOpenOnboarding)
  }, [settings])

  useEffect(() => {
    if (!api.onNotificationNavigate) return
    return api.onNotificationNavigate((payload) => {
      if (!payload || typeof payload.task_id !== 'string' || typeof payload.node_id !== 'string') {
        return
      }
      if (!ready) {
        pendingNavRef.current = payload
        return
      }
      jumpToNode(payload)
    })
  }, [ready, jumpToNode])

  useEffect(() => {
    if (!ready || !pendingNavRef.current) return
    const pending = pendingNavRef.current
    pendingNavRef.current = null
    jumpToNode(pending)
  }, [ready, jumpToNode])

  useEffect(() => {
    return store.onDraftRestored((payload) => {
      const node = collectionsRef.current.nodes.find((item) => item.id === payload.node_id)
      noticeSeqRef.current += 1
      setDraftNotice({
        id: noticeSeqRef.current,
        taskId: payload.task_id,
        nodeId: payload.node_id,
        nodeName: node?.name ?? payload.node_id,
        chars: payload.chars,
      })
    })
  }, [store])

  useEffect(() => {
    if (!draftNotice) return
    const timer = setTimeout(() => setDraftNotice(null), DRAFT_RESTORED_TOAST_MS)
    return () => clearTimeout(timer)
  }, [draftNotice])

  const openDraftNotice = useCallback(() => {
    if (!draftNotice) return
    const task = collectionsRef.current.tasks.find((item) => item.id === draftNotice.taskId)
    if (!task) {
      toast.info('该节点已不存在')
      setDraftNotice(null)
      return
    }
    jumpToNode({
      project_id: task.project_id,
      task_id: draftNotice.taskId,
      node_id: draftNotice.nodeId,
    })
    setDraftNotice(null)
  }, [draftNotice, jumpToNode, toast])

  const dismissDraftNotice = useCallback(() => setDraftNotice(null), [])

  return { draftNotice, openDraftNotice, dismissDraftNotice }
}

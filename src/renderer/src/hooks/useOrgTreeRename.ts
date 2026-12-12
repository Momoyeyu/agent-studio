import { type RefObject, useCallback, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import type { OrgTreeParentHandlers } from '../components/OrgTreeNode.tsx'
import {
  isTreeRenameTarget,
  resolveRenameCommit,
  shouldStartTreeRename,
} from '../components/org-tree-interactions.ts'

const useRenameDraft = () => {
  const [renamingId, setRenamingIdState] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const renamingIdRef = useRef<string | null>(null)
  const draftNameRef = useRef('')
  const close = useCallback((nodeId: string) => {
    if (renamingIdRef.current === nodeId) {
      renamingIdRef.current = null
      setRenamingIdState(null)
    }
  }, [])
  const startRename = useCallback((node: AgentNode) => {
    if (renamingIdRef.current === node.id) return
    draftNameRef.current = node.name
    setDraftName(node.name)
    renamingIdRef.current = node.id
    setRenamingIdState(node.id)
  }, [])
  const updateDraftName = useCallback((value: string) => {
    draftNameRef.current = value
    setDraftName(value)
  }, [])
  return { renamingId, renamingIdRef, draftName, draftNameRef, startRename, updateDraftName, close }
}

const focusRenameInput = (tree: HTMLDivElement | null, nodeId: string) => {
  requestAnimationFrame(() => {
    const input = tree?.querySelector<HTMLInputElement>(
      `[data-node-id="${nodeId}"] input[aria-label="Rename"]`
    )
    input?.focus({ preventScroll: true })
    input?.select()
  })
}

export const useOrgTreeRename = (
  handlersRef: RefObject<OrgTreeParentHandlers>,
  isDraggingRef: RefObject<boolean>
) => {
  const toast = useToast()
  const treeRef = useRef<HTMLDivElement>(null)
  const { renamingId, draftName, draftNameRef, startRename, updateDraftName, close } =
    useRenameDraft()
  const renameFromMenuRef = useRef<string | null>(null)
  const submittingIdRef = useRef<string | null>(null)
  const lastExcludedPressRef = useRef<{ nodeId: string; time: number } | null>(null)

  const cancelRename = useCallback(
    (nodeId: string) => {
      renameFromMenuRef.current = null
      close(nodeId)
    },
    [close]
  )

  const commitRename = useCallback(
    async (node: AgentNode) => {
      if (submittingIdRef.current === node.id) return
      const next = resolveRenameCommit(node.name, draftNameRef.current)
      renameFromMenuRef.current = null
      close(node.id)
      if (!next) return
      submittingIdRef.current = node.id
      try {
        await handlersRef.current.onRename(node, next)
      } catch (err) {
        toast.error(formatErrorMessage(err))
      } finally {
        if (submittingIdRef.current === node.id) submittingIdRef.current = null
      }
    },
    [close, draftNameRef, handlersRef, toast]
  )

  const renameFromMenu = useCallback(
    (node: AgentNode) => {
      renameFromMenuRef.current = node.id
      startRename(node)
    },
    [startRename]
  )

  const closeMenu = useCallback((event: Event) => {
    const targetId = renameFromMenuRef.current
    if (!targetId) return
    event.preventDefault()
    renameFromMenuRef.current = null
    focusRenameInput(treeRef.current, targetId)
  }, [])

  const trackPress = useCallback((nodeId: string, event: React.PointerEvent) => {
    if (event.button !== 0) return
    if (!isTreeRenameTarget(event.target, event.currentTarget)) {
      lastExcludedPressRef.current = { nodeId, time: Date.now() }
    }
  }, [])

  const maybeRename = useCallback(
    (node: AgentNode, isEditing: boolean, event: React.MouseEvent) => {
      const lastExcluded = lastExcludedPressRef.current
      if (
        shouldStartTreeRename({
          target: event.target,
          currentTarget: event.currentTarget,
          isEditing,
          isDragging: isDraggingRef.current,
          lastExcludedPressAt: lastExcluded?.nodeId === node.id ? lastExcluded.time : null,
        })
      ) {
        startRename(node)
      }
    },
    [startRename, isDraggingRef]
  )

  const handlers = useMemo(
    () => ({
      startRename,
      updateDraftName,
      cancelRename,
      commitRename,
      renameFromMenu,
      closeMenu,
      trackPress,
      maybeRename,
    }),
    [
      startRename,
      updateDraftName,
      cancelRename,
      commitRename,
      renameFromMenu,
      closeMenu,
      trackPress,
      maybeRename,
    ]
  )

  return { treeRef, renamingId, draftName, handlers }
}

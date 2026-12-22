import { useCallback, useMemo, useState } from 'react'
import type { AgentNode, Project, Task } from '../../../shared/types.ts'

export const useWorkspaceDialogs = () => {
  const [showProject, setShowProject] = useState(false)
  const [newTask, setNewTask] = useState<{ projectId?: string | null } | null>(null)
  const [recruitParent, setRecruitParent] = useState<AgentNode | null>(null)
  const [recruitRootTask, setRecruitRootTask] = useState<Task | null>(null)
  const [nodeSettingsNode, setNodeSettingsNode] = useState<AgentNode | null>(null)
  const [handoffNode, setHandoffNode] = useState<AgentNode | null>(null)
  const [handoffDetailNodeId, setHandoffDetailNodeId] = useState<string | null>(null)
  const [historyNode, setHistoryNode] = useState<AgentNode | null>(null)
  const [nativeNode, setNativeNode] = useState<AgentNode | null>(null)
  const [deleteNode, setDeleteNode] = useState<AgentNode | null>(null)
  const [renameProject, setRenameProject] = useState<Project | null>(null)
  const [editProject, setEditProject] = useState<Project | null>(null)
  const [deleteProject, setDeleteProject] = useState<Project | null>(null)
  const [renameTaskId, setRenameTaskId] = useState<string | null>(null)
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null)
  const [moveTaskId, setMoveTaskId] = useState<string | null>(null)

  const openProject = useCallback(() => setShowProject(true), [])
  const openTask = useCallback(() => setNewTask({}), [])
  const openTaskInProject = useCallback((projectId: string | null) => setNewTask({ projectId }), [])

  return useMemo(
    () => ({
      showProject,
      setShowProject,
      openProject,
      newTask,
      setNewTask,
      openTask,
      openTaskInProject,
      recruitParent,
      setRecruitParent,
      recruitRootTask,
      setRecruitRootTask,
      nodeSettingsNode,
      setNodeSettingsNode,
      handoffNode,
      setHandoffNode,
      handoffDetailNodeId,
      setHandoffDetailNodeId,
      historyNode,
      setHistoryNode,
      nativeNode,
      setNativeNode,
      deleteNode,
      setDeleteNode,
      renameProject,
      setRenameProject,
      editProject,
      setEditProject,
      deleteProject,
      setDeleteProject,
      renameTaskId,
      setRenameTaskId,
      deleteTaskId,
      setDeleteTaskId,
      moveTaskId,
      setMoveTaskId,
    }),
    [
      showProject,
      openProject,
      newTask,
      openTask,
      openTaskInProject,
      recruitParent,
      recruitRootTask,
      nodeSettingsNode,
      handoffNode,
      handoffDetailNodeId,
      historyNode,
      nativeNode,
      deleteNode,
      renameProject,
      editProject,
      deleteProject,
      renameTaskId,
      deleteTaskId,
      moveTaskId,
    ]
  )
}

export type WorkspaceDialogsState = ReturnType<typeof useWorkspaceDialogs>

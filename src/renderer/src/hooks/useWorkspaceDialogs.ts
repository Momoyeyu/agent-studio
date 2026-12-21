import { useCallback, useMemo, useState } from 'react'
import type { AgentNode, Project, Task } from '../../../shared/types.ts'

export const useWorkspaceDialogs = () => {
  const [showProject, setShowProject] = useState(false)
  const [showTask, setShowTask] = useState(false)
  const [recruitParent, setRecruitParent] = useState<AgentNode | null>(null)
  const [recruitRootTask, setRecruitRootTask] = useState<Task | null>(null)
  const [nodeSettingsNode, setNodeSettingsNode] = useState<AgentNode | null>(null)
  const [handoffNode, setHandoffNode] = useState<AgentNode | null>(null)
  const [handoffDetailNodeId, setHandoffDetailNodeId] = useState<string | null>(null)
  const [deleteNode, setDeleteNode] = useState<AgentNode | null>(null)
  const [renameProject, setRenameProject] = useState<Project | null>(null)
  const [editProject, setEditProject] = useState<Project | null>(null)
  const [deleteProject, setDeleteProject] = useState<Project | null>(null)
  const [renameTaskId, setRenameTaskId] = useState<string | null>(null)
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null)
  const [moveTaskId, setMoveTaskId] = useState<string | null>(null)

  const openProject = useCallback(() => setShowProject(true), [])
  const openTask = useCallback(() => setShowTask(true), [])

  return useMemo(
    () => ({
      showProject,
      setShowProject,
      openProject,
      showTask,
      setShowTask,
      openTask,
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
      showTask,
      openTask,
      recruitParent,
      recruitRootTask,
      nodeSettingsNode,
      handoffNode,
      handoffDetailNodeId,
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

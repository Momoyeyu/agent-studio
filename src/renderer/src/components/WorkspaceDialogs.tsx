import { memo, useMemo } from 'react'
import { ConfirmDialog, useToast } from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Task,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import {
  HandoffDetailDialog,
  HandoffDialog,
  ProjectDialog,
  RecruitDialog,
  RenameDialog,
  TaskDialog,
} from './Dialogs.tsx'
import { DeleteWorktreeDialog } from './dialogs/DeleteWorktreeDialog.tsx'
import { NodeDeleteDialog } from './dialogs/NodeDeleteDialog.tsx'
import { NodeSettingsDialog } from './dialogs/NodeSettingsDialog.tsx'
import { getManagedWorktreeNodes } from './worktree-ui.ts'

interface WorkspaceDialogsProps {
  presets: CommandPreset[]
  allNodes: AgentNode[]
  interactionsByNode: Record<string, NodeInteractionState>
  selectedProjectId: string | null
  currentTaskName: string | null
  handoffDetail: NodeHandoffState | undefined
  handoffDetailNodeName: string | undefined
  dialogs: WorkspaceDialogsState
  settingsExitPending: boolean
  onSelectCreatedTask: (task: Task, root: AgentNode) => void
  onSelectNode: (nodeId: string) => void
  onUpsertNode: (node: AgentNode) => void
  onConfirmSettingsExit: () => void
  onCancelSettingsExit: () => void
}

const RecruitDialogs = ({
  presets,
  selectedProjectId,
  dialogs,
  onSelectNode,
}: Pick<WorkspaceDialogsProps, 'presets' | 'selectedProjectId' | 'dialogs' | 'onSelectNode'>) => {
  const toast = useToast()
  const { recruitParent, setRecruitParent, recruitRootTask, setRecruitRootTask } = dialogs
  const defaultPresetId = presets.find((p) => !p.is_builtin)?.id ?? presets[0]?.id ?? 'claude'

  return (
    <>
      {recruitParent && (
        <RecruitDialog
          projectId={selectedProjectId}
          parentName={recruitParent.name}
          presets={presets}
          defaultPresetId={recruitParent.preset_id}
          onClose={() => setRecruitParent(null)}
          onSubmit={async (input) => {
            const child = await api.recruit({
              task_id: recruitParent.task_id,
              parent_id: recruitParent.id,
              ...input,
            })
            onSelectNode(child.id)
            toast.success(`已招聘 ${child.name}`)
          }}
        />
      )}
      {recruitRootTask && (
        <RecruitDialog
          projectId={recruitRootTask.project_id}
          parentName={null}
          presets={presets}
          defaultPresetId={defaultPresetId}
          onClose={() => setRecruitRootTask(null)}
          onSubmit={async (input) => {
            const created = await api.recruit({
              task_id: recruitRootTask.id,
              root: true,
              parent_id: null,
              ...input,
            })
            onSelectNode(created.id)
            toast.success(`已创建顶层节点 ${created.name}`)
          }}
        />
      )}
    </>
  )
}

const HandoffDialogs = ({
  presets,
  dialogs,
  handoffDetail,
  handoffDetailNodeName,
  onUpsertNode,
}: Pick<
  WorkspaceDialogsProps,
  'presets' | 'dialogs' | 'handoffDetail' | 'handoffDetailNodeName' | 'onUpsertNode'
>) => {
  const toast = useToast()
  const { handoffNode, setHandoffNode, handoffDetailNodeId, setHandoffDetailNodeId } = dialogs

  return (
    <>
      {handoffNode && (
        <HandoffDialog
          node={handoffNode}
          presets={presets}
          onClose={() => setHandoffNode(null)}
          onSubmit={async (input) => {
            const result = await api.handoffNode({
              task_id: handoffNode.task_id,
              target: handoffNode.id,
              ...input,
            })
            onUpsertNode(result.node)
            const targetPreset = presets.find((p) => p.id === result.node.preset_id)
            const targetLabel = result.node.startup_command
              ? '自定义指令'
              : (targetPreset?.display_name ?? result.node.preset_id)
            if (result.handoff_queued) {
              toast.info(
                `已将 ${handoffNode.name} 接力至 ${targetLabel}，正在等待新会话就绪后发送交接说明`
              )
            }
          }}
        />
      )}
      {handoffDetailNodeId && handoffDetail && (
        <HandoffDetailDialog
          nodeName={handoffDetailNodeName ?? handoffDetailNodeId}
          handoff={handoffDetail}
          onClose={() => setHandoffDetailNodeId(null)}
          onRetry={async () => {
            await api.retryHandoff(handoffDetail.task_id, handoffDetail.node_id)
          }}
        />
      )}
    </>
  )
}

const NodeDialogs = ({
  presets,
  allNodes,
  interactionsByNode,
  selectedProjectId,
  dialogs,
  handoffDetail,
  handoffDetailNodeName,
  onSelectNode,
  onUpsertNode,
}: Pick<
  WorkspaceDialogsProps,
  | 'presets'
  | 'allNodes'
  | 'interactionsByNode'
  | 'selectedProjectId'
  | 'dialogs'
  | 'handoffDetail'
  | 'handoffDetailNodeName'
  | 'onSelectNode'
  | 'onUpsertNode'
>) => {
  const toast = useToast()
  const { nodeSettingsNode, setNodeSettingsNode, deleteNode, setDeleteNode } = dialogs
  const liveSettingsNode = nodeSettingsNode
    ? (allNodes.find((n) => n.id === nodeSettingsNode.id) ?? nodeSettingsNode)
    : null

  return (
    <>
      <RecruitDialogs
        presets={presets}
        selectedProjectId={selectedProjectId}
        dialogs={dialogs}
        onSelectNode={onSelectNode}
      />
      {liveSettingsNode && (
        <NodeSettingsDialog
          node={liveSettingsNode}
          presets={presets}
          hasChildren={allNodes.some((n) => n.parent_id === liveSettingsNode.id)}
          interaction={interactionsByNode[liveSettingsNode.id]}
          onClose={() => setNodeSettingsNode(null)}
          onSubmit={async (patch) => {
            const updated = await api.updateNodeSettings({
              task_id: liveSettingsNode.task_id,
              target: liveSettingsNode.id,
              ...patch,
            })
            onUpsertNode(updated)
            toast.success('已保存节点配置，下次新建会话或接力时生效')
          }}
        />
      )}
      <HandoffDialogs
        presets={presets}
        dialogs={dialogs}
        handoffDetail={handoffDetail}
        handoffDetailNodeName={handoffDetailNodeName}
        onUpsertNode={onUpsertNode}
      />
      {deleteNode && (
        <NodeDeleteDialog
          node={deleteNode}
          allNodes={allNodes}
          onClose={() => setDeleteNode(null)}
        />
      )}
    </>
  )
}

const TaskDeleteDialog = ({
  taskId,
  allNodes,
  onClose,
}: {
  taskId: string
  allNodes: AgentNode[]
  onClose: () => void
}) => {
  const toast = useToast()
  const managedNodes = useMemo(
    () => getManagedWorktreeNodes(allNodes.filter((node) => node.task_id === taskId)),
    [allNodes, taskId]
  )
  if (managedNodes.length === 0) {
    return (
      <ConfirmDialog
        title="删除任务"
        description="将停止该任务组织树中的所有 Agent 并移除记录。"
        confirmLabel="删除"
        cancelLabel="取消"
        onClose={onClose}
        onConfirm={async () => {
          await api.deleteTask(taskId)
          toast.success('已删除任务')
        }}
      />
    )
  }
  return (
    <DeleteWorktreeDialog
      title="删除任务"
      description="将停止该任务组织树中的所有 Agent 并移除记录。任务中有 Agent 使用独立 Git Worktree。"
      taskId={taskId}
      managedNodes={managedNodes}
      onClose={onClose}
      onConfirm={async (cleanupWorktrees) => {
        await api.deleteTask(taskId, cleanupWorktrees)
        toast.success('已删除任务')
      }}
    />
  )
}

const ProjectTaskDialogs = ({
  dialogs,
  allNodes,
  currentTaskName,
}: Pick<WorkspaceDialogsProps, 'dialogs' | 'allNodes' | 'currentTaskName'>) => {
  const toast = useToast()
  const {
    renameProject,
    setRenameProject,
    deleteProject,
    setDeleteProject,
    renameTaskId,
    setRenameTaskId,
    deleteTaskId,
    setDeleteTaskId,
  } = dialogs

  return (
    <>
      {renameProject && (
        <RenameDialog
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
      {renameTaskId && currentTaskName && (
        <RenameDialog
          title="重命名任务"
          initial={currentTaskName}
          onClose={() => setRenameTaskId(null)}
          onSubmit={async (name) => {
            await api.renameTask(renameTaskId, name)
          }}
        />
      )}
      {deleteTaskId && (
        <TaskDeleteDialog
          taskId={deleteTaskId}
          allNodes={allNodes}
          onClose={() => setDeleteTaskId(null)}
        />
      )}
    </>
  )
}

export const WorkspaceDialogs = memo(function WorkspaceDialogs({
  presets,
  allNodes,
  interactionsByNode,
  selectedProjectId,
  currentTaskName,
  handoffDetail,
  handoffDetailNodeName,
  dialogs,
  settingsExitPending,
  onSelectCreatedTask,
  onSelectNode,
  onUpsertNode,
  onConfirmSettingsExit,
  onCancelSettingsExit,
}: WorkspaceDialogsProps) {
  const toast = useToast()
  const { showProject, setShowProject, showTask, setShowTask } = dialogs

  return (
    <>
      <ProjectDialog open={showProject} onOpenChange={setShowProject} />
      <TaskDialog
        open={showTask}
        onOpenChange={setShowTask}
        presets={presets}
        onCreate={async (input) => {
          if (!selectedProjectId) return
          const { task, root } = await api.createTask({
            project_id: selectedProjectId,
            ...input,
          })
          onSelectCreatedTask(task, root)
          toast.success(`已创建任务 ${task.name}`)
        }}
      />
      {settingsExitPending && (
        <ConfirmDialog
          title="放弃未保存的修改？"
          description="当前别名表单中有尚未保存的修改，离开设置页将丢失这些内容。"
          confirmLabel="放弃修改"
          cancelLabel="继续编辑"
          danger
          onClose={onCancelSettingsExit}
          onConfirm={onConfirmSettingsExit}
        />
      )}
      <NodeDialogs
        presets={presets}
        allNodes={allNodes}
        interactionsByNode={interactionsByNode}
        selectedProjectId={selectedProjectId}
        dialogs={dialogs}
        handoffDetail={handoffDetail}
        handoffDetailNodeName={handoffDetailNodeName}
        onSelectNode={onSelectNode}
        onUpsertNode={onUpsertNode}
      />
      <ProjectTaskDialogs dialogs={dialogs} allNodes={allNodes} currentTaskName={currentTaskName} />
    </>
  )
})

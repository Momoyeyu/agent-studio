import { memo } from 'react'
import { ConfirmDialog, useToast } from '@/ui'
import type { AgentNode, CommandPreset, NodeHandoffState, Task } from '../../../shared/types.ts'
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

interface WorkspaceDialogsProps {
  presets: CommandPreset[]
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

const NodeDialogs = ({
  presets,
  dialogs,
  handoffDetail,
  handoffDetailNodeName,
  onSelectNode,
  onUpsertNode,
}: Pick<
  WorkspaceDialogsProps,
  | 'presets'
  | 'dialogs'
  | 'handoffDetail'
  | 'handoffDetailNodeName'
  | 'onSelectNode'
  | 'onUpsertNode'
>) => {
  const toast = useToast()
  const {
    recruitParent,
    setRecruitParent,
    handoffNode,
    setHandoffNode,
    handoffDetailNodeId,
    setHandoffDetailNodeId,
    deleteNode,
    setDeleteNode,
  } = dialogs

  return (
    <>
      {recruitParent && (
        <RecruitDialog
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
    </>
  )
}

const ProjectTaskDialogs = ({
  dialogs,
  currentTaskName,
}: Pick<WorkspaceDialogsProps, 'dialogs' | 'currentTaskName'>) => {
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
    </>
  )
}

export const WorkspaceDialogs = memo(function WorkspaceDialogs({
  presets,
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
        dialogs={dialogs}
        handoffDetail={handoffDetail}
        handoffDetailNodeName={handoffDetailNodeName}
        onSelectNode={onSelectNode}
        onUpsertNode={onUpsertNode}
      />
      <ProjectTaskDialogs dialogs={dialogs} currentTaskName={currentTaskName} />
    </>
  )
})

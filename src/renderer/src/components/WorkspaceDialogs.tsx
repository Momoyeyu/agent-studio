import { ConfirmDialog, useToast } from '@/ui'
import type { Task } from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import type { useStudioStore } from '../store.ts'
import {
  HandoffDetailDialog,
  HandoffDialog,
  ProjectDialog,
  RecruitDialog,
  RenameDialog,
  TaskDialog,
} from './Dialogs.tsx'

type StudioStore = ReturnType<typeof useStudioStore>

export const WorkspaceDialogs = ({
  store,
  currentTask,
  dialogs,
  settingsExitPending,
  onConfirmSettingsExit,
  onCancelSettingsExit,
}: {
  store: StudioStore
  currentTask: Task | null
  dialogs: WorkspaceDialogsState
  settingsExitPending: boolean
  onConfirmSettingsExit: () => void
  onCancelSettingsExit: () => void
}) => {
  const toast = useToast()
  const {
    showProject,
    setShowProject,
    showTask,
    setShowTask,
    recruitParent,
    setRecruitParent,
    handoffNode,
    setHandoffNode,
    handoffDetailNodeId,
    setHandoffDetailNodeId,
    deleteNode,
    setDeleteNode,
    renameProject,
    setRenameProject,
    deleteProject,
    setDeleteProject,
    renameTaskId,
    setRenameTaskId,
    deleteTaskId,
    setDeleteTaskId,
  } = dialogs

  const handoffDetail = handoffDetailNodeId ? store.handoffs[handoffDetailNodeId] : undefined

  return (
    <>
      <ProjectDialog open={showProject} onOpenChange={setShowProject} />
      <TaskDialog
        open={showTask}
        onOpenChange={setShowTask}
        presets={store.presets}
        onCreate={async (input) => {
          if (!store.selectedProjectId) return
          const { task, root } = await api.createTask({
            project_id: store.selectedProjectId,
            ...input,
          })
          store.selectCreatedTask(task, root)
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

      {recruitParent && (
        <RecruitDialog
          parentName={recruitParent.name}
          presets={store.presets}
          defaultPresetId={recruitParent.preset_id}
          onClose={() => setRecruitParent(null)}
          onSubmit={async (input) => {
            const child = await api.recruit({
              task_id: recruitParent.task_id,
              parent_id: recruitParent.id,
              ...input,
            })
            store.selectNode(child.id)
            toast.success(`已招聘 ${child.name}`)
          }}
        />
      )}

      {handoffNode && (
        <HandoffDialog
          node={handoffNode}
          presets={store.presets}
          onClose={() => setHandoffNode(null)}
          onSubmit={async (input) => {
            const result = await api.switchNode({
              task_id: handoffNode.task_id,
              target: handoffNode.id,
              ...input,
            })
            store.upsertNode(result.node)
            const targetPreset = store.presets.find((p) => p.id === result.node.preset_id)
            const targetLabel = result.node.startup_command
              ? '自定义指令'
              : (targetPreset?.display_name ?? result.node.preset_id)
            if (result.handoff_queued) {
              toast.info(
                `已将 ${handoffNode.name} 接力至 ${targetLabel}，正在等待新会话就绪后发送交接说明`
              )
            } else {
              toast.success(
                input.restart
                  ? `已将 ${handoffNode.name} 切换至 ${targetLabel}`
                  : `已保存 ${handoffNode.name} 的配置`
              )
            }
          }}
        />
      )}

      {handoffDetailNodeId && handoffDetail && (
        <HandoffDetailDialog
          nodeName={
            store.nodes.find((n) => n.id === handoffDetailNodeId)?.name ?? handoffDetailNodeId
          }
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

      {renameTaskId && currentTask && (
        <RenameDialog
          title="重命名任务"
          initial={currentTask.name}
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

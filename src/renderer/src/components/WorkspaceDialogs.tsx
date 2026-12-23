import { memo } from 'react'
import { ConfirmDialog, useToast } from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  Task,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import { HandoffDialog, ProjectDialog, RecruitDialog, TaskDialog } from './Dialogs.tsx'
import { NodeDeleteDialog } from './dialogs/NodeDeleteDialog.tsx'
import { NodeSettingsDialog } from './dialogs/NodeSettingsDialog.tsx'
import { HandoffHistoryDialogs } from './history/HandoffHistoryDialogs.tsx'
import { NativeCommandsHost } from './native/NativeCommandsHost.tsx'
import { ProjectTaskDialogs } from './WorkspaceProjectTaskDialogs.tsx'

interface WorkspaceDialogsProps {
  projects: Project[]
  allTasks: Task[]
  presets: CommandPreset[]
  allNodes: AgentNode[]
  interactionsByNode: Record<string, NodeInteractionState>
  selectedProjectId: string | null
  handoffDetail: NodeHandoffState | undefined
  handoffDetailNodeName: string | undefined
  dialogs: WorkspaceDialogsState
  settingsExitPending: boolean
  onSelectCreatedTask: (task: Task, root: AgentNode) => void
  onRecruited: (node: AgentNode) => void
  onUpsertNode: (node: AgentNode) => void
  onTaskMoved: (task: Task) => void
  onConfirmSettingsExit: () => void
  onCancelSettingsExit: () => void
  onOpenPresetSettings: () => void
  /** Selects the node and shows its terminal, e.g. to answer a picker a command opened. */
  onOpenTerminal: (node: AgentNode) => void
}

const RecruitDialogs = ({
  presets,
  projects,
  allTasks,
  allNodes,
  dialogs,
  onRecruited,
  onOpenPresetSettings,
}: Pick<
  WorkspaceDialogsProps,
  | 'presets'
  | 'projects'
  | 'allTasks'
  | 'allNodes'
  | 'dialogs'
  | 'onRecruited'
  | 'onOpenPresetSettings'
>) => {
  const toast = useToast()
  const { recruitParent, setRecruitParent, recruitRootTask, setRecruitRootTask } = dialogs
  const defaultPresetId = presets.find((p) => !p.is_builtin)?.id ?? presets[0]?.id ?? 'claude'
  const parentTask = allTasks.find(({ id }) => id === recruitParent?.task_id)
  const parentProject = projects.find(({ id }) => id === parentTask?.project_id)
  const rootProject = projects.find(({ id }) => id === recruitRootTask?.project_id)
  const rootNode = allNodes.find(({ id }) => id === recruitRootTask?.root_node_id)

  return (
    <>
      {recruitParent && (
        <RecruitDialog
          directories={parentProject?.directories ?? []}
          defaultDir={recruitParent.cwd}
          parentName={recruitParent.name}
          presets={presets}
          defaultPresetId={recruitParent.preset_id}
          catalogNode={recruitParent}
          onClose={() => setRecruitParent(null)}
          onOpenPresetSettings={onOpenPresetSettings}
          onSubmit={async (input) => {
            const child = await api.recruit({
              task_id: recruitParent.task_id,
              parent_id: recruitParent.id,
              ...input,
            })
            onRecruited(child)
            toast.success(`已招聘 ${child.name}`)
          }}
        />
      )}
      {recruitRootTask && (
        <RecruitDialog
          directories={rootProject?.directories ?? []}
          defaultDir={
            rootProject?.directories[0] ??
            rootNode?.cwd ??
            (recruitRootTask.storage_dir ? `${recruitRootTask.storage_dir}/workspace` : null)
          }
          parentName={null}
          presets={presets}
          defaultPresetId={defaultPresetId}
          catalogNode={rootNode ?? null}
          onClose={() => setRecruitRootTask(null)}
          onOpenPresetSettings={onOpenPresetSettings}
          onSubmit={async (input) => {
            const created = await api.recruit({
              task_id: recruitRootTask.id,
              root: true,
              parent_id: null,
              ...input,
            })
            onRecruited(created)
            toast.success(`已创建顶层节点 ${created.name}`)
          }}
        />
      )}
    </>
  )
}

const HandoffDialogs = ({
  presets,
  projects,
  allTasks,
  allNodes,
  dialogs,
  handoffDetail,
  handoffDetailNodeName,
  onUpsertNode,
  onOpenPresetSettings,
}: Pick<
  WorkspaceDialogsProps,
  | 'presets'
  | 'projects'
  | 'allTasks'
  | 'allNodes'
  | 'dialogs'
  | 'handoffDetail'
  | 'handoffDetailNodeName'
  | 'onUpsertNode'
  | 'onOpenPresetSettings'
>) => {
  const toast = useToast()
  const { handoffNode, setHandoffNode } = dialogs
  const task = allTasks.find(({ id }) => id === handoffNode?.task_id)
  const directories = projects.find(({ id }) => id === task?.project_id)?.directories ?? []

  return (
    <>
      {handoffNode && (
        <HandoffDialog
          node={handoffNode}
          directories={directories}
          presets={presets}
          onClose={() => setHandoffNode(null)}
          onOpenPresetSettings={onOpenPresetSettings}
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
      <HandoffHistoryDialogs
        presets={presets}
        allNodes={allNodes}
        dialogs={dialogs}
        handoffDetail={handoffDetail}
        handoffDetailNodeName={handoffDetailNodeName}
        onUpsertNode={onUpsertNode}
      />
    </>
  )
}

const NodeDialogs = ({
  presets,
  allNodes,
  interactionsByNode,
  projects,
  allTasks,
  dialogs,
  handoffDetail,
  handoffDetailNodeName,
  onRecruited,
  onUpsertNode,
  onOpenPresetSettings,
}: Pick<
  WorkspaceDialogsProps,
  | 'presets'
  | 'allNodes'
  | 'interactionsByNode'
  | 'projects'
  | 'allTasks'
  | 'dialogs'
  | 'handoffDetail'
  | 'handoffDetailNodeName'
  | 'onRecruited'
  | 'onUpsertNode'
  | 'onOpenPresetSettings'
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
        projects={projects}
        allTasks={allTasks}
        allNodes={allNodes}
        dialogs={dialogs}
        onRecruited={onRecruited}
        onOpenPresetSettings={onOpenPresetSettings}
      />
      {liveSettingsNode && (
        <NodeSettingsDialog
          node={liveSettingsNode}
          presets={presets}
          hasChildren={allNodes.some((n) => n.parent_id === liveSettingsNode.id)}
          interaction={interactionsByNode[liveSettingsNode.id]}
          onClose={() => setNodeSettingsNode(null)}
          onOpenPresetSettings={onOpenPresetSettings}
          onSubmit={async (patch) => {
            const updated = await api.updateNodeSettings({
              task_id: liveSettingsNode.task_id,
              target: liveSettingsNode.id,
              ...patch,
            })
            onUpsertNode(updated)
            toast.success('已保存节点配置，下次启动、重启或接力时生效')
          }}
        />
      )}
      <HandoffDialogs
        projects={projects}
        allTasks={allTasks}
        allNodes={allNodes}
        presets={presets}
        dialogs={dialogs}
        handoffDetail={handoffDetail}
        handoffDetailNodeName={handoffDetailNodeName}
        onUpsertNode={onUpsertNode}
        onOpenPresetSettings={onOpenPresetSettings}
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

export const WorkspaceDialogs = memo(function WorkspaceDialogs({
  projects,
  allTasks,
  presets,
  allNodes,
  interactionsByNode,
  selectedProjectId,
  handoffDetail,
  handoffDetailNodeName,
  dialogs,
  settingsExitPending,
  onSelectCreatedTask,
  onRecruited,
  onUpsertNode,
  onTaskMoved,
  onConfirmSettingsExit,
  onCancelSettingsExit,
  onOpenPresetSettings,
  onOpenTerminal,
}: WorkspaceDialogsProps) {
  const toast = useToast()
  const { showProject, setShowProject, newTask, setNewTask } = dialogs

  return (
    <>
      {showProject && <ProjectDialog open onOpenChange={setShowProject} />}
      {newTask && (
        <TaskDialog
          open
          onOpenChange={(open) => !open && setNewTask(null)}
          presets={presets}
          projects={projects}
          selectedProjectId={
            newTask.projectId === undefined ? selectedProjectId : newTask.projectId
          }
          onOpenPresetSettings={onOpenPresetSettings}
          onCreate={async (input) => {
            const { task, root } = await api.createTask(input)
            onSelectCreatedTask(task, root)
            toast.success(`已创建任务 ${task.name}`)
          }}
        />
      )}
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
        projects={projects}
        allTasks={allTasks}
        dialogs={dialogs}
        handoffDetail={handoffDetail}
        handoffDetailNodeName={handoffDetailNodeName}
        onRecruited={onRecruited}
        onUpsertNode={onUpsertNode}
        onOpenPresetSettings={onOpenPresetSettings}
      />
      <NativeCommandsHost
        presets={presets}
        allNodes={allNodes}
        dialogs={dialogs}
        onOpenTerminal={onOpenTerminal}
      />
      <ProjectTaskDialogs
        dialogs={dialogs}
        allNodes={allNodes}
        projects={projects}
        allTasks={allTasks}
        onTaskMoved={onTaskMoved}
      />
    </>
  )
})

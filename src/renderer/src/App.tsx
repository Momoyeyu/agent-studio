import {
  Ellipsis,
  FolderClosed,
  FolderOpen,
  Moon,
  Network,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Settings2,
  Square,
  Sun,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { useId, useState } from 'react'
import {
  Button,
  ConfirmDialog,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  IconButton,
  Input,
  Modal,
  Select,
  StatusDot,
  useToast,
} from '@/ui'
import type { AgentNode, Project } from '../../shared/types.ts'
import { api } from './api.ts'
import { ProjectDialog, RecruitDialog, SettingsDialog, TaskDialog } from './components/Dialogs.tsx'
import { CliIcon, RoleBadge } from './components/icons.tsx'
import { OrgTree } from './components/OrgTree.tsx'
import { TerminalView } from './components/TerminalView.tsx'
import { useStudioStore } from './store.ts'
import { useTheme } from './theme.ts'

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

const RenameValueDialog = ({
  title,
  initial,
  onClose,
  onSubmit,
}: {
  title: string
  initial: string
  onClose: () => void
  onSubmit: (value: string) => Promise<void>
}) => {
  const toast = useToast()
  const formId = useId()
  const inputId = useId()
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!value.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(value.trim())
      toast.success(`${title}成功`)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!value.trim()}>
            保存
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit}>
        <Field label="名称" htmlFor={inputId} error={error}>
          <Input
            id={inputId}
            autoFocus
            value={value}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setValue(e.target.value)}
          />
        </Field>
      </form>
    </Modal>
  )
}

const NodeActions = ({ node }: { node: AgentNode }) => {
  const toast = useToast()
  const isLive = node.status === 'running' || node.status === 'idle' || node.status === 'starting'

  const run = (action: () => Promise<unknown>) => {
    void action().catch((err) => toast.error(errorMessage(err)))
  }

  return (
    <div className="titlebar-no-drag flex items-center gap-0.5 pr-2">
      <IconButton tooltip="在访达中打开" onClick={() => run(() => api.openPath(node.cwd))}>
        <FolderOpen />
      </IconButton>
      {isLive ? (
        <>
          <IconButton
            tooltip="重启"
            onClick={() => run(() => api.restartNode(node.task_id, node.id))}
          >
            <RotateCw />
          </IconButton>
          <IconButton
            tooltip="停止"
            onClick={() => run(() => api.stopNode(node.task_id, node.id))}
            className="hover:text-danger"
          >
            <Square />
          </IconButton>
        </>
      ) : (
        <IconButton tooltip="启动" onClick={() => run(() => api.startNode(node.task_id, node.id))}>
          <Play />
        </IconButton>
      )}
    </div>
  )
}

const ProjectRailItem = ({
  project,
  active,
  onSelect,
  onRename,
  onDelete,
}: {
  project: Project
  active: boolean
  onSelect: () => void
  onRename: () => void
  onDelete: () => void
}) => (
  <ContextMenu>
    <ContextMenuTrigger asChild>
      <div>
        <IconButton
          size="lg"
          active={active}
          tooltip={project.name}
          tooltipSide="right"
          aria-current={active ? 'page' : undefined}
          onClick={onSelect}
          className={`relative text-[13px] font-semibold ${active ? '' : 'bg-fill-1'}`}
        >
          {active && (
            <span className="absolute top-1/2 -left-[10px] h-4 w-[2px] -translate-y-1/2 rounded-full bg-accent" />
          )}
          {project.emoji ?? project.name.slice(0, 1).toUpperCase()}
        </IconButton>
      </div>
    </ContextMenuTrigger>
    <ContextMenuContent>
      <ContextMenuItem icon={<Pencil />} onSelect={onRename}>
        重命名项目
      </ContextMenuItem>
      <ContextMenuItem icon={<Trash2 />} danger onSelect={onDelete}>
        删除项目
      </ContextMenuItem>
    </ContextMenuContent>
  </ContextMenu>
)

export const App = () => {
  const store = useStudioStore()
  const toast = useToast()
  const { theme, setTheme, toggleTheme } = useTheme()
  const [showProject, setShowProject] = useState(false)
  const [showTask, setShowTask] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [recruitParent, setRecruitParent] = useState<AgentNode | null>(null)
  const [deleteNode, setDeleteNode] = useState<AgentNode | null>(null)
  const [renameProject, setRenameProject] = useState<Project | null>(null)
  const [deleteProject, setDeleteProject] = useState<Project | null>(null)
  const [renameTaskId, setRenameTaskId] = useState<string | null>(null)
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null)

  const currentProject = store.projects.find((p) => p.id === store.selectedProjectId) ?? null
  const currentTask = store.tasks.find((t) => t.id === store.selectedTaskId) ?? null
  const currentNode = store.nodes.find((n) => n.id === store.selectedNodeId) ?? null
  const rootNode = store.nodes.find((n) => n.id === currentTask?.root_node_id) ?? null

  const isNodeLive =
    currentNode &&
    (currentNode.status === 'running' ||
      currentNode.status === 'idle' ||
      currentNode.status === 'starting')

  const reportError = (err: unknown) => toast.error(errorMessage(err))

  return (
    <div className="flex h-full flex-col bg-app text-ink">
      <header className="titlebar-drag flex h-11 shrink-0 items-center border-b border-line bg-app pl-[80px]">
        <div className="flex w-[288px] min-w-0 items-center gap-1.5 pr-2">
          {currentProject ? (
            <>
              <span className="shrink-0 truncate text-[13px] font-medium text-ink">
                {currentProject.name}
              </span>
              <span className="text-faint">/</span>
              <Select
                aria-label="切换任务"
                value={store.selectedTaskId ?? ''}
                onChange={(e) => store.setSelectedTaskId(e.target.value || null)}
                containerClassName="titlebar-no-drag min-w-0 flex-1"
                className="h-7 border-transparent bg-transparent py-0 pl-1.5 text-[13px] text-muted shadow-none hover:border-transparent hover:bg-fill-1 hover:text-ink focus:bg-fill-1"
              >
                {store.tasks.length === 0 && <option value="">无任务</option>}
                {store.tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
              <IconButton
                tooltip="新建任务"
                tooltipSide="bottom"
                onClick={() => setShowTask(true)}
                className="titlebar-no-drag"
              >
                <Plus />
              </IconButton>
              {currentTask && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      aria-label="任务操作"
                      size="sm"
                      tooltip="任务操作"
                      tooltipSide="bottom"
                      className="titlebar-no-drag"
                    >
                      <Ellipsis />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuItem
                      icon={<Pencil />}
                      onSelect={() => setRenameTaskId(currentTask.id)}
                    >
                      重命名任务
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      icon={<Trash2 />}
                      danger
                      onSelect={() => setDeleteTaskId(currentTask.id)}
                    >
                      删除任务
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </>
          ) : (
            <span className="text-[13px] font-semibold tracking-tight text-muted">
              Agent Studio
            </span>
          )}
        </div>

        <div className="flex min-w-0 flex-1 items-center justify-between border-l border-line pl-3.5">
          {currentNode ? (
            <div className="flex min-w-0 items-center gap-2">
              <CliIcon presetId={currentNode.preset_id} presets={store.presets} size={15} />
              <span className="truncate text-[13px] font-medium text-ink">{currentNode.name}</span>
              <RoleBadge role={currentNode.role} />
              <span className="max-w-[160px] truncate rounded-as-xs bg-fill-1 px-1.5 py-0.5 font-mono text-[11px] text-muted">
                {currentNode.model ?? currentNode.preset_id}
              </span>
              <StatusDot status={currentNode.status} size="sm" />
            </div>
          ) : (
            <div />
          )}

          {currentNode && <NodeActions node={currentNode} />}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <nav
          aria-label="项目"
          className="flex w-[52px] shrink-0 flex-col items-center justify-between border-r border-line bg-app py-2.5"
        >
          <div className="as-scroll flex flex-col items-center gap-1.5 overflow-y-auto">
            {store.projects.map((project) => (
              <ProjectRailItem
                key={project.id}
                project={project}
                active={project.id === store.selectedProjectId}
                onSelect={() => store.setSelectedProjectId(project.id)}
                onRename={() => setRenameProject(project)}
                onDelete={() => setDeleteProject(project)}
              />
            ))}
            <IconButton
              tooltip="新建项目"
              tooltipSide="right"
              onClick={() => setShowProject(true)}
              className="mt-0.5"
            >
              <Plus />
            </IconButton>
          </div>
          <div className="flex flex-col items-center gap-1">
            <IconButton
              tooltip={theme === 'dark' ? '切换为浅色模式' : '切换为深色模式'}
              tooltipSide="right"
              onClick={toggleTheme}
            >
              {theme === 'dark' ? <Sun /> : <Moon />}
            </IconButton>
            <IconButton
              tooltip="设置与 Skill"
              tooltipSide="right"
              onClick={() => setShowSettings(true)}
            >
              <Settings2 />
            </IconButton>
          </div>
        </nav>

        <aside className="as-scroll flex w-[252px] shrink-0 flex-col overflow-y-auto border-r border-line bg-panel">
          {currentTask ? (
            <>
              <div className="flex h-9 shrink-0 items-center justify-between px-3 pt-1">
                <span className="flex items-center gap-1.5 text-[11px] font-medium tracking-wider text-faint uppercase">
                  <Network size={12} strokeWidth={1.75} />
                  Agents
                  <span className="font-mono text-[11px] tracking-normal normal-case">
                    {store.nodes.length}
                  </span>
                </span>
                {rootNode && (
                  <IconButton
                    size="sm"
                    tooltip="招聘子节点"
                    tooltipSide="bottom"
                    onClick={() => setRecruitParent(rootNode)}
                  >
                    <UserPlus />
                  </IconButton>
                )}
              </div>
              <OrgTree
                nodes={store.nodes}
                presets={store.presets}
                rootNodeId={currentTask.root_node_id}
                selectedNodeId={store.selectedNodeId}
                onSelect={store.selectNodeAndMarkRead}
                onRecruit={setRecruitParent}
                onRename={async (node, name) => {
                  await api.renameNode(node.task_id, node.id, name)
                }}
                onStart={(node) => {
                  void api.startNode(node.task_id, node.id).catch(reportError)
                }}
                onRestart={(node) => {
                  void api.restartNode(node.task_id, node.id).catch(reportError)
                }}
                onStop={(node) => {
                  void api.stopNode(node.task_id, node.id).catch(reportError)
                }}
                onDelete={setDeleteNode}
              />
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-5 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-as-md border border-line bg-elevated text-muted">
                <FolderClosed size={18} strokeWidth={1.75} />
              </div>
              <div className="space-y-1">
                <p className="text-[13px] font-medium text-ink">
                  {currentProject ? '还没有任务' : '还没有项目'}
                </p>
                <p className="text-[12px] leading-relaxed text-muted">
                  {currentProject
                    ? '创建任务以启动你的第一个 Agent 团队'
                    : '选择一个本地目录开始协作'}
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => (currentProject ? setShowTask(true) : setShowProject(true))}
              >
                <Plus />
                {currentProject ? '新建任务' : '新建项目'}
              </Button>
            </div>
          )}
        </aside>

        <main className="relative min-w-0 flex-1 bg-terminal">
          {currentNode ? (
            <>
              <TerminalView
                nodeId={currentNode.id}
                nodes={store.nodes}
                onTerminalData={store.onTerminalData}
              />
              {!isNodeLive && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-terminal/45 backdrop-blur-[1px]">
                  <div className="pointer-events-auto flex flex-col items-center gap-3 rounded-as-lg border border-line bg-panel/90 px-5 py-4 shadow-popover">
                    <p className="text-[12px] text-muted">
                      {currentNode.status === 'exited'
                        ? `进程已退出 (code ${currentNode.exit_code ?? 0})`
                        : 'Agent 尚未运行'}
                    </p>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        void api.startNode(currentNode.task_id, currentNode.id).catch(reportError)
                      }
                    >
                      <Play />
                      启动 Agent
                    </Button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-center text-[13px] text-muted">
              {store.error ?? (store.ready ? '选择一个节点以查看终端' : '正在启动本地内核…')}
            </div>
          )}
        </main>
      </div>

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
          store.setSelectedTaskId(task.id)
          store.selectNode(root.id)
          toast.success(`已创建任务 ${task.name}`)
        }}
      />
      <SettingsDialog
        open={showSettings}
        onOpenChange={setShowSettings}
        presets={store.presets}
        theme={theme}
        onThemeChange={setTheme}
      />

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
        <RenameValueDialog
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
        <RenameValueDialog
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
    </div>
  )
}

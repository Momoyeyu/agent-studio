import { Plus, UserPlus } from 'lucide-react'
import { Button, EmptyState } from '@/ui'
import { BrandMark } from './icons.tsx'

export const WorkspaceEmptyState = ({
  error,
  ready,
  hasProject,
  hasTask,
  hasRootNode,
  onNewProject,
  onNewTask,
  onRecruit,
}: {
  error: string | null
  ready: boolean
  hasProject: boolean
  hasTask: boolean
  hasRootNode: boolean
  onNewProject: () => void
  onNewTask: () => void
  onRecruit: () => void
}) => {
  if (error) {
    return <EmptyState title="连接失败" description={error} className="[&>div]:max-w-[420px]" />
  }
  if (!ready) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-5 px-8 text-center">
        <div className="flex flex-col items-center gap-3">
          <BrandMark size={52} className="drop-shadow-sm" />
          <div className="space-y-1.5">
            <h1 className="text-[18px] font-semibold tracking-tight text-ink">正在启动</h1>
            <p className="text-[14px] text-muted">正在连接本地内核…</p>
          </div>
        </div>
      </div>
    )
  }
  if (!hasProject) {
    return (
      <EmptyState
        icon={<BrandMark size={56} className="drop-shadow-sm" />}
        title="开始协作"
        description="关联一个本地项目目录，组建你的 Agent 团队。"
        action={
          <Button onClick={onNewProject}>
            <Plus />
            新建项目
          </Button>
        }
      />
    )
  }
  if (!hasTask) {
    return (
      <EmptyState
        title="创建任务"
        description="每个任务拥有独立的组织树与工作区，也支持直接导入已有 CLI 会话。"
        action={
          <Button onClick={onNewTask}>
            <Plus />
            新建任务
          </Button>
        }
      />
    )
  }
  return (
    <EmptyState
      title="选择一个 Agent"
      description="在左侧组织树中选择节点以查看终端。"
      action={
        hasRootNode ? (
          <Button onClick={onRecruit}>
            <UserPlus />
            招聘子节点
          </Button>
        ) : undefined
      }
    />
  )
}

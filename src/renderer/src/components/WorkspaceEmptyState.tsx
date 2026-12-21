import { Plus, UserPlus } from 'lucide-react'
import { Button, EmptyState } from '@/ui'
import { useUiSettings } from '../ui-settings-store.ts'
import { BrandMark } from './icons.tsx'
import { OnboardingCards } from './onboarding/OnboardingCards.tsx'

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
  const { uiSettings, uiSettingsLoaded, introPreviewOpen, dismissOnboarding } = useUiSettings()

  if (error) {
    return <EmptyState title="连接失败" description={error} className="[&>div]:max-w-[420px]" />
  }
  if (!ready) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-5 px-8 text-center">
        <div className="flex flex-col items-center gap-3">
          <BrandMark size={52} className="drop-shadow-sm" />
          <div className="space-y-1.5 select-text">
            <h1 className="text-[18px] font-semibold tracking-tight text-ink">正在启动</h1>
            <p className="text-[14px] text-muted">正在连接本地内核…</p>
          </div>
        </div>
      </div>
    )
  }

  const showOnboarding =
    !hasTask && uiSettingsLoaded && (introPreviewOpen || !uiSettings.onboarding_dismissed)

  if (!hasProject && !hasTask) {
    if (showOnboarding) {
      return (
        <div className="flex h-full flex-col items-center justify-start gap-5 overflow-y-auto px-4 py-8 text-center sm:px-8">
          <div className="flex flex-col items-center gap-2 select-text">
            <BrandMark size={44} className="drop-shadow-sm" />
            <h1 className="text-[18px] font-semibold tracking-tight text-ink">开始协作</h1>
            <p className="text-[13.5px] text-muted">创建独立任务，组建你的 Agent 团队。</p>
          </div>
          <OnboardingCards
            hasProject={false}
            onNewProject={onNewProject}
            onNewTask={onNewTask}
            onDismiss={dismissOnboarding}
          />
        </div>
      )
    }
    return (
      <EmptyState
        icon={<BrandMark size={56} className="drop-shadow-sm" />}
        title="开始协作"
        description="创建独立任务，组建你的 Agent 团队。"
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={onNewTask}>
              <Plus />
              新建任务
            </Button>
            <Button variant="secondary" onClick={onNewProject}>
              新建项目
            </Button>
          </div>
        }
      />
    )
  }
  if (!hasTask) {
    if (showOnboarding) {
      return (
        <div className="flex h-full flex-col items-center justify-start gap-5 overflow-y-auto px-4 py-8 text-center sm:px-8">
          <div className="space-y-1.5 select-text">
            <h1 className="text-[18px] font-semibold tracking-tight text-ink">创建任务</h1>
            <p className="text-[13.5px] text-muted">
              每个任务拥有独立的组织树与工作区，也支持直接导入已有 CLI 会话。
            </p>
          </div>
          <OnboardingCards
            hasProject
            onNewProject={onNewProject}
            onNewTask={onNewTask}
            onDismiss={dismissOnboarding}
          />
        </div>
      )
    }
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
            新建顶层 Agent
          </Button>
        ) : undefined
      }
    />
  )
}

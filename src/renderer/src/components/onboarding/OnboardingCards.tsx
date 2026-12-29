import { Compass, GitBranch, Plus, Terminal, X } from 'lucide-react'
import type * as React from 'react'
import { Button, IconButton, Modal } from '@/ui'
import { BrandMark } from '../icons.tsx'
import { ONBOARDING_ACTIONS, ONBOARDING_CARDS, type OnboardingCardCopy } from './onboarding-copy.ts'

const CARD_ICONS: Record<OnboardingCardCopy['id'], React.ReactNode> = {
  team: <GitBranch size={18} strokeWidth={1.75} />,
  cli: <Terminal size={18} strokeWidth={1.75} />,
  decide: <Compass size={18} strokeWidth={1.75} />,
}

export interface OnboardingCardsProps {
  hasProject: boolean
  onNewProject: () => void
  onNewTask: () => void
  onDismiss: () => void
  asDialog?: boolean
}

export const OnboardingCards = ({
  hasProject,
  onNewProject,
  onNewTask,
  onDismiss,
  asDialog,
}: OnboardingCardsProps) => {
  const handlePrimary = () => {
    onDismiss()
    onNewTask()
  }

  const title = '三步上手 Agent Studio'
  const description = '定目标、看汇报、拍板，其余交给你的团队。'
  const steps = (
    <div className="@container">
      <div className="grid grid-cols-1 gap-3 @[590px]:grid-cols-3 @[820px]:gap-4">
        {ONBOARDING_CARDS.map((card, index) => (
          <article
            key={card.id}
            className="flex flex-col gap-3 rounded-as-lg border border-line bg-panel p-4 shadow-card select-text @[820px]:gap-4 @[820px]:p-5"
          >
            <div className="flex items-center justify-between">
              <span className="flex size-9 items-center justify-center rounded-as-md border border-line bg-paper text-accent shadow-card">
                {CARD_ICONS[card.id]}
              </span>
              <span className="font-mono text-[11.5px] font-medium tracking-wider text-faint">
                0{index + 1}
              </span>
            </div>
            <div className="space-y-1">
              <h3 className="text-[14px] leading-snug font-semibold text-balance text-ink @[820px]:text-[15px]">
                {card.title}
              </h3>
              <p className="text-[11.5px] leading-snug text-pretty text-faint">{card.subtitle}</p>
            </div>
            <p className="text-[13px] leading-[1.75] text-pretty text-muted">{card.body}</p>
          </article>
        ))}
      </div>
    </div>
  )
  const actions = (
    <div className="flex flex-wrap items-center justify-center gap-3 sm:justify-end">
      {!hasProject && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            onDismiss()
            onNewProject()
          }}
        >
          新建项目
        </Button>
      )}
      <Button variant="ghost" size="sm" onClick={onDismiss}>
        {ONBOARDING_ACTIONS.secondary}
      </Button>
      <Button size="sm" onClick={handlePrimary}>
        <Plus />
        {ONBOARDING_ACTIONS.primary}
      </Button>
    </div>
  )

  if (asDialog) {
    return (
      <Modal
        open
        onOpenChange={(open) => !open && onDismiss()}
        title={title}
        description={description}
        width="max-w-[1000px]"
        footer={actions}
      >
        {steps}
      </Modal>
    )
  }

  return (
    <section
      data-testid="onboarding-cards"
      aria-label="快速上手"
      className="relative m-auto w-full max-w-[940px] shrink-0 text-left"
    >
      <header className="mb-6 flex items-center gap-4 pr-10 select-text">
        <BrandMark size={52} className="shrink-0 drop-shadow-sm" />
        <div className="space-y-1">
          <h1 className="text-[25px] leading-tight font-semibold tracking-tight text-ink">
            {hasProject ? '创建任务' : '开始协作'}
          </h1>
          <p className="text-[13.5px] text-muted">
            {hasProject ? '创建一个团队，或从已有的 CLI 会话继续。' : description}
          </p>
        </div>
      </header>
      <IconButton
        size="sm"
        tooltip={ONBOARDING_ACTIONS.dismiss}
        aria-label={ONBOARDING_ACTIONS.dismiss}
        onClick={onDismiss}
        className="absolute top-1 right-0"
      >
        <X />
      </IconButton>
      {steps}
      <div className="mt-6">{actions}</div>
    </section>
  )
}

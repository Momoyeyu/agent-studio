import { Compass, GitBranch, Plus, Terminal, X } from 'lucide-react'
import type * as React from 'react'
import { Button, IconButton, Modal } from '@/ui'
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
      <div className="grid grid-cols-1 gap-3 @[620px]:grid-cols-3">
        {ONBOARDING_CARDS.map((card, index) => (
          <article
            key={card.id}
            className="flex flex-col gap-2.5 rounded-[var(--as-radius-md)] border border-line/80 bg-elevated/70 p-4 select-text"
          >
            <div className="flex items-center justify-between">
              <span className="flex h-8 w-8 items-center justify-center rounded-[var(--as-radius-sm)] bg-accent-soft text-accent">
                {CARD_ICONS[card.id]}
              </span>
              <span className="font-mono text-[11px] text-faint">0{index + 1}</span>
            </div>
            <div className="space-y-1">
              <h3 className="text-[13.5px] leading-snug font-semibold text-ink">{card.title}</h3>
              <p className="text-[11.5px] leading-snug text-faint">{card.subtitle}</p>
            </div>
            <p className="text-[12.5px] leading-relaxed text-muted">{card.body}</p>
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
      className="relative w-full max-w-[1040px] shrink-0 rounded-as-lg border border-line bg-panel/80 p-5 text-left shadow-sm sm:p-6"
    >
      <div className="mb-4 pr-9 select-text">
        <h2 className="text-[15px] font-semibold tracking-tight text-ink">{title}</h2>
        <p className="mt-0.5 text-[12px] text-muted">{description}</p>
      </div>
      <IconButton
        size="sm"
        tooltip={ONBOARDING_ACTIONS.dismiss}
        aria-label={ONBOARDING_ACTIONS.dismiss}
        onClick={onDismiss}
        className="absolute top-4 right-4"
      >
        <X />
      </IconButton>
      {steps}
      <div className="mt-5">{actions}</div>
    </section>
  )
}

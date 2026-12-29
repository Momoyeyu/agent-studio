import { type ToastApi, ToastViewport } from '@/ui'
import { useDecisionNotifications } from '../hooks/useDecisionNotifications.ts'
import type { StudioStore } from '../store.ts'
import { useUiSettings } from '../ui-settings-store.ts'
import { OnboardingCards } from './onboarding/OnboardingCards.tsx'
import { StarCard, useStarCard } from './onboarding/StarCard.tsx'
import { DraftRestoredToast } from './WorkspaceBanners.tsx'

interface WorkspaceAmbientLayerProps {
  store: StudioStore
  toast: ToastApi
  settings: {
    settingsOpen: boolean
    requestCloseSettings: (afterClose?: () => void) => void
    openArchivedTask: (taskId: string) => void
  }
  panels: {
    exitReportsOverlay: () => void
    sidebarOpen: boolean
    agentSidebarVisible: boolean
  }
  hasProject: boolean
  hasTask: boolean
  onNewProject: () => void
  onNewTask: () => void
}

export const WorkspaceAmbientLayer = ({
  store,
  toast,
  settings,
  panels,
  hasProject,
  hasTask,
  onNewProject,
  onNewTask,
}: WorkspaceAmbientLayerProps) => {
  const decisionNotifications = useDecisionNotifications({ store, toast, settings, panels })
  const starCard = useStarCard({
    ready: store.ready,
    reportsByTask: store.reportsByTask,
    onHandoffEvent: store.onHandoffEvent,
  })
  const { introPreviewOpen, dismissOnboarding } = useUiSettings()

  const canUseSidebars = panels.sidebarOpen && panels.agentSidebarVisible && !settings.settingsOpen

  return (
    <>
      <ToastViewport
        placement={canUseSidebars ? 'bottom-left' : 'top-right'}
        whenIdle={
          starCard.visible && (
            <StarCard
              thanked={starCard.thanked}
              onStar={starCard.starOnGitHub}
              onDismiss={starCard.dismiss}
            />
          )
        }
      >
        {decisionNotifications.draftNotice && (
          <DraftRestoredToast
            notice={decisionNotifications.draftNotice}
            onOpen={decisionNotifications.openDraftNotice}
            onDismiss={decisionNotifications.dismissDraftNotice}
          />
        )}
      </ToastViewport>
      {introPreviewOpen && hasTask && !settings.settingsOpen && (
        <OnboardingCards
          asDialog
          hasProject={hasProject}
          onNewProject={onNewProject}
          onNewTask={onNewTask}
          onDismiss={dismissOnboarding}
        />
      )}
    </>
  )
}

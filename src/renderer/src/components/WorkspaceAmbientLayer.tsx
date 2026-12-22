import type { ToastApi } from '@/ui'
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

  return (
    <>
      {decisionNotifications.draftNotice && (
        <DraftRestoredToast
          notice={decisionNotifications.draftNotice}
          onOpen={decisionNotifications.openDraftNotice}
          onDismiss={decisionNotifications.dismissDraftNotice}
        />
      )}
      {starCard.visible && (
        <StarCard
          thanked={starCard.thanked}
          onStar={starCard.starOnGitHub}
          onDismiss={starCard.dismiss}
        />
      )}
      {introPreviewOpen && hasTask && !settings.settingsOpen && (
        <div className="pointer-events-none fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto p-6">
          <OnboardingCards
            hasProject={hasProject}
            onNewProject={onNewProject}
            onNewTask={onNewTask}
            onDismiss={dismissOnboarding}
            className="pointer-events-auto bg-panel shadow-popover"
          />
        </div>
      )}
    </>
  )
}

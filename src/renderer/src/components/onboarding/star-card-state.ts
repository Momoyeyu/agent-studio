import type { NodeHandoffState, UserReport } from '../../../../shared/types.ts'
import type { UiSettings } from '../../../../shared/ui-settings.ts'

export const shouldShowStarCard = (
  starState: UiSettings['star_card_state'] | undefined,
  milestoneArrived: boolean
): boolean => starState === 'pending' && milestoneArrived

export const isDeliveredHandoffMilestone = (
  handoff: Pick<NodeHandoffState, 'status'> | undefined
): boolean => handoff?.status === 'delivered'

export class NewUserReportDetector {
  private readonly seenByTask = new Map<string, Set<string>>()

  observe(taskId: string, reports: readonly Pick<UserReport, 'id'>[] | undefined): boolean {
    if (!reports) return false
    const previous = this.seenByTask.get(taskId)
    const current = new Set(reports.map((report) => report.id))
    this.seenByTask.set(taskId, current)
    if (!previous) return false
    for (const id of current) {
      if (!previous.has(id)) return true
    }
    return false
  }

  prune(activeTaskIds: ReadonlySet<string>): void {
    for (const taskId of this.seenByTask.keys()) {
      if (!activeTaskIds.has(taskId)) this.seenByTask.delete(taskId)
    }
  }
}

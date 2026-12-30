import type { AgentNode } from '../../shared/types.ts'

export interface SessionIssueActionRunner {
  onBusyChange: (busy: boolean) => void
  onError: (err: unknown) => void
}

export const runSessionIssueAction = (
  action: () => Promise<unknown>,
  runner: SessionIssueActionRunner
): Promise<void> => {
  runner.onBusyChange(true)
  const settle = () => runner.onBusyChange(false)
  const handleError = (err: unknown) => {
    runner.onError(err)
  }
  try {
    return action()
      .then(() => undefined, handleError)
      .finally(settle)
  } catch (err) {
    handleError(err)
    settle()
    return Promise.resolve()
  }
}

export const releaseSessionConflictFromBanner = (
  node: Pick<AgentNode, 'id' | 'task_id' | 'session_issue'>,
  releaseSessionConflict: (taskId: string, target: string) => Promise<unknown>,
  runner: SessionIssueActionRunner
): Promise<boolean> => {
  if (node.session_issue !== 'owner_conflict') return Promise.resolve(false)
  return runSessionIssueAction(() => releaseSessionConflict(node.task_id, node.id), runner).then(
    () => true
  )
}

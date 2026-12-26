import type { NativeCommandBlock } from '../shared/native-controls.ts'
import type { AgentNode } from '../shared/types.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { hasProtectedInput } from './pty-types.ts'
import type { StudioService } from './service.ts'

/** Whether the caller may still type into the node, rechecked against its current position. */
export const isCallerStillAllowed = (
  service: StudioService,
  nodeId: string,
  callerId: string | null
): boolean => {
  try {
    service.assertInteractionTargetAccess(callerId, service.requireNode(nodeId), 'send keys to')
    return true
  } catch {
    return false
  }
}

/** First guard that forbids typing into the target now, in the documented order. */
export const nativeLiveBlock = (
  service: StudioService,
  node: AgentNode,
  expectedBrand?: string
): NativeCommandBlock | null => {
  const live = service.pty.liveNodes.get(node.id)
  if (!live || live.userStopped) return 'not_running'
  // Settings and aliases can change before the running PTY is restarted.
  if (expectedBrand && live.capabilities?.brand !== expectedBrand) return 'stale'
  // A detected interaction, an on-screen prompt or a local menu such as a picker.
  const onScreen = live.writer.screenState().contentBlocker
  if (service.getInteraction(node.id) || live.activeInteraction || onScreen) return 'dialog_pending'
  if (live.status !== 'idle' || live.claudeWaiting) return 'busy'
  if (hasProtectedInput(live) || hasNodeDraft(service.db.db, node.id)) return 'draft_pending'
  if (live.writer.hasQueuedWork || live.deferredPrompts.length > 0) return 'queued'
  return null
}

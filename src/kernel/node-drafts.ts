import { probeComposerDraft } from './composer-draft-probe.ts'
import type { StudioDb } from './db.ts'
import {
  clearNodeDraftContent,
  getNodeDraft,
  type StoredNodeDraft,
  upsertNodeDraft,
} from './db-drafts.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessViewportText } from './headless-text.ts'
import { isPromptReady } from './interaction-prompt.ts'
import {
  clearTimer,
  hasProtectedInput,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
} from './pty-types.ts'
import { clearTrackedDraft, restoreTrackedDraft } from './user-input-tracker.ts'

export interface NodeDraftTimings {
  debounceMs?: number
  pollMs?: number
  stableMs?: number
  timeoutMs?: number
  restoreVerifyMs?: number
}

interface PendingSave {
  owner: LiveNode
  taskId: string
  content: string
  timer: NodeJS.Timeout
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class NodeDraftStore {
  private readonly pending = new Map<string, PendingSave>()
  private readonly restoreTokens = new Map<string, { owner: LiveNode; token: symbol }>()
  private readonly debounceMs: number
  private readonly pollMs: number
  private readonly stableMs: number
  private readonly timeoutMs: number
  private readonly restoreVerifyMs: number

  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly screen: HeadlessScreenManager,
    private readonly onRestored?: (nodeId: string, taskId: string, chars: number) => void,
    timings: NodeDraftTimings = {}
  ) {
    this.debounceMs = timings.debounceMs ?? 500
    this.pollMs = timings.pollMs ?? 100
    this.stableMs = timings.stableMs ?? 400
    this.timeoutMs = timings.timeoutMs ?? 30_000
    this.restoreVerifyMs = timings.restoreVerifyMs ?? 1500
  }

  onDraftChange(liveNode: LiveNode, kind: 'edit' | 'submit' | 'clear'): void {
    const { nodeId } = liveNode
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.disposed) return
    this.clearPending(liveNode)
    if (kind === 'submit' || kind === 'clear') {
      clearNodeDraftContent(this.db.db, nodeId)
      return
    }
    const taskId = this.db.getNodeTaskId(nodeId)
    if (!taskId) return
    const content = liveNode.promptDraft
    const timer = setTimeout(() => {
      if (this.pending.get(nodeId)?.owner !== liveNode) return
      this.pending.delete(nodeId)
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.disposed) return
      upsertNodeDraft(this.db.db, nodeId, taskId, content)
    }, this.debounceMs)
    timer.unref?.()
    this.pending.set(nodeId, { owner: liveNode, taskId, content, timer })
  }

  flush(liveNode: LiveNode): void {
    const { nodeId } = liveNode
    const hadPending = this.clearPending(liveNode)
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.disposed) return
    const content = liveNode.promptDraft
    if (content) {
      const taskId = this.db.getNodeTaskId(nodeId) ?? getNodeDraft(this.db.db, nodeId)?.task_id
      if (taskId) upsertNodeDraft(this.db.db, nodeId, taskId, content)
      return
    }
    if (hadPending) clearNodeDraftContent(this.db.db, nodeId)
  }

  private clearPending(liveNode: LiveNode): boolean {
    const pending = this.pending.get(liveNode.nodeId)
    if (!pending || pending.owner !== liveNode) return false
    clearTimeout(pending.timer)
    this.pending.delete(liveNode.nodeId)
    return true
  }

  cancelRestore(liveNode: LiveNode): void {
    if (this.restoreTokens.get(liveNode.nodeId)?.owner === liveNode) {
      this.restoreTokens.delete(liveNode.nodeId)
    }
  }

  scheduleRestore(liveNode: LiveNode): void {
    const draft = getNodeDraft(this.db.db, liveNode.nodeId)
    if (!draft) return
    const token = Symbol(liveNode.nodeId)
    this.restoreTokens.set(liveNode.nodeId, { owner: liveNode, token })
    void this.restoreWhenReady(liveNode, draft, token)
  }

  private isStrictlyReady(liveNode: LiveNode): boolean {
    this.screen.flushWrite(liveNode)
    const screen = extractHeadlessViewportText(liveNode.headless)
    return isPromptReady(screen, liveNode.capabilities, { preRendered: true })
  }

  private async restoreWhenReady(
    liveNode: LiveNode,
    draft: StoredNodeDraft,
    token: symbol
  ): Promise<void> {
    const { nodeId } = liveNode
    const baselineSeq = liveNode.userInputSeq
    const baselineWriterSeq = liveNode.writer.inputSequence
    const canRestore = () =>
      this.restoreTokens.get(nodeId)?.token === token &&
      isCurrentLiveNode(this.live, liveNode) &&
      !liveNode.userStopped &&
      !liveNode.disposed &&
      !hasProtectedInput(liveNode) &&
      liveNode.userInputSeq === baselineSeq &&
      liveNode.writer.inputSequence === baselineWriterSeq

    const startedAt = Date.now()
    let readySince: number | null = null
    while (canRestore()) {
      if (this.isStrictlyReady(liveNode)) {
        readySince ??= Date.now()
        if (Date.now() - readySince >= this.stableMs) break
      } else {
        readySince = null
      }
      if (Date.now() - startedAt >= this.timeoutMs) return
      await sleep(this.pollMs)
    }
    if (!canRestore()) return
    let restoredChars = 0
    const restored = await liveNode.writer.restoreDraft(
      draft.content,
      () => canRestore() && this.isStrictlyReady(liveNode),
      (text) => {
        restoreTrackedDraft(liveNode, text)
        restoredChars = liveNode.userDraftChars
      }
    )
    if (!restored || !isCurrentLiveNode(this.live, liveNode)) return
    this.cancelRestore(liveNode)
    this.onRestored?.(nodeId, draft.task_id, restoredChars)
    await this.releasePhantomRestore(liveNode, draft.content, baselineSeq, baselineWriterSeq)
  }

  // Drop a restored draft the CLI never echoed into its composer, so it cannot block Chat forever.
  private async releasePhantomRestore(
    liveNode: LiveNode,
    content: string,
    baselineSeq: number,
    baselineWriterSeq: number
  ): Promise<void> {
    await sleep(this.restoreVerifyMs)
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped || liveNode.disposed) return
    if (liveNode.userComposing) return
    if (
      liveNode.userInputSeq !== baselineSeq ||
      liveNode.writer.inputSequence !== baselineWriterSeq
    ) {
      return
    }
    if (!liveNode.userTyping || liveNode.promptDraft !== content) return
    this.screen.flushWrite(liveNode)
    if (probeComposerDraft(liveNode.headless, { composerOnly: true }).hasDraft) return
    clearTimer(liveNode, 'userIdleTimer')
    clearTrackedDraft(liveNode)
    clearNodeDraftContent(this.db.db, liveNode.nodeId)
  }
}

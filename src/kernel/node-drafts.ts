import type { StudioDb } from './db.ts'
import {
  clearNodeDraftContent,
  getNodeDraft,
  type StoredNodeDraft,
  upsertNodeDraft,
} from './db-drafts.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessViewportText } from './headless-text.ts'
import { detectInteractiveBlocker, isAgentBusyScreen, isPromptReady } from './interaction-prompt.ts'
import { isCurrentLiveNode, type LiveNode, type LiveNodeLookup } from './pty-types.ts'

export interface NodeDraftTimings {
  debounceMs?: number
  pollMs?: number
  stableMs?: number
  timeoutMs?: number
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
  }

  onDraftChange(liveNode: LiveNode, kind: 'edit' | 'submit' | 'clear'): void {
    const { nodeId } = liveNode
    this.clearPending(liveNode)
    if (kind === 'submit' || kind === 'clear') {
      clearNodeDraftContent(this.db.db, nodeId)
      return
    }
    const taskId = this.db.getNodeTaskId(nodeId)
    if (!taskId) return
    const content = liveNode.promptDraft
    const timer = setTimeout(() => {
      if (this.pending.get(nodeId)?.owner === liveNode) this.pending.delete(nodeId)
      upsertNodeDraft(this.db.db, nodeId, taskId, content)
    }, this.debounceMs)
    timer.unref?.()
    this.pending.set(nodeId, { owner: liveNode, taskId, content, timer })
  }

  flush(liveNode: LiveNode): void {
    const { nodeId } = liveNode
    const hadPending = this.clearPending(liveNode)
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
    if (!screen.trim()) return false
    return (
      isPromptReady(screen, liveNode.capabilities, { preRendered: true }) === true &&
      !detectInteractiveBlocker(screen, { preRendered: true }) &&
      !isAgentBusyScreen(screen, { preRendered: true })
    )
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
      liveNode.promptDraft === '' &&
      liveNode.userDraftChars === 0 &&
      !liveNode.userTyping &&
      !liveNode.userComposing &&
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
    const restored = await liveNode.writer.restoreDraft(draft.content, canRestore)
    if (!restored || !isCurrentLiveNode(this.live, liveNode)) return
    this.cancelRestore(liveNode)
    liveNode.promptDraft = draft.content
    liveNode.userDraftChars = [...draft.content].length
    this.onRestored?.(nodeId, draft.task_id, liveNode.userDraftChars)
  }
}

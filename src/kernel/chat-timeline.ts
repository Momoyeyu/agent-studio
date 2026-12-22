import { type FSWatcher, watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import type {
  AgentNode,
  ChatCapability,
  ChatHistoryPage,
  ChatResetEvent,
  ChatSessionSegment,
  ChatSubscribeResult,
  StudioEvent,
} from '../shared/types.ts'
import { detectChatCapability, usesFallbackScreen } from './chat-capability.ts'
import { ChatNodeState } from './chat-node-state.ts'
import type { ParsedChatItem } from './chat-parsers.ts'
import { locateSegmentTranscript, type SafeTranscriptFile } from './chat-source.ts'
import { isSqliteChatPath } from './chat-sqlite.ts'
import { ensureNodeSessionSegment, onSessionSegmentTransition } from './db-session-segments.ts'
import type { StudioService } from './service.ts'

const DEFAULT_PAGE_SIZE = 50
const MAX_PAGE_SIZE = 200
const POLL_MS = 500
const DEBOUNCE_MS = 200
const FLUSH_MS = 100
const FALLBACK_SCREEN_LINES = 120

interface NodeWatchers {
  watcher: FSWatcher | null
  debounceTimer: NodeJS.Timeout | null
  flushTimer: NodeJS.Timeout | null
  capability: ChatCapability
  lastScreen: string
  boundFileHint: string | null
  pendingHistory?: Pick<ChatHistoryPage, 'oldest_seq' | 'has_more'>
}

export class ChatTimelineService {
  private readonly states = new Map<string, ChatNodeState>()
  private readonly watchers = new Map<string, NodeWatchers>()
  private pollTimer: NodeJS.Timeout | null = null
  private readonly unsubscribeTransitions: () => void

  constructor(
    private readonly service: StudioService,
    private readonly broadcast: (event: StudioEvent) => void
  ) {
    this.unsubscribeTransitions = onSessionSegmentTransition((transition) => {
      const current = this.states.get(transition.node_id)
      if (!current) return
      this.flushTailer(current)
      // Follow the database, not the event: a reverted return has already deleted its segment.
      const { state, latest, rebuilt } = this.refreshState(current)
      state.segmentsDirty = true
      if (!rebuilt && (transition.reason === 'handoff' || transition.reason === 'return')) {
        this.flushPending(state)
        this.broadcastReset(state, transition.reason, transition.next)
      }
      this.closeTailer(state.nodeId)
      if (latest) state.switchSegment(latest)
      this.scheduleFlush(state)
    })
  }

  async subscribe(nodeId: string): Promise<ChatSubscribeResult> {
    const node = this.service.requireNode(nodeId)
    ensureNodeSessionSegment(this.service.db.db, node)
    let state = this.states.get(nodeId)
    if (!state) {
      state = new ChatNodeState(nodeId, node.task_id, this.service)
      this.states.set(nodeId, state)
      this.watchers.set(nodeId, {
        watcher: null,
        debounceTimer: null,
        flushTimer: null,
        capability: 'unsupported',
        lastScreen: '',
        boundFileHint: null,
      })
      state.loadOlder(DEFAULT_PAGE_SIZE)
      this.startPolling()
    } else {
      state = this.refreshState(state).state
    }
    const latest = state.segments[state.segments.length - 1]
    if (latest && state.activeSegmentId !== latest.id) {
      this.closeTailer(nodeId)
      state.switchSegment(latest)
    }
    this.pollNode(state)
    const { capability, reason } = detectChatCapability(this.service, node, state.segments)
    const entry = this.watchers.get(nodeId)
    if (entry) entry.capability = capability
    const fallbackScreen = this.readFallbackScreen(nodeId, capability)
    if (entry) {
      entry.lastScreen = fallbackScreen
      entry.pendingHistory = undefined
    }
    state.segmentsDirty = false
    state.pending = []
    state.pendingIds.clear()
    if (entry?.flushTimer) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = null
    }
    return {
      node_id: nodeId,
      capability,
      ...(reason ? { reason } : {}),
      segments: state.segments,
      page: state.tailPage(),
      ...(fallbackScreen ? { fallback_screen: fallbackScreen } : {}),
    }
  }

  async unsubscribe(nodeId: string): Promise<{ ok: boolean }> {
    this.teardownNode(nodeId)
    this.stopPollingIfIdle()
    return { ok: true }
  }

  async history(nodeId: string, beforeSeq?: number, limit?: number): Promise<ChatHistoryPage> {
    const node = this.service.requireNode(nodeId)
    ensureNodeSessionSegment(this.service.db.db, node)
    const state = this.states.get(nodeId) ?? new ChatNodeState(nodeId, node.task_id, this.service)
    const count = Math.min(Math.max(limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE)
    const hadItems = state.items.length > 0
    const page = state.historyPage(beforeSeq, count)
    if (!hadItems && this.states.has(nodeId) && state.items.length > 0) {
      this.enqueueFirstPage(state)
      this.scheduleFlush(state)
    }
    return page
  }

  dispose(): void {
    this.unsubscribeTransitions()
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
    for (const nodeId of [...this.states.keys()]) this.teardownNode(nodeId)
  }

  private pollNode(polled: ChatNodeState): void {
    const node = this.service.db.getNode(polled.nodeId)
    if (!node) {
      this.teardownNode(polled.nodeId)
      this.stopPollingIfIdle()
      return
    }
    ensureNodeSessionSegment(this.service.db.db, node)
    const { state, latest } = this.refreshState(polled)
    if (latest && latest.id !== state.activeSegmentId) {
      this.flushTailer(state)
      state.segmentsDirty = true
      this.closeTailer(state.nodeId)
      state.switchSegment(latest)
      this.scheduleFlush(state)
    }
    if (state.refreshOutgoingDeliveries()) this.scheduleFlush(state)
    const entry = this.watchers.get(state.nodeId)
    const active = state.activeSegment
    if (active) {
      this.syncTailer(node, state, active, entry)
      this.flushTailer(state)
    }
    if (entry?.capability === 'unsupported') {
      entry.capability = detectChatCapability(this.service, node, state.segments).capability
    }
    if (entry && usesFallbackScreen(entry.capability)) {
      if (this.readFallbackScreen(state.nodeId, entry.capability) !== entry.lastScreen)
        this.scheduleFlush(state)
    }
  }

  private syncTailer(
    node: AgentNode,
    state: ChatNodeState,
    active: ChatSessionSegment,
    entry: NodeWatchers | undefined
  ): void {
    const brand = active.base_preset_id ?? active.preset_id
    const hint =
      brand === 'codex'
        ? (this.service.pty.liveNodes.get(node.id)?.sessionCapture?.boundFile ?? null)
        : null
    const hintChanged = Boolean(hint && hint !== entry?.boundFileHint)
    if (entry) entry.boundFileHint = hint
    if (state.tailer && !hintChanged) return
    const preferred = hint ? locateSegmentTranscript(this.service.db, node, active, hint) : null
    const file =
      preferred ?? (state.tailer ? null : locateSegmentTranscript(this.service.db, node, active))
    if (!file || (state.tailer && file.realPath === state.activeTranscriptPath)) return
    if (state.tailer) {
      const tailer = state.tailer
      const endOffset = tailer.readCurrentSize()
      do {
        const before = tailer.currentOffset
        this.flushTailer(state)
        if (tailer.currentOffset <= before) break
      } while (tailer.currentOffset < endOffset)
      this.closeTailer(node.id)
    }
    if (state.items.length === 0) {
      state.loadOlder(DEFAULT_PAGE_SIZE)
      this.enqueueFirstPage(state)
      this.scheduleFlush(state)
    }
    if (state.attachTailer(active, file)) this.scheduleFlush(state)
    if (entry) entry.capability = 'jsonl'
    this.watchFile(state, file)
  }

  /**
   * Re-reads the node's segments. One deleted since (a reverted return) leaves items and cursors
   * read for it behind, so the view is rebuilt as after a kernel restart; the `return` reset makes
   * clients re-subscribe to it.
   */
  private refreshState(state: ChatNodeState): {
    state: ChatNodeState
    latest: ChatSessionSegment | undefined
    rebuilt: boolean
  } {
    const latest = state.refreshSegments()
    if (!state.lostSegment) return { state, latest, rebuilt: false }
    this.closeTailer(state.nodeId)
    const entry = this.watchers.get(state.nodeId)
    if (entry?.flushTimer) clearTimeout(entry.flushTimer)
    if (entry) {
      entry.flushTimer = null
      entry.pendingHistory = undefined
    }
    const fresh = new ChatNodeState(state.nodeId, state.taskId, this.service)
    this.states.set(state.nodeId, fresh)
    fresh.loadOlder(DEFAULT_PAGE_SIZE)
    if (latest) this.broadcastReset(fresh, 'return', latest)
    return { state: fresh, latest, rebuilt: true }
  }

  private broadcastReset(
    state: ChatNodeState,
    reason: ChatResetEvent['reason'],
    segment: ChatSessionSegment
  ): void {
    this.broadcast({
      type: 'chat_reset',
      node_id: state.nodeId,
      task_id: state.taskId,
      reason,
      segment,
    })
  }

  private readFallbackScreen(nodeId: string, capability: ChatCapability): string {
    if (!usesFallbackScreen(capability) || !this.service.pty.liveNodes.has(nodeId)) return ''
    return this.service.pty.getRenderedScreen(nodeId, FALLBACK_SCREEN_LINES)
  }

  private flushTailer(state: ChatNodeState): void {
    const active = state.activeSegment
    if (!state.tailer || !active) return
    const inc = state.tailer.readIncrement()
    const items = state.windows.ownLive(active.id, inc.items)
    if (inc.reset) {
      const isCompact = inc.reset === 'compact'
      const divider: ParsedChatItem = {
        sourceId: `reset-${Date.now()}`,
        kind: 'system',
        created_at: Date.now(),
        text: isCompact ? '' : '会话记录已被重写，继续展示最新记录',
        ...(isCompact ? { divider: { kind: 'compact' as const } } : {}),
      }
      state.appendParsed(active, [divider, ...items])
      this.flushPending(state)
      this.broadcastReset(state, inc.reset, active)
      return
    }
    if (items.length > 0) {
      state.appendParsed(active, items)
      this.scheduleFlush(state)
    }
  }

  private watchFile(state: ChatNodeState, file: SafeTranscriptFile): void {
    const entry = this.watchers.get(state.nodeId)
    if (!entry) return
    entry.watcher?.close()
    entry.watcher = null
    const schedulePoll = () => {
      if (entry.debounceTimer) return
      entry.debounceTimer = setTimeout(() => {
        entry.debounceTimer = null
        if (this.states.get(state.nodeId) === state) this.pollNode(state)
      }, DEBOUNCE_MS)
      entry.debounceTimer.unref()
    }
    try {
      if (!isSqliteChatPath(file.realPath)) {
        entry.watcher = watch(file.path, { persistent: false }, schedulePoll)
        return
      }
      const base = basename(file.realPath)
      const watchedNames = new Set([base, `${base}-wal`, `${base}-shm`])
      entry.watcher = watch(dirname(file.realPath), { persistent: false }, (_event, filename) => {
        if (filename !== null && !watchedNames.has(filename.toString())) return
        schedulePoll()
      })
    } catch {
      entry.watcher = null
    }
  }

  private enqueueFirstPage(state: ChatNodeState): void {
    const page = state.tailPage()
    const entry = this.watchers.get(state.nodeId)
    if (entry) entry.pendingHistory = { has_more: page.has_more, oldest_seq: page.oldest_seq }
    for (const item of page.items) {
      if (state.pendingIds.has(item.id)) continue
      state.pendingIds.add(item.id)
      state.pending.push(item)
    }
  }

  private scheduleFlush(state: ChatNodeState): void {
    const entry = this.watchers.get(state.nodeId)
    if (!entry || entry.flushTimer) return
    entry.flushTimer = setTimeout(() => {
      entry.flushTimer = null
      if (this.states.get(state.nodeId) === state) this.flushPending(state)
    }, FLUSH_MS)
    entry.flushTimer.unref()
  }

  private flushPending(state: ChatNodeState): void {
    const entry = this.watchers.get(state.nodeId)
    if (entry?.flushTimer) {
      clearTimeout(entry.flushTimer)
      entry.flushTimer = null
    }
    const segmentsDirty = state.segmentsDirty
    state.segmentsDirty = false
    const capability = entry?.capability ?? 'unsupported'
    const screen = entry ? this.readFallbackScreen(state.nodeId, capability) : ''
    const screenChanged =
      entry !== undefined && usesFallbackScreen(capability) && screen !== entry.lastScreen
    if (screenChanged && entry) entry.lastScreen = screen
    const history = entry?.pendingHistory
    if (entry) entry.pendingHistory = undefined
    if (state.pending.length === 0 && !segmentsDirty && !screenChanged && !history) return
    const items = [...state.pending]
    state.pending = []
    state.pendingIds.clear()
    this.broadcast({
      type: 'chat_delta',
      node_id: state.nodeId,
      task_id: state.taskId,
      items,
      ...(segmentsDirty ? { segments: state.segments } : {}),
      ...(history ? { history } : {}),
      ...(capability === 'jsonl' ? { capability } : {}),
      ...(screenChanged ? { fallback_screen: screen } : {}),
    })
  }

  private startPolling(): void {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      for (const state of [...this.states.values()]) this.pollNode(state)
    }, POLL_MS)
    this.pollTimer.unref()
  }

  private stopPollingIfIdle(): void {
    if (this.states.size > 0 || !this.pollTimer) return
    clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  private closeTailer(nodeId: string): void {
    this.states.get(nodeId)?.tailer?.close()
    const state = this.states.get(nodeId)
    if (state) state.tailer = null
    const entry = this.watchers.get(nodeId)
    entry?.watcher?.close()
    if (entry) entry.watcher = null
  }

  private teardownNode(nodeId: string): void {
    this.closeTailer(nodeId)
    const entry = this.watchers.get(nodeId)
    if (entry?.debounceTimer) clearTimeout(entry.debounceTimer)
    if (entry?.flushTimer) clearTimeout(entry.flushTimer)
    this.watchers.delete(nodeId)
    this.states.delete(nodeId)
  }
}

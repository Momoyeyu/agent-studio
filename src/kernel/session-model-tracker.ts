import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { staticModelFields } from './model-discovery.ts'
import type { DetectedModelMeta, InitialSessionModel } from './session-capture/types.ts'

const MODEL_COMMAND_SIGNAL_WINDOW_MS = 15000

// Tracks which session owns a node's session-detected model and when an explicit `/model` switch
// happened, so same-session restarts keep guarding against pre-switch transcript records.
export class SessionModelTracker {
  private readonly sessionIds = new Map<string, string>()
  private readonly switchedAt = new Map<string, { sessionId: string; at: number }>()
  private readonly commandAt = new Map<string, number>()

  noteModelCommand(nodeId: string, now: number): void {
    this.commandAt.set(nodeId, now)
  }

  hasModelCommandSignal(nodeId: string): boolean {
    return Date.now() - (this.commandAt.get(nodeId) ?? 0) < MODEL_COMMAND_SIGNAL_WINDOW_MS
  }

  buildInitialModel(
    db: StudioDb,
    fallback: AgentNode,
    initialSessionId: string | null
  ): InitialSessionModel | null {
    const nodeId = fallback.id
    const current = db.getNode(nodeId) ?? fallback
    const model = current.detected_model_source === 'session' ? current.detected_model?.trim() : ''
    if (!initialSessionId || !model) return null
    const remembered = this.switchedAt.get(nodeId)
    return {
      sessionId: initialSessionId,
      model,
      switchedAt: remembered?.sessionId === initialSessionId ? remembered.at : current.updated_at,
    }
  }

  recordDetected(nodeId: string, sessionId: string | null, meta?: DetectedModelMeta): void {
    if (!sessionId) return
    this.sessionIds.set(nodeId, sessionId)
    if (meta?.explicit) {
      this.switchedAt.set(nodeId, { sessionId, at: meta.switchedAt ?? Date.now() })
    }
  }

  dropStale(db: StudioDb, nodeId: string, node: AgentNode, nextSessionId: string): void {
    if (node.detected_model_source !== 'session') return
    const ownerSession = this.sessionIds.get(nodeId) ?? node.session_id?.trim()
    if (ownerSession && ownerSession === nextSessionId) {
      this.sessionIds.set(nodeId, nextSessionId)
      return
    }
    this.sessionIds.delete(nodeId)
    this.switchedAt.delete(nodeId)
    db.updateNode(nodeId, staticModelFields(db, node))
  }
}

import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { staticModelFields } from './model-discovery.ts'
import { isModelCommandTarget } from './pty-model-command.ts'
import type {
  DetectedModelMeta,
  InitialSessionModel,
  ModelCommandRequest,
} from './session-capture/types.ts'

const MODEL_COMMAND_SIGNAL_WINDOW_MS = 15000

type ModelCommandShape = Pick<ModelCommandRequest, 'model' | 'picker'>

export const parseModelCommandLine = (normalized: string): ModelCommandShape | null => {
  if (!normalized.startsWith('/')) return null
  const [name, ...tokens] = normalized.split(' ')
  if (name?.toLowerCase() !== '/model') return null
  if (tokens.length === 0) return { model: null, picker: true }
  return { model: tokens.find((token) => token && !token.startsWith('-')) ?? null, picker: false }
}

export const confirmedNodeModel = (node: AgentNode, model: string): string | null | undefined => {
  if (node.startup_command?.trim()) return undefined
  const trimmed = model.trim()
  const next = trimmed.toLowerCase() === 'default' ? null : trimmed
  if (next !== null && !isModelCommandTarget(next)) return undefined
  return next === node.model ? undefined : next
}

export class SessionModelTracker {
  private readonly sessionIds = new Map<string, string>()
  private readonly switchedAt = new Map<string, { sessionId: string; at: number }>()
  private readonly commandRequests = new Map<string, ModelCommandRequest>()

  noteModelCommand(nodeId: string, request: ModelCommandShape, now: number): void {
    this.commandRequests.set(nodeId, { ...request, at: now })
  }

  modelCommandRequest(nodeId: string): ModelCommandRequest | null {
    const request = this.commandRequests.get(nodeId)
    if (!request || Date.now() - request.at >= MODEL_COMMAND_SIGNAL_WINDOW_MS) return null
    return request
  }

  clearModelCommandRequest(nodeId: string): void {
    this.commandRequests.delete(nodeId)
  }

  hasModelCommandSignal(nodeId: string): boolean {
    return this.modelCommandRequest(nodeId) !== null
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

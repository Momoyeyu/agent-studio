import { randomUUID } from 'node:crypto'
import type { AgentNode, NodeInteractionState } from '../shared/types.ts'
import { type InteractivePromptMatch, stableInteractionKey } from './interaction-labels.ts'

interface InteractionEntry {
  key: string
  // A dismissed prompt keeps its key until the screen changes.
  state: NodeInteractionState | null
}

const describeInteraction = (
  node: AgentNode,
  prompt: InteractivePromptMatch,
  now: number,
  previous?: NodeInteractionState
): NodeInteractionState => ({
  id: previous?.id ?? randomUUID(),
  task_id: node.task_id,
  node_id: node.id,
  kind: prompt.kind,
  label: prompt.label,
  excerpt: prompt.excerpt,
  detected_at: previous?.detected_at ?? now,
  updated_at: now,
  // Parent agents inspect prompts via status/peek. Never inject alerts into their PTYs.
  notified_parent_at: null,
  escalated_to_user: previous?.escalated_to_user ?? false,
  escalation_note: previous?.escalation_note ?? null,
})

export class NodeInteractions {
  private readonly entries = new Map<string, InteractionEntry>()

  constructor(
    private readonly events: {
      interaction?: (state: NodeInteractionState) => void
      interactionCleared?: (nodeId: string, taskId: string) => void
    }
  ) {}

  get(nodeId: string): NodeInteractionState | null {
    return this.entries.get(nodeId)?.state ?? null
  }

  *values(): IterableIterator<NodeInteractionState> {
    for (const { state } of this.entries.values()) if (state) yield state
  }

  clear(nodeId: string, previous?: InteractivePromptMatch | null): void {
    const entry = this.entries.get(nodeId)
    if (!entry) return
    if (
      previous &&
      entry.state?.escalated_to_user &&
      entry.key !== stableInteractionKey(previous)
    ) {
      return
    }
    this.entries.delete(nodeId)
    if (entry.state) this.events.interactionCleared?.(nodeId, entry.state.task_id)
  }

  dismiss(nodeId: string): void {
    const entry = this.entries.get(nodeId)
    if (!entry?.state) return
    const { task_id } = entry.state
    entry.state = null
    this.events.interactionCleared?.(nodeId, task_id)
  }

  detect(node: AgentNode, prompt: InteractivePromptMatch): void {
    const key = stableInteractionKey(prompt)
    const entry = this.entries.get(node.id)
    const previous = entry?.key === key ? entry.state : undefined
    if (previous === null) return
    this.publish(describeInteraction(node, prompt, Date.now(), previous), key)
  }

  escalate(
    node: AgentNode,
    note: string | null,
    detectPrompt: () => InteractivePromptMatch | null
  ): NodeInteractionState {
    const now = Date.now()
    const current =
      this.get(node.id) ??
      describeInteraction(
        node,
        detectPrompt() ?? {
          kind: 'modal',
          label: '交互已上报用户',
          excerpt: note ?? '',
        },
        now
      )
    const state = { ...current, escalated_to_user: true, escalation_note: note, updated_at: now }
    this.publish(state, stableInteractionKey(state))
    return state
  }

  private publish(state: NodeInteractionState, key: string): void {
    if (this.entries.get(state.node_id)?.state === null) this.entries.delete(state.node_id)
    this.entries.set(state.node_id, { key, state })
    this.events.interaction?.(state)
  }
}

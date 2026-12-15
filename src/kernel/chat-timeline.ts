import type { ChatHistoryPage, ChatSubscribeResult, StudioEvent } from '../shared/types.ts'
import type { StudioService } from './service.ts'

export class ChatTimelineService {
  constructor(
    private readonly service: StudioService,
    private readonly broadcast: (event: StudioEvent) => void
  ) {}

  async subscribe(nodeId: string): Promise<ChatSubscribeResult> {
    this.service.requireNode(nodeId)
    void this.broadcast
    return {
      node_id: nodeId,
      capability: 'waiting',
      reason: '正在等待 Agent 生成会话记录…',
      segments: [],
      page: { node_id: nodeId, items: [], has_more: false, oldest_seq: null },
    }
  }

  async unsubscribe(nodeId: string): Promise<{ ok: boolean }> {
    void nodeId
    return { ok: true }
  }

  async history(nodeId: string, _beforeSeq?: number, _limit?: number): Promise<ChatHistoryPage> {
    this.service.requireNode(nodeId)
    return { node_id: nodeId, items: [], has_more: false, oldest_seq: null }
  }

  dispose(): void {}
}

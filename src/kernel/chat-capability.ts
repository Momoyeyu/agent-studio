import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type { AgentNode, ChatCapability, ChatSessionSegment } from '../shared/types.ts'
import { locateSegmentTranscript, SUPPORTED_CHAT_BRANDS } from './chat-source.ts'
import type { StudioService } from './service.ts'

export const usesFallbackScreen = (capability: ChatCapability): boolean =>
  capability === 'terminal_fallback' || capability === 'waiting'

/** How the chat view can render a node: a structured transcript, or why it falls back. */
export const detectChatCapability = (
  service: StudioService,
  node: AgentNode,
  segments: readonly ChatSessionSegment[]
): { capability: ChatCapability; reason?: string } => {
  for (const segment of [...segments].reverse()) {
    if (locateSegmentTranscript(service.db, node, segment)) return { capability: 'jsonl' }
  }
  const latest = segments[segments.length - 1]
  const brand = latest?.base_preset_id ?? latest?.preset_id ?? node.preset_id
  if (SUPPORTED_CHAT_BRANDS.has(brand)) {
    return { capability: 'waiting', reason: '正在等待 Agent 生成会话记录…' }
  }
  if (PUBLIC_CLI_CAPABILITIES[brand]) {
    return {
      capability: 'terminal_fallback',
      reason: '该 CLI 暂不支持结构化对话视图，正在展示终端输出摘要',
    }
  }
  const hasOutput = service.pty.getSnapshotWithOffset(node).total_chars > 0
  return hasOutput
    ? { capability: 'terminal_fallback', reason: '暂不支持结构化对话视图，正在展示终端输出摘要' }
    : { capability: 'unsupported', reason: '当前节点没有可识别的结构化对话记录' }
}

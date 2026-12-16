import type {
  ChatErrorInfo,
  ChatTimelineItem,
  ChatToolCallInfo,
} from '../../../../shared/chat-types.ts'

const stripErrorEnvelope = (line: string): string => {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{') || trimmed.length > 4096) return trimmed
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string } | string
      message?: string
    }
    if (typeof parsed.error === 'string') return parsed.error
    if (parsed.error && typeof parsed.error.message === 'string') return parsed.error.message
    if (typeof parsed.message === 'string') return parsed.message
  } catch {
    return trimmed
  }
  return trimmed
}

const firstMeaningfulLine = (raw: string): string => {
  for (const line of raw.split('\n')) {
    const cleaned = line.trim()
    if (cleaned) return stripErrorEnvelope(cleaned)
  }
  return ''
}

export const briefToolFailure = (tool: ChatToolCallInfo): string => {
  const first = firstMeaningfulLine(tool.output_tail ?? '')
  const text = first.toLowerCase()
  if (/image|图片/.test(text)) {
    if (/exceed|too large|max(?:imum)? allowed|dimension|5\s*mb|size limit|尺寸|过大/.test(text)) {
      return '图片尺寸或体积超出模型限制'
    }
    if (/not support|unsupported|cannot process|mime/.test(text)) {
      return '当前模型不支持图片输入'
    }
    if (
      /invalid|corrupt|decode|could not (?:read|process)|failed to (?:read|process)|无法读取/.test(
        text
      )
    ) {
      return '图片读取失败或格式无效'
    }
  }
  const cleaned = first
    .replace(/^(?:error|exception|tool error|failed)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
  if (!cleaned) return '执行失败'
  return cleaned.length > 80 ? `${cleaned.slice(0, 80)}…` : cleaned
}

export const buildToolErrorInfo = (item: ChatTimelineItem): ChatErrorInfo | null => {
  const tool = item.tool
  if (!tool || tool.status !== 'error') return null
  const name = tool.name || '工具'
  return {
    title: `${name} 失败 · ${briefToolFailure(tool)}`,
    detail: tool.output_tail || tool.input_excerpt || undefined,
  }
}

import { parseAgyLine } from './chat-parser-agy.ts'
import { createClaudeLineParser } from './chat-parser-claude.ts'
import { parseCodexLine } from './chat-parser-codex.ts'
import { parseGeminiDocument, parseGeminiLine } from './chat-parser-gemini.ts'
import { createKimiLineParser } from './chat-parser-kimi.ts'
import type { ChatBrandParser } from './chat-parser-utils.ts'

export * from './chat-parser-utils.ts'

export const createChatParser = (brand: string): ChatBrandParser => {
  switch (brand) {
    case 'claude':
      return { parseLine: createClaudeLineParser() }
    case 'codex':
      return { parseLine: parseCodexLine() }
    case 'gemini':
    case 'qwen':
      return { parseLine: parseGeminiLine, parseDocument: parseGeminiDocument }
    case 'kimi':
      return { parseLine: createKimiLineParser() }
    case 'agy':
      return { parseLine: parseAgyLine }
    default:
      return { parseLine: () => [] }
  }
}

export const parserForSegment = (presetId: string, basePresetId: string | null): ChatBrandParser =>
  createChatParser(basePresetId ?? presetId)

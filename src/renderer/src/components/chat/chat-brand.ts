import type { ChatSessionSegment } from '../../../../shared/chat-types.ts'

export type ChatBrandFamily =
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'kimi'
  | 'agy'
  | 'opencode'
  | 'qwen'
  | 'generic'

export type ChatUserPromptStyle = 'card' | 'prompt-strip'

export interface ChatBrandProfile {
  family: ChatBrandFamily
  label: string
  promptGlyph: '❯' | '›' | '>'
  workingLabel: string
  emptyTitle: string
  userStyle: ChatUserPromptStyle
}

const FAMILY_ALIASES: Record<string, ChatBrandFamily> = {
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  kimi: 'kimi',
  'kimi-cli': 'kimi',
  agy: 'agy',
  antigravity: 'agy',
  opencode: 'opencode',
  'opencode-ai': 'opencode',
  qwen: 'qwen',
  'qwen-code': 'qwen',
}

export const CHAT_BRAND_PROFILES: Record<ChatBrandFamily, ChatBrandProfile> = {
  claude: {
    family: 'claude',
    label: 'Claude Code',
    promptGlyph: '❯',
    workingLabel: '正在思考',
    emptyTitle: 'Claude Code 会话暂无记录',
    userStyle: 'card',
  },
  codex: {
    family: 'codex',
    label: 'Codex',
    promptGlyph: '›',
    workingLabel: '正在处理',
    emptyTitle: 'Codex 会话暂无记录',
    userStyle: 'prompt-strip',
  },
  gemini: {
    family: 'gemini',
    label: 'Gemini CLI',
    promptGlyph: '>',
    workingLabel: '正在思考',
    emptyTitle: 'Gemini CLI 会话暂无记录',
    userStyle: 'card',
  },
  kimi: {
    family: 'kimi',
    label: 'Kimi Code',
    promptGlyph: '❯',
    workingLabel: '正在思考',
    emptyTitle: 'Kimi Code 会话暂无记录',
    userStyle: 'card',
  },
  agy: {
    family: 'agy',
    label: 'Antigravity',
    promptGlyph: '›',
    workingLabel: '正在思考',
    emptyTitle: 'Antigravity 会话暂无记录',
    userStyle: 'card',
  },
  opencode: {
    family: 'opencode',
    label: 'OpenCode',
    promptGlyph: '❯',
    workingLabel: '正在处理',
    emptyTitle: 'OpenCode 会话暂无记录',
    userStyle: 'prompt-strip',
  },
  qwen: {
    family: 'qwen',
    label: 'Qwen Code',
    promptGlyph: '>',
    workingLabel: '正在思考',
    emptyTitle: 'Qwen Code 会话暂无记录',
    userStyle: 'card',
  },
  generic: {
    family: 'generic',
    label: 'CLI',
    promptGlyph: '❯',
    workingLabel: '正在思考',
    emptyTitle: '暂无对话记录',
    userStyle: 'card',
  },
}

const executableToken = (command: string): string | null => {
  const tokens = command
    .trim()
    .split(/\s+/)
    .filter((tok) => tok && tok !== 'env' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok))
  for (const tok of tokens.slice(0, 4)) {
    if (tok.startsWith('-')) continue
    return tok
      .replace(/^["']|["']$/g, '')
      .replace(/^.*[\\/]/, '')
      .toLowerCase()
      .replace(/\.(?:cmd|bat|exe|ps1)$/u, '')
  }
  return null
}

export const normalizeChatBrandFamily = (raw: string | null | undefined): ChatBrandFamily => {
  const key = raw?.trim().toLowerCase() ?? ''
  if (!key) return 'generic'
  const direct = FAMILY_ALIASES[key]
  if (direct) return direct
  const exe = executableToken(key)
  return (exe ? FAMILY_ALIASES[exe] : undefined) ?? 'generic'
}

export interface ChatBrandSource {
  cliFamily?: string | null
  startupCommand?: string | null
  basePresetId?: string | null
  presetId?: string | null
  segments?: readonly ChatSessionSegment[]
}

const latestSegmentPreset = (
  segments: readonly ChatSessionSegment[] | undefined
): string | null => {
  if (!segments || segments.length === 0) return null
  let latest = segments[0]
  for (const seg of segments) {
    if (latest && seg.seq >= latest.seq) latest = seg
  }
  return latest ? (latest.base_preset_id ?? latest.preset_id) : null
}

export const resolveChatBrandFamily = (source: ChatBrandSource): ChatBrandFamily => {
  const candidates = [
    source.cliFamily,
    source.startupCommand,
    source.basePresetId,
    source.presetId,
    latestSegmentPreset(source.segments),
  ]
  for (const candidate of candidates) {
    const family = normalizeChatBrandFamily(candidate)
    if (family !== 'generic') return family
  }
  return 'generic'
}

export const resolveChatBrandProfile = (source: ChatBrandSource): ChatBrandProfile =>
  CHAT_BRAND_PROFILES[resolveChatBrandFamily(source)]

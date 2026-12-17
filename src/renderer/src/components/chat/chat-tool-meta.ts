// Portions derived from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Adapted from native-chat-tool-icon.ts and native-chat-tool-run-sentence.ts to ChatToolCallInfo.

import type { ChatTimelineItem, ChatToolCallInfo } from '../../../../shared/chat-types.ts'
import { briefToolFailure } from './chat-errors.ts'

export type ChatToolCategory =
  | 'read'
  | 'search'
  | 'list'
  | 'command'
  | 'edit'
  | 'web'
  | 'mcp'
  | 'agent'
  | 'todo'
  | 'other'

export type ChatToolIconName =
  | 'eye'
  | 'search'
  | 'folder'
  | 'terminal'
  | 'pencil'
  | 'globe'
  | 'plug'
  | 'bot'
  | 'list-checks'
  | 'wrench'

const CATEGORY_ICONS: Record<ChatToolCategory, ChatToolIconName> = {
  read: 'eye',
  search: 'search',
  list: 'folder',
  command: 'terminal',
  edit: 'pencil',
  web: 'globe',
  mcp: 'plug',
  agent: 'bot',
  todo: 'list-checks',
  other: 'wrench',
}

const CATEGORY_BY_NAME = new Map<string, ChatToolCategory>([
  // Shell / command execution across Claude, Codex, Gemini, Kimi, Agy, OpenCode.
  ['bash', 'command'],
  ['bash_output', 'command'],
  ['shell', 'command'],
  ['shell_command', 'command'],
  ['exec', 'command'],
  ['exec_command', 'command'],
  ['local_shell', 'command'],
  ['run_command', 'command'],
  ['run_shell_command', 'command'],
  ['execute_command', 'command'],
  ['run_terminal_cmd', 'command'],
  ['kill_shell', 'command'],
  ['killshell', 'command'],
  // File reads.
  ['read', 'read'],
  ['read_file', 'read'],
  ['read_many_files', 'read'],
  ['view_file', 'read'],
  ['open_file', 'read'],
  ['notebookread', 'read'],
  // Search.
  ['grep', 'search'],
  ['glob', 'search'],
  ['grep_search', 'search'],
  ['find_by_name', 'search'],
  ['search', 'search'],
  ['search_files', 'search'],
  ['search_file_content', 'search'],
  ['codebase_search', 'search'],
  ['find', 'search'],
  // Directory listing.
  ['ls', 'list'],
  ['list', 'list'],
  ['list_dir', 'list'],
  ['list_directory', 'list'],
  ['list_files', 'list'],
  // File edits & writes.
  ['edit', 'edit'],
  ['multiedit', 'edit'],
  ['write', 'edit'],
  ['write_file', 'edit'],
  ['write_to_file', 'edit'],
  ['create_file', 'edit'],
  ['edit_file', 'edit'],
  ['replace', 'edit'],
  ['replace_file_content', 'edit'],
  ['multi_replace_file_content', 'edit'],
  ['str_replace', 'edit'],
  ['str_replace_editor', 'edit'],
  ['str_replace_based_edit_tool', 'edit'],
  ['apply_patch', 'edit'],
  ['patch', 'edit'],
  ['diff', 'edit'],
  ['notebookedit', 'edit'],
  // Web.
  ['webfetch', 'web'],
  ['web_fetch', 'web'],
  ['websearch', 'web'],
  ['web_search', 'web'],
  ['web search', 'web'],
  ['google_web_search', 'web'],
  ['search_web', 'web'],
  ['read_url_content', 'web'],
  // Sub-agents.
  ['task', 'agent'],
  ['agent', 'agent'],
  ['subagent', 'agent'],
  ['spawn_agent', 'agent'],
  // Plans / todos.
  ['todowrite', 'todo'],
  ['todo_write', 'todo'],
  ['todoread', 'todo'],
  ['update_plan', 'todo'],
  ['update_steps', 'todo'],
  ['task_create', 'todo'],
  ['task_update', 'todo'],
])

const MCP_PREFIX = 'mcp__'

export const classifyChatTool = (name: string | null | undefined): ChatToolCategory => {
  const word = name?.trim().toLowerCase() ?? ''
  if (!word) return 'other'
  if (word.startsWith(MCP_PREFIX)) return 'mcp'
  return CATEGORY_BY_NAME.get(word) ?? 'other'
}

export const chatToolIcon = (name: string | null | undefined): ChatToolIconName =>
  CATEGORY_ICONS[classifyChatTool(name)]

/** Shared category glyph when every call agrees; generic wrench for mixed or empty runs. */
export const chatToolRunIcon = (tools: readonly ChatToolCallInfo[]): ChatToolIconName => {
  let shared: ChatToolCategory | null = null
  for (const tool of tools) {
    const category = classifyChatTool(tool.name)
    if (shared !== null && shared !== category) return 'wrench'
    shared = category
  }
  return CATEGORY_ICONS[shared ?? 'other']
}

const VERBS: Record<ChatToolCategory, string> = {
  read: '读取',
  search: '搜索',
  list: '列出',
  command: '运行',
  edit: '编辑',
  web: '检索',
  mcp: '调用',
  agent: '委派',
  todo: '更新',
  other: '调用',
}

export const chatToolVerb = (name: string | null | undefined): string =>
  VERBS[classifyChatTool(name)]

/** Kernel summaries read `"<name> <target>"`; strip the echoed tool name for display. */
export const chatToolTarget = (tool: ChatToolCallInfo): string => {
  const summary = tool.summary.trim()
  const name = tool.name.trim()
  if (!summary || !name) return summary
  if (summary.toLowerCase() === name.toLowerCase()) return ''
  const prefix = `${name} `
  if (summary.toLowerCase().startsWith(prefix.toLowerCase())) {
    return summary.slice(prefix.length).trim()
  }
  return summary
}

const CLAUSE_COPY: Record<ChatToolCategory, (count: number) => string> = {
  read: (n) => `读取 ${n} 个文件`,
  search: (n) => `搜索 ${n} 次`,
  list: (n) => `列出 ${n} 个目录`,
  command: (n) => `运行 ${n} 条命令`,
  edit: (n) => `编辑 ${n} 个文件`,
  web: (n) => `联网检索 ${n} 次`,
  mcp: (n) => `调用 ${n} 个集成工具`,
  agent: (n) => `运行 ${n} 个子代理`,
  todo: (n) => (n === 1 ? '更新任务清单' : `更新 ${n} 次任务清单`),
  other: (n) => `调用 ${n} 个工具`,
}

export interface ChatToolRunClause {
  category: ChatToolCategory
  count: number
}

/** Count categories in first-use order so the header follows the work, not count ranking. */
export const chatToolRunClauses = (tools: readonly ChatToolCallInfo[]): ChatToolRunClause[] => {
  const counts = new Map<ChatToolCategory, number>()
  for (const tool of tools) {
    const category = classifyChatTool(tool.name)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  return [...counts].map(([category, count]) => ({ category, count }))
}

const singleToolSentence = (tool: ChatToolCallInfo, live: boolean): string => {
  const category = classifyChatTool(tool.name)
  const target = chatToolTarget(tool)
  const lead = live ? '正在' : ''
  if (!target) return `${lead}${CLAUSE_COPY[category](1)}`
  // Settled lone shell commands read best as the command itself (Codex / Orca convention).
  if (category === 'command' && !live) return target
  return `${lead}${VERBS[category]} ${target}`
}

const nonToolLabel = (item: ChatTimelineItem): string => {
  if (item.outgoing) {
    const verb = item.outgoing.kind === 'report' ? '汇报至' : '发送至'
    return `${verb} ${item.outgoing.to}`
  }
  if (item.kind === 'thinking') return '思考过程'
  const firstLine = item.text.trim().split('\n')[0] ?? ''
  return firstLine ? firstLine.slice(0, 60) : '回复'
}

export interface ChatToolRunSummary {
  sentence: string
  icon: ChatToolIconName
  toolCount: number
  running: boolean
  failed: boolean
  errorTitle?: string
}

export interface SummarizeToolRunOptions {
  live?: boolean
  hasTrailingError?: boolean
}

export const summarizeToolRun = (
  items: readonly ChatTimelineItem[],
  options: SummarizeToolRunOptions = {}
): ChatToolRunSummary => {
  const tools: ChatToolCallInfo[] = []
  let runningTool: ChatToolCallInfo | undefined
  let failedTool: ChatToolCallInfo | undefined
  for (const item of items) {
    if (!item.tool) continue
    tools.push(item.tool)
    if (item.tool.status === 'running') runningTool = item.tool
    if (item.tool.status === 'error') failedTool = item.tool
  }
  // A `running` tool in a settled turn was interrupted before its result landed: never spin forever.
  const running = options.live === true && runningTool !== undefined
  const live = options.live === true && tools.length > 0
  const failed = Boolean(failedTool)
  const errorTitle =
    failedTool && !options.hasTrailingError ? briefToolFailure(failedTool) : undefined
  const base = {
    icon: chatToolRunIcon(tools),
    toolCount: tools.length,
    running,
    failed,
    ...(errorTitle ? { errorTitle } : {}),
  }
  if (tools.length === 0) {
    const first = items[0]
    const sentence = items.length === 1 && first ? nonToolLabel(first) : `${items.length} 个步骤`
    return { ...base, sentence }
  }
  if (tools.length === 1 && tools[0]) {
    return { ...base, sentence: singleToolSentence(runningTool ?? tools[0], live) }
  }
  const clauses = chatToolRunClauses(tools).map(({ category, count }) =>
    CLAUSE_COPY[category](count)
  )
  const joined = clauses.join(' · ')
  return { ...base, sentence: live ? `正在${joined}` : joined }
}

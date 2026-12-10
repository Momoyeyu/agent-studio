import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { findResidualSessionResume, stripSessionResumeArgs } from '../shared/handoff-command.ts'
import type { NodeRole } from '../shared/types.ts'
import { sliceSafeUtf8Tail, summarizeTerminalTail } from './ansi.ts'
import { resolveTaskDir } from './paths.ts'

const TRANSCRIPT_TAIL_LIMIT_BYTES = 2 * 1024 * 1024
const MAX_PROMPT_ITEM_CHARS = 700
const MAX_ASSISTANT_ITEM_CHARS = 900

export interface SwitchValidationInput {
  handoff: boolean
  previousPresetId: string
  previousBrand: string
  previousStartupCommand: string | null
  previousSessionId: string | null
  previousHasLog: boolean
  previousHasMessages: boolean
  nextPresetId: string
  nextBrand: string
  nextStartupCommand: string | null
  nextSessionId: string | null
}

export const validateSwitchRequest = (input: SwitchValidationInput): void => {
  if (!input.handoff) return

  const prevSession = input.previousSessionId?.trim() || null
  const nextSession = input.nextSessionId?.trim() || null
  const prevCmd = input.previousStartupCommand?.trim() || null
  const rawNextCmd = input.nextStartupCommand?.trim() || null
  const strippedNext = rawNextCmd ? stripSessionResumeArgs(rawNextCmd) : null
  const nextCmd = strippedNext?.command || null

  if (!prevSession && !input.previousHasLog && !input.previousHasMessages) {
    throw new Error('当前节点尚无历史会话或运行日志，无法接力交接；请关闭「接力交接」直接切换。')
  }

  const residual = nextCmd ? findResidualSessionResume(nextCmd) : null
  const referencedSession = residual?.sessionId ?? (strippedNext?.stripped ? null : nextSession)

  if (prevSession && referencedSession && prevSession === referencedSession) {
    throw new Error(
      nextCmd
        ? '不能向同一个会话接力：自定义启动指令仍包含指向前序会话的恢复参数，请移除该参数以开启全新会话。'
        : '不能向同一个会话接力：目标 Session ID 与当前会话相同，请留空以开启全新会话或指定其他会话。'
    )
  }

  if (
    nextCmd &&
    input.nextBrand === input.previousBrand &&
    /(?:^|\s)(?:--continue|-c|--last)(?=["']?(?:\s|$))/.test(nextCmd)
  ) {
    throw new Error(
      '自定义启动指令仍包含无法自动移除的 --continue / --last 参数，可能重新进入前序会话；请移除该参数以开启全新会话。'
    )
  }

  if (prevCmd && rawNextCmd && prevCmd === rawNextCmd && residual && !strippedNext?.stripped) {
    throw new Error(
      `不能向同一个自定义启动指令接力：指令中的 ${residual.flag} 参数无法安全自动移除，请手动移除会话恢复参数或改用预设开启全新会话。`
    )
  }
}

export interface TranscriptDigest {
  recentUserPrompts: string[]
  recentAssistantOutputs: string[]
  sourceFile: string | null
}

const readTailUtf8 = (file: string, maxBytes = TRANSCRIPT_TAIL_LIMIT_BYTES): string => {
  const size = statSync(file).size
  if (size <= maxBytes) return readFileSync(file, 'utf8')
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const read = readSync(fd, buf, 0, maxBytes, size - maxBytes)
    return sliceSafeUtf8Tail(buf.subarray(0, read), true)
  } finally {
    closeSync(fd)
  }
}

const clipText = (text: string, maxChars: number): string => {
  const normalized = text.replace(/\r\n/g, '\n').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars).trimEnd()}…`
}

const extractTextFromContent = (content: unknown): string => {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item)
      continue
    }
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const kind = typeof rec.type === 'string' ? rec.type : ''
    if (kind === 'thinking' || kind === 'think' || kind === 'tool_use' || kind === 'tool_result') {
      continue
    }
    if (typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim())
    }
  }
  return parts.join('\n').trim()
}

const stripUserRequestTags = (text: string): string => {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text)
  if (match?.[1]) return match[1].trim()
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim()
}

const isBoilerplateUserContext = (text: string): boolean => {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (
    /^<(?:environment_context|system-reminder|permissions instructions|INSTRUCTIONS)/i.test(trimmed)
  ) {
    return true
  }
  return false
}

const pushUniqueBounded = (list: string[], value: string, maxChars: number) => {
  const clipped = clipText(value, maxChars)
  if (!clipped) return
  if (list[list.length - 1] === clipped) return
  list.push(clipped)
}

const parseJsonlTranscript = (
  brand: string,
  raw: string
): { users: string[]; assistants: string[] } => {
  const users: string[] = []
  const assistants: string[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    const type = typeof obj.type === 'string' ? obj.type : ''

    if (brand === 'agy') {
      if (type === 'USER_INPUT' && typeof obj.content === 'string') {
        const cleaned = stripUserRequestTags(obj.content)
        if (!isBoilerplateUserContext(cleaned)) {
          pushUniqueBounded(users, cleaned, MAX_PROMPT_ITEM_CHARS)
        }
      } else if (type === 'PLANNER_RESPONSE') {
        const out =
          (typeof obj.response === 'string' && obj.response) ||
          (typeof obj.content === 'string' && obj.content) ||
          extractTextFromContent(obj.parts)
        if (out) pushUniqueBounded(assistants, out, MAX_ASSISTANT_ITEM_CHARS)
      }
      continue
    }

    if (brand === 'claude') {
      const msg = (obj.message as Record<string, unknown> | undefined) ?? undefined
      if (type === 'user' && msg?.role === 'user') {
        const text = extractTextFromContent(msg.content)
        if (!isBoilerplateUserContext(text)) {
          pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
        }
      } else if (type === 'assistant' && msg?.role === 'assistant') {
        const text = extractTextFromContent(msg.content)
        if (text) pushUniqueBounded(assistants, text, MAX_ASSISTANT_ITEM_CHARS)
      }
      continue
    }

    if (brand === 'codex') {
      const payload = (obj.payload as Record<string, unknown> | undefined) ?? undefined
      if (type === 'response_item' && payload?.type === 'message') {
        const role = payload.role
        const text = extractTextFromContent(payload.content)
        if (role === 'user' && !isBoilerplateUserContext(text)) {
          pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
        } else if (role === 'assistant' && text) {
          pushUniqueBounded(assistants, text, MAX_ASSISTANT_ITEM_CHARS)
        }
      }
      continue
    }

    if (brand === 'kimi') {
      if (type === 'turn.prompt') {
        const text = extractTextFromContent(obj.input)
        if (!isBoilerplateUserContext(text)) {
          pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
        }
      } else if (type === 'context.append_message') {
        const msg = (obj.message as Record<string, unknown> | undefined) ?? undefined
        if (msg?.role === 'user') {
          const text = extractTextFromContent(msg.content)
          if (!isBoilerplateUserContext(text)) {
            pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
          }
        } else if (msg?.role === 'assistant') {
          const text = extractTextFromContent(msg.content)
          if (text) pushUniqueBounded(assistants, text, MAX_ASSISTANT_ITEM_CHARS)
        }
      } else if (type === 'context.append_loop_event') {
        const ev = (obj.event as Record<string, unknown> | undefined) ?? undefined
        const part = (ev?.part as Record<string, unknown> | undefined) ?? undefined
        if (ev?.type === 'content.part' && part?.type === 'text' && typeof part.text === 'string') {
          pushUniqueBounded(assistants, part.text, MAX_ASSISTANT_ITEM_CHARS)
        }
      } else if (obj.role === 'user' || obj.role === 'assistant') {
        // Legacy ~/.kimi context.jsonl format
        const text = extractTextFromContent(obj.content)
        if (obj.role === 'user' && !isBoilerplateUserContext(text)) {
          pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
        } else if (obj.role === 'assistant' && text) {
          pushUniqueBounded(assistants, text, MAX_ASSISTANT_ITEM_CHARS)
        }
      }
      continue
    }

    // Generic JSONL fallback
    const role =
      typeof obj.role === 'string'
        ? obj.role
        : typeof (obj.message as Record<string, unknown> | undefined)?.role === 'string'
          ? String((obj.message as Record<string, unknown>).role)
          : ''
    const text = extractTextFromContent(
      obj.content ?? (obj.message as Record<string, unknown> | undefined)?.content
    )
    if (role === 'user' && !isBoilerplateUserContext(text)) {
      pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
    } else if (role === 'assistant' && text) {
      pushUniqueBounded(assistants, text, MAX_ASSISTANT_ITEM_CHARS)
    }
  }
  return { users, assistants }
}

const parseJsonChatTranscript = (raw: string): { users: string[]; assistants: string[] } => {
  const users: string[] = []
  const assistants: string[] = []
  try {
    const parsed = JSON.parse(raw) as
      | { messages?: Array<Record<string, unknown>> }
      | Array<Record<string, unknown>>
    const messages = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.messages)
        ? parsed.messages
        : []
    for (const item of messages) {
      const role = String(item.type ?? item.role ?? '').toLowerCase()
      const text = extractTextFromContent(item.content ?? item.parts ?? item.text)
      if ((role === 'user' || role === 'human') && !isBoilerplateUserContext(text)) {
        pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
      } else if ((role === 'assistant' || role === 'model' || role === 'gemini') && text) {
        pushUniqueBounded(assistants, text, MAX_ASSISTANT_ITEM_CHARS)
      }
    }
  } catch {
    // Ignore malformed JSON.
  }
  return { users, assistants }
}

const parseOpenCodeSqlite = (
  dbPath: string,
  sessionId: string | null | undefined
): { users: string[]; assistants: string[] } => {
  const users: string[] = []
  const assistants: string[] = []
  if (!sessionId) return { users, assistants }
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 30')
      .all(sessionId) as Array<{ data?: string }>
    for (const row of rows.reverse()) {
      if (typeof row.data !== 'string') continue
      try {
        const parsed = JSON.parse(row.data) as Record<string, unknown>
        const role = String(parsed.role ?? '').toLowerCase()
        const text = extractTextFromContent(parsed.content ?? parsed.text)
        if (role === 'user' && !isBoilerplateUserContext(text)) {
          pushUniqueBounded(users, text, MAX_PROMPT_ITEM_CHARS)
        } else if (role === 'assistant' && text) {
          pushUniqueBounded(assistants, text, MAX_ASSISTANT_ITEM_CHARS)
        }
      } catch {
        // Ignore unparseable row.
      }
    }
  } catch {
    // Ignore schema differences or DB locks.
  } finally {
    try {
      db?.close()
    } catch {}
  }
  return { users, assistants }
}

/**
 * Tail-reads the predecessor session's native transcript to extract at most the last 5 user
 * prompts and last 3 assistant replies in a compact, CLI-agnostic digest.
 */
export const extractTranscriptDigest = (input: {
  brand: string
  transcriptPaths: string[]
  sessionId?: string | null
  maxUserPrompts?: number
  maxAssistantOutputs?: number
}): TranscriptDigest => {
  const maxUsers = input.maxUserPrompts ?? 5
  const maxAssistants = input.maxAssistantOutputs ?? 3

  for (const file of input.transcriptPaths) {
    if (!existsSync(file)) continue
    try {
      let extracted: { users: string[]; assistants: string[] } = { users: [], assistants: [] }
      if (file.endsWith('.jsonl')) {
        extracted = parseJsonlTranscript(input.brand, readTailUtf8(file))
      } else if (file.endsWith('.json')) {
        extracted = parseJsonChatTranscript(readTailUtf8(file))
      } else if (input.brand === 'opencode' && file.endsWith('.db')) {
        extracted = parseOpenCodeSqlite(file, input.sessionId)
      }
      if (extracted.users.length > 0 || extracted.assistants.length > 0) {
        return {
          recentUserPrompts: extracted.users.slice(-maxUsers),
          recentAssistantOutputs: extracted.assistants.slice(-maxAssistants),
          sourceFile: file,
        }
      }
    } catch {
      // Try next transcript candidate.
    }
  }

  return { recentUserPrompts: [], recentAssistantOutputs: [], sourceFile: null }
}

export interface CreateHandoffArtifactInput {
  projectRootDir: string
  taskId: string
  taskName: string
  nodeId: string
  nodeName: string
  nodeRole: NodeRole
  previousCliLabel: string
  previousBrand: string
  previousSessionId: string | null
  nextCliLabel: string
  transcriptPaths: string[]
  terminalRawHistory: string
  handoffNote: string | null
  recentStudioMessages?: Array<{ from: string; kind: string; body: string }>
}

export interface CreatedHandoffArtifact {
  handoffDir: string
  handoffFilePath: string
  handoffRelativePath: string
  frozenTerminalPath: string | null
  digest: TranscriptDigest
}

/**
 * Materializes a compact, workspace-local handoff directory under
 * `<project>/.agent-studio/tasks/<taskId>/handoffs/<ts>-<nodeId>/` (gitignored by
 * `.agent-studio/.gitignore`) so every target CLI — including workspace-sandboxed Codex — can
 * read predecessor context cleanly without permission prompts or cross-vendor schema guesswork.
 */
export const createHandoffArtifact = (
  input: CreateHandoffArtifactInput
): CreatedHandoffArtifact => {
  const taskDir = resolveTaskDir(input.projectRootDir, input.taskId)
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  const handoffDir = join(taskDir, 'handoffs', `${stamp}-${input.nodeId}`)
  mkdirSync(handoffDir, { recursive: true })

  const digest = extractTranscriptDigest({
    brand: input.previousBrand,
    transcriptPaths: input.transcriptPaths,
    sessionId: input.previousSessionId,
  })

  let frozenTerminalPath: string | null = null
  const cleanedTerminal = input.terminalRawHistory
    ? summarizeTerminalTail(input.terminalRawHistory, { lines: 300, maxBytes: 48 * 1024 })
    : ''
  if (cleanedTerminal.trim().length > 0) {
    frozenTerminalPath = join(handoffDir, 'predecessor-terminal.txt')
    writeFileSync(frozenTerminalPath, `${cleanedTerminal}\n`, 'utf8')
  }

  const md: string[] = [
    '# Agent Studio 会话接力摘要',
    '',
    `- 节点：${input.nodeName}（ID: \`${input.nodeId}\`，角色: \`${input.nodeRole}\`）`,
    `- 任务：${input.taskName}`,
    `- 交接链路：${input.previousCliLabel} → ${input.nextCliLabel}`,
    `- 前序 Session ID：${input.previousSessionId ? `\`${input.previousSessionId}\`` : '尚未捕获'}`,
  ]

  if (input.handoffNote?.trim()) {
    md.push(`- 交接备注：${input.handoffNote.trim()}`)
  }

  if (digest.recentUserPrompts.length > 0) {
    md.push('', `## 前序最近 ${digest.recentUserPrompts.length} 条用户指令（按时间顺序）`, '')
    digest.recentUserPrompts.forEach((prompt, idx) => {
      md.push(`### ${idx + 1}.`, '', prompt, '')
    })
  }

  if (digest.recentAssistantOutputs.length > 0) {
    md.push('', '## 前序最新输出摘要', '')
    digest.recentAssistantOutputs.forEach((output, idx) => {
      md.push(`### 输出 ${idx + 1}`, '', output, '')
    })
  }

  if (input.recentStudioMessages && input.recentStudioMessages.length > 0) {
    md.push('', '## 最近 Agent Studio 协作消息', '')
    for (const msg of input.recentStudioMessages.slice(-5)) {
      md.push(`- [${msg.kind}] ${msg.from}: ${clipText(msg.body, 400)}`)
    }
  }

  md.push('', '## 按需进一步查询入口', '')
  if (frozenTerminalPath) {
    md.push(`- 交接前终端纯文本快照（已去 ANSI）：\`${frozenTerminalPath}\``)
  }
  if (input.transcriptPaths.length > 0) {
    md.push('- 前序原生会话记录（若以上摘要不足，请按需局部截取，切勿整文件读入）：')
    for (const file of input.transcriptPaths) {
      md.push(`  - \`${file}\``)
    }
  }
  if (!frozenTerminalPath && input.transcriptPaths.length === 0) {
    md.push('- 暂无额外日志文件，请结合工作区现状（`git status` / `git diff`）核对进度。')
  }

  const handoffFilePath = join(handoffDir, 'handoff.md')
  const handoffRelativePath = relative(input.projectRootDir, handoffFilePath) || handoffFilePath
  writeFileSync(handoffFilePath, `${md.join('\n')}\n`, 'utf8')

  return { handoffDir, handoffFilePath, handoffRelativePath, frozenTerminalPath, digest }
}

export interface HandoffPromptContext {
  nodeId: string
  nodeName: string
  nodeRole: NodeRole
  taskName: string
  isTeamTask: boolean
  previousCliLabel: string
  previousBrand: string
  previousSessionId: string | null
  transcriptPaths: string[]
  terminalLogPath: string | null
  terminalLogBytes: number
  handoffNote: string | null
  handoffFilePath?: string | null
  frozenTerminalPath?: string | null
}

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export const buildHandoffPrompt = (ctx: HandoffPromptContext): string => {
  const note = ctx.handoffNote?.trim()

  // Compact path when a workspace-local handoff.md was materialized: stays well under macOS
  // 1024-byte canonical TTY line limits even on plain-paste CLIs while guiding lazy on-demand reads.
  if (ctx.handoffFilePath) {
    const lines: string[] = [
      '[Agent Studio 会话接力]',
      `你正在接替节点「${ctx.nodeName}」（${ctx.nodeId} / ${ctx.nodeRole} / 任务: ${ctx.taskName}）的前序会话。`,
      `- 前序 CLI：${ctx.previousCliLabel} | 前序 Session ID：${ctx.previousSessionId ?? '尚未捕获'}`,
    ]
    if (note) lines.push(`- 交接备注：${note}`)
    lines.push(`- 交接摘要：${ctx.handoffFilePath}`)
    const hasTranscript = Boolean(ctx.transcriptPaths[0])
    if (hasTranscript) {
      lines.push(`- 原生记录（按需局部查询，勿整文件读入）：${ctx.transcriptPaths[0]}`)
    }
    const teamHint = ctx.isTeamTask
      ? '、通过 `studio whoami` / `studio tree` / `studio inbox` 了解团队状态'
      : ''
    lines.push(
      `请先阅读交接摘要继承上下文，需要时再核对工作区现状${teamHint}${hasTranscript ? '或局部查询原生记录' : ''}。`,
      '若交接时有未完成的工作或待响应的指令就继续完成；如果没有，只需简要确认已继承上下文并待命，不要自行编造「下一步」。'
    )
    return lines.join('\n')
  }

  const lines: string[] = [
    '[Agent Studio 会话接力]',
    `你正在接替节点「${ctx.nodeName}」（ID: ${ctx.nodeId}，角色: ${ctx.nodeRole}，任务: ${ctx.taskName}）的前序会话。`,
    '',
    '前序会话信息：',
    `- 前序 CLI：${ctx.previousCliLabel}`,
  ]

  if (ctx.previousSessionId) {
    lines.push(`- 前序 Session ID：${ctx.previousSessionId}`)
  } else {
    lines.push('- 前序 Session ID：尚未捕获（请结合下方记录与工作区现状了解上下文）')
  }

  if (note) {
    lines.push(`- 交接备注：${note}`)
  }

  if (ctx.frozenTerminalPath) {
    lines.push(`- 交接前终端纯文本快照（已清理 ANSI）：${ctx.frozenTerminalPath}`)
  }

  if (ctx.transcriptPaths.length > 0) {
    lines.push('- 前序会话记录（若以上信息不足，请按需局部查询，勿整文件读入）：')
    for (const file of ctx.transcriptPaths) {
      lines.push(`  - ${file}`)
    }
    if (ctx.previousBrand === 'opencode') {
      lines.push('  （提示：以上为 SQLite 数据库，请按 session_id 只读查询最近消息）')
    }
  }

  if (!ctx.frozenTerminalPath && ctx.terminalLogPath && ctx.terminalLogBytes > 0) {
    lines.push(
      `- 节点终端运行日志（截至交接前约 ${formatBytes(ctx.terminalLogBytes)}，可清洗 ANSI 后按需查看尾部）：${ctx.terminalLogPath}`
    )
  }

  lines.push(
    '',
    '请先根据以上信息继承前序上下文，需要时再核对工作区现状或局部查询会话记录（避免一次性读入过长文件）。'
  )
  if (ctx.isTeamTask) {
    lines.push(
      '如需了解团队上下级与未读消息，可运行 `studio whoami`、`studio tree`、`studio inbox`。'
    )
  }
  lines.push(
    '若交接时有未完成的工作或待响应的指令就继续完成；如果没有，只需简要确认已继承上下文并待命，不要自行编造「下一步」。'
  )

  return lines.join('\n')
}

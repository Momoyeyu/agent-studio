import type { NodeRole } from '../shared/types.ts'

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
  const nextCmd = input.nextStartupCommand?.trim() || null

  if (!prevSession && !input.previousHasLog && !input.previousHasMessages) {
    throw new Error('当前节点尚无历史会话或运行日志，无法接力交接；请关闭「接力交接」直接切换。')
  }

  if (prevSession && nextSession && prevSession === nextSession) {
    throw new Error(
      '不能向同一个会话接力：目标 Session ID 与当前会话相同，请留空以开启全新会话或指定其他会话。'
    )
  }

  if (prevCmd && nextCmd && prevCmd === nextCmd) {
    throw new Error(
      '不能向同一个自定义启动指令接力：目标指令与当前会话完全一致，请更换指令或改用预设开启全新会话。'
    )
  }

  if (
    nextCmd &&
    input.nextBrand === input.previousBrand &&
    /(?:^|\s)(?:--continue|-c|--last)(?:\s|$)/.test(nextCmd)
  ) {
    throw new Error(
      '自定义启动指令包含 --continue / --last，可能重新进入同一个前序会话；请改用全新会话或明确指定其他 Session ID。'
    )
  }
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
}

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export const buildHandoffPrompt = (ctx: HandoffPromptContext): string => {
  const lines: string[] = [
    '[Agent Studio 会话接力]',
    `你正在接替节点「${ctx.nodeName}」（ID: ${ctx.nodeId}，角色: ${ctx.nodeRole}，任务: ${ctx.taskName}）的前序会话继续工作。`,
    '',
    '前序会话信息：',
    `- 前序 CLI：${ctx.previousCliLabel}`,
  ]

  if (ctx.previousSessionId) {
    lines.push(`- 前序 Session ID：${ctx.previousSessionId}`)
  } else {
    lines.push('- 前序 Session ID：尚未捕获（请优先参考下方节点终端日志与工作区现状）')
  }

  const note = ctx.handoffNote?.trim()
  if (note) {
    lines.push(`- 交接备注：${note}`)
  }

  if (ctx.transcriptPaths.length > 0) {
    lines.push('- 前序会话记录文件（按需截取查询，切勿整文件一次性读入）：')
    for (const file of ctx.transcriptPaths) {
      lines.push(`  - ${file}`)
    }
    if (ctx.previousBrand === 'opencode') {
      lines.push('  （提示：以上为 SQLite 数据库，请按 session_id 只读查询最近消息）')
    }
  }

  if (ctx.terminalLogPath && ctx.terminalLogBytes > 0) {
    lines.push(
      `- 节点终端运行日志（截至交接前约 ${formatBytes(ctx.terminalLogBytes)}，可清洗 ANSI 后按需查看尾部）：${ctx.terminalLogPath}`
    )
  }

  lines.push(
    '',
    '接力步骤（请按需轻量读取，避免一次性加载过长上下文导致超限）：',
    '1. 明确需求：优先查看前序会话中用户最近发送的 5 条指令/消息；若仅靠最近 5 条不足以还原完整背景，再继续向前按需追溯。',
    '2. 核对进度：查看前序会话最新的输出与执行记录，并结合当前工作区实际状态（如 git status / diff 与相关文件）确认已完成部分与待办事项。',
    note
      ? '3. 规避风险：结合交接备注与前序执行迹象，避免重复触发同类错误或干扰正在运行的其他任务。'
      : '3. 规避风险：结合前序执行迹象（如报错、上下文过大或异常中断），避免重复触发同类错误或干扰正在运行的其他任务。'
  )

  if (ctx.isTeamTask) {
    lines.push(
      '4. 同步团队：当前处于多 Agent 协作任务中，请运行 `studio whoami`、`studio tree`、`studio inbox` 了解上下级关系与未读消息。',
      '5. 继续执行：获取充足信息后直接接续推进任务；若关键需求仍有歧义或阻塞，先向用户或上级确认。'
    )
  } else {
    lines.push(
      '4. 继续执行：获取充足信息后直接接续推进任务；若关键需求仍有歧义或阻塞，先向用户确认。'
    )
  }

  return lines.join('\n')
}

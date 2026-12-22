import { extractCommandSessionId, getHandoffBoundaryError } from '../../shared/handoff-command.ts'
import type { NativeLaunchOptions, NodeStatus } from '../../shared/types.ts'

export interface HandoffHistoryInput {
  sessionId: string | null
  startupCommand: string | null
  status: NodeStatus
  lastActiveAt: number | null
  exitCode: number | null
  unreadCount: number
  terminalTotalChars?: number | null
  terminalData?: string | null
}

export interface HandoffFormValidationInput {
  history: HandoffHistoryInput
  usingCustomCommand: boolean
  nextSessionId: string | null
  nextStartupCommand: string | null
}

export interface HandoffSubmitInput extends NativeLaunchOptions {
  cwd?: string | null
  preset_id: string
  model?: string | null
  session_id: string | null
  handoff: true
  handoff_note: string | null
  restart: true
}

export const HANDOFF_NO_HISTORY_MESSAGE =
  '当前节点尚无历史会话、运行日志或消息，无法接力交接。请先启动节点产生上下文，或删除该节点后重新招聘。'

export const resolveHandoffSourceSessionId = (
  sessionId: string | null | undefined,
  startupCommand: string | null | undefined
): string | null => sessionId?.trim() || extractCommandSessionId(startupCommand)

export const hasHandoffHistory = (input: HandoffHistoryInput): boolean => {
  if (resolveHandoffSourceSessionId(input.sessionId, input.startupCommand)) return true
  if ((input.terminalTotalChars ?? 0) > 0 || Boolean(input.terminalData?.trim())) return true
  if (input.lastActiveAt !== null || input.exitCode !== null || input.unreadCount > 0) return true
  return input.status === 'starting' || input.status === 'running' || input.status === 'idle'
}

export const getHandoffFormError = (input: HandoffFormValidationInput): string | null => {
  if (!hasHandoffHistory(input.history)) return HANDOFF_NO_HISTORY_MESSAGE
  return getHandoffBoundaryError({
    usingCustomCommand: input.usingCustomCommand,
    previousSessionId: resolveHandoffSourceSessionId(
      input.history.sessionId,
      input.history.startupCommand
    ),
    nextSessionId: input.nextSessionId,
    nextStartupCommand: input.nextStartupCommand,
  })
}

export const buildHandoffSubmit = (input: {
  sourcePresetId?: string
  presetId: string
  model: string
  sessionId: string
  note?: string
  cwd?: string | null
}): HandoffSubmitInput => {
  const explicitModel = input.model.trim()
  const crossCli = Boolean(input.sourcePresetId && input.sourcePresetId !== input.presetId)
  let model: string | null | undefined
  if (explicitModel) {
    model = explicitModel
  } else if (crossCli) {
    model = null
  }
  return {
    preset_id: input.presetId,
    ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
    ...(model !== undefined ? { model } : {}),
    session_id: input.sessionId.trim() || null,
    handoff: true,
    handoff_note: input.note?.trim() || null,
    restart: true,
  }
}

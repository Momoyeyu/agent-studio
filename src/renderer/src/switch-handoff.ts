import { extractCommandSessionId, getHandoffBoundaryError } from '../../shared/handoff-command.ts'
import type { NodeStatus, PermissionMode } from '../../shared/types.ts'

export interface SwitchHandoffHistoryInput {
  sessionId: string | null
  startupCommand: string | null
  status: NodeStatus
  lastActiveAt: number | null
  exitCode: number | null
  unreadCount: number
  terminalTotalChars?: number | null
  terminalData?: string | null
}

export interface SwitchHandoffValidationInput {
  history: SwitchHandoffHistoryInput
  usingCustomCommand: boolean
  nextSessionId: string | null
  nextStartupCommand: string | null
}

export interface SwitchHandoffSubmitInput {
  preset_id: string
  model: string | null
  mode: PermissionMode
  startup_command: string | null
  session_id: string | null
  handoff: true
  handoff_note: null
  restart: true
}

export const SWITCH_HANDOFF_NO_HISTORY_MESSAGE =
  '当前节点尚无历史会话、运行日志或消息，无法接力交接。请先启动节点产生上下文，或删除该节点后重新招聘。'

export const resolveSwitchSourceSessionId = (
  sessionId: string | null | undefined,
  startupCommand: string | null | undefined
): string | null => sessionId?.trim() || extractCommandSessionId(startupCommand)

export const hasSwitchHandoffHistory = (input: SwitchHandoffHistoryInput): boolean => {
  if (resolveSwitchSourceSessionId(input.sessionId, input.startupCommand)) return true
  if ((input.terminalTotalChars ?? 0) > 0 || Boolean(input.terminalData?.trim())) return true
  if (input.lastActiveAt !== null || input.exitCode !== null || input.unreadCount > 0) return true
  return input.status === 'starting' || input.status === 'running' || input.status === 'idle'
}

export const getSwitchHandoffError = (input: SwitchHandoffValidationInput): string | null => {
  if (!hasSwitchHandoffHistory(input.history)) return SWITCH_HANDOFF_NO_HISTORY_MESSAGE
  return getHandoffBoundaryError({
    usingCustomCommand: input.usingCustomCommand,
    previousSessionId: resolveSwitchSourceSessionId(
      input.history.sessionId,
      input.history.startupCommand
    ),
    nextSessionId: input.nextSessionId,
    nextStartupCommand: input.nextStartupCommand,
  })
}

export const buildSwitchHandoffSubmit = (input: {
  presetId: string
  model: string
  mode: PermissionMode
  startupCommand: string
  sessionId: string
}): SwitchHandoffSubmitInput => {
  const startupCommand = input.startupCommand.trim() || null
  const usingCustomCommand = Boolean(startupCommand)
  return {
    preset_id: input.presetId,
    model: usingCustomCommand ? null : input.model.trim() || null,
    mode: usingCustomCommand ? 'default' : input.mode,
    startup_command: startupCommand,
    session_id: usingCustomCommand ? null : input.sessionId.trim() || null,
    handoff: true,
    handoff_note: null,
    restart: true,
  }
}

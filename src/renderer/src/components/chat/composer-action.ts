import { isAbnormalExitStatus } from '../../../../shared/node-status.ts'
import type { AgentNode } from '../../../../shared/types.ts'

export type ComposerPrimaryAction = 'send' | 'interrupt' | 'disabled'

export interface ComposerActionInput {
  isLive: boolean
  isRunning: boolean
  interactionPending: boolean
  sending: boolean
  hasContent: boolean
}

export interface ComposerActionState {
  primaryAction: ComposerPrimaryAction
  tooltip: string
  showRunningDot: boolean
}

export const resolveComposerAction = (input: ComposerActionInput): ComposerActionState => {
  const canInteract = input.isLive && !input.interactionPending
  const showRunningDot = canInteract && input.isRunning
  if (input.sending) {
    return { primaryAction: 'disabled', tooltip: '发送', showRunningDot }
  }
  if (canInteract && input.hasContent) {
    return {
      primaryAction: 'send',
      tooltip: input.isRunning ? '发送（Enter）· Esc 中断当前回合' : '发送（Enter）',
      showRunningDot,
    }
  }
  if (canInteract && input.isRunning) {
    return { primaryAction: 'interrupt', tooltip: '中断当前回合 (Esc)', showRunningDot }
  }
  return { primaryAction: 'disabled', tooltip: '发送', showRunningDot }
}

export const resolveComposerPlaceholder = (input: {
  nodeName: string
  isLive: boolean
  interactionPending: boolean
  sessionIssue?: boolean
}): string => {
  if (input.interactionPending) return 'Agent 正在等待确认，请在上方终端中按键选择'
  if (input.sessionIssue) return '节点会话异常，请先处理上方提示'
  if (!input.isLive) return '节点未在运行'
  return `发消息给 ${input.nodeName}…`
}

export interface ComposerGateInput {
  status: AgentNode['status']
  exitCode: AgentNode['exit_code']
  sessionIssue?: AgentNode['session_issue']
  interactionPending: boolean
}

export interface ComposerGateState {
  canCompose: boolean
  disabled: boolean
  isRunning: boolean
  showStartBanner: boolean
}

export const resolveComposerGate = (input: ComposerGateInput): ComposerGateState => {
  const fault = Boolean(input.sessionIssue)
  return {
    canCompose: !fault,
    disabled: fault || input.interactionPending,
    isRunning: !fault && input.status === 'running',
    showStartBanner: !fault && isAbnormalExitStatus(input.status, input.exitCode),
  }
}

const CHAT_OVERLAY_SELECTOR = [
  '[role="dialog"]:not([data-state="closed"])',
  '[role="alertdialog"]:not([data-state="closed"])',
  '[role="menu"]',
  '[role="listbox"][aria-label="引用图片"]',
  '[data-reports-mode="overlay"]',
  'aside[aria-label="代码变更审阅"]',
].join(', ')

export const hasOpenChatOverlay = (root: {
  querySelector: (selector: string) => unknown
}): boolean => Boolean(root.querySelector(CHAT_OVERLAY_SELECTOR))

export interface ComposerEscapeContext {
  isLive: boolean
  isRunning: boolean
  interactionPending: boolean
  focusInChat: boolean
  overlayOpen: boolean
}

export const shouldInterruptOnEscape = (
  event: {
    key: string
    keyCode?: number
    isComposing?: boolean
    defaultPrevented?: boolean
  },
  context: ComposerEscapeContext
): boolean => {
  if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return false
  if (event.defaultPrevented || context.overlayOpen) return false
  if (context.interactionPending) return false
  return context.focusInChat && context.isLive && context.isRunning
}

import { type BusyDeliveryMode, resolveInterruptCapability } from '../../../../shared/interrupt.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../../../shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { isImeComposingKey } from '../ime-guard.ts'

export type ComposerPrimaryAction = 'send' | 'interrupt' | 'disabled'

export interface ComposerActionInput {
  isLive: boolean
  isRunning: boolean
  interactionPending: boolean
  sending: boolean
  hasContent: boolean
  preset?: CommandPreset | undefined
  resolvedBrand?: string | null | undefined
  platform?: string | undefined
}

export interface ComposerSendNowState {
  visible: boolean
  mode: BusyDeliveryMode
  tooltip: string
}

export interface ComposerActionState {
  primaryAction: ComposerPrimaryAction
  tooltip: string
  showRunningDot: boolean
  sendNow: ComposerSendNowState
}

export const sendNowShortcutLabel = (platform?: string): string =>
  platform === 'darwin' ? '⌘Enter' : 'Ctrl+Enter'

export const isSendNowShortcut = (event: {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}): boolean =>
  event.key === 'Enter' && !event.shiftKey && !event.altKey && (event.metaKey || event.ctrlKey)

/**
 * Alias presets inherit capabilities from their root preset; when the alias row is missing, fall
 * back to the kernel-resolved `node.resolved_brand` (same source as the PTY). Unknown CLIs use
 * interrupt.
 */
export const resolveSendNowMode = (
  preset?: CommandPreset,
  resolvedBrand?: string | null
): BusyDeliveryMode => {
  const rootId = preset?.base_preset_id ?? preset?.id
  const capabilities =
    (rootId ? PUBLIC_CLI_CAPABILITIES[rootId] : undefined) ??
    (resolvedBrand ? PUBLIC_CLI_CAPABILITIES[resolvedBrand] : undefined)
  return resolveInterruptCapability(capabilities).busy_delivery
}

const sendNowTooltip = (mode: BusyDeliveryMode, platform?: string): string => {
  const shortcut = sendNowShortcutLabel(platform)
  if (mode === 'steer') return `立即发送（${shortcut}）· 注入当前回合`
  return `中断并发送（${shortcut}）`
}

export const resolveComposerAction = (input: ComposerActionInput): ComposerActionState => {
  const canInteract = input.isLive && !input.interactionPending
  const showRunningDot = canInteract && input.isRunning
  const mode = resolveSendNowMode(input.preset, input.resolvedBrand)
  const sendNow: ComposerSendNowState = {
    visible: canInteract && input.isRunning && input.hasContent && !input.sending,
    mode,
    tooltip: sendNowTooltip(mode, input.platform),
  }
  if (input.sending) {
    return { primaryAction: 'disabled', tooltip: '发送', showRunningDot, sendNow }
  }
  if (canInteract && input.hasContent) {
    return {
      primaryAction: 'send',
      tooltip: input.isRunning ? '发送（Enter）· Esc 中断当前回合' : '发送（Enter）',
      showRunningDot,
      sendNow,
    }
  }
  if (canInteract && input.isRunning) {
    return { primaryAction: 'interrupt', tooltip: '中断当前回合 (Esc)', showRunningDot, sendNow }
  }
  return { primaryAction: 'disabled', tooltip: '发送', showRunningDot, sendNow }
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
  sessionIssue?: AgentNode['session_issue']
  interactionPending: boolean
}

export interface ComposerGateState {
  canCompose: boolean
  disabled: boolean
  isRunning: boolean
}

export const resolveComposerGate = (input: ComposerGateInput): ComposerGateState => {
  const fault = Boolean(input.sessionIssue)
  return {
    canCompose: !fault,
    disabled: fault || input.interactionPending,
    isRunning: !fault && input.status === 'running',
  }
}

const CHAT_OVERLAY_SELECTOR = [
  '[role="dialog"]:not([data-state="closed"])',
  '[role="alertdialog"]:not([data-state="closed"])',
  '[role="menu"]',
  '[data-testid="chat-mention-popup"]',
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
  compositionEndedRecently?: boolean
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
  if (event.key !== 'Escape' || isImeComposingKey(event) || context.compositionEndedRecently) {
    return false
  }
  if (event.defaultPrevented || context.overlayOpen) return false
  if (context.interactionPending) return false
  return context.focusInChat && context.isLive && context.isRunning
}

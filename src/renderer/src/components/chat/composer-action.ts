export interface ComposerActionInput {
  isLive: boolean
  isRunning: boolean
  interactionPending: boolean
  sending: boolean
  hasContent: boolean
}

export interface ComposerActionState {
  disabled: boolean
  label: string
  showRunningDot: boolean
  canInterrupt: boolean
  showSend: boolean
}

export const resolveComposerAction = (input: ComposerActionInput): ComposerActionState => {
  const canInterrupt = input.isRunning && !input.interactionPending
  const disabled = !input.isLive || input.interactionPending || input.sending || !input.hasContent
  return {
    disabled,
    label: '发送',
    showRunningDot: canInterrupt,
    canInterrupt,
    showSend: !canInterrupt || input.hasContent || input.sending,
  }
}

export const resolveComposerPlaceholder = (input: {
  nodeName: string
  isLive: boolean
  isRunning: boolean
  interactionPending: boolean
}): string => {
  if (input.interactionPending) return 'Agent 正在等待确认，请在上方终端中按键选择'
  if (!input.isLive) return '节点未在运行'
  if (input.isRunning) {
    return `发消息给 ${input.nodeName}…（运行中，发送后排队执行；Enter 发送，Shift+Enter 换行）`
  }
  return `发消息给 ${input.nodeName}…（Enter 发送，Shift+Enter 换行）`
}

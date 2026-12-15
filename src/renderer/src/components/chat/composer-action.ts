export type ComposerActionKind = 'send' | 'interrupt'

export interface ComposerActionInput {
  isLive: boolean
  isRunning: boolean
  interactionPending: boolean
  sending: boolean
  hasContent: boolean
}

export interface ComposerActionState {
  kind: ComposerActionKind
  disabled: boolean
  label: string
  showRunningDot: boolean
}

export const resolveComposerAction = (input: ComposerActionInput): ComposerActionState => {
  if (input.isRunning && !input.interactionPending) {
    return { kind: 'interrupt', disabled: false, label: '中断', showRunningDot: true }
  }
  const disabled = !input.isLive || input.interactionPending || input.sending || !input.hasContent
  return { kind: 'send', disabled, label: '发送', showRunningDot: false }
}

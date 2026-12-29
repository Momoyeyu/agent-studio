export interface RpcErrorFields {
  code?: string
  install_hint?: string
}

export class StudioRpcError extends Error {
  readonly code: string
  readonly install_hint?: string

  constructor(message: string, options: { code: string; installHint?: string }) {
    super(message)
    this.name = 'StudioRpcError'
    this.code = options.code
    if (options.installHint) this.install_hint = options.installHint
  }
}

// Structural read so HTTP/wake/recovery layers propagate RPC error metadata without `instanceof`.
export const readRpcErrorFields = (error: unknown): RpcErrorFields => {
  if (!error || typeof error !== 'object') return {}
  const record = error as { code?: unknown; install_hint?: unknown }
  return {
    ...(typeof record.code === 'string' && record.code ? { code: record.code } : {}),
    ...(typeof record.install_hint === 'string' && record.install_hint
      ? { install_hint: record.install_hint }
      : {}),
  }
}

// Human Chat sends fail fast instead of queueing behind a PTY draft: nothing flushes a deferred
// prompt until that draft is submitted or cleared, so queueing silently swallows the message.
export const userTypingError = (): StudioRpcError =>
  new StudioRpcError('终端有未发送的输入，请先发送或清空终端草稿', { code: 'user_typing' })

// Human Chat sends also fail fast on an open terminal dialog/menu: nothing dismisses it on its
// own, so queueing behind it would leave the user staring at an unsent bubble.
export const interactionBlockedError = (blocker: string): StudioRpcError =>
  new StudioRpcError(`终端正在等待确认（${blocker}），请先在终端处理后再发送`, {
    code: 'interaction_blocked',
  })

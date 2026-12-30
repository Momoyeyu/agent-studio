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

export const userTypingError = (): StudioRpcError =>
  new StudioRpcError('终端有未发送的输入，请先发送或清空终端草稿', { code: 'user_typing' })

export const interactionBlockedError = (blocker: string): StudioRpcError =>
  new StudioRpcError(`终端正在等待确认（${blocker}），请先在终端处理后再发送`, {
    code: 'interaction_blocked',
  })

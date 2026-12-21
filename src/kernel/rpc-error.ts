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

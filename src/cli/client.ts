export class StudioCliRpcError extends Error {
  readonly code?: string
  readonly install_hint?: string

  constructor(message: string, fields: { code?: string; install_hint?: string } = {}) {
    super(message)
    this.name = 'StudioCliRpcError'
    if (fields.code) this.code = fields.code
    if (fields.install_hint) this.install_hint = fields.install_hint
  }
}

export const rpc = async <T = unknown>(
  method: string,
  body: Record<string, unknown> = {}
): Promise<T> => {
  const baseUrl = process.env.AGENT_STUDIO_URL
  const token = process.env.AGENT_STUDIO_TOKEN
  if (!baseUrl || !token) {
    throw new Error(
      'Not inside an Agent Studio session (AGENT_STUDIO_URL / AGENT_STUDIO_TOKEN are unset)'
    )
  }
  const res = await fetch(`${baseUrl}/rpc/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
  const payload = (await res.json()) as {
    ok: boolean
    data?: T
    error?: string
    code?: string
    install_hint?: string
  }
  if (!res.ok || !payload.ok) {
    throw new StudioCliRpcError(payload.error ?? `Request failed (${res.status})`, {
      code: payload.code,
      install_hint: payload.install_hint,
    })
  }
  return payload.data as T
}

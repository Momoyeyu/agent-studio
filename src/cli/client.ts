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
  const payload = (await res.json()) as { ok: boolean; data?: T; error?: string }
  if (!res.ok || !payload.ok) {
    throw new Error(payload.error ?? `Request failed (${res.status})`)
  }
  return payload.data as T
}

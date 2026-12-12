import { createConnection } from 'node:net'

const LOOPBACK_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1', '[::1]']
const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]

const withLoopbackNoProxy = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const next = { ...env }
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const raw = next[key] ?? env.NO_PROXY ?? env.no_proxy ?? ''
    const entries = raw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    const seen = new Set(entries.map((entry) => entry.toLowerCase()))
    if (!seen.has('*')) {
      for (const host of LOOPBACK_NO_PROXY_ENTRIES) {
        if (!seen.has(host)) {
          entries.push(host)
          seen.add(host)
        }
      }
    }
    next[key] = entries.join(',')
  }
  return next
}

const parseLoopbackProxy = (raw: string | undefined): { host: string; port: number } | null => {
  const trimmed = raw?.trim()
  if (!trimmed) return null
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`)
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const isIpv4Loopback = /^127(?:\.\d{1,3}){3}$/.test(host)
    if (!isIpv4Loopback && host !== 'localhost' && host !== '::1') return null
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  } catch {
    return null
  }
}

const isTcpPortOpen = (host: string, port: number, timeoutMs = 250): Promise<boolean> =>
  new Promise((resolveOpen) => {
    const socket = createConnection({ host, port })
    let settled = false
    const finish = (open: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolveOpen(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })

// Keep external proxies intact for agent CLIs, but never route loopback RPC through a proxy
// and drop loopback proxy vars whose local port is no longer listening (e.g. a stopped VPN).
export const sanitizeKernelProxyEnv = async (
  env: NodeJS.ProcessEnv
): Promise<NodeJS.ProcessEnv> => {
  const next = withLoopbackNoProxy(env)
  const probes = new Map<string, Promise<boolean>>()
  const dropped: string[] = []
  await Promise.all(
    PROXY_ENV_KEYS.map(async (key) => {
      const target = parseLoopbackProxy(next[key])
      if (!target) return
      const cacheKey = `${target.host}:${target.port}`
      let probe = probes.get(cacheKey)
      if (!probe) {
        probe = isTcpPortOpen(target.host, target.port)
        probes.set(cacheKey, probe)
      }
      if (!(await probe)) {
        delete next[key]
        dropped.push(`${key}=${env[key]}`)
      }
    })
  )
  if (dropped.length > 0) {
    console.warn(`[kernel] ignoring unreachable loopback proxy: ${dropped.join(', ')}`)
  }
  return next
}

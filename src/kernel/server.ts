import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { type RawData, type WebSocket, WebSocketServer } from 'ws'
import type { StudioEvent } from '../shared/types.ts'
import {
  type CallerContext,
  dispatchRpc,
  type ReportsRevisionEvent,
  type RpcBody,
  type RpcDeps,
  resolveTaskScope,
} from './control-rpc.ts'
import { readRpcErrorFields } from './rpc-error.ts'
import type { StudioService } from './service.ts'

export interface ControlServerHandle {
  url: string
  port: number
  broadcast: (event: StudioEvent | ReportsRevisionEvent) => void
  hasClients?: () => boolean
  close: () => Promise<void>
}

interface WsClient {
  ws: WebSocket
  ctx: CallerContext
  hasTerminalSubscription: boolean
  subscribedNodeId: string | null
}

const ALLOWED_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'http://localhost:5173',
])

const allowedRequestOrigin = (req: IncomingMessage): string | null => {
  const origin = req.headers.origin
  return typeof origin === 'string' && ALLOWED_ORIGINS.has(origin) ? origin : null
}

const readBody = async (req: IncomingMessage): Promise<RpcBody> => {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > 10 * 1024 * 1024) throw new Error('Request body too large')
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  const text = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks))?.toString('utf8').trim()
  return text ? (JSON.parse(text) as RpcBody) : {}
}

const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
  const body = Buffer.from(JSON.stringify(payload))
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', body.length)
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

const bearerToken = (req: IncomingMessage, url: URL): string | null => {
  const auth = req.headers.authorization ?? ''
  return auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token')
}

const handleHttpRequest = async (
  req: IncomingMessage,
  res: ServerResponse,
  host: string,
  authenticate: (token: string | null) => CallerContext,
  rpcDeps: RpcDeps
): Promise<void> => {
  try {
    const origin = allowedRequestOrigin(req)
    if (origin) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'Origin')
    }
    if (req.method === 'OPTIONS' && origin) {
      res.statusCode = 204
      res.setHeader('access-control-allow-methods', 'POST, OPTIONS')
      res.setHeader('access-control-allow-headers', 'authorization, content-type')
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', `http://${host}`)
    if (req.method !== 'POST') {
      sendJson(res, 404, { ok: false, error: 'Not found' })
      return
    }
    const apiMatch = /^\/api\/nodes\/([^/]+)\/(keys|escalate)$/.exec(url.pathname)
    const isRpc = url.pathname.startsWith('/rpc/')
    if (!apiMatch && !isRpc) {
      sendJson(res, 404, { ok: false, error: 'Not found' })
      return
    }
    const ctx = authenticate(bearerToken(req, url))
    const body = await readBody(req)
    let data: unknown
    if (apiMatch) {
      const target = decodeURIComponent(apiMatch[1] ?? '')
      const action = apiMatch[2] === 'escalate' ? 'node.escalate' : 'node.keys'
      const taskId = resolveTaskScope(ctx, body)
      data = await dispatchRpc(action, { ...body, task_id: taskId, target }, ctx, rpcDeps)
    } else {
      const method = decodeURIComponent(url.pathname.slice('/rpc/'.length))
      data = await dispatchRpc(method, body, ctx, rpcDeps)
    }
    sendJson(res, 200, { ok: true, data })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const fields = readRpcErrorFields(error)
    // Structured RPC errors (e.g. cli_not_installed) stay 400 even if their text mentions
    // "token" or "permissions" (e.g. a `--dangerously-skip-permissions` wrapper command).
    const isAuthError = fields.code === undefined && /token|permissions/i.test(message)
    sendJson(res, isAuthError ? 401 : 400, { ok: false, error: message, ...fields })
  }
}

const resolveInitialSubscription = (
  service: StudioService,
  ctx: CallerContext,
  url: URL
): { subscribed: boolean; nodeId: string | null } => {
  const param = url.searchParams.get('subscribe')
  if (param === null) return { subscribed: false, nodeId: null }
  const candidate = param.trim()
  if (!candidate || candidate === '__none__') return { subscribed: true, nodeId: null }
  if (ctx.node) {
    const target = service.db.getNode(candidate)
    return target && target.task_id === ctx.node.task_id
      ? { subscribed: true, nodeId: candidate }
      : { subscribed: true, nodeId: null }
  }
  return { subscribed: true, nodeId: candidate }
}

const handleWsMessage = (
  raw: RawData,
  client: WsClient,
  service: StudioService,
  syncFocusedNodes: () => void
): void => {
  try {
    const rawBuffer = Array.isArray(raw) ? Buffer.concat(raw) : raw
    const text = Buffer.isBuffer(rawBuffer) ? rawBuffer.toString('utf8') : String(rawBuffer)
    if (text.length > 1024 * 1024) return
    const msg = JSON.parse(text) as Record<string, unknown>
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'subscribe_terminal') {
      const nodeId = typeof msg.node_id === 'string' && msg.node_id.trim() ? msg.node_id : null
      if (nodeId && client.ctx.node) {
        const target = service.db.getNode(nodeId)
        if (!target || target.task_id !== client.ctx.node.task_id) return
      }
      client.hasTerminalSubscription = true
      client.subscribedNodeId = nodeId
      syncFocusedNodes()
      return
    }
    if (msg.type === 'terminal_input') {
      const nodeId = typeof msg.node_id === 'string' ? msg.node_id : ''
      const data = typeof msg.data === 'string' ? msg.data : ''
      if (!nodeId || !data) return
      service.terminalInput(nodeId, data, client.ctx.node?.id ?? null)
      return
    }
    if (msg.type === 'terminal_composing') {
      const nodeId = typeof msg.node_id === 'string' ? msg.node_id : ''
      if (!nodeId) return
      service.setTerminalComposing(nodeId, msg.composing === true, client.ctx.node?.id ?? null)
    }
  } catch {
    // Ignore malformed or out-of-scope control frames.
  }
}

const shouldDeliverEvent = (
  client: WsClient,
  event: StudioEvent | ReportsRevisionEvent,
  terminalTaskId: () => string | null
): boolean => {
  if (
    event.type === 'terminal' &&
    client.hasTerminalSubscription &&
    client.subscribedNodeId !== event.node_id
  ) {
    return false
  }
  if (client.ctx.isMaster) return true
  const caller = client.ctx.node
  if (!caller) return false
  const taskId = caller.task_id
  switch (event.type) {
    case 'nodes':
    case 'reports':
      return event.task_id === taskId
    case 'terminal':
      return terminalTaskId() === taskId
    case 'interaction':
      return event.interaction.task_id === taskId
    case 'interaction_cleared':
      return Boolean(event.task_id) && event.task_id === taskId
    case 'projects':
    case 'tasks':
    case 'recovery':
    case 'cli_install':
    case 'input_rejected':
      return false
    default:
      return true
  }
}

const handleUpgrade = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  wss: WebSocketServer,
  host: string,
  authenticate: (token: string | null) => CallerContext,
  clients: Set<WsClient>,
  service: StudioService,
  syncFocusedNodes: () => void
): void => {
  try {
    const url = new URL(req.url ?? '/', `http://${host}`)
    if (url.pathname !== '/ws') {
      socket.destroy()
      return
    }
    const origin = req.headers.origin
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      socket.on('error', () => undefined)
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () =>
        socket.destroy()
      )
      return
    }
    const ctx = authenticate(bearerToken(req, url))
    const initial = resolveInitialSubscription(service, ctx, url)
    wss.handleUpgrade(req, socket, head, (ws) => {
      const client: WsClient = {
        ws,
        ctx,
        hasTerminalSubscription: initial.subscribed,
        subscribedNodeId: initial.nodeId,
      }
      clients.add(client)
      if (initial.subscribed) syncFocusedNodes()
      ws.on('message', (raw) => handleWsMessage(raw, client, service, syncFocusedNodes))
      ws.on('close', () => {
        clients.delete(client)
        if (client.hasTerminalSubscription) syncFocusedNodes()
      })
    })
  } catch {
    socket.destroy()
  }
}

export const startControlServer = async (input: {
  service: StudioService
  masterToken: string
  host?: string
  port?: number
  onShutdown?: () => void
}): Promise<ControlServerHandle> => {
  const { service, masterToken } = input
  const host = input.host ?? '127.0.0.1'
  const clients = new Set<WsClient>()

  const authenticate = (token: string | null): CallerContext => {
    if (!token) throw new Error('Missing bearer token')
    if (token === masterToken) return { isMaster: true, node: null }
    const node = service.db.getNodeByAuthToken(token)
    if (!node) throw new Error('Invalid token')
    return { isMaster: false, node }
  }

  const broadcast = (event: StudioEvent | ReportsRevisionEvent) => {
    let payload: string | undefined
    let terminalTaskId: string | null | undefined
    const resolveTerminalTaskId = () => {
      if (terminalTaskId === undefined && event.type === 'terminal') {
        terminalTaskId = service.db.getNodeTaskId(event.node_id) ?? null
      }
      return terminalTaskId ?? null
    }
    for (const client of clients) {
      if (client.ws.readyState !== client.ws.OPEN) continue
      if (!shouldDeliverEvent(client, event, resolveTerminalTaskId)) continue
      payload ??= JSON.stringify(event)
      client.ws.send(payload)
    }
  }

  const server: Server = createServer((req, res) => {
    void handleHttpRequest(req, res, host, authenticate, {
      service,
      broadcast,
      onShutdown: input.onShutdown,
    })
  })

  const wss = new WebSocketServer({ noServer: true })
  const syncFocusedNodes = () => {
    const masterSubscribers = [...clients].filter(
      (c) => c.ctx.isMaster && c.hasTerminalSubscription
    )
    if (masterSubscribers.length === 0) {
      service.pty.clearFocusedNode()
      return
    }
    const ids = new Set<string>()
    for (const c of masterSubscribers) {
      if (c.subscribedNodeId) ids.add(c.subscribedNodeId)
    }
    service.pty.setFocusedNodes(ids)
  }
  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head, wss, host, authenticate, clients, service, syncFocusedNodes)
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(input.port ?? 0, host, () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Failed to bind control server')

  return {
    url: `http://${host}:${address.port}`,
    port: address.port,
    broadcast,
    hasClients: () => clients.size > 0,
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const client of clients) client.ws.terminate()
        wss.close()
        server.close(() => resolveClose())
        server.closeIdleConnections?.()
        const forceTimer = setTimeout(() => server.closeAllConnections?.(), 1500)
        forceTimer.unref()
      }),
  }
}

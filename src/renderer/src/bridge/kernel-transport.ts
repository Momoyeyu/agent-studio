import type { StudioEvent, UiSettings } from '../../../shared/types.ts'
import type { AgentStudioBridge, Unsubscribe } from './host-bridge.ts'
import { createKernelHttpApi, type KernelRpcCall } from './kernel-rpc-map.ts'

export const KERNEL_WS_RECONNECT_MS = 500
const WS_OPEN = 1
const MAX_WS_INBOUND_CHARS = 1024 * 1024
const MAX_PRE_LISTENER_EVENTS = 256

export interface WebSocketLike {
  readonly readyState: number
  send: (data: string) => void
  close: () => void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: (() => void) | null
  onclose: (() => void) | null
}

export type WebSocketFactory = (url: string) => WebSocketLike

export interface KernelTransportOptions {
  url: string
  token: string
  fetchFn?: typeof fetch
  createWebSocket?: WebSocketFactory
  setTimeoutFn?: (callback: () => void, ms: number) => unknown
  clearTimeoutFn?: (handle: unknown) => void
  onUiSettingsChanged?: (settings: UiSettings) => void
  autoConnect?: boolean
}

type KernelWsMembers = Pick<
  AgentStudioBridge,
  'terminalInput' | 'terminalComposing' | 'setActiveTerminal' | 'onEvent'
>

export interface KernelTransport {
  readonly api: ReturnType<typeof createKernelHttpApi> & KernelWsMembers
  readonly call: KernelRpcCall
  readonly getActiveTerminalId: () => string | null
  readonly connect: () => void
  /** Points HTTP RPC and WS at a restarted kernel and reconnects immediately (re-subscribes active terminal). */
  readonly setEndpoint: (url: string, token: string) => void
  readonly onReconnect: (callback: () => void) => Unsubscribe
  readonly dispose: () => void
}

interface KernelEndpoint {
  url: string
  token: string
}

export const redactKernelToken = (text: string, token: string): string => {
  const withoutQuery = text.replace(/([?&]token=)[^&\s]*/gi, '$1[redacted]')
  return token ? withoutQuery.split(token).join('[redacted]') : withoutQuery
}

export const buildKernelWsUrl = (baseUrl: string, token: string, activeTerminalId: string | null) =>
  `${baseUrl.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}&subscribe=${encodeURIComponent(activeTerminalId ?? '__none__')}`

export interface KernelRpcErrorInit {
  status: number
  code?: string
  installHint?: string
}

/** Kernel RPC rejection; keeps optional machine `code` / `install_hint` alongside `Error.message`. */
export class KernelRpcError extends Error {
  readonly status: number
  readonly code?: string
  readonly installHint?: string

  constructor(message: string, init: KernelRpcErrorInit) {
    super(message)
    this.name = 'KernelRpcError'
    this.status = init.status
    if (init.code !== undefined) this.code = init.code
    if (init.installHint !== undefined) this.installHint = init.installHint
  }
}

const createRpcCaller = (endpoint: KernelEndpoint, fetchFn: typeof fetch): KernelRpcCall => {
  return async <T>(
    method: string,
    body: Record<string, unknown> = {},
    options?: { signal?: AbortSignal }
  ): Promise<T> => {
    const res = await fetchFn(`${endpoint.url}/rpc/${encodeURIComponent(method)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.token}` },
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    })
    const payload = (await res.json()) as {
      ok: boolean
      data?: T
      error?: string
      code?: unknown
      install_hint?: unknown
    }
    if (!res.ok || !payload.ok) {
      const init: KernelRpcErrorInit = { status: res.status }
      if (typeof payload.code === 'string' && payload.code) init.code = payload.code
      if (typeof payload.install_hint === 'string' && payload.install_hint.trim()) {
        init.installHint = payload.install_hint.trim()
      }
      throw new KernelRpcError(
        redactKernelToken(payload.error ?? `Kernel error (${res.status})`, endpoint.token),
        init
      )
    }
    return payload.data as T
  }
}

interface WsClientDeps {
  endpoint: KernelEndpoint
  createWs: WebSocketFactory
  setTimeoutFn: (callback: () => void, ms: number) => unknown
  clearTimeoutFn: (handle: unknown) => void
  call: KernelRpcCall
}

const createWsMembers = (ctx: {
  call: KernelRpcCall
  sendWs: (message: Record<string, unknown>) => boolean
  sendFrame: (frame: string) => boolean
  setActiveTerminal: (nodeId: string | null) => Promise<void>
  eventListeners: Set<(event: StudioEvent) => void>
  preListenerBuffer: StudioEvent[]
}): KernelWsMembers => ({
  terminalInput: (node_id, data) => {
    if (typeof node_id !== 'string' || typeof data !== 'string' || !node_id || !data) {
      return Promise.resolve()
    }
    // The kernel caps the raw WS text frame at 1 MiB (JSON escaping expands \x1b 6x), so measure the frame.
    const frame = JSON.stringify({ type: 'terminal_input', node_id, data })
    if (frame.length > MAX_WS_INBOUND_CHARS || !ctx.sendFrame(frame)) {
      void ctx.call('terminal.input', { node_id, data }).catch(() => undefined)
    }
    return Promise.resolve()
  },
  terminalComposing: (node_id, composing) => {
    if (typeof node_id !== 'string' || !node_id) return Promise.resolve()
    const flag = composing === true
    if (!ctx.sendWs({ type: 'terminal_composing', node_id, composing: flag })) {
      void ctx.call('terminal.composing', { node_id, composing: flag }).catch(() => undefined)
    }
    return Promise.resolve()
  },
  setActiveTerminal: ctx.setActiveTerminal,
  onEvent: (callback) => {
    ctx.eventListeners.add(callback)
    if (ctx.preListenerBuffer.length > 0) {
      for (const event of ctx.preListenerBuffer.splice(0)) callback(event)
    }
    return () => {
      ctx.eventListeners.delete(callback)
    }
  },
})

interface WsSocketHandlers {
  isCurrent: (socket: WebSocketLike) => boolean
  onOpen: () => void
  onMessage: (raw: unknown) => void
  onClose: (socket: WebSocketLike) => void
}

const bindSocket = (socket: WebSocketLike, handlers: WsSocketHandlers) => {
  socket.onopen = () => {
    if (handlers.isCurrent(socket)) handlers.onOpen()
  }
  socket.onmessage = (event) => {
    if (handlers.isCurrent(socket)) handlers.onMessage(event.data)
  }
  socket.onerror = () => {
    if (!handlers.isCurrent(socket)) return
    try {
      socket.close()
    } catch {
      // onclose drives reconnect.
    }
  }
  socket.onclose = () => {
    if (handlers.isCurrent(socket)) handlers.onClose(socket)
  }
}

const closeSocketQuietly = (socket: WebSocketLike | null) => {
  try {
    socket?.close()
  } catch {
    // Ignore close errors during replacement or teardown.
  }
}

const createWsEventDispatcher = (
  eventListeners: Set<(event: StudioEvent) => void>,
  preListenerBuffer: StudioEvent[]
) => {
  return (raw: unknown) => {
    if (typeof raw !== 'string') return
    let parsed: StudioEvent
    try {
      parsed = JSON.parse(raw) as StudioEvent
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return
    if (eventListeners.size === 0) {
      preListenerBuffer.push(parsed)
      while (preListenerBuffer.length > MAX_PRE_LISTENER_EVENTS) preListenerBuffer.shift()
      return
    }
    for (const listener of [...eventListeners]) listener(parsed)
  }
}

const createWsClient = (deps: WsClientDeps) => {
  const eventListeners = new Set<(event: StudioEvent) => void>()
  const reconnectListeners = new Set<() => void>()
  const preListenerBuffer: StudioEvent[] = []
  let ws: WebSocketLike | null = null
  let reconnectTimer: unknown = null
  let connectedOnce = false
  let disposed = false
  let activeTerminalId: string | null = null

  const sendFrame = (frame: string): boolean => {
    if (!ws || ws.readyState !== WS_OPEN) return false
    try {
      ws.send(frame)
      return true
    } catch {
      return false
    }
  }

  const sendWs = (message: Record<string, unknown>): boolean => sendFrame(JSON.stringify(message))

  const clearReconnectTimer = () => {
    if (reconnectTimer === null) return
    deps.clearTimeoutFn(reconnectTimer)
    reconnectTimer = null
  }

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== null) return
    reconnectTimer = deps.setTimeoutFn(() => {
      reconnectTimer = null
      if (!disposed) connectWs()
    }, KERNEL_WS_RECONNECT_MS)
  }

  const dispatch = createWsEventDispatcher(eventListeners, preListenerBuffer)

  function connectWs(): void {
    if (disposed) return
    clearReconnectTimer()
    const previous = ws
    ws = null
    closeSocketQuietly(previous)
    let socket: WebSocketLike
    try {
      socket = deps.createWs(
        buildKernelWsUrl(deps.endpoint.url, deps.endpoint.token, activeTerminalId)
      )
    } catch {
      scheduleReconnect()
      return
    }
    ws = socket
    bindSocket(socket, {
      isCurrent: (candidate) => !disposed && ws === candidate,
      onOpen: () => {
        sendWs({ type: 'subscribe_terminal', node_id: activeTerminalId })
        const isReconnect = connectedOnce
        connectedOnce = true
        if (isReconnect) for (const listener of [...reconnectListeners]) listener()
      },
      onMessage: dispatch,
      onClose: (closed) => {
        if (ws === closed) ws = null
        scheduleReconnect()
      },
    })
  }

  const setActiveTerminal = (node_id: string | null): Promise<void> => {
    const next = typeof node_id === 'string' && node_id.trim() ? node_id : null
    if (next === activeTerminalId) return Promise.resolve()
    activeTerminalId = next
    sendWs({ type: 'subscribe_terminal', node_id: next })
    return Promise.resolve()
  }

  const wsMembers = createWsMembers({
    call: deps.call,
    sendWs,
    sendFrame,
    setActiveTerminal,
    eventListeners,
    preListenerBuffer,
  })

  return {
    wsMembers,
    connectWs,
    getActiveTerminalId: () => activeTerminalId,
    onReconnect: (callback: () => void): Unsubscribe => {
      reconnectListeners.add(callback)
      return () => {
        reconnectListeners.delete(callback)
      }
    },
    dispose: () => {
      disposed = true
      clearReconnectTimer()
      const socket = ws
      ws = null
      closeSocketQuietly(socket)
      eventListeners.clear()
      reconnectListeners.clear()
      preListenerBuffer.length = 0
    },
  }
}

/**
 * Direct Kernel HTTP RPC + WebSocket client used by the Tauri renderer bridge.
 * Never logs the token or full WS URL.
 */
export const createKernelTransport = (options: KernelTransportOptions): KernelTransport => {
  const normalizeUrl = (url: string) => url.replace(/\/+$/, '')
  const endpoint: KernelEndpoint = { url: normalizeUrl(options.url), token: options.token }
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis)
  const call = createRpcCaller(endpoint, fetchFn)
  const client = createWsClient({
    endpoint,
    createWs: options.createWebSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike),
    setTimeoutFn: options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms)),
    clearTimeoutFn:
      options.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)),
    call,
  })
  const httpApi = createKernelHttpApi({
    call,
    onUiSettingsChanged: (settings) => options.onUiSettingsChanged?.(settings),
  })
  if (options.autoConnect !== false) client.connectWs()
  return {
    api: { ...httpApi, ...client.wsMembers },
    call,
    getActiveTerminalId: client.getActiveTerminalId,
    connect: client.connectWs,
    setEndpoint: (url, token) => {
      endpoint.url = normalizeUrl(url)
      endpoint.token = token
      client.connectWs()
    },
    onReconnect: client.onReconnect,
    dispose: client.dispose,
  }
}

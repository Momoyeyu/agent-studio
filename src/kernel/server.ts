import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { type WebSocket, WebSocketServer } from 'ws'
import type {
  AgentNode,
  CommandPresetInput,
  PermissionMode,
  RecoverySettings,
  StudioEvent,
} from '../shared/types.ts'
import { discoverPresetModels } from './model-discovery.ts'
import { resolveCliEntry } from './paths.ts'
import { resolvePreset } from './presets.ts'
import type { StudioService } from './service.ts'
import { getAgentStudioSkillStatus, syncAgentStudioRuntime } from './skill.ts'

interface CallerContext {
  isMaster: boolean
  node: AgentNode | null
}

type RpcBody = Record<string, unknown>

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
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text ? (JSON.parse(text) as RpcBody) : {}
}

const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

const assertMaster = (ctx: CallerContext) => {
  if (!ctx.isMaster) throw new Error('This operation requires desktop/master permissions')
}

const resolveTaskScope = (ctx: CallerContext, body: RpcBody): string => {
  if (ctx.node) return ctx.node.task_id
  const taskId = typeof body.task_id === 'string' ? body.task_id : ''
  if (!taskId) throw new Error('task_id is required')
  return taskId
}

type ReportsRevisionEvent = { type: 'reports'; task_id: string }

export interface ControlServerHandle {
  url: string
  port: number
  broadcast: (event: StudioEvent | ReportsRevisionEvent) => void
  close: () => Promise<void>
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
  const clients = new Set<{
    ws: WebSocket
    ctx: CallerContext
    hasTerminalSubscription: boolean
    subscribedNodeId: string | null
  }>()

  const authenticate = (token: string | null): CallerContext => {
    if (!token) throw new Error('Missing bearer token')
    if (token === masterToken) return { isMaster: true, node: null }
    const node = service.db.getNodeByAuthToken(token)
    if (!node) throw new Error('Invalid token')
    return { isMaster: false, node }
  }

  const dispatch = async (method: string, body: RpcBody, ctx: CallerContext): Promise<unknown> => {
    const callerId = ctx.node?.id ?? null
    switch (method) {
      case 'snapshot':
        assertMaster(ctx)
        return service.snapshot()

      case 'getSettings':
      case 'settings.get':
        assertMaster(ctx)
        return service.getSettings()
      case 'updateSettings':
      case 'settings.update':
        assertMaster(ctx)
        return service.updateSettings({
          auto_restore_on_startup:
            typeof body.auto_restore_on_startup === 'boolean'
              ? body.auto_restore_on_startup
              : undefined,
          auto_continue_interrupted:
            typeof body.auto_continue_interrupted === 'boolean'
              ? body.auto_continue_interrupted
              : undefined,
        } satisfies Partial<RecoverySettings>)
      case 'getRecoveryStatus':
      case 'recovery.status':
        assertMaster(ctx)
        return service.getRecoveryStatus()
      case 'cancelRecovery':
      case 'recovery.cancel':
        assertMaster(ctx)
        return service.cancelRecovery()
      case 'retryFailedRecovery':
      case 'recovery.retryFailed':
        assertMaster(ctx)
        return service.retryFailedRecovery()
      case 'dismissRecovery':
      case 'recovery.dismiss':
        assertMaster(ctx)
        return service.dismissRecovery()
      case 'shutdown':
        assertMaster(ctx)
        setImmediate(() => input.onShutdown?.())
        return { ok: true }

      case 'project.create':
        assertMaster(ctx)
        return service.createProject({
          name: String(body.name ?? ''),
          root_dir: String(body.root_dir ?? ''),
          emoji: typeof body.emoji === 'string' ? body.emoji : null,
        })
      case 'project.rename':
        assertMaster(ctx)
        return service.renameProject(String(body.id), String(body.name ?? ''))
      case 'project.delete':
        assertMaster(ctx)
        return service.deleteProject(String(body.id))

      case 'task.create': {
        assertMaster(ctx)
        return service.createTask({
          project_id: String(body.project_id ?? ''),
          name: String(body.name ?? ''),
          root_name: typeof body.root_name === 'string' ? body.root_name : undefined,
          preset_id: typeof body.preset_id === 'string' ? body.preset_id : undefined,
          model: typeof body.model === 'string' ? body.model : null,
          mode: (body.mode as PermissionMode | undefined) ?? 'default',
          startup_command: typeof body.startup_command === 'string' ? body.startup_command : null,
          session_id: typeof body.session_id === 'string' ? body.session_id : null,
        })
      }
      case 'task.rename':
        assertMaster(ctx)
        return service.renameTask(String(body.id), String(body.name ?? ''))
      case 'task.delete':
        assertMaster(ctx)
        return service.deleteTask(String(body.id))

      case 'node.whoami': {
        const caller = ctx.node
        if (!caller) throw new Error('node.whoami requires a node token')
        const task = service.db.getTask(caller.task_id)
        if (!task) throw new Error(`Task not found: ${caller.task_id}`)
        const project = service.db.getProject(task.project_id)
        if (!project) throw new Error(`Project not found: ${task.project_id}`)
        const parent = caller.parent_id ? service.db.getNode(caller.parent_id) : null
        const children = service.db
          .listNodes(caller.task_id)
          .filter((n) => n.parent_id === caller.id)
        return { node: caller, parent, children, task, project }
      }

      case 'node.tree': {
        const taskId = resolveTaskScope(ctx, body)
        const task = service.db.getTask(taskId)
        if (!task) throw new Error(`Task not found: ${taskId}`)
        return { task, nodes: service.db.listNodes(taskId) }
      }

      case 'node.recruit': {
        const taskId = resolveTaskScope(ctx, body)
        const parentRef =
          typeof body.parent === 'string'
            ? body.parent
            : typeof body.parent_id === 'string'
              ? body.parent_id
              : undefined
        const parentId = parentRef ? service.resolveNode(taskId, parentRef, callerId).id : undefined
        return service.recruit(
          {
            task_id: taskId,
            parent_id: parentId,
            name: String(body.name ?? ''),
            role: body.role === 'leader' ? 'leader' : undefined,
            preset_id:
              typeof body.preset_id === 'string'
                ? body.preset_id
                : typeof body.preset === 'string'
                  ? body.preset
                  : undefined,
            model: typeof body.model === 'string' ? body.model : null,
            mode: (body.mode as PermissionMode | undefined) ?? undefined,
            startup_command:
              typeof body.startup_command === 'string'
                ? body.startup_command
                : typeof body.command === 'string'
                  ? body.command
                  : null,
            session_id: typeof body.session_id === 'string' ? body.session_id : null,
            cwd: typeof body.cwd === 'string' ? body.cwd : null,
            brief: typeof body.brief === 'string' ? body.brief : null,
            start: body.start !== false,
          },
          callerId
        )
      }

      case 'node.rename':
        return service.renameNode(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          String(body.name ?? ''),
          callerId
        )
      case 'node.move': {
        const rawPos = body.position
        const position =
          rawPos === 'before' || rawPos === 'after' || rawPos === 'inside' ? rawPos : 'inside'
        return service.moveNode(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          String(body.parent ?? body.parent_id ?? body.anchor ?? ''),
          callerId,
          position
        )
      }
      case 'node.start':
        return service.startNode(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          callerId
        )
      case 'node.stop':
        return service.stopNode(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          callerId
        )
      case 'node.restart':
        return service.restartNode(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          callerId
        )
      case 'node.delete':
        return service.deleteNode(resolveTaskScope(ctx, body), String(body.target ?? ''), {
          recursive: body.recursive === true,
          callerId,
        })
      case 'node.setSession':
        assertMaster(ctx)
        return service.setNodeSession(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          typeof body.session_id === 'string' && body.session_id.trim()
            ? body.session_id.trim()
            : null,
          body.restart === true
        )
      case 'node.switch':
        return service.switchNode(
          {
            task_id: resolveTaskScope(ctx, body),
            target: String(body.target ?? body.node_id ?? ''),
            preset_id:
              typeof body.preset_id === 'string'
                ? body.preset_id
                : typeof body.preset === 'string'
                  ? body.preset
                  : undefined,
            model:
              body.model === null ? null : typeof body.model === 'string' ? body.model : undefined,
            mode: (body.mode as PermissionMode | undefined) ?? undefined,
            startup_command:
              body.startup_command === null
                ? null
                : typeof body.startup_command === 'string'
                  ? body.startup_command
                  : typeof body.command === 'string'
                    ? body.command
                    : undefined,
            session_id:
              body.session_id === null
                ? null
                : typeof body.session_id === 'string'
                  ? body.session_id
                  : undefined,
            handoff: typeof body.handoff === 'boolean' ? body.handoff : !ctx.isMaster,
            handoff_note: typeof body.handoff_note === 'string' ? body.handoff_note : null,
            restart: body.restart !== false,
          },
          callerId
        )
      case 'node.retryHandoff':
        assertMaster(ctx)
        return service.retryHandoff(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? '')
        )
      case 'node.dismissHandoff':
        assertMaster(ctx)
        service.dismissHandoff(String(body.node_id ?? body.target ?? ''))
        return { ok: true }
      case 'node.dismissInteraction':
        assertMaster(ctx)
        service.dismissInteraction(String(body.node_id ?? body.target ?? ''))
        return { ok: true }
      case 'node.keys': {
        const rawDelay = body.delay_ms ?? body.delayMs
        const delayMs = rawDelay === undefined || rawDelay === null ? undefined : Number(rawDelay)
        if (delayMs !== undefined && !Number.isFinite(delayMs)) {
          throw new Error('delay_ms must be a finite number')
        }
        return service.sendNodeKeys(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          {
            keys: Array.isArray(body.keys) ? body.keys.map(String) : undefined,
            text: typeof body.text === 'string' ? body.text : undefined,
            submit: typeof body.submit === 'boolean' ? body.submit : undefined,
            delay_ms: delayMs,
            note: typeof body.note === 'string' ? body.note : null,
          },
          callerId
        )
      }
      case 'node.escalate':
        return service.escalateInteraction(
          resolveTaskScope(ctx, body),
          String(body.target ?? body.node_id ?? ''),
          typeof body.reason === 'string' ? body.reason : '',
          callerId
        )
      case 'node.status':
        return service.status(
          resolveTaskScope(ctx, body),
          typeof body.target === 'string' ? body.target : undefined,
          callerId
        )
      case 'node.peek':
        return service.peek(
          resolveTaskScope(ctx, body),
          String(body.target ?? ''),
          typeof body.lines === 'number' ? body.lines : Number(body.lines ?? 60),
          callerId
        )
      case 'node.interrupt':
        return service.interrupt(
          resolveTaskScope(ctx, body),
          String(body.target ?? ''),
          typeof body.message === 'string' ? body.message : undefined,
          callerId
        )
      case 'node.markRead': {
        const taskId = resolveTaskScope(ctx, body)
        return service.markRead(taskId, String(body.node_id))
      }

      case 'message.send': {
        const taskId = resolveTaskScope(ctx, body)
        const targets = Array.isArray(body.targets)
          ? body.targets.map(String)
          : [String(body.target ?? '')]
        return service.send(
          {
            task_id: taskId,
            from_node_id: callerId,
            targets,
            body: String(body.body ?? ''),
            kind:
              body.kind === 'report' || body.kind === 'user' || body.kind === 'system'
                ? body.kind
                : 'send',
            interrupt: body.interrupt === true,
          },
          { autoStart: body.auto_start === true }
        )
      }
      case 'message.inbox': {
        const taskId = resolveTaskScope(ctx, body)
        const nodeId = callerId ?? String(body.node_id ?? '')
        return service.inbox(taskId, nodeId)
      }

      case 'report.create': {
        const nodeId = callerId ?? (ctx.isMaster ? String(body.node_id ?? '') : '')
        if (!nodeId) throw new Error('report.create requires an agent caller (or node_id)')
        const report = service.createUserReport({
          node_id: nodeId,
          title: typeof body.title === 'string' ? body.title : null,
          body: typeof body.body === 'string' ? body.body : '',
        })
        broadcast({ type: 'reports', task_id: report.task_id })
        return report
      }
      case 'report.list': {
        assertMaster(ctx)
        return service.listUserReports(String(body.taskId ?? body.task_id ?? ''))
      }
      case 'report.delete': {
        assertMaster(ctx)
        const deleted = service.deleteUserReport(String(body.reportId ?? body.id ?? ''))
        if (deleted) broadcast({ type: 'reports', task_id: deleted.task_id })
        return { ok: true }
      }
      case 'report.markRead': {
        assertMaster(ctx)
        const taskId = String(body.taskId ?? body.task_id ?? '')
        service.markReportsRead(taskId)
        broadcast({ type: 'reports', task_id: taskId })
        return { ok: true }
      }

      case 'terminal.input':
      case 'terminalInput':
        return service.terminalInput(String(body.node_id ?? ''), String(body.data ?? ''), callerId)
      case 'terminal.composing':
      case 'terminalComposing':
        return service.setTerminalComposing(
          String(body.node_id ?? ''),
          body.composing === true,
          callerId
        )
      case 'terminal.resize': {
        const nodeId = String(body.node_id ?? '')
        const node = service.db.getNode(nodeId)
        if (!node || (ctx.node && node.task_id !== ctx.node.task_id)) {
          throw new Error('Node not found in scope')
        }
        service.pty.resize(nodeId, Number(body.cols ?? 0), Number(body.rows ?? 0))
        return { ok: true }
      }
      case 'terminal.history': {
        const nodeId = String(body.node_id ?? '')
        const node = service.db.getNode(nodeId)
        if (!node || (ctx.node && node.task_id !== ctx.node.task_id)) {
          throw new Error('Node not found in scope')
        }
        return service.pty.getSnapshotAsync(node)
      }

      case 'preset.list':
        return service.db.listPresets()
      case 'preset.models': {
        const ref = String(body.id ?? body.preset_id ?? body.preset ?? '')
        const { preset } = resolvePreset(service.db, ref)
        return discoverPresetModels(preset, {
          recentModels: service.db.listRecentModels(preset.id),
        })
      }
      case 'preset.upsert':
        return service.upsertPreset(body as unknown as CommandPresetInput)
      case 'preset.delete':
        assertMaster(ctx)
        return service.deletePreset(String(body.id ?? ''))

      case 'skill.status':
        assertMaster(ctx)
        return getAgentStudioSkillStatus(undefined, service.db.listPresets(), resolveCliEntry())
      case 'skill.install':
        assertMaster(ctx)
        return syncAgentStudioRuntime({
          presets: service.db.listPresets(),
          cliEntryPath: resolveCliEntry(),
          force: true,
        })

      default:
        throw new Error(`Unknown RPC method: ${method}`)
    }
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const rawUrl = req.url ?? '/'
        const qIdx = rawUrl.indexOf('?')
        const pathname =
          rawUrl.charCodeAt(0) === 47
            ? qIdx < 0
              ? rawUrl
              : rawUrl.slice(0, qIdx)
            : new URL(rawUrl, `http://${host}`).pathname
        if (req.method === 'GET' && pathname === '/healthz') {
          sendJson(res, 200, { ok: true })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 404, { ok: false, error: 'Not found' })
          return
        }
        const apiMatch = /^\/api\/nodes\/([^/]+)\/(keys|escalate)$/.exec(pathname)
        const isRpc = pathname.startsWith('/rpc/')
        if (!apiMatch && !isRpc) {
          sendJson(res, 404, { ok: false, error: 'Not found' })
          return
        }
        const auth = req.headers.authorization ?? ''
        const token = auth.startsWith('Bearer ')
          ? auth.slice(7)
          : qIdx >= 0
            ? new URLSearchParams(rawUrl.slice(qIdx + 1)).get('token')
            : null
        const ctx = authenticate(token)
        const body = await readBody(req)
        if (apiMatch) {
          const target = decodeURIComponent(apiMatch[1] ?? '')
          const action = apiMatch[2] === 'escalate' ? 'node.escalate' : 'node.keys'
          const taskId = resolveTaskScope(ctx, body)
          const data = await dispatch(action, { ...body, task_id: taskId, target }, ctx)
          sendJson(res, 200, { ok: true, data })
          return
        }
        const method = decodeURIComponent(pathname.slice('/rpc/'.length))
        const data = await dispatch(method, body, ctx)
        sendJson(res, 200, { ok: true, data })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const status = /token|permissions/i.test(message) ? 401 : 400
        sendJson(res, status, { ok: false, error: message })
      }
    })()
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
    try {
      const url = new URL(req.url ?? '/', `http://${host}`)
      if (url.pathname !== '/ws') {
        socket.destroy()
        return
      }
      const auth = req.headers.authorization ?? ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token')
      const ctx = authenticate(token)
      const subscribeParam = url.searchParams.get('subscribe')
      let hasInitialSubscription = false
      let initialNodeId: string | null = null
      if (subscribeParam !== null) {
        hasInitialSubscription = true
        const candidate = subscribeParam.trim()
        if (candidate && candidate !== '__none__') {
          if (ctx.node) {
            const target = service.db.getNode(candidate)
            if (target && target.task_id === ctx.node.task_id) initialNodeId = candidate
          } else {
            initialNodeId = candidate
          }
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const client = {
          ws,
          ctx,
          hasTerminalSubscription: hasInitialSubscription,
          subscribedNodeId: initialNodeId,
        }
        clients.add(client)
        if (hasInitialSubscription) syncFocusedNodes()
        ws.on('message', (raw) => {
          try {
            const text = Array.isArray(raw)
              ? Buffer.concat(raw).toString('utf8')
              : Buffer.isBuffer(raw)
                ? raw.toString('utf8')
                : String(raw)
            if (text.length > 1024 * 1024) return
            const msg = JSON.parse(text) as Record<string, unknown>
            if (!msg || typeof msg !== 'object') return
            if (msg.type === 'subscribe_terminal') {
              const nodeId =
                typeof msg.node_id === 'string' && msg.node_id.trim() ? msg.node_id : null
              if (nodeId && ctx.node) {
                const target = service.db.getNode(nodeId)
                if (!target || target.task_id !== ctx.node.task_id) return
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
              service.terminalInput(nodeId, data, ctx.node?.id ?? null)
              return
            }
            if (msg.type === 'terminal_composing') {
              const nodeId = typeof msg.node_id === 'string' ? msg.node_id : ''
              if (!nodeId) return
              service.setTerminalComposing(nodeId, msg.composing === true, ctx.node?.id ?? null)
            }
          } catch {
            // Ignore malformed or out-of-scope control frames.
          }
        })
        ws.on('close', () => {
          clients.delete(client)
          if (client.hasTerminalSubscription) syncFocusedNodes()
        })
      })
    } catch {
      socket.destroy()
    }
  })

  const broadcast = (event: StudioEvent | ReportsRevisionEvent) => {
    const payload = JSON.stringify(event)
    let terminalTaskId: string | null | undefined
    for (const client of clients) {
      if (client.ws.readyState !== client.ws.OPEN) continue
      if (
        event.type === 'terminal' &&
        client.hasTerminalSubscription &&
        client.subscribedNodeId !== event.node_id
      ) {
        continue
      }
      if (!client.ctx.isMaster) {
        const caller = client.ctx.node
        if (!caller) continue
        const taskId = caller.task_id
        if (event.type === 'nodes' && event.task_id !== taskId) continue
        if (event.type === 'reports' && event.task_id !== taskId) continue
        if (event.type === 'terminal') {
          if (terminalTaskId === undefined) {
            terminalTaskId = service.db.getNodeTaskId(event.node_id) ?? null
          }
          if (!terminalTaskId || terminalTaskId !== taskId) continue
        }
        if (event.type === 'interaction' && event.interaction.task_id !== taskId) continue
        if (event.type === 'interaction_cleared' && (!event.task_id || event.task_id !== taskId)) {
          continue
        }
        if (event.type === 'projects' || event.type === 'tasks' || event.type === 'recovery') {
          continue
        }
      }
      client.ws.send(payload)
    }
  }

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
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const client of clients) client.ws.terminate()
        wss.close()
        server.close(() => resolveClose())
      }),
  }
}

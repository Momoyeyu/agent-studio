import type { AgentNode, StudioEvent } from '../shared/types.ts'
import type { StudioService } from './service.ts'

export interface CallerContext {
  isMaster: boolean
  node: AgentNode | null
}

export type RpcBody = Record<string, unknown>
export type ReportsRevisionEvent = { type: 'reports'; task_id: string }

export interface RpcDeps {
  service: StudioService
  broadcast: (event: StudioEvent | ReportsRevisionEvent) => void
  onShutdown?: () => void
}

export type RpcHandler = (ctx: CallerContext, body: RpcBody, deps: RpcDeps) => unknown

export const optionalString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === 'string') return value
  }
  return undefined
}

export const optionalBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined

export const nullableString = (value: unknown): string | null | undefined =>
  value === null ? null : optionalString(value)

/** Launch options from an RPC body: absent stays `undefined`, `null` clears. */
export const launchOptionsOf = (body: RpcBody) => ({
  effort: nullableString(body.effort),
  swarm: body.swarm === null ? null : optionalBoolean(body.swarm),
})

export const assertMaster = (ctx: CallerContext): void => {
  if (!ctx.isMaster) throw new Error('This operation requires desktop/master permissions')
}

export const resolveTaskScope = (ctx: CallerContext, body: RpcBody): string => {
  if (ctx.node) return ctx.node.task_id
  const taskId = typeof body.task_id === 'string' ? body.task_id : ''
  if (!taskId) throw new Error('task_id is required')
  return taskId
}

export const targetOf = (body: RpcBody): string => String(body.target ?? body.node_id ?? '')

export const resolveScopedNode = (ctx: CallerContext, body: RpcBody, deps: RpcDeps) => {
  const nodeId = String(body.node_id ?? '')
  const node = deps.service.db.getNode(nodeId)
  if (!node || (ctx.node && node.task_id !== ctx.node.task_id)) {
    throw new Error('Node not found in scope')
  }
  return node
}

export const master =
  (handler: (body: RpcBody, deps: RpcDeps) => unknown): RpcHandler =>
  (ctx, body, deps) => {
    assertMaster(ctx)
    return handler(body, deps)
  }

export const whoami = (ctx: CallerContext, { service }: RpcDeps) => {
  const caller = ctx.node
  if (!caller) throw new Error('node.whoami requires a node token')
  const task = service.db.getTask(caller.task_id)
  if (!task) throw new Error(`Task not found: ${caller.task_id}`)
  const project = task.project_id === null ? null : service.requireProject(task.project_id)
  const parent = caller.parent_id ? service.db.getNode(caller.parent_id) : null
  const children = service.db.listChildren(caller.id)
  const present = (node: AgentNode) => service.pty.presentNode(node)
  return {
    node: present(caller),
    parent: parent ? present(parent) : null,
    children: children.map(present),
    task,
    project,
  }
}

export const sendNodeKeys: RpcHandler = (ctx, body, { service }) => {
  const rawDelay = body.delay_ms ?? body.delayMs
  const delayMs = rawDelay === undefined || rawDelay === null ? undefined : Number(rawDelay)
  if (delayMs !== undefined && !Number.isFinite(delayMs)) {
    throw new Error('delay_ms must be a finite number')
  }
  return service.sendNodeKeys(
    resolveTaskScope(ctx, body),
    targetOf(body),
    {
      keys: Array.isArray(body.keys) ? body.keys.map(String) : undefined,
      text: optionalString(body.text),
      submit: optionalBoolean(body.submit),
      delay_ms: delayMs,
      note: optionalString(body.note) ?? null,
    },
    ctx.node?.id ?? null
  )
}

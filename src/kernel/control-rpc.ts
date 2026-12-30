import type { CommandPresetInput, PermissionMode } from '../shared/types.ts'
import { inspectionRoutes } from './chat-diff-rpc.ts'
import { dismissUserMessage, listUnconfirmedUserMessages } from './db-user-messages.ts'
import { llmRoutes } from './llm/llm-routes.ts'
import { discoverPresetModels } from './model-discovery.ts'
import { nativeControlRoutes } from './native-controls-rpc.ts'
import { updateNodeSettings } from './node-settings.ts'
import { resolvePreset } from './preset-resolution.ts'
import { assertPresetModelSaveAllowed } from './presets.ts'
import { projectTaskRoutes } from './project-task-rpc.ts'
import {
  assertMaster,
  type CallerContext,
  launchOptionsOf,
  master,
  nullableString,
  optionalBoolean,
  optionalString,
  type RpcBody,
  type RpcDeps,
  type RpcHandler,
  resolveScopedNode,
  resolveTaskScope,
  sendNodeKeys,
  targetOf,
  whoami,
} from './rpc-helpers.ts'
import { resendUserMessage, steerQueuedUserMessage } from './service-messages.ts'
import { sessionHistoryRoutes } from './session-history-rpc.ts'
import { systemRoutes } from './system-routes.ts'
import { voicePolishRoutes } from './voice-polish/voice-polish-routes.ts'

export type {
  CallerContext,
  ReportsRevisionEvent,
  RpcBody,
  RpcDeps,
  RpcHandler,
} from './rpc-helpers.ts'
export { assertMaster, resolveTaskScope } from './rpc-helpers.ts'

const nodeRoutes: Record<string, RpcHandler> = {
  'node.whoami': (ctx, _body, deps) => whoami(ctx, deps),
  'node.tree': (ctx, body, { service }) => {
    const taskId = resolveTaskScope(ctx, body)
    const task = service.db.getTask(taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    return {
      task,
      nodes: service.db.listNodes(taskId).map((node) => service.pty.presentNode(node)),
    }
  },
  'node.recruit': (ctx, body, { service }) => {
    const taskId = resolveTaskScope(ctx, body)
    const callerId = ctx.node?.id ?? null
    const parentRef = optionalString(body.parent, body.parent_id)
    const parentId = parentRef ? service.resolveNode(taskId, parentRef, callerId).id : undefined
    return service.recruit(
      {
        task_id: taskId,
        parent_id: parentId,
        root: body.root === true,
        name: String(body.name ?? ''),
        preset_id: optionalString(body.preset_id, body.preset),
        model: optionalString(body.model) ?? null,
        mode: (body.mode as PermissionMode | undefined) ?? undefined,
        startup_command: optionalString(body.startup_command, body.command) ?? null,
        session_id: optionalString(body.session_id) ?? null,
        cwd: optionalString(body.cwd) ?? null,
        worktree: body.worktree === true,
        worktree_base: optionalString(body.worktree_base) ?? null,
        worktree_repo_root: nullableString(body.worktree_repo_root),
        brief: optionalString(body.brief) ?? null,
        start: body.start !== false,
        ...launchOptionsOf(body),
      },
      callerId
    )
  },
  'node.rename': (ctx, body, { service }) =>
    service.renameNode(
      resolveTaskScope(ctx, body),
      targetOf(body),
      String(body.name ?? ''),
      ctx.node?.id ?? null
    ),
  'node.updateSettings': master((body, { service }) =>
    updateNodeSettings(
      service,
      {
        task_id: String(body.task_id ?? ''),
        target: targetOf(body),
        name: optionalString(body.name),
        emoji: body.emoji === null ? null : optionalString(body.emoji),
        preset_id: optionalString(body.preset_id),
        model: body.model === null ? null : optionalString(body.model),
        mode: optionalString(body.mode),
        startup_command:
          body.startup_command === null ? null : optionalString(body.startup_command),
        keep_awake: optionalBoolean(body.keep_awake),
        ...launchOptionsOf(body),
      },
      null,
      { modelBackendError: body.model_probe_error }
    )
  ),
  'node.move': (ctx, body, { service }) =>
    service.moveNode(
      resolveTaskScope(ctx, body),
      targetOf(body),
      body.parent === null || body.root === true
        ? null
        : String(body.parent ?? body.parent_id ?? body.anchor ?? ''),
      ctx.node?.id ?? null
    ),
  'node.start': (ctx, body, { service }) =>
    service.startNode(resolveTaskScope(ctx, body), targetOf(body), ctx.node?.id ?? null),
  'node.restart': (ctx, body, { service }) =>
    service.restartNode(resolveTaskScope(ctx, body), targetOf(body), ctx.node?.id ?? null),
  'node.delete': (ctx, body, { service }) =>
    service.deleteNode(resolveTaskScope(ctx, body), String(body.target ?? ''), {
      recursive: body.recursive === true,
      callerId: ctx.node?.id ?? null,
      cleanupWorktrees: body.cleanup_worktrees === true,
    }),
  'node.setSession': (ctx, body, { service }) => {
    assertMaster(ctx)
    return service.setNodeSession(
      resolveTaskScope(ctx, body),
      targetOf(body),
      typeof body.session_id === 'string' && body.session_id.trim() ? body.session_id.trim() : null,
      body.restart === true
    )
  },
  'node.sendModelCommand': master((body, { service }) => {
    const { task_id, node_id, model } = body
    const node = typeof node_id === 'string' ? service.db.getNode(node_id) : undefined
    if (!node || node.task_id !== task_id) throw new Error('Node not found in task')
    if (typeof model !== 'string') throw new Error('无效的模型 ID')
    return service.pty.sendModelCommand(node.id, model, () =>
      Boolean(service.getInteraction(node.id))
    )
  }),
  'node.releaseSessionConflict': (ctx, body, { service }) => {
    assertMaster(ctx)
    return service.releaseSessionConflict(resolveTaskScope(ctx, body), targetOf(body))
  },
  'node.handoff': (ctx, body, { service }) =>
    service.handoffNode(
      {
        task_id: resolveTaskScope(ctx, body),
        target: targetOf(body),
        cwd: nullableString(body.cwd),
        preset_id: optionalString(body.preset_id, body.preset),
        model: nullableString(body.model),
        mode: (body.mode as PermissionMode | undefined) ?? undefined,
        startup_command:
          body.startup_command === null ? null : optionalString(body.startup_command, body.command),
        session_id: nullableString(body.session_id),
        handoff: typeof body.handoff === 'boolean' ? body.handoff : !ctx.isMaster,
        handoff_note: optionalString(body.handoff_note) ?? null,
        ...launchOptionsOf(body),
        restart: body.restart !== false,
      },
      ctx.node?.id ?? null
    ),
  'node.retryHandoff': (ctx, body, { service }) => {
    assertMaster(ctx)
    return service.retryHandoff(resolveTaskScope(ctx, body), targetOf(body))
  },
  'node.dismissHandoff': master((body, { service }) => {
    service.dismissHandoff(String(body.node_id ?? body.target ?? ''))
    return { ok: true }
  }),
  'node.dismissInteraction': master((body, { service }) => {
    service.dismissInteraction(String(body.node_id ?? body.target ?? ''))
    return { ok: true }
  }),
  'node.keys': sendNodeKeys,
  'node.escalate': (ctx, body, { service }) =>
    service.escalateInteraction(
      resolveTaskScope(ctx, body),
      targetOf(body),
      optionalString(body.reason) ?? '',
      ctx.node?.id ?? null
    ),
  'node.status': (ctx, body, { service }) =>
    service.status(resolveTaskScope(ctx, body), optionalString(body.target), ctx.node?.id ?? null),
  'node.peek': (ctx, body, { service }) =>
    service.peek(
      resolveTaskScope(ctx, body),
      String(body.target ?? ''),
      typeof body.lines === 'number' ? body.lines : Number(body.lines ?? 60),
      ctx.node?.id ?? null
    ),
  'node.interrupt': (ctx, body, { service }) =>
    service.interrupt(
      resolveTaskScope(ctx, body),
      String(body.target ?? ''),
      optionalString(body.message),
      ctx.node?.id ?? null
    ),
  'node.markRead': (ctx, body, { service }) =>
    service.markRead(resolveTaskScope(ctx, body), String(body.node_id)),
}

const collaborationRoutes: Record<string, RpcHandler> = {
  'message.send': (ctx, body, { service }) => {
    const taskId = resolveTaskScope(ctx, body)
    const targets = Array.isArray(body.targets)
      ? body.targets.map(String)
      : [String(body.target ?? '')]
    return service.send(
      {
        task_id: taskId,
        from_node_id: ctx.node?.id ?? null,
        targets,
        body: String(body.body ?? ''),
        kind:
          body.kind === 'report' || body.kind === 'user' || body.kind === 'system'
            ? body.kind
            : 'send',
        interrupt: body.interrupt === true,
      },
      { autoStart: typeof body.auto_start === 'boolean' ? body.auto_start : undefined }
    )
  },
  'message.inbox': (ctx, body, { service }) =>
    service.inbox(resolveTaskScope(ctx, body), ctx.node?.id ?? String(body.node_id ?? '')),
  'message.unconfirmed': master((body, { service }) => {
    const nodeId = optionalString(body.nodeId, body.node_id)
    const taskId = optionalString(body.taskId, body.task_id)
    if (!nodeId && !taskId) throw new Error('message.unconfirmed requires node_id or task_id')
    return listUnconfirmedUserMessages(service.db, {
      ...(nodeId ? { nodeId } : {}),
      ...(taskId ? { taskId } : {}),
    })
  }),
  'message.resend': master(async (body, { service, broadcast }) => {
    const messageId = String(body.messageId ?? body.message_id ?? '')
    const { task_id, result } = await resendUserMessage(service, messageId)
    broadcast({ type: 'messages', task_id, node_id: result.node_id })
    return result
  }),
  'message.dismiss': master((body, { service, broadcast }) => {
    const messageId = String(body.messageId ?? body.message_id ?? '')
    const dismissed = dismissUserMessage(service.db, messageId)
    if (dismissed) {
      broadcast({ type: 'messages', task_id: dismissed.task_id, node_id: dismissed.node_id })
    }
    return { ok: true }
  }),
  'message.steerQueued': master(async (body, { service, broadcast }) => {
    const messageId = String(body.messageId ?? body.message_id ?? '')
    const { task_id, result } = await steerQueuedUserMessage(service, messageId)
    if (task_id) broadcast({ type: 'messages', task_id, node_id: result.node_id })
    return result
  }),
  'report.create': (ctx, body, { service, broadcast }) => {
    const nodeId = ctx.node?.id ?? (ctx.isMaster ? String(body.node_id ?? '') : '')
    if (!nodeId) throw new Error('report.create requires an agent caller (or node_id)')
    const report = service.createUserReport({
      node_id: nodeId,
      title: optionalString(body.title) ?? null,
      body: optionalString(body.body) ?? '',
    })
    broadcast({ type: 'reports', task_id: report.task_id })
    return report
  },
  'report.list': master((body, { service }) =>
    service.listUserReports(String(body.taskId ?? body.task_id ?? ''))
  ),
  'report.delete': master((body, { service, broadcast }) => {
    const deleted = service.deleteUserReport(String(body.reportId ?? body.id ?? ''))
    if (deleted) broadcast({ type: 'reports', task_id: deleted.task_id })
    return { ok: true }
  }),
  'report.markRead': master((body, { service, broadcast }) => {
    const taskId = String(body.taskId ?? body.task_id ?? '')
    const { readAt } = body
    if (
      readAt !== undefined &&
      (typeof readAt !== 'number' || !Number.isSafeInteger(readAt) || readAt <= 0)
    ) {
      throw new Error('readAt must be a positive integer timestamp')
    }
    service.markReportsRead(taskId, readAt)
    broadcast({ type: 'reports', task_id: taskId })
    return { ok: true }
  }),
  'chat.draftSync': master((body, { service }) => {
    service.syncChatDraft(String(body.node_id ?? ''), body.has_draft === true)
    return { ok: true }
  }),
  'chat.draftReconcile': master((body, { service }) => {
    const nodeIds = Array.isArray(body.node_ids)
      ? body.node_ids.filter((id): id is string => typeof id === 'string')
      : []
    service.reconcileChatDrafts(nodeIds)
    return { ok: true }
  }),
}

const requireCliInstaller = ({ cliInstaller }: RpcDeps['service']) => {
  if (!cliInstaller) throw new Error('CLI installer is unavailable')
  return cliInstaller
}

const terminalPresetRoutes: Record<string, RpcHandler> = {
  'terminal.input': (ctx, body, { service }) =>
    service.terminalInput(
      String(body.node_id ?? ''),
      String(body.data ?? ''),
      ctx.node?.id ?? null
    ),
  'terminal.composing': (ctx, body, { service }) =>
    service.setTerminalComposing(
      String(body.node_id ?? ''),
      body.composing === true,
      ctx.node?.id ?? null
    ),
  'terminal.resize': (ctx, body, deps) => {
    const node = resolveScopedNode(ctx, body, deps)
    deps.service.pty.resize(
      node.id,
      Number(body.cols ?? 0),
      Number(body.rows ?? 0),
      body.settled !== false
    )
    return { ok: true }
  },
  'terminal.history': (ctx, body, deps) =>
    deps.service.pty.getSnapshotAsync(resolveScopedNode(ctx, body, deps)),
  'preset.list': (_ctx, body, { service }) =>
    service.listPresetsWithAvailability({ refresh: optionalBoolean(body.refresh) }),
  'preset.models': (_ctx, body, { service }) => {
    const ref = String(body.id ?? body.preset_id ?? body.preset ?? '')
    const { preset } = resolvePreset(service.db, ref)
    return discoverPresetModels(preset, {
      recentModels: service.db.listRecentModels(preset.id),
    })
  },
  'preset.upsert': master((body, { service }) => {
    const input = body as unknown as CommandPresetInput
    assertPresetModelSaveAllowed(input, body.model_probe_error)
    return service.upsertPreset(input)
  }),
  'preset.delete': master((body, { service }) => service.deletePreset(String(body.id ?? ''))),
  'preset.install': master((body, { service }) =>
    requireCliInstaller(service).start({ id: body.id, action: body.action })
  ),
  'preset.installStatus': master((_body, { service }) => requireCliInstaller(service).list()),
}

const RPC_ALIASES = new Map<string, string>([
  ['node.switch', 'node.handoff'],
  ['getSettings', 'settings.get'],
  ['updateSettings', 'settings.update'],
  ['getRecoveryStatus', 'recovery.status'],
  ['cancelRecovery', 'recovery.cancel'],
  ['retryFailedRecovery', 'recovery.retryFailed'],
  ['dismissRecovery', 'recovery.dismiss'],
  ['terminalInput', 'terminal.input'],
  ['terminalComposing', 'terminal.composing'],
])

const RPC_ROUTES = new Map<string, RpcHandler>(
  Object.entries({
    ...systemRoutes,
    ...projectTaskRoutes,
    ...nodeRoutes,
    ...sessionHistoryRoutes,
    ...nativeControlRoutes,
    ...collaborationRoutes,
    ...terminalPresetRoutes,
    ...inspectionRoutes,
    ...llmRoutes,
    ...voicePolishRoutes,
  })
)

export const dispatchRpc = async (
  method: string,
  body: RpcBody,
  ctx: CallerContext,
  deps: RpcDeps
): Promise<unknown> => {
  const handler = RPC_ROUTES.get(method) ?? RPC_ROUTES.get(RPC_ALIASES.get(method) ?? '')
  if (!handler) throw new Error(`Unknown RPC method: ${method}`)
  return handler(ctx, body, deps)
}

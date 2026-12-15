import { isQuitBehavior } from '../shared/daemon.ts'
import type { CommandPresetInput, PermissionMode } from '../shared/types.ts'
import { discoverPresetModels } from './model-discovery.ts'
import { updateNodeSettings } from './node-settings.ts'
import { resolveCliEntry } from './paths.ts'
import { resolvePreset } from './presets.ts'
import {
  assertMaster,
  type CallerContext,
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
import { getAgentStudioSkillStatus, syncAgentStudioRuntime } from './skill.ts'
import { getUiSettings, updateUiSettings } from './ui-settings.ts'

export type {
  CallerContext,
  ReportsRevisionEvent,
  RpcBody,
  RpcDeps,
  RpcHandler,
} from './rpc-helpers.ts'
export { assertMaster, resolveTaskScope } from './rpc-helpers.ts'

const requireDaemon = (deps: RpcDeps) => {
  if (!deps.daemon) throw new Error('Daemon controller is not available')
  return deps.daemon
}

const systemRoutes: Record<string, RpcHandler> = {
  snapshot: master((_body, { service }) => service.snapshot()),
  'settings.get': master((_body, { service }) => service.getSettings()),
  'settings.update': master((body, { service }) =>
    service.updateSettings({
      auto_restore_on_startup: optionalBoolean(body.auto_restore_on_startup),
      auto_continue_interrupted: optionalBoolean(body.auto_continue_interrupted),
      quit_behavior: isQuitBehavior(body.quit_behavior) ? body.quit_behavior : undefined,
    })
  ),
  'uiSettings.get': master((_body, { service }) => getUiSettings(service.db)),
  'uiSettings.update': master((body, { service }) =>
    updateUiSettings(service.db, {
      onboarding_dismissed: optionalBoolean(body.onboarding_dismissed),
      star_card_state:
        body.star_card_state === 'done' || body.star_card_state === 'pending'
          ? body.star_card_state
          : undefined,
      desktop_notifications: optionalBoolean(body.desktop_notifications),
      dock_badge: optionalBoolean(body.dock_badge),
      notify_on_user_report: optionalBoolean(body.notify_on_user_report),
      default_node_view:
        body.default_node_view === 'chat' || body.default_node_view === 'terminal'
          ? body.default_node_view
          : undefined,
    })
  ),
  'recovery.status': master((_body, { service }) => service.getRecoveryStatus()),
  'recovery.cancel': master((_body, { service }) => service.cancelRecovery()),
  'recovery.retryFailed': master((_body, { service }) => service.retryFailedRecovery()),
  'recovery.dismiss': master((_body, { service }) => service.dismissRecovery()),
  'daemon.status': master((_body, deps) => requireDaemon(deps).status()),
  'daemon.attach': master((_body, deps) => requireDaemon(deps).attach()),
  'daemon.detach': master((_body, deps) => requireDaemon(deps).detach()),
  'daemon.stopAllAgents': master((_body, deps) => requireDaemon(deps).stopAllAgents()),
  shutdown: master((_body, { onShutdown }) => {
    setImmediate(() => onShutdown?.())
    return { ok: true }
  }),
  'skill.status': master((_body, { service }) =>
    getAgentStudioSkillStatus(undefined, service.db.listPresets(), resolveCliEntry())
  ),
  'skill.install': master((_body, { service }) =>
    syncAgentStudioRuntime({
      presets: service.db.listPresets(),
      cliEntryPath: resolveCliEntry(),
      force: true,
    })
  ),
}

const projectTaskRoutes: Record<string, RpcHandler> = {
  'project.create': master((body, { service }) =>
    service.createProject({
      name: String(body.name ?? ''),
      root_dir: String(body.root_dir ?? ''),
      emoji: optionalString(body.emoji) ?? null,
    })
  ),
  'project.rename': master((body, { service }) =>
    service.renameProject(String(body.id), String(body.name ?? ''))
  ),
  'project.delete': master((body, { service }) => service.deleteProject(String(body.id))),
  'project.gitInfo': master((body, { service }) =>
    service.getProjectGitInfo(String(body.project_id ?? ''))
  ),
  'worktree.inspect': master((body, { service }) =>
    service.inspectWorktrees(
      String(body.task_id ?? ''),
      Array.isArray(body.node_ids) ? body.node_ids.map(String) : undefined
    )
  ),
  'task.list': (ctx, body, { service }) => {
    if (ctx.node) {
      const task = service.requireTask(ctx.node.task_id)
      return service.listProjectTaskSummaries(task.project_id, task.id)
    }
    assertMaster(ctx)
    return service.listProjectTaskSummaries(String(body.project_id ?? ''), null)
  },
  'task.create': master((body, { service }) =>
    service.createTask({
      project_id: String(body.project_id ?? ''),
      name: String(body.name ?? ''),
      root_name: optionalString(body.root_name),
      preset_id: optionalString(body.preset_id),
      model: optionalString(body.model) ?? null,
      mode: (body.mode as PermissionMode | undefined) ?? 'default',
      startup_command: optionalString(body.startup_command) ?? null,
      session_id: optionalString(body.session_id) ?? null,
    })
  ),
  'task.rename': master((body, { service }) =>
    service.renameTask(String(body.id), String(body.name ?? ''))
  ),
  'task.delete': master((body, { service }) =>
    service.deleteTask(String(body.id), { cleanupWorktrees: body.cleanup_worktrees === true })
  ),
}

const nodeRoutes: Record<string, RpcHandler> = {
  'node.whoami': (ctx, _body, deps) => whoami(ctx, deps),
  'node.tree': (ctx, body, { service }) => {
    const taskId = resolveTaskScope(ctx, body)
    const task = service.db.getTask(taskId)
    if (!task) throw new Error(`Task not found: ${taskId}`)
    return { task, nodes: service.db.listNodes(taskId) }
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
        role: body.role === 'leader' ? 'leader' : undefined,
        preset_id: optionalString(body.preset_id, body.preset),
        model: optionalString(body.model) ?? null,
        mode: (body.mode as PermissionMode | undefined) ?? undefined,
        startup_command: optionalString(body.startup_command, body.command) ?? null,
        session_id: optionalString(body.session_id) ?? null,
        cwd: optionalString(body.cwd) ?? null,
        worktree: body.worktree === true,
        worktree_base: optionalString(body.worktree_base) ?? null,
        brief: optionalString(body.brief) ?? null,
        start: body.start !== false,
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
    updateNodeSettings(service, {
      task_id: String(body.task_id ?? ''),
      target: targetOf(body),
      name: optionalString(body.name),
      emoji: body.emoji === null ? null : optionalString(body.emoji),
      preset_id: optionalString(body.preset_id),
      model: body.model === null ? null : optionalString(body.model),
      mode: optionalString(body.mode),
      startup_command: body.startup_command === null ? null : optionalString(body.startup_command),
    })
  ),
  'node.move': (ctx, body, { service }) => {
    const rawPos = body.position
    const position =
      rawPos === 'before' || rawPos === 'after' || rawPos === 'inside' ? rawPos : 'inside'
    return service.moveNode(
      resolveTaskScope(ctx, body),
      targetOf(body),
      body.parent === null ? null : String(body.parent ?? body.parent_id ?? body.anchor ?? ''),
      ctx.node?.id ?? null,
      position
    )
  },
  'node.start': (ctx, body, { service }) =>
    service.startNode(resolveTaskScope(ctx, body), targetOf(body), ctx.node?.id ?? null),
  'node.stop': (ctx, body, { service }) =>
    service.stopNode(resolveTaskScope(ctx, body), targetOf(body), ctx.node?.id ?? null),
  'node.restart': (ctx, body, { service }) =>
    service.restartNode(resolveTaskScope(ctx, body), targetOf(body), ctx.node?.id ?? null, {
      applyModelOverride: body.apply_model_override === true,
    }),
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
  'node.switch': (ctx, body, { service }) =>
    service.handoffNode(
      {
        task_id: resolveTaskScope(ctx, body),
        target: targetOf(body),
        preset_id: optionalString(body.preset_id, body.preset),
        model: nullableString(body.model),
        mode: (body.mode as PermissionMode | undefined) ?? undefined,
        startup_command:
          body.startup_command === null ? null : optionalString(body.startup_command, body.command),
        session_id: nullableString(body.session_id),
        handoff: typeof body.handoff === 'boolean' ? body.handoff : !ctx.isMaster,
        handoff_note: optionalString(body.handoff_note) ?? null,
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
      { autoStart: body.auto_start === true }
    )
  },
  'message.inbox': (ctx, body, { service }) =>
    service.inbox(resolveTaskScope(ctx, body), ctx.node?.id ?? String(body.node_id ?? '')),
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
    service.markReportsRead(taskId)
    broadcast({ type: 'reports', task_id: taskId })
    return { ok: true }
  }),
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
    deps.service.pty.resize(node.id, Number(body.cols ?? 0), Number(body.rows ?? 0))
    return { ok: true }
  },
  'terminal.history': (ctx, body, deps) =>
    deps.service.pty.getSnapshotAsync(resolveScopedNode(ctx, body, deps)),
  'preset.list': (_ctx, _body, { service }) => service.db.listPresets(),
  'preset.models': (_ctx, body, { service }) => {
    const ref = String(body.id ?? body.preset_id ?? body.preset ?? '')
    const { preset } = resolvePreset(service.db, ref)
    return discoverPresetModels(preset, {
      recentModels: service.db.listRecentModels(preset.id),
    })
  },
  'preset.upsert': (_ctx, body, { service }) =>
    service.upsertPreset(body as unknown as CommandPresetInput),
  'preset.delete': master((body, { service }) => service.deletePreset(String(body.id ?? ''))),
}

const RPC_ALIASES = new Map<string, string>([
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
    ...collaborationRoutes,
    ...terminalPresetRoutes,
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

import type { AgentNode, PermissionMode, RecruitInput, Task } from '../shared/types.ts'
import type { NodeServiceHost } from './node-service-host.ts'
import { resolveNodePreset } from './preset-resolution.ts'
import { allocateUniqueNodeName } from './topology-roles.ts'
import { resolveRecruitCwd, resolveRecruitWorkspace } from './worktree-lifecycle.ts'

type RecruitHost = Pick<
  NodeServiceHost,
  | 'db'
  | 'pty'
  | 'emit'
  | 'assertTaskWritable'
  | 'assertCliLaunchable'
  | 'resolvePresetId'
  | 'staticModelFields'
  | 'syncTaskManifest'
  | 'send'
  | 'requireNode'
>

interface RecruitContext {
  task: Task
  parent: AgentNode | null
  reference: AgentNode
  primaryDir?: string
  callerId?: string | null
}

export const recruitAgent = async (
  service: RecruitHost,
  input: RecruitInput,
  { task, parent, reference, primaryDir, callerId }: RecruitContext
): Promise<AgentNode> => {
  const cwd = resolveRecruitCwd(task, primaryDir, reference.cwd, parent?.cwd, input)

  const startupCommand = input.startup_command?.trim() || null
  const presets = service.db.listPresets()
  const inheritPreset =
    !startupCommand && !input.preset_id?.trim() && reference.preset_id !== 'custom'
  const presetId = inheritPreset
    ? resolveNodePreset(service.db, reference, presets).preset.id
    : service.resolvePresetId(presets, input.preset_id, startupCommand)
  const mode: PermissionMode = startupCommand
    ? 'default'
    : (input.mode ?? reference.mode ?? 'default')
  // A brief auto-starts even with `start: false`, so pre-check it too before creating the node.
  if (input.start !== false || input.brief?.trim()) {
    await service.assertCliLaunchable({
      presetId,
      startupCommand,
      presets,
      cwd,
    })
  }
  service.assertTaskWritable(task.id)
  const name = allocateUniqueNodeName(service.db, task.id, input.name)
  const nodeModel = startupCommand ? null : input.model?.trim() || null

  // Launch validation can reject unsupported native options. Do it before creating
  // a worktree and branch, which outlive a failed database insert.
  const fields = service.staticModelFields(presetId, nodeModel, startupCommand, presets, input)
  const ws = resolveRecruitWorkspace(task, cwd, name, input)
  const { node } = service.db.createNode({
    task_id: task.id,
    parent_id: parent?.id ?? null,
    name,
    role: 'worker',
    emoji: null,
    preset_id: presetId,
    model: nodeModel,
    ...fields,
    mode,
    startup_command: startupCommand,
    ...ws,
    status: 'stopped',
    session_id: startupCommand ? null : input.session_id?.trim() || null,
    last_active_at: null,
    exit_code: null,
  })
  service.emit.nodes(task.id, service.syncTaskManifest(task))

  return launchRecruit(service, input, node, callerId ?? parent?.id ?? null)
}

const launchRecruit = async (
  service: RecruitHost,
  input: RecruitInput,
  node: AgentNode,
  sender: string | null
) => {
  if (input.start !== false) {
    await service.pty.start(node.id)
  }
  if (input.brief?.trim()) {
    await service.send(
      {
        task_id: node.task_id,
        from_node_id: sender,
        targets: [node.id],
        body: input.brief.trim(),
        kind: 'send',
      },
      { autoStart: true }
    )
  }
  return input.start === false && !input.brief?.trim() ? node : service.requireNode(node.id)
}

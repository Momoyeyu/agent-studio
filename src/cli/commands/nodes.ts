import { installAgentStudioSkill } from '../../kernel/skill.ts'
import { detectManualSessionOverrides } from '../../shared/handoff-command.ts'
import { splitCommandLine } from '../../shared/presets.ts'
import type { AgentNode, HandoffNodeResult } from '../../shared/types.ts'
import { type CommandHandler, parseLaunchOptions, parseMode, requireTarget } from '../args.ts'
import { rpc } from '../client.ts'
import { printJson } from '../format.ts'

interface MoveResult {
  task: { id: string; root_node_id: string }
  node: AgentNode
  promoted_root: boolean
}

const SWITCH_USAGE =
  'Usage: studio switch <target> [--preset <id>] [--model <m>] [--effort <level|default>] [--swarm | --no-swarm] [--mode <mode>] [--session-id <id>] [--cwd <dir>] [--note "..."] [--no-handoff]'

/** Launch options the node keeps across restarts, shown only when set. */
const launchSummary = (node: AgentNode): string => {
  const effort = node.effort ? ` effort=${node.effort}` : ''
  if (typeof node.swarm !== 'boolean') return effort
  return `${effort} swarm=${node.swarm ? 'on' : 'off'}`
}

const recruit: CommandHandler = async ({ positional, flags, out }) => {
  const worktree = flags.worktree === true
  const root = flags.root === true
  if (root && flags.parent !== undefined) {
    throw new Error('--root cannot be combined with --parent')
  }
  if (flags.base !== undefined && !worktree) {
    throw new Error('--base requires --worktree')
  }
  if (flags['worktree-repo-root'] !== undefined && !worktree) {
    throw new Error('--worktree-repo-root requires --worktree')
  }
  const repoRoot = flags['worktree-repo-root']
  if (repoRoot !== undefined && (typeof repoRoot !== 'string' || !repoRoot.trim())) {
    throw new Error('--worktree-repo-root requires a directory')
  }
  if (worktree && flags.cwd !== undefined) {
    throw new Error('--worktree cannot be combined with --cwd')
  }
  const worktreeBase =
    typeof flags.base === 'string' && flags.base.trim() ? flags.base.trim() : undefined
  const mode = parseMode(flags)
  const launch = parseLaunchOptions(flags)
  const startupCommand = flags['startup-command'] ?? flags.command
  if (typeof startupCommand === 'string' && startupCommand.trim()) {
    const overrides = detectManualSessionOverrides(startupCommand)
    if (overrides.length > 0) {
      process.stderr.write(
        `Warning: --command includes session persistence/resume settings (${overrides.join(', ')}). Agent Studio manages session IDs and resume automatically; prefer --preset and omit these settings.\n`
      )
    }
  }
  const node = await rpc<AgentNode>('node.recruit', {
    name: flags.name ?? positional[0] ?? '',
    parent: flags.parent,
    root: root || undefined,
    preset: flags.preset,
    model: flags.model,
    mode,
    startup_command: startupCommand,
    cwd: flags.cwd,
    brief: flags.brief,
    worktree: worktree || undefined,
    worktree_base: worktreeBase,
    worktree_repo_root: repoRoot,
    start: flags['no-start'] !== true,
    ...launch,
  })
  const result = node.worktree_branch ? { ...node, branch: node.worktree_branch } : node
  out(result, () => {
    console.log(
      `Recruited ${node.name} (${node.id}) role=${node.role} parent=${node.parent_id} preset=${node.preset_id}${launchSummary(node)} status=${node.status}`
    )
    if (node.worktree_branch) {
      console.log(`  cwd=${node.cwd} branch=${node.worktree_branch}`)
    }
  })
}

const switchOrHandoff: CommandHandler = async ({ command, positional, flags, out }) => {
  const isSelfHandoff = command === 'handoff'
  const target = requireTarget(isSelfHandoff ? 'self' : positional[0], SWITCH_USAGE)
  if (isSelfHandoff && flags['no-handoff'] === true) {
    throw new Error('studio handoff always preserves context (--no-handoff is not supported)')
  }
  const mode = parseMode(flags)
  const launch = parseLaunchOptions(flags)
  const handoff = isSelfHandoff || flags['no-handoff'] !== true
  if (flags.cwd !== undefined && (typeof flags.cwd !== 'string' || !flags.cwd.trim())) {
    throw new Error('--cwd requires a directory')
  }
  const cwd = flags.cwd?.trim()
  const result = await rpc<HandoffNodeResult>('node.handoff', {
    target,
    cwd,
    preset: flags.preset,
    model: flags.model,
    mode,
    startup_command: flags['startup-command'] ?? flags.command,
    session_id: flags['session-id'] !== undefined ? String(flags['session-id']) : undefined,
    handoff,
    handoff_note: flags.note ? String(flags.note) : undefined,
    ...launch,
  })
  out(result, () => {
    const { node } = result
    const config = `preset=${node.preset_id}${node.model ? ` model=${node.model}` : ''} mode=${node.mode}${launchSummary(node)}`
    if (result.handoff_queued) {
      console.log(`Handoff started for ${node.name} (${node.id}) -> ${config}`)
      if (result.handoff_file) console.log(`handoff_file=${result.handoff_file}`)
    } else {
      console.log(`Switched ${node.name} (${node.id}) -> ${config} (no handoff)`)
    }
    if (cwd) console.log(`cwd=${node.cwd}`)
  })
}

const startOrRestart: CommandHandler = async ({ command, positional, out }) => {
  const target = requireTarget(positional[0], `Usage: studio ${command} <target>`)
  const node = await rpc<AgentNode>(`node.${command}`, { target })
  out(node, () => console.log(`${node.name} (${node.id}) -> ${node.status}`))
}

const rename: CommandHandler = async ({ positional, out }) => {
  const usage = 'Usage: studio rename <target> <new-name>'
  const target = requireTarget(positional[0], usage)
  const name = requireTarget(positional[1], usage)
  const node = await rpc<AgentNode>('node.rename', { target, name })
  out(node, () => console.log(`Renamed ${target} -> ${node.name} (${node.id})`))
}

const move: CommandHandler = async ({ positional, flags, out }) => {
  const usage = 'Usage: studio move <target> --parent <new-parent> | --root'
  const target = requireTarget(positional[0] ?? flags.target, usage)
  if (flags.root === true && flags.parent !== undefined) {
    throw new Error('--root cannot be combined with --parent')
  }
  const parent = flags.parent ?? positional[1]
  if (flags.root !== true && (parent === undefined || parent === '')) {
    throw new Error(usage)
  }
  const destination = flags.root === true ? null : String(parent)
  const result = await rpc<MoveResult>('node.move', { target, parent: destination })
  out(result, () =>
    console.log(
      `Moved ${result.node.name} (${result.node.id}) -> parent=${result.node.parent_id} role=${result.node.role}`
    )
  )
}

const deleteNode: CommandHandler = async ({ positional, flags, out }) => {
  const target = requireTarget(positional[0], 'Usage: studio delete <target> [--recursive]')
  const result = await rpc('node.delete', { target, recursive: flags.recursive === true })
  out(result, () => printJson(result))
}

const alias: CommandHandler = async ({ positional, flags, out }) => {
  if (positional[0] !== 'add') {
    throw new Error('Usage: studio alias add --id <id> --base <preset> --command "<cmd...>"')
  }
  const [cmd, ...args] = splitCommandLine(String(flags.command ?? ''))
  if (!cmd) throw new Error('--command is required')
  const id = String(flags.id ?? '')
  const preset = await rpc('preset.upsert', {
    id,
    base_preset_id: flags.base ? String(flags.base) : null,
    display_name: String(flags.name ?? id),
    command: cmd,
    args,
  })
  out(preset, () => console.log(`Saved alias ${id}: ${[cmd, ...args].join(' ')}`))
}

const skill: CommandHandler = async ({ positional, out }) => {
  if (positional[0] !== 'install') {
    throw new Error('Usage: studio skill install')
  }
  const result = installAgentStudioSkill()
  out(result, () => {
    for (const path of result.installed) console.log(`Installed: ${path}`)
  })
}

export const nodeCommands: Record<string, CommandHandler> = {
  recruit,
  handoff: switchOrHandoff,
  switch: switchOrHandoff,
  start: startOrRestart,
  restart: startOrRestart,
  rename,
  move,
  reparent: move,
  delete: deleteNode,
  alias,
  skill,
}

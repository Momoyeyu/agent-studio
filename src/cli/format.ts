import { sortAgentNodes } from '../shared/node-sort.ts'
import type {
  AgentNode,
  NodeInteractionState,
  NodeKeyResult,
  ProjectTaskListResult,
} from '../shared/types.ts'

const STATUS_GLYPHS: Record<string, string> = {
  running: '●',
  idle: '○',
  starting: '◌',
  exited: '×',
}

export const printTree = (taskName: string, nodes: AgentNode[]) => {
  const byParent = new Map<string | null, AgentNode[]>()
  for (const node of nodes) {
    const list = byParent.get(node.parent_id) ?? []
    list.push(node)
    byParent.set(node.parent_id, list)
  }
  console.log(`${taskName}`)
  const walk = (parentId: string | null, prefix: string) => {
    const children = sortAgentNodes(byParent.get(parentId) ?? [])
    children.forEach((node, index) => {
      const last = index === children.length - 1
      const branch = last ? '└─' : '├─'
      const role = node.role === 'leader' ? '◆' : '○'
      const glyph = STATUS_GLYPHS[node.status] ?? '·'
      console.log(`${prefix}${branch} ${role} ${node.name} [${node.id}] ${glyph} ${node.status}`)
      walk(node.id, `${prefix}${last ? '   ' : '│  '}`)
    })
  }
  walk(null, '')
}

export const formatInteraction = (interaction: NodeInteractionState): string => {
  const tag = interaction.escalated_to_user ? 'Escalated to user' : 'Waiting for input'
  const note = interaction.escalation_note ? ` — ${interaction.escalation_note}` : ''
  return `[${tag}: ${interaction.label}]${note}`
}

export const printKeyResult = (result: NodeKeyResult) => {
  console.log(`Sent ${result.sent_steps} step(s) to ${result.node_id}`)
  if (result.interaction_after) console.log(formatInteraction(result.interaction_after))
  if (result.screen_after) console.log(result.screen_after)
}

const formatProjectTasksHeader = (project: ProjectTaskListResult['project']): string => {
  if (!project) return 'Unassigned tasks'
  if (!project.root_dir) return `Project: ${project.name}`
  return `Project: ${project.name} (${project.root_dir})`
}

export const printProjectTasks = (data: ProjectTaskListResult) => {
  console.log(formatProjectTasksHeader(data.project))
  for (const task of data.tasks) {
    const prefix = task.is_current ? '* ' : '  '
    const current = task.is_current ? ' [current]' : ''
    const escalated = task.escalated_count > 0 ? ` (escalated: ${task.escalated_count})` : ''
    console.log(
      `${prefix}${task.name}${current} (${task.id.slice(0, 8)}) — nodes: ${task.node_count} (${task.active_count} active), unread: ${task.unread_count}, waiting: ${task.pending_interaction_count}${escalated}`
    )
    console.log(`  cwd: ${task.cwd}`)
    const report = task.latest_report
    if (report) {
      console.log(
        `  report [${new Date(report.created_at).toISOString()}] ${report.node_name}: ${report.excerpt}`
      )
    } else {
      console.log('  report: (none)')
    }
  }
}

export const printJson = (data: unknown) => {
  console.log(JSON.stringify(data))
}

export const USAGE = `studio — Agent Studio team CLI

Usage:
  studio whoami
  studio tree
  studio tasks [--json]
  studio list-presets [--refresh] [--json]
  studio recruit --name <name> [--parent <target> | --root] [--preset <preset>] [--model <m>]
                 [--effort <level>] [--swarm | --no-swarm] [--mode <mode>] [--command "<cmd>"]
                 [--cwd <dir>] [--brief <text>] [--worktree [--base <ref>] [--worktree-repo-root <dir>]]
  studio send <target> [message...] [--stdin] [--interrupt]
  studio report [--to <target>] [message...] [--stdin]   (to your leader; routine results)
  studio report --user [--title <title>] [markdown...] [--stdin]   (only when human attention is needed)
  studio status [target]
  studio peek <target> [--lines 60]        (alias: tail)
  studio keys <target> <key...> [--delay 90] [--note "..."]   (chords: "ctrl+x ctrl+s")
  studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]
  studio escalate <target> [reason...] [--stdin]
  studio interrupt <target> [--message "..."]
  studio inbox
  studio handoff [--preset <id>] [--model <m>] [--effort <level>] [--swarm | --no-swarm]
                 [--mode <mode>] [--session-id <id>] [--cwd <dir>] [--note "..."]
  studio switch <target> [--preset <id>] [--model <m>] [--effort <level>] [--swarm | --no-swarm]
                 [--mode <mode>] [--session-id <id>] [--cwd <dir>] [--note "..."] [--no-handoff]
  studio commands <target> [--refresh] [--observe]   (native CLI launch options and slash commands)
  studio command <target> [--allow-persistent] [--stdin] </cmd [args...]>   (one native slash command)
  studio history [--before <seq>] [--limit <n>]   (your own sessions, newest first; max 50)
  studio history <seq>                            (validated source paths, never contents)
  studio start <target> | restart <target>
  studio rename <target> <new-name>
  studio move <target> --parent <new-parent> | --root
  studio delete <target> [--recursive]
  studio alias add --id <id> --base <preset> --command "<cmd...>" [--name "<display>"]
  studio skill install

Targets accept <node-id>, @<node-id>, <name>, @<name>, parent, or children.
studio report defaults to your direct leader; use --user only for human-relevant outcomes or direct answers to the human.
studio keys accepts modifiers (ctrl/alt/shift/cmd) and chords ("ctrl+x ctrl+s", "ctrl+enter", "ctrl+-").
studio command sends everything from the first "/" token verbatim; exit 0 sent or applied, 3 awaiting input, 2 blocked or rejected.
Pass --json to any command for JSON output.
`

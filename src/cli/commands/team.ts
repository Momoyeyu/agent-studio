import type {
  AgentNode,
  NodeInteractionState,
  Project,
  ProjectTaskListResult,
} from '../../shared/types.ts'
import { type CommandHandler, requireTarget } from '../args.ts'
import { rpc } from '../client.ts'
import { formatInteraction, printProjectTasks, printTree } from '../format.ts'

interface WhoamiResult {
  node: AgentNode
  parent: AgentNode | null
  children: AgentNode[]
  task: { id: string; name: string }
  project: Project | null
}

type StatusRow = AgentNode & {
  children_count: number
  live: boolean
  pending_interaction: NodeInteractionState | null
}

interface PresetSummary {
  id: string
  display_name: string
  command: string
  args: string[]
  base_preset_id: string | null
  installed?: boolean
  install_hint?: string
}

interface InboxMessage {
  id: string
  from_node_id: string | null
  kind: string
  body: string
  delivery: string
  created_at: number
}

const formatWhoamiProject = (project: Project | null): string => {
  if (!project) return '(none)'
  const directories = project.directories ?? []
  if (directories.length <= 1) return project.name
  return `${project.name} (${project.root_dir || directories[0]}, ${directories.length} dirs)`
}

const whoami: CommandHandler = async ({ out }) => {
  const data = await rpc<WhoamiResult>('node.whoami')
  out(data, () => {
    console.log(
      `${data.node.name} (${data.node.id}) role=${data.node.role} status=${data.node.status}`
    )
    console.log(
      `task=${data.task.name} (${data.task.id}) project=${formatWhoamiProject(data.project)} cwd=${data.node.cwd}`
    )
    console.log(`parent=${data.parent ? `${data.parent.name} (${data.parent.id})` : '(none)'}`)
    console.log(
      `children=${data.children.length ? data.children.map((c) => `${c.name}(${c.id})`).join(', ') : '(none)'}`
    )
  })
}

const tree: CommandHandler = async ({ out }) => {
  const data = await rpc<{ task: { name: string }; nodes: AgentNode[] }>('node.tree')
  out(data, () => printTree(data.task.name, data.nodes))
}

const tasks: CommandHandler = async ({ out }) => {
  const data = await rpc<ProjectTaskListResult>('task.list')
  out(data, () => printProjectTasks(data))
}

const listPresets: CommandHandler = async ({ flags, out }) => {
  const presets = await rpc<PresetSummary[]>(
    'preset.list',
    flags.refresh === true ? { refresh: true } : {}
  )
  out(presets, () => {
    for (const p of presets) {
      const cmd = [p.command, ...p.args].join(' ')
      const base = p.base_preset_id ? ` (inherits ${p.base_preset_id})` : ''
      const missing = p.installed === false ? ' [not installed]' : ''
      console.log(`${p.id.padEnd(18)} ${cmd}${base}${missing}`)
      if (p.installed === false && p.install_hint) {
        console.log(`${' '.repeat(19)}${p.install_hint}`)
      }
    }
  })
}

const status: CommandHandler = async ({ positional, out }) => {
  const rows = await rpc<StatusRow[]>('node.status', positional[0] ? { target: positional[0] } : {})
  out(rows, () => {
    for (const n of rows) {
      const active = n.last_active_at ? new Date(n.last_active_at).toISOString() : 'never'
      console.log(
        `${n.name} (${n.id}) ${n.role} status=${n.status} unread=${n.unread_count} children=${n.children_count}`
      )
      if (n.pending_interaction) console.log(`  ${formatInteraction(n.pending_interaction)}`)
      console.log(
        `  preset=${n.preset_id} model=${n.model ?? 'default'} mode=${n.mode} last_active=${active} cwd=${n.cwd}`
      )
    }
  })
}

const peek: CommandHandler = async ({ positional, flags, out }) => {
  const target = requireTarget(
    positional[0] ?? flags.target,
    'Usage: studio peek <target> [--lines 60]'
  )
  const lines = Number(flags.lines ?? 60)
  const rows = await rpc<Array<{ node_id: string; name: string; status: string; output: string }>>(
    'node.peek',
    { target, lines }
  )
  out(rows, () => {
    for (const row of rows) {
      if (rows.length > 1) console.log(`── ${row.name} (${row.node_id}) ${row.status} ──`)
      console.log(row.output || '(no output yet)')
    }
  })
}

const inbox: CommandHandler = async ({ out }) => {
  const messages = await rpc<InboxMessage[]>('message.inbox')
  out(messages, () => {
    if (messages.length === 0) console.log('(inbox empty)')
    for (const m of messages) {
      console.log(
        `[${new Date(m.created_at).toISOString()}] ${m.kind} from=${m.from_node_id ?? 'user'} (${m.delivery})\n${m.body}\n`
      )
    }
  })
}

export const teamCommands: Record<string, CommandHandler> = {
  whoami,
  tree,
  tasks,
  'list-presets': listPresets,
  presets: listPresets,
  status,
  peek,
  tail: peek,
  inbox,
}

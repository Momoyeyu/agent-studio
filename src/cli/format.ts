import type { AgentNode, NodeInteractionState, NodeKeyResult } from '../shared/types.ts'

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
    const children = byParent.get(parentId) ?? []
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
  const tag = interaction.escalated_to_user ? '已上报用户' : '等待交互'
  const note = interaction.escalation_note ? ` — ${interaction.escalation_note}` : ''
  return `[${tag}: ${interaction.label}]${note}`
}

export const printKeyResult = (result: NodeKeyResult) => {
  console.log(`Sent ${result.sent_steps} step(s) to ${result.node_id}`)
  if (result.interaction_after) console.log(formatInteraction(result.interaction_after))
  if (result.screen_after) console.log(result.screen_after)
}

export const printJson = (data: unknown) => {
  console.log(JSON.stringify(data))
}

export const USAGE = `studio — Agent Studio team CLI

Usage:
  studio whoami
  studio tree
  studio list-presets
  studio recruit --name <name> [--parent <target>] [--preset <preset>] [--model <m>]
                 [--mode <mode>] [--command "<cmd>"] [--role leader|worker] [--cwd <dir>] [--brief <text>]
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
  studio handoff [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."]
  studio switch <target> [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>]
                 [--note "..."] [--no-handoff]
  studio start <target> | stop <target>
  studio rename <target> <new-name>
  studio move <target> --parent <new-parent>
  studio delete <target> [--recursive]
  studio alias add --id <id> --base <preset> --command "<cmd...>" [--name "<display>"]
  studio skill install

Targets accept <node-id>, @<node-id>, <name>, @<name>, parent, or children.
studio report defaults to your direct leader; use --user only for human-relevant outcomes or direct answers to the human.
studio keys accepts modifiers (ctrl/alt/shift/cmd) and chords ("ctrl+x ctrl+s", "ctrl+enter", "ctrl+-").
Pass --json to any command for JSON output.
`

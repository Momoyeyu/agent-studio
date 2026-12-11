import { installAgentStudioSkill } from '../kernel/skill.ts'
import { detectManualSessionOverrides } from '../shared/handoff-command.ts'
import { PUBLIC_CLI_CAPABILITIES, splitCommandLine } from '../shared/presets.ts'
import type {
  AgentNode,
  NodeInteractionState,
  NodeKeyResult,
  PermissionMode,
  SwitchNodeResult,
  UserReport,
} from '../shared/types.ts'

const KNOWN_MODES = [
  ...new Set(
    Object.values(PUBLIC_CLI_CAPABILITIES).flatMap((caps) =>
      caps.permission_modes.map((opt) => opt.id)
    )
  ),
]

interface ParsedArgs {
  command: string
  positional: string[]
  flags: Record<string, string | boolean>
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'stdin',
  'user',
  'interrupt',
  'recursive',
  'no-start',
  'no-enter',
  'no-handoff',
  'help',
  'h',
])

const SHORT_FLAGS: Record<string, string> = {
  n: 'name',
  m: 'model',
  l: 'lines',
  p: 'parent',
  h: 'help',
}

const parseArgs = (argv: string[]): ParsedArgs => {
  const [rawFirst = 'help', ...rawRest] = argv
  const isFlagOnly = rawFirst.startsWith('-')
  const command = isFlagOnly ? 'help' : rawFirst
  const rest = isFlagOnly ? argv : rawRest
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    if (token === '--') {
      positional.push(...rest.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
        continue
      }
      const name = token.slice(2)
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true
        continue
      }
      const next = rest[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[name] = next
        i++
      } else {
        flags[name] = true
      }
      continue
    }
    if (token.startsWith('-') && token.length === 2 && SHORT_FLAGS[token[1]!]) {
      const name = SHORT_FLAGS[token[1]!]!
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true
      } else {
        flags[name] = rest[++i] ?? ''
      }
      continue
    }
    positional.push(token)
  }
  return { command, positional, flags }
}

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8').trim()
}

const rpc = async <T = unknown>(method: string, body: Record<string, unknown> = {}): Promise<T> => {
  const baseUrl = process.env.AGENT_STUDIO_URL
  const token = process.env.AGENT_STUDIO_TOKEN
  if (!baseUrl || !token) {
    throw new Error(
      'Not inside an Agent Studio session (AGENT_STUDIO_URL / AGENT_STUDIO_TOKEN are unset)'
    )
  }
  const res = await fetch(`${baseUrl}/rpc/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
  const payload = (await res.json()) as { ok: boolean; data?: T; error?: string }
  if (!res.ok || !payload.ok) {
    throw new Error(payload.error ?? `Request failed (${res.status})`)
  }
  return payload.data as T
}

const statusGlyph = (status: string): string => {
  switch (status) {
    case 'running':
      return '●'
    case 'idle':
      return '○'
    case 'starting':
      return '◌'
    case 'exited':
      return '×'
    default:
      return '·'
  }
}

const printTree = (taskName: string, nodes: AgentNode[]) => {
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
      console.log(
        `${prefix}${branch} ${role} ${node.name} [${node.id}] ${statusGlyph(node.status)} ${node.status}`
      )
      walk(node.id, `${prefix}${last ? '   ' : '│  '}`)
    })
  }
  walk(null, '')
}

const requireMessage = async (positional: string[], flags: Record<string, string | boolean>) => {
  if (flags.stdin === true) return readStdin()
  const joined = positional.join(' ').trim()
  if (joined) return joined
  if (!process.stdin.isTTY) {
    const piped = await readStdin()
    if (piped) return piped
  }
  throw new Error('Message body is required (pass text or use --stdin)')
}

const printKeyResult = (result: NodeKeyResult) => {
  console.log(`Sent ${result.sent_steps} step(s) to ${result.node_id}`)
  if (result.interaction_after) {
    const tag = result.interaction_after.escalated_to_user ? '已上报用户' : '等待交互'
    console.log(`[${tag}: ${result.interaction_after.label}]`)
  }
  if (result.screen_after) console.log(result.screen_after)
}

const splitKeyList = (items: string[]): string[] =>
  items
    .flatMap((item) => item.split(','))
    .map((item) => item.trim())
    .filter(Boolean)

const parseDelayMs = (flags: Record<string, string | boolean>): number | undefined => {
  if (flags.delay === undefined) return undefined
  const value = Number(flags.delay)
  if (!Number.isFinite(value)) throw new Error('--delay must be a finite number (milliseconds)')
  return value
}

const USAGE = `studio — Agent Studio team CLI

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

const main = async () => {
  const { command, positional, flags } = parseArgs(process.argv.slice(2))
  const json = flags.json === true
  const out = (data: unknown, human: () => void) => {
    if (json) console.log(JSON.stringify(data, null, 2))
    else human()
  }

  if (command === 'help' || flags.help === true || flags.h === true) {
    console.log(USAGE)
    return
  }

  switch (command) {
    case 'whoami': {
      const data = await rpc<{
        node: AgentNode
        parent: AgentNode | null
        children: AgentNode[]
        task: { id: string; name: string }
        project: { name: string; root_dir: string }
      }>('node.whoami')
      out(data, () => {
        console.log(
          `${data.node.name} (${data.node.id}) role=${data.node.role} status=${data.node.status}`
        )
        console.log(
          `task=${data.task.name} (${data.task.id}) project=${data.project.name} cwd=${data.node.cwd}`
        )
        console.log(`parent=${data.parent ? `${data.parent.name} (${data.parent.id})` : '(none)'}`)
        console.log(
          `children=${data.children.length ? data.children.map((c) => `${c.name}(${c.id})`).join(', ') : '(none)'}`
        )
      })
      break
    }

    case 'tree': {
      const data = await rpc<{ task: { name: string }; nodes: AgentNode[] }>('node.tree')
      out(data, () => printTree(data.task.name, data.nodes))
      break
    }

    case 'list-presets':
    case 'presets': {
      const presets =
        await rpc<
          Array<{
            id: string
            display_name: string
            command: string
            args: string[]
            base_preset_id: string | null
          }>
        >('preset.list')
      out(presets, () => {
        for (const p of presets) {
          const cmd = [p.command, ...p.args].join(' ')
          const base = p.base_preset_id ? ` (inherits ${p.base_preset_id})` : ''
          console.log(`${p.id.padEnd(18)} ${cmd}${base}`)
        }
      })
      break
    }

    case 'recruit': {
      const mode = flags.mode ? String(flags.mode) : undefined
      if (mode && !KNOWN_MODES.includes(mode)) {
        throw new Error(`Invalid --mode "${mode}" (expected ${KNOWN_MODES.join(' | ')})`)
      }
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
        preset: flags.preset,
        model: flags.model,
        mode: mode as PermissionMode | undefined,
        startup_command: startupCommand,
        role: flags.role,
        cwd: flags.cwd,
        brief: flags.brief,
        start: flags['no-start'] !== true,
      })
      out(node, () => {
        console.log(
          `Recruited ${node.name} (${node.id}) role=${node.role} parent=${node.parent_id} preset=${node.preset_id} status=${node.status}`
        )
      })
      break
    }

    case 'send': {
      const [target, ...rest] = positional
      if (!target) throw new Error('Usage: studio send <target> <message>')
      const body = await requireMessage(rest, flags)
      const result = await rpc('message.send', {
        targets: [target],
        body,
        interrupt: flags.interrupt === true,
      })
      out(result, () => console.log(JSON.stringify(result)))
      break
    }

    case 'report': {
      if (flags.user === true && flags.to !== undefined) {
        throw new Error(
          "Cannot combine --user and --to: studio report --user always posts to the user's Reports panel. Remove --to, or omit --user to report to a node."
        )
      }
      const body = await requireMessage(positional, flags)
      if (flags.user === true) {
        const report = await rpc<UserReport>('report.create', {
          title: typeof flags.title === 'string' ? flags.title : null,
          body,
        })
        out(report, () => {
          console.log(`Reported to user (${report.id})${report.title ? `: ${report.title}` : ''}`)
        })
        break
      }
      const result = await rpc('message.send', {
        targets: [String(flags.to ?? 'parent')],
        body,
        kind: 'report',
      })
      out(result, () => console.log(JSON.stringify(result)))
      break
    }

    case 'status': {
      const rows = await rpc<
        Array<
          AgentNode & {
            children_count: number
            live: boolean
            pending_interaction: NodeInteractionState | null
          }
        >
      >('node.status', positional[0] ? { target: positional[0] } : {})
      out(rows, () => {
        for (const n of rows) {
          const active = n.last_active_at ? new Date(n.last_active_at).toISOString() : 'never'
          console.log(
            `${n.name} (${n.id}) ${n.role} status=${n.status} unread=${n.unread_count} children=${n.children_count}`
          )
          if (n.pending_interaction) {
            const tag = n.pending_interaction.escalated_to_user ? '已上报用户' : '等待交互'
            const note = n.pending_interaction.escalation_note
              ? ` — ${n.pending_interaction.escalation_note}`
              : ''
            console.log(`  [${tag}: ${n.pending_interaction.label}]${note}`)
          }
          console.log(
            `  preset=${n.preset_id} model=${n.model ?? 'default'} mode=${n.mode} last_active=${active} cwd=${n.cwd}`
          )
        }
      })
      break
    }

    case 'peek':
    case 'tail': {
      const target = positional[0] ?? String(flags.target ?? '')
      if (!target) throw new Error('Usage: studio peek <target> [--lines 60]')
      const lines = Number(flags.lines ?? 60)
      const rows = await rpc<
        Array<{ node_id: string; name: string; status: string; output: string }>
      >('node.peek', { target, lines })
      out(rows, () => {
        for (const row of rows) {
          if (rows.length > 1) console.log(`── ${row.name} (${row.node_id}) ${row.status} ──`)
          console.log(row.output || '(no output yet)')
        }
      })
      break
    }

    case 'keys': {
      const [target, ...rest] = positional
      if (!target) {
        throw new Error('Usage: studio keys <target> <key...> [--delay 90] [--note "..."]')
      }
      const keys = splitKeyList([...(flags.keys ? [String(flags.keys)] : []), ...rest])
      if (keys.length === 0) {
        throw new Error('At least one key is required (e.g. studio keys @worker down enter)')
      }
      const result = await rpc<NodeKeyResult>('node.keys', {
        target,
        keys,
        delay_ms: parseDelayMs(flags),
        note: flags.note ? String(flags.note) : undefined,
      })
      out(result, () => printKeyResult(result))
      break
    }

    case 'respond': {
      const [target, ...rest] = positional
      if (!target) {
        throw new Error(
          'Usage: studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"]'
        )
      }
      let text = rest.join(' ')
      if (flags.stdin === true) {
        text = await readStdin()
      } else if (!text && !flags.keys && !process.stdin.isTTY) {
        text = await readStdin()
      }
      const keys = flags.keys ? splitKeyList([String(flags.keys)]) : []
      if (!text && keys.length === 0) {
        throw new Error('Provide response text (--stdin or args) and/or --keys "down,enter"')
      }
      const result = await rpc<NodeKeyResult>('node.keys', {
        target,
        keys: keys.length > 0 ? keys : undefined,
        text: text || undefined,
        submit: flags['no-enter'] === true ? false : undefined,
        delay_ms: parseDelayMs(flags),
        note: flags.note ? String(flags.note) : undefined,
      })
      out(result, () => printKeyResult(result))
      break
    }

    case 'escalate': {
      const [target, ...rest] = positional
      if (!target) throw new Error('Usage: studio escalate <target> [reason...] [--stdin]')
      let reason = rest.join(' ').trim()
      if (flags.stdin === true || (!reason && !process.stdin.isTTY)) {
        const piped = await readStdin()
        if (piped) reason = reason ? `${reason}\n${piped}` : piped
      }
      const result = await rpc<NodeInteractionState>('node.escalate', { target, reason })
      out(result, () => {
        console.log(
          `Escalated ${result.node_id} to user [${result.label}]${reason ? `: ${reason}` : ''}`
        )
      })
      break
    }

    case 'interrupt': {
      const target = positional[0]
      if (!target) throw new Error('Usage: studio interrupt <target> [--message "..."]')
      const result = await rpc('node.interrupt', {
        target,
        message: flags.message ? String(flags.message) : undefined,
      })
      out(result, () => console.log(`Interrupted ${target}`))
      break
    }

    case 'inbox': {
      const messages =
        await rpc<
          Array<{
            id: string
            from_node_id: string | null
            kind: string
            body: string
            delivery: string
            created_at: number
          }>
        >('message.inbox')
      out(messages, () => {
        if (messages.length === 0) console.log('(inbox empty)')
        for (const m of messages) {
          console.log(
            `[${new Date(m.created_at).toISOString()}] ${m.kind} from=${m.from_node_id ?? 'user'} (${m.delivery})\n${m.body}\n`
          )
        }
      })
      break
    }

    case 'handoff':
    case 'switch': {
      const isSelfHandoff = command === 'handoff'
      const target = isSelfHandoff ? 'self' : positional[0]
      if (!target) {
        throw new Error(
          'Usage: studio switch <target> [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."] [--no-handoff]'
        )
      }
      if (isSelfHandoff && flags['no-handoff'] === true) {
        throw new Error('studio handoff always preserves context (--no-handoff is not supported)')
      }
      const mode = flags.mode ? String(flags.mode) : undefined
      if (mode && !KNOWN_MODES.includes(mode)) {
        throw new Error(`Invalid --mode "${mode}" (expected ${KNOWN_MODES.join(' | ')})`)
      }
      const handoff = isSelfHandoff || flags['no-handoff'] !== true
      const result = await rpc<SwitchNodeResult>('node.switch', {
        target,
        preset: flags.preset,
        model: flags.model,
        mode: mode as PermissionMode | undefined,
        startup_command: flags['startup-command'] ?? flags.command,
        session_id: flags['session-id'] !== undefined ? String(flags['session-id']) : undefined,
        handoff,
        handoff_note: flags.note ? String(flags.note) : undefined,
      })
      out(result, () => {
        const node = result.node
        const config = `preset=${node.preset_id}${node.model ? ` model=${node.model}` : ''} mode=${node.mode}`
        if (result.handoff_queued) {
          console.log(`Handoff started for ${node.name} (${node.id}) -> ${config}`)
          if (result.handoff_file) console.log(`handoff_file=${result.handoff_file}`)
        } else {
          console.log(`Switched ${node.name} (${node.id}) -> ${config} (no handoff)`)
        }
      })
      break
    }

    case 'start':
    case 'stop': {
      const target = positional[0]
      if (!target) throw new Error(`Usage: studio ${command} <target>`)
      const node = await rpc<AgentNode>(`node.${command}`, { target })
      out(node, () => console.log(`${node.name} (${node.id}) -> ${node.status}`))
      break
    }

    case 'rename': {
      const [target, name] = positional
      if (!target || !name) throw new Error('Usage: studio rename <target> <new-name>')
      const node = await rpc<AgentNode>('node.rename', { target, name })
      out(node, () => console.log(`Renamed ${target} -> ${node.name} (${node.id})`))
      break
    }

    case 'move':
    case 'reparent': {
      const target = positional[0] ?? (flags.target ? String(flags.target) : '')
      const before = flags.before ? String(flags.before) : ''
      const after = flags.after ? String(flags.after) : ''
      const parent = String(flags.parent ?? (before || after ? '' : (positional[1] ?? '')))
      const position = before ? 'before' : after ? 'after' : 'inside'
      const destination = before || after || parent
      if (!target || !destination) {
        throw new Error(
          'Usage: studio move <target> --parent <new-parent> | --before <sibling> | --after <sibling>'
        )
      }
      const result = await rpc<{
        task: { id: string; root_node_id: string }
        node: AgentNode
        promoted_root: boolean
        reordered_only?: boolean
      }>('node.move', { target, parent: destination, position })
      out(result, () => {
        console.log(
          result.promoted_root
            ? `Promoted ${result.task.root_node_id} to root leader; moved ${result.node.name} (${result.node.id}) under it (role=${result.node.role})`
            : result.reordered_only
              ? `Reordered ${result.node.name} (${result.node.id}) -> order=${result.node.sort_order}`
              : `Moved ${result.node.name} (${result.node.id}) -> parent=${result.node.parent_id} role=${result.node.role} order=${result.node.sort_order}`
        )
      })
      break
    }

    case 'delete': {
      const target = positional[0]
      if (!target) throw new Error('Usage: studio delete <target> [--recursive]')
      const result = await rpc('node.delete', { target, recursive: flags.recursive === true })
      out(result, () => console.log(JSON.stringify(result)))
      break
    }

    case 'alias': {
      const sub = positional[0]
      if (sub !== 'add')
        throw new Error('Usage: studio alias add --id <id> --base <preset> --command "<cmd...>"')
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
      break
    }

    case 'skill': {
      if (positional[0] !== 'install') {
        throw new Error('Usage: studio skill install')
      }
      const result = installAgentStudioSkill()
      out(result, () => {
        for (const path of result.installed) console.log(`Installed: ${path}`)
      })
      break
    }

    default:
      throw new Error(`Unknown command "${command}". Run "studio --help" for usage.`)
  }
}

main().catch((error) => {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})

import type { NodeInteractionState, NodeKeyResult, UserReport } from '../../shared/types.ts'
import {
  type CommandHandler,
  parseDelayMs,
  readStdin,
  requireMessage,
  rpc,
  splitKeyList,
} from '../args.ts'
import { printKeyResult } from '../format.ts'

const send: CommandHandler = async ({ positional, flags, out }) => {
  const [target, ...rest] = positional
  if (!target) throw new Error('Usage: studio send <target> <message>')
  const body = await requireMessage(rest, flags)
  const result = await rpc('message.send', {
    targets: [target],
    body,
    interrupt: flags.interrupt === true,
  })
  out(result, () => console.log(JSON.stringify(result)))
}

const report: CommandHandler = async ({ positional, flags, out }) => {
  if (flags.user === true && flags.to !== undefined) {
    throw new Error(
      "Cannot combine --user and --to: studio report --user always posts to the user's Reports panel. Remove --to, or omit --user to report to a node."
    )
  }
  const body = await requireMessage(positional, flags)
  if (flags.user === true) {
    const created = await rpc<UserReport>('report.create', {
      title: typeof flags.title === 'string' ? flags.title : null,
      body,
    })
    out(created, () => {
      console.log(`Reported to user (${created.id})${created.title ? `: ${created.title}` : ''}`)
    })
    return
  }
  const result = await rpc('message.send', {
    targets: [String(flags.to ?? 'parent')],
    body,
    kind: 'report',
  })
  out(result, () => console.log(JSON.stringify(result)))
}

const keys: CommandHandler = async ({ positional, flags, out }) => {
  const [target, ...rest] = positional
  if (!target) {
    throw new Error('Usage: studio keys <target> <key...> [--delay 90] [--note "..."]')
  }
  const keyList = splitKeyList([...(flags.keys ? [String(flags.keys)] : []), ...rest])
  if (keyList.length === 0) {
    throw new Error('At least one key is required (e.g. studio keys @worker down enter)')
  }
  const result = await rpc<NodeKeyResult>('node.keys', {
    target,
    keys: keyList,
    delay_ms: parseDelayMs(flags),
    note: flags.note ? String(flags.note) : undefined,
  })
  out(result, () => printKeyResult(result))
}

const respond: CommandHandler = async ({ positional, flags, out }) => {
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
  const keyList = flags.keys ? splitKeyList([String(flags.keys)]) : []
  if (!text && keyList.length === 0) {
    throw new Error('Provide response text (--stdin or args) and/or --keys "down,enter"')
  }
  const result = await rpc<NodeKeyResult>('node.keys', {
    target,
    keys: keyList.length > 0 ? keyList : undefined,
    text: text || undefined,
    submit: flags['no-enter'] === true ? false : undefined,
    delay_ms: parseDelayMs(flags),
    note: flags.note ? String(flags.note) : undefined,
  })
  out(result, () => printKeyResult(result))
}

const escalate: CommandHandler = async ({ positional, flags, out }) => {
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
}

const interrupt: CommandHandler = async ({ positional, flags, out }) => {
  const target = positional[0]
  if (!target) throw new Error('Usage: studio interrupt <target> [--message "..."]')
  const result = await rpc('node.interrupt', {
    target,
    message: flags.message ? String(flags.message) : undefined,
  })
  out(result, () => console.log(`Interrupted ${target}`))
}

export const messagingCommands: Record<string, CommandHandler> = {
  send,
  report,
  keys,
  respond,
  escalate,
  interrupt,
}

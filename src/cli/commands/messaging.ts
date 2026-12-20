import type {
  NodeInteractionState,
  NodeInterruptResult,
  NodeKeyResult,
  UserReport,
} from '../../shared/types.ts'
import {
  type CommandHandler,
  parseDelayMs,
  readStdin,
  requireMessage,
  requireTarget,
  splitKeyList,
} from '../args.ts'
import { rpc } from '../client.ts'
import { printJson, printKeyResult } from '../format.ts'

const send: CommandHandler = async ({ positional, flags, out }) => {
  const target = requireTarget(positional[0], 'Usage: studio send <target> <message>')
  const body = await requireMessage(positional.slice(1), flags)
  const result = await rpc('message.send', {
    targets: [target],
    body,
    interrupt: flags.interrupt === true,
  })
  out(result, () => printJson(result))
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
  out(result, () => printJson(result))
}

const keys: CommandHandler = async ({ positional, flags, out }) => {
  const target = requireTarget(
    positional[0],
    'Usage: studio keys <target> <key...> [--delay 90] [--note "..."]'
  )
  const keyList = splitKeyList([
    ...(flags.keys ? [String(flags.keys)] : []),
    ...positional.slice(1),
  ])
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
  const target = requireTarget(
    positional[0],
    'Usage: studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"]'
  )
  let text = positional.slice(1).join(' ')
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
  const target = requireTarget(
    positional[0],
    'Usage: studio escalate <target> [reason...] [--stdin]'
  )
  let reason = positional.slice(1).join(' ').trim()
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

const QUEUED_REASON_TEXT: Record<string, string> = {
  still_busy: 'turn did not stop in time; message left in the CLI queue',
  interaction_blocked: 'interactive prompt is open; message deferred until it is resolved',
  pasted_before_blocker:
    'interactive prompt opened after paste; text left unsubmitted in the CLI input box',
  user_typing: 'user is typing in the terminal; message deferred',
  preempted: 'preempted by an urgent interrupt; message deferred until the node is ready',
  node_not_running: 'node is not running',
}

export const formatInterruptResult = (item: NodeInterruptResult): string => {
  const label = `${item.name} (${item.node_id})`
  const reason = item.reason ? (QUEUED_REASON_TEXT[item.reason] ?? item.reason) : ''
  if (item.delivery === 'failed') {
    return `Interrupt failed for ${label}: ${reason || 'unknown error'}`
  }
  if (item.delivery === 'queued' || item.interrupt === 'queued') {
    return `Queued for ${label}: ${reason || 'not delivered immediately'}`
  }
  if (item.interrupt === 'not_running') {
    return `${label} is not running (no active turn to interrupt)`
  }
  if (item.interrupt === 'blocked') {
    return `Skipped interrupt for ${label}: interactive prompt is open (resolve it first)`
  }
  if (item.interrupt === 'still_busy') {
    return `Interrupt sent to ${label}: turn is still busy`
  }
  if (item.interrupt === 'steered') {
    return `Steered ${label}: message delivered into the running turn`
  }
  if (item.interrupt === 'interrupted') {
    return item.delivery === 'delivered'
      ? `Interrupted ${label}: message delivered`
      : `Interrupted ${label}`
  }
  return item.delivery === 'delivered'
    ? `${label} was idle: message delivered`
    : `${label} is already idle (nothing to interrupt)`
}

const interrupt: CommandHandler = async ({ positional, flags, out }) => {
  const target = requireTarget(positional[0], 'Usage: studio interrupt <target> [--message "..."]')
  const result = await rpc<NodeInterruptResult[]>('node.interrupt', {
    target,
    message: flags.message ? String(flags.message) : undefined,
  })
  out(result, () => {
    for (const item of result) console.log(formatInterruptResult(item))
  })
}

export const messagingCommands: Record<string, CommandHandler> = {
  send,
  report,
  keys,
  respond,
  escalate,
  interrupt,
}

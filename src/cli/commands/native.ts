import type {
  NativeCatalog,
  NativeCommandInfo,
  NativeCommandResult,
  NativeCommandStatus,
  NativeLaunchControl,
} from '../../shared/native-controls.ts'
import { type CommandHandler, type Flags, readStdinExact, requireTarget } from '../args.ts'
import { rpc } from '../client.ts'
import { formatInteraction } from '../format.ts'

const COMMANDS_USAGE = 'Usage: studio commands <target> [--refresh] [--observe] [--json]'
const COMMAND_USAGE =
  'Usage: studio command <target> [--allow-persistent] [--json] (/command [args...] | --stdin)'
const COMMAND_FLAGS = new Set(['json', 'allow-persistent', 'stdin'])

/** 0 typed or applied, 3 a picker or dialog awaits an explicit answer, 2 blocked or rejected. */
const EXIT_CODES: Record<NativeCommandStatus, number> = {
  sent: 0,
  applied: 0,
  awaiting_input: 3,
  blocked: 2,
  rejected: 2,
}

const STUDIO_LAUNCH_FLAGS: Record<keyof NativeCatalog['launch'], string> = {
  model: '--model <model>',
  effort: '--effort <level>',
  swarm: '--swarm | --no-swarm',
}

const UNKNOWN_COMMANDS: Record<NativeCatalog['unknown_command'], string> = {
  rejected: 'the CLI rejects them.',
  prompt: 'the CLI sends them to the model as a prompt, so only known or observed names are sent.',
  unknown: 'not known for this CLI, so only known or observed names are sent.',
}

const swarmText = (swarm: boolean | null): string => {
  if (swarm === null) return 'default'
  return swarm ? 'on' : 'off'
}

const describeLaunchState = ({ model, effort, swarm }: NativeCatalog['launch_state']) =>
  `model=${model ?? 'default'} effort=${effort ?? 'default'} swarm=${swarmText(swarm)}`

const formatLaunchControl = (
  name: keyof NativeCatalog['launch'],
  control: NativeLaunchControl | null
): string => {
  const label = `  ${name.padEnd(7)}`
  if (!control) return `${label}not available for this CLI`
  const values = control.values?.length ? control.values.join(', ') : 'not listed'
  return `${label}studio ${STUDIO_LAUNCH_FLAGS[name]} -> ${control.syntax} · values: ${values} (${control.source})`
}

const formatCommandInfo = (command: NativeCommandInfo): string[] => {
  const usage = [command.name, command.argument_hint].filter(Boolean).join(' ')
  const description = command.description ? ` - ${command.description}` : ''
  const lines = [`  ${usage}${description} [${command.origin}]`]
  if (command.persistence) {
    lines.push(`      may persist: ${command.persistence} Requires --allow-persistent.`)
  }
  return lines
}

const printCatalog = (target: string, catalog: NativeCatalog) => {
  console.log(`Native controls of ${target} (${catalog.node_id}) · ${catalog.brand}`)
  console.log(`Launch settings now: ${describeLaunchState(catalog.launch_state)}`)
  console.log('Launch options (session-only; studio recruit / switch / handoff):')
  for (const name of ['model', 'effort', 'swarm'] as const) {
    console.log(formatLaunchControl(name, catalog.launch[name]))
  }
  console.log(`Commands (studio command ${target} /<name> [args]):`)
  if (catalog.commands.length === 0) console.log('  (none known)')
  for (const line of catalog.commands.flatMap(formatCommandInfo)) console.log(line)
  for (const model of catalog.models ?? []) {
    console.log(`  effort levels of ${model.id}: ${model.effort_levels.join(', ')}`)
  }
  console.log(`Unknown slash commands: ${UNKNOWN_COMMANDS[catalog.unknown_command]}`)
  if (catalog.unavailable.length) console.log('Unavailable:')
  for (const gap of catalog.unavailable) console.log(`  - ${gap.what}: ${gap.reason}`)
}

const commands: CommandHandler = async ({ positional, flags, out }) => {
  const target = requireTarget(positional[0], COMMANDS_USAGE)
  if (positional.length > 1) throw new Error(COMMANDS_USAGE)
  const catalog = await rpc<NativeCatalog>('node.nativeCommands', {
    target,
    ...(flags.refresh === true ? { refresh: true } : {}),
    ...(flags.observe === true ? { observe: true } : {}),
  })
  out(catalog, () => printCatalog(target, catalog))
}

const BLOCKED_NEXT: Record<string, (target: string) => string> = {
  persistence_unacknowledged: (target) =>
    `Re-run with --allow-persistent to accept that effect, or relaunch with \`studio switch ${target} --model <model> --effort <level>\` for a durable launch change that leaves CLI defaults untouched.`,
  unverified_command: (target) =>
    `Read the CLI's commands first: studio commands ${target} --observe`,
  busy: (target) => `Retry once the target is idle (studio status ${target}).`,
  dialog_pending: (target) =>
    `Read the open dialog with studio peek ${target} and answer it explicitly with studio respond ${target}.`,
  draft_pending: () => 'The target has unsent input; nothing was typed over it.',
  queued: () => 'Retry after the queued input is delivered.',
  stale: (target) => `Nothing was sent; check studio peek ${target} and retry if still needed.`,
  not_running: (target) => `Start it first: studio start ${target}`,
}

const nextStep = (target: string, result: NativeCommandResult): string | null => {
  if (result.status === 'awaiting_input') {
    return `A picker or dialog is waiting. Read it with studio peek ${target}, then choose explicitly with studio respond ${target}; nothing was selected for you.`
  }
  if (result.status === 'sent' && result.reason === 'process_replaced') {
    return `The CLI process was replaced right after the command was typed, so no output is attributed to it; check studio peek ${target}.`
  }
  if (result.status === 'sent') {
    return `Typed and submitted without a confirmation on screen yet; check studio peek ${target}.`
  }
  if (result.status !== 'blocked' || !result.reason) return null
  return BLOCKED_NEXT[result.reason]?.(target) ?? null
}

const printCommandResult = (target: string, result: NativeCommandResult) => {
  const reason = result.reason ? `: ${result.reason}` : ''
  console.log(`${result.status} ${result.command} on ${target}${reason}`)
  for (const line of result.evidence) console.log(`  | ${line}`)
  if (result.interaction) console.log(formatInteraction(result.interaction))
  if (result.side_effects.length) console.log(`Side effects: ${result.side_effects.join(' ')}`)
  const next = nextStep(target, result)
  if (next) console.log(`Next: ${next}`)
}

const assertCommandFlags = (flags: Flags) => {
  const unknown = Object.keys(flags).find((name) => !COMMAND_FLAGS.has(name))
  if (unknown) {
    throw new Error(
      `Unknown option --${unknown} for studio command. Studio options go before the /command; everything from the first "/" token is sent verbatim. ${COMMAND_USAGE}`
    )
  }
}

/** The native line: verbatim tokens after the target, or exact stdin text. */
const readCommandLine = async (tokens: string[], flags: Flags): Promise<string> => {
  if (flags.stdin !== true) return tokens.join(' ')
  if (tokens.length) throw new Error('Pass the command as arguments or with --stdin, not both.')
  return readStdinExact()
}

const command: CommandHandler = async ({ positional, flags, out, exit }) => {
  assertCommandFlags(flags)
  const target = requireTarget(positional[0], COMMAND_USAGE)
  if (target.startsWith('/')) throw new Error(`Missing <target>. ${COMMAND_USAGE}`)
  const line = await readCommandLine(positional.slice(1), flags)
  if (!line.startsWith('/')) {
    throw new Error(`The native command must start with "/" (e.g. /model). ${COMMAND_USAGE}`)
  }
  const result = await rpc<NativeCommandResult>('node.nativeCommand', {
    target,
    line,
    ...(flags['allow-persistent'] === true ? { allow_persistent: true } : {}),
  })
  out(result, () => printCommandResult(target, result))
  exit?.(EXIT_CODES[result.status] ?? 1)
}

export const nativeCommands: Record<string, CommandHandler> = { commands, command }

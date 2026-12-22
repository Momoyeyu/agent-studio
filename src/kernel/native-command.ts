import {
  NATIVE_COMMAND_ERROR_PREFIX,
  type NativeCommandBlock,
  type NativeCommandError,
  type NativeCommandInput,
  type NativeCommandResult,
  parseNativeCommandLine,
} from '../shared/native-controls.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type { AgentNode } from '../shared/types.ts'
import { probeComposerDraft } from './composer-draft-probe.ts'
import { observedCommands } from './native-catalog.ts'
import { nativeLiveBlock } from './native-guards.ts'
import { nativeCapabilitiesFor, presetBrand } from './native-launch.ts'
import { classifyNativeOutcome } from './native-outcome.ts'
import type { LiveNode } from './pty-types.ts'
import { readRpcErrorFields, StudioRpcError } from './rpc-error.ts'
import type { StudioService } from './service.ts'

const OUTCOME_WINDOW_MS = 1500
const OUTCOME_POLL_MS = 100
const EVIDENCE_LINES = 8
const EVIDENCE_CHARS = 200

export const nativeCommandError = (reason: NativeCommandError, message: string): StudioRpcError =>
  new StudioRpcError(message, { code: `${NATIVE_COMMAND_ERROR_PREFIX}${reason}` })

const BLOCK_MESSAGES: Record<NativeCommandBlock, string> = {
  not_running: 'The target CLI is not running.',
  custom_command: 'Commands are typed only into CLI presets, never into a custom command or shell.',
  unsupported: 'The CLI does not accept these arguments for this command.',
  dialog_pending: 'A dialog or picker is open; answer it explicitly first.',
  busy: 'The CLI is busy; send the command once it is idle.',
  draft_pending: 'The target has unsent input; send or clear it first.',
  queued: 'Other input is queued for the target.',
  stale: 'The target changed before the command was typed; nothing was sent.',
  unverified_command:
    'This CLI sends unknown slash commands to the model; observe its commands first with `studio commands <target> --observe`.',
  persistence_unacknowledged:
    'This command may save a user default; confirm with allow_persistent.',
}

const blocked = (
  node: AgentNode,
  command: string,
  reason: NativeCommandBlock,
  detail?: string,
  sideEffects: string[] = []
): NativeCommandResult => ({
  node_id: node.id,
  command,
  status: 'blocked',
  reason,
  evidence: [detail ?? BLOCK_MESSAGES[reason]],
  interaction: null,
  side_effects: sideEffects,
})

const screenLines = (service: StudioService, nodeId: string): string[] =>
  service.pty
    .getRenderedScreen(nodeId, 40)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Lines that appeared after the submission (never stale output) and any detected dialog, read only
 * while the same live process runs: a restarted or replaced process yields no evidence.
 */
const observeOutcome = async (service: StudioService, live: LiveNode, before: Set<string>) => {
  const { nodeId } = live
  const isSameProcess = () => service.pty.liveNodes.get(nodeId) === live && !live.userStopped
  const deadline = Date.now() + OUTCOME_WINDOW_MS
  let interaction = service.getInteraction(nodeId)
  while (!interaction && Date.now() < deadline && isSameProcess()) {
    await sleep(OUTCOME_POLL_MS)
    interaction = service.getInteraction(nodeId)
  }
  if (!isSameProcess()) return { evidence: [], interaction: null, replaced: true }
  const evidence = screenLines(service, nodeId)
    .filter((line) => !before.has(line))
    .slice(-EVIDENCE_LINES)
    .map((line) => line.slice(0, EVIDENCE_CHARS))
  return { evidence, interaction, replaced: false }
}

const UNKNOWN_CLI = 'Native commands need a known CLI preset; this node runs another program.'

const isStillAuthorized = (service: StudioService, nodeId: string, callerId: string | null) => {
  try {
    service.assertInteractionTargetAccess(callerId, service.requireNode(nodeId), 'send keys to')
    return true
  } catch {
    return false
  }
}

const PASTED_NOTE =
  'The command text reached the composer but was not submitted; clear it or answer the CLI first.'

/**
 * Explains a refusal inside the writer from the state at that moment. `stale` is reserved for a
 * replaced process or a change no guard explains.
 */
const writerRefusal = (
  service: StudioService,
  node: AgentNode,
  live: LiveNode,
  command: string,
  error: unknown
): NativeCommandResult => {
  if (readRpcErrorFields(error).code === 'pasted_before_blocker') {
    return {
      node_id: node.id,
      command,
      status: 'awaiting_input',
      reason: 'pasted_before_blocker',
      evidence: [PASTED_NOTE],
      interaction: service.getInteraction(node.id),
      side_effects: [],
    }
  }
  const guard = nativeLiveBlock(service, node)
  if (guard) return blocked(node, command, guard)
  if (service.pty.liveNodes.get(node.id) !== live) return blocked(node, command, 'stale')
  if (live.headless && probeComposerDraft(live.headless).hasDraft) {
    return blocked(
      node,
      command,
      'draft_pending',
      'The composer shows unsent text; clear it first.'
    )
  }
  return blocked(node, command, 'stale')
}

const authorizeTarget = (
  service: StudioService,
  input: NativeCommandInput,
  callerId: string | null
): AgentNode => {
  let node: AgentNode
  try {
    node = service.resolveNode(input.task_id, input.target, callerId)
  } catch (error) {
    throw nativeCommandError('not_found', error instanceof Error ? error.message : String(error))
  }
  try {
    service.assertInteractionTargetAccess(callerId, node, 'send keys to')
  } catch (error) {
    throw nativeCommandError('permission', error instanceof Error ? error.message : String(error))
  }
  return node
}

const recordAudit = (
  service: StudioService,
  node: AgentNode,
  callerId: string | null,
  line: string
) => {
  const parsed = parseNativeCommandLine(line)
  const args = parsed?.tail ? parsed.tail.split(/\s+/).length : 0
  const caller = callerId ? service.db.getNode(callerId) : null
  service.db.insertMessage({
    task_id: node.task_id,
    from_node_id: callerId,
    to_node_id: node.id,
    kind: 'system',
    body: `[native-command] ${caller ? `@${caller.name}` : 'desktop'} -> @${node.name} ${parsed?.name ?? ''}${args ? ` (${args} argument${args === 1 ? '' : 's'} withheld)` : ''}`,
  })
  service.emit.nodes(node.task_id)
}

/**
 * Types one slash command into a descendant's (or, from the desktop, any node's) live CLI session.
 * Nothing is sent unless every gate passes; the result reflects only evidence seen afterwards.
 */
export const dispatchNativeCommand = async (
  service: StudioService,
  input: NativeCommandInput,
  callerId: string | null
): Promise<NativeCommandResult> => {
  const node = authorizeTarget(service, input, callerId)
  const parsed = parseNativeCommandLine(input.line)
  if (!parsed) {
    throw nativeCommandError(
      'invalid_line',
      'A native command is one line starting with /name, without control characters.'
    )
  }
  const command = parsed.name
  if (node.startup_command?.trim()) return blocked(node, command, 'custom_command')
  const brand = presetBrand(service.db.listPresets(), node.preset_id)
  // Only a known CLI's composer receives a slash line, never a shell or an unknown program.
  if (!PUBLIC_CLI_CAPABILITIES[brand]) return blocked(node, command, 'unsupported', UNKNOWN_CLI)
  const native = nativeCapabilitiesFor(brand)
  const known = native?.commands?.find((item) => item.name === command)
  if (known?.arguments && !known.arguments.includes(parsed.tail)) {
    const allowed = known.arguments.join(' or ')
    return blocked(node, command, 'unsupported', `${command} accepts only ${allowed}.`)
  }
  const isVerified =
    Boolean(known) || observedCommands(service, node.id).some((item) => item.name === command)
  if (native?.unknown_command !== 'rejected' && !isVerified) {
    return blocked(node, command, 'unverified_command')
  }
  const persistence = native?.persistent_commands?.find((item) => item.name === command)
  if (persistence && input.allow_persistent !== true) {
    return blocked(node, command, 'persistence_unacknowledged', undefined, [persistence.effect])
  }
  const guard = nativeLiveBlock(service, node)
  const live = service.pty.liveNodes.get(node.id)
  if (guard || !live) return blocked(node, command, guard ?? 'not_running')
  const before = new Set(screenLines(service, node.id))
  // Re-checked right before the paste and the submit: scope may change while the writer waits.
  const isBlocked = () =>
    Boolean(service.getInteraction(node.id)) || !isStillAuthorized(service, node.id, callerId)
  try {
    await service.pty.sendSlashCommand(node.id, input.line, isBlocked)
  } catch (error) {
    return writerRefusal(service, node, live, command, error)
  }
  recordAudit(service, node, callerId, input.line)
  const { evidence, interaction, replaced } = await observeOutcome(service, live, before)
  const outcome = replaced
    ? { status: 'sent' as const, reason: 'process_replaced', side_effects: [] }
    : classifyNativeOutcome(brand, command, evidence, interaction)
  return {
    node_id: node.id,
    command,
    status: outcome.status,
    reason: outcome.reason,
    evidence,
    interaction,
    side_effects: [...(persistence ? [persistence.effect] : []), ...outcome.side_effects],
  }
}

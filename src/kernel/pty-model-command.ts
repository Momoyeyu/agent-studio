import { probeComposerDraft } from './composer-draft-probe.ts'
import { pastedBeforeBlockerError } from './interrupt-delivery.ts'
import { hasProtectedInput, type LiveNode } from './pty-types.ts'

const MODEL_ID_RE = /^[a-z0-9][a-z0-9._:/@+-]*(?:\[[a-z0-9._-]+\])?$/i
const MODEL_COMMAND_BLOCKED = '请等待终端空闲并清空输入后再切换模型'
const SLASH_COMMAND_BLOCKED =
  'The CLI is not ready for a command: wait until it is idle with no unsent input or dialog.'

/** Single-token model IDs safe to pass as `--model <id>` on launch. */
export const isModelCommandTarget = (value: string): boolean =>
  value.length > 0 && value.length <= 256 && MODEL_ID_RE.test(value)

/** A guard failed at dispatch or right before the paste; nothing reached the composer. */
export class SlashCommandBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SlashCommandBlockedError'
  }
}

/**
 * Types one slash-command line into an idle composer through the node's serialized writer. The
 * guards hold at dispatch and again right before the paste and the submit: the same live process
 * and input sequence, idle with no background wait, no dialog, no unsent input and no queued work.
 */
export const writeSlashCommand = async (
  liveNode: LiveNode,
  line: string,
  isCurrentAndUnblocked: () => boolean,
  onSubmitted: () => void,
  blockedMessage = SLASH_COMMAND_BLOCKED
): Promise<void> => {
  const { writer, userInputSeq } = liveNode
  const canWrite = () =>
    !liveNode.userStopped &&
    liveNode.userInputSeq === userInputSeq &&
    liveNode.status === 'idle' &&
    !liveNode.claudeWaiting &&
    !liveNode.activeInteraction &&
    !hasProtectedInput(liveNode) &&
    isCurrentAndUnblocked()
  if (writer.hasQueuedWork || !canWrite()) throw new SlashCommandBlockedError(blockedMessage)
  await writer.enqueue(async () => {
    const result = await writer.submitPromptNow(line, {
      guardBlocker: true,
      beforePaste: ({ ready, claudeWaiting }) =>
        canWrite() && ready && !claudeWaiting && !probeComposerDraft(liveNode.headless).hasDraft
          ? null
          : blockedMessage,
      beforeSubmit: ({ claudeWaiting }) => (canWrite() && !claudeWaiting ? null : blockedMessage),
    })
    if (result.blockedBy) {
      throw result.pasted
        ? pastedBeforeBlockerError()
        : new SlashCommandBlockedError(result.blockedBy)
    }
    onSubmitted()
  })
}

export const writeModelCommand = async (
  liveNode: LiveNode,
  model: string,
  isCurrentAndUnblocked: () => boolean,
  onSubmitted: () => void
): Promise<void> => {
  if (!isModelCommandTarget(model)) throw new Error('无效的模型 ID')
  const { brand } = liveNode.capabilities ?? {}
  if (brand !== 'claude' && brand !== 'codex') throw new Error('该 CLI 不支持 /model 切换')
  return writeSlashCommand(
    liveNode,
    `/model ${model}`,
    isCurrentAndUnblocked,
    onSubmitted,
    MODEL_COMMAND_BLOCKED
  )
}

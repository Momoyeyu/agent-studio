import { probeComposerDraft } from './composer-draft-probe.ts'
import { pastedBeforeBlockerError } from './interrupt-delivery.ts'
import { hasProtectedInput, type LiveNode } from './pty-types.ts'

const MODEL_ID_RE = /^[a-z0-9][a-z0-9._:/@+-]*(?:\[[a-z0-9._-]+\])?$/i
const MODEL_COMMAND_BLOCKED = '请等待终端空闲并清空输入后再切换模型'

export const writeModelCommand = async (
  liveNode: LiveNode,
  model: string,
  isCurrentAndUnblocked: () => boolean,
  onSubmitted: () => void
): Promise<void> => {
  if (model.length > 256 || !MODEL_ID_RE.test(model)) throw new Error('无效的模型 ID')
  const { brand } = liveNode.capabilities ?? {}
  if (brand !== 'claude' && brand !== 'codex') throw new Error('该 CLI 不支持 /model 切换')
  const { writer, userInputSeq } = liveNode
  const canWrite = () =>
    !liveNode.userStopped &&
    liveNode.userInputSeq === userInputSeq &&
    liveNode.status === 'idle' &&
    !liveNode.claudeWaiting &&
    !liveNode.activeInteraction &&
    !hasProtectedInput(liveNode) &&
    isCurrentAndUnblocked()
  if (writer.hasQueuedWork || !canWrite()) throw new Error(MODEL_COMMAND_BLOCKED)
  await writer.enqueue(async () => {
    const result = await writer.submitPromptNow(`/model ${model}`, {
      guardBlocker: true,
      beforePaste: ({ ready, claudeWaiting }) =>
        canWrite() && ready && !claudeWaiting && !probeComposerDraft(liveNode.headless).hasDraft
          ? null
          : MODEL_COMMAND_BLOCKED,
      beforeSubmit: ({ claudeWaiting }) =>
        canWrite() && !claudeWaiting ? null : MODEL_COMMAND_BLOCKED,
    })
    if (result.blockedBy) {
      throw result.pasted ? pastedBeforeBlockerError() : new Error(result.blockedBy)
    }
    onSubmitted()
  })
}

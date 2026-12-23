import {
  isCtrlEnterSeq,
  isCtrlNSeq,
  isCtrlSSeq,
  isCtrlXSeq,
  isSubmitEnterSeq,
} from '../shared/terminal.ts'
import type { DeferredPromptQueue } from './deferred-prompts.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessLines } from './headless-text.ts'
import type { PtyReadinessMonitor } from './pty-readiness.ts'
import {
  FLUSH_AFTER_SUBMIT_MS,
  hasProtectedInput,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
} from './pty-types.ts'
import type { SessionBindingArbiter } from './session-binding.ts'
import { encodeTerminalKey, encodeTerminalKeySteps } from './terminal-keys.ts'

const ESC = '\u001b'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface SendKeysInput {
  keys?: string[]
  text?: string
  submit?: boolean
  delayMs?: number
}

export interface SendKeysHost {
  live: LiveNodeLookup
  screen: Pick<
    HeadlessScreenManager,
    'syncInputScreen' | 'currentKittyFlags' | 'flushWrite' | 'waitForBarrier'
  >
  sessions: Pick<SessionBindingArbiter, 'noteSessionProbe' | 'recordSubmittedPrompt'>
  readiness: Pick<PtyReadinessMonitor, 'confirmInteractionAfterKeys'>
  deferred: Pick<DeferredPromptQueue, 'scheduleFlush'>
  clearSubmittedDraft: (liveNode: LiveNode) => void
}

/** Sends guarded key/text steps into a live node and returns the settled screen afterwards. */
export const sendLiveNodeKeys = async (
  host: SendKeysHost,
  nodeId: string,
  input: SendKeysInput
): Promise<{ sent_steps: number; screen_after: string }> => {
  const liveNode = host.live.get(nodeId)
  if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running; start it first')
  const { writer } = liveNode
  const sequence = liveNode.userInputSeq
  const isActive = () => isCurrentLiveNode(host.live, liveNode) && !liveNode.userStopped
  const canWrite = () =>
    isActive() && !hasProtectedInput(liveNode) && liveNode.userInputSeq === sequence
  const keys = (input.keys ?? []).map((k) => k.trim()).filter(Boolean)
  const text = input.text ?? ''
  if (keys.length === 0 && !text) throw new Error('No keys or text provided')
  const delayMs = Math.max(20, Math.min(1000, Math.round(input.delayMs ?? 90)))

  const sentSteps = await writer.enqueue(async () => {
    await host.screen.syncInputScreen(liveNode)
    if (!canWrite()) return 0
    const kittyFlags = host.screen.currentKittyFlags(liveNode)
    const steps = encodeTerminalKeySteps(
      keys,
      liveNode.headless.modes.applicationCursorKeysMode,
      kittyFlags
    )
    let count = 0
    const writeStep = (data: string) => {
      if (!canWrite() || !writer.writeKey(data)) return false
      count += 1
      return true
    }
    for (const key of steps) {
      if (!writeStep(key)) return count
      if (isCtrlNSeq(key) || isCtrlXSeq(key)) host.sessions.noteSessionProbe(liveNode)
      if (isCtrlXSeq(key)) liveNode.pendingCtrlXAt = Date.now()
      else if (isCtrlSSeq(key) || isCtrlEnterSeq(key) || isSubmitEnterSeq(key)) {
        liveNode.pendingCtrlXAt = 0
      }
      await sleep(delayMs)
    }
    const bracketed = text.includes('\n') && liveNode.headless.modes.bracketedPasteMode
    if (text && writeStep(bracketed ? `${ESC}[200~${text}${ESC}[201~` : text)) {
      await sleep(120)
      if (input.submit !== false && writeStep(encodeTerminalKey('enter', false, kittyFlags))) {
        host.clearSubmittedDraft(liveNode)
        liveNode.lastSubmitAt = Date.now()
        host.sessions.recordSubmittedPrompt(liveNode, text)
        await sleep(delayMs)
      }
    }
    return count
  })
  if (!sentSteps) {
    if (!isActive()) throw new Error('Agent is not running')
    throw new Error('用户正在该节点终端输入中，已取消代为按键，请稍后重试')
  }
  await sleep(450)
  if (!isActive()) return { sent_steps: sentSteps, screen_after: '' }
  host.screen.flushWrite(liveNode)
  await host.screen.waitForBarrier(liveNode, 1500)
  if (!isActive()) return { sent_steps: sentSteps, screen_after: '' }
  const screenAfter = extractHeadlessLines(liveNode.headless, 40)
  liveNode.activeOutputChars = 0
  await host.readiness.confirmInteractionAfterKeys(nodeId, liveNode, screenAfter)
  if (canWrite()) host.deferred.scheduleFlush(nodeId, FLUSH_AFTER_SUBMIT_MS)
  return { sent_steps: sentSteps, screen_after: screenAfter }
}

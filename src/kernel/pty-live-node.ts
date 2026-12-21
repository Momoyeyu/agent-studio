import type { IPty } from '@lydell/node-pty'
import type { AgentNode, PresetCapabilities } from '../shared/types.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import type { NodeInputWriter } from './input-writer.ts'
import type { LiveNode } from './pty-types.ts'
import type { SessionCaptureHandle } from './session-capture.ts'

export const waitForLiveExit = async (
  liveNode: LiveNode,
  timeoutMs: number
): Promise<'exited' | 'survived'> => {
  if (liveNode.userStopped || liveNode.exitCode !== null) return 'survived'
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'survived'>((resolve) => {
    timer = setTimeout(() => resolve('survived'), timeoutMs)
    timer.unref?.()
  })
  try {
    const result = await Promise.race([liveNode.exitPromise.then(() => 'exited' as const), timeout])
    return liveNode.userStopped ? 'survived' : result
  } finally {
    clearTimeout(timer)
  }
}

const initialStreamState = () => ({
  pendingSnapshots: new Set<() => void>(),
  bufferChunks: [],
  bufferChars: 0,
  terminalChunks: [],
  terminalChars: 0,
  terminalFlushTimer: null,
  headlessChunks: [],
  headlessChars: 0,
  headlessWritesPending: 0,
  headlessTimer: null,
  logChunks: [],
  logBytes: 0,
  logTimer: null,
  logWriting: false,
  logDirty: false,
})

export const createLiveNode = (
  screen: HeadlessScreenManager,
  init: {
    node: AgentNode
    incarnation: number
    capabilities: PresetCapabilities | null
    freshSessionId: string | null
    proc: IPty
    initialSize: { cols: number; rows: number }
    initialOffset: number
    logPath: string
    startedAt: number
    abortCapture: AbortController
    sessionCapture: SessionCaptureHandle | null
    initialSessionId: string | null
    initialBoundFile?: string | null
    boundAt?: number
    hasCapturedSessionSinceStart?: boolean
    pinnedInitialSession?: boolean
  }
): LiveNode => {
  const { headless, serialize } = screen.create(init.initialSize.cols, init.initialSize.rows)
  let resolveExit: () => void = () => {}
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  return {
    nodeId: init.node.id,
    taskId: init.node.task_id,
    incarnation: init.incarnation,
    proc: init.proc,
    capabilities: init.capabilities,
    cols: init.initialSize.cols,
    rows: init.initialSize.rows,
    headless,
    serialize,
    sgrMouse: false,
    sgrPixelsMouse: false,
    cursorVisible: true,
    kittyFlags: 0,
    kittyMainFlags: 0,
    kittyAltFlags: 0,
    kittyStackMain: [],
    kittyStackAlt: [],
    emittedReset: false,
    hasPtyOutput: false,
    ...initialStreamState(),
    status: 'starting',
    claudeWaiting: false,
    totalCharOffset: init.initialOffset,
    logPath: init.logPath,
    userStopped: false,
    disposed: false,
    exitCode: null,
    exitPromise,
    resolveExit,
    stopPromise: null,
    quietTimer: null,
    activeCheckTimer: null,
    activeOutputChars: 0,
    lastResizeAt: 0,
    lastSubmitAt: 0,
    abortCapture: init.abortCapture,
    sessionCapture: init.sessionCapture,
    startedAt: init.startedAt,
    lastOutputAt: init.startedAt,
    boundSessionId: init.initialSessionId,
    boundFile: init.initialBoundFile ?? null,
    boundAt: init.boundAt ?? init.startedAt,
    hasCapturedSessionSinceStart: init.hasCapturedSessionSinceStart ?? false,
    lastSessionSignalAt: 0,
    pendingSwitchAt: 0,
    lastPromptSubmitAt: 0,
    expectedInitialSessionId: init.freshSessionId,
    pinnedInitialSession: init.pinnedInitialSession ?? false,
    recentPrompts: [],
    promptDraft: '',
    hasUnsubmittedPaste: false,
    draftCursor: 0,
    sessionFlushTimer: null,
    promptProbeTimer: null,
    draftSlashCommand: false,
    lastStatusWrite: 0,
    userDraftChars: 0,
    userTyping: false,
    userComposing: false,
    lastUserKeyAt: 0,
    pendingCtrlXAt: 0,
    userInputSeq: 0,
    userIdleTimer: null,
    composingTimer: null,
    flushTimer: null,
    flushingDeferred: false,
    deferredPrompts: [],
    lastInteractionKey: null,
    sampledInteractionKey: null,
    activeInteraction: null,
    writer: null as unknown as NodeInputWriter,
  }
}

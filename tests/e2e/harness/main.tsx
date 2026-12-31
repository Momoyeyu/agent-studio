import { StrictMode, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ToastProvider, TooltipProvider } from '@/ui'
import { installHostBridge } from '../../../src/renderer/src/api.ts'
import type { AgentStudioBridge } from '../../../src/renderer/src/bridge/host-bridge.ts'
import { ChatComposer } from '../../../src/renderer/src/components/chat/ChatComposer.tsx'
import { ChatTimeline } from '../../../src/renderer/src/components/chat/ChatTimeline.tsx'
import {
  hasOpenChatOverlay,
  shouldInterruptOnEscape,
} from '../../../src/renderer/src/components/chat/composer-action.ts'
import type { ComposerEditorHandle } from '../../../src/renderer/src/components/chat/composer-handle.ts'
import { isImeComposingKey } from '../../../src/renderer/src/components/ime-guard.ts'
import { useWorkspaceShortcuts } from '../../../src/renderer/src/hooks/useWorkspaceShortcuts.ts'
import {
  getChatDraftSnapshot,
  setChatDraftSnapshot,
  useChatStore,
} from '../../../src/renderer/src/store-chat.ts'
import { rememberNodeDirectory } from '../../../src/renderer/src/store-node-directory.ts'
import { isNodeLiveStatus } from '../../../src/renderer/src/store-nodes.ts'
import type { AgentNode, InterruptOutcome } from '../../../src/shared/types.ts'
import {
  getVoiceSettingsStubHandler,
  HarnessSettingsPanel,
  polishControls,
  VoicePhaseTracker,
  voicePhaseControls,
} from './voice-settings-stub.tsx'
import './styles.css'

type DeliveryMode = 'delivered' | 'queued_still_busy' | 'queued_preempted'

export interface ComposerTestHarness {
  nodeId: () => string
  storeDraft: (id?: string) => string
  storeAttachments: (id?: string) => readonly string[]
  sentBodies: () => string[]
  sentInputs: () => Array<{ nodeId: string; body: string; interrupt: boolean }>
  interrupts: () => Array<{ taskId: string; nodeId: string }>
  steerCalls: () => Array<{ messageId: string }>
  clearSent: () => void
  clearInterrupts: () => void
  setDelivery: (mode: DeliveryMode) => void
  setInterruptOutcome: (outcome: InterruptOutcome) => void
  setTheme: (theme: 'dark' | 'light') => void
  setPasteImage: (enabled: boolean) => void
  switchNode: (id: string) => void
  setRemountKey: (next: number) => void
  focusEditor: () => void
  seedDraft: (text: string, id?: string) => void
  voice: {
    setPreview: (text: string, atCurrentCaret?: boolean) => void
    commitPreview: (text: string, atCurrentCaret?: boolean) => void
    clearPreview: () => void
    hasPreview: () => boolean
    commitPolishedAtCaret: (text: string, raw: string) => void
  }
  setCaretAtEnd: () => void
  viewMode: () => string | undefined
  polish: typeof polishControls
  phaseHistory: () => string[]
  clearPhaseHistory: () => void
}

type HarnessWindow = Window & { __composerTest?: ComposerTestHarness }

const sentBodies: string[] = []
const sentInputs: Array<{ nodeId: string; body: string; interrupt: boolean }> = []
const interrupts: Array<{ taskId: string; nodeId: string }> = []
const steerCalls: Array<{ messageId: string }> = []
let currentNodeId = 'n-alpha'
let deliveryMode: DeliveryMode = 'delivered'
let interruptOutcome: InterruptOutcome = 'interrupted'
let pasteImageEnabled = false
let pasteImageCounter = 0

const apiStub = new Proxy(
  { platform: 'macos' },
  {
    get(target, prop) {
      if (prop in target) return Reflect.get(target, prop)
      if (prop === 'sendMessage') {
        return async (input: {
          targets: string[]
          body: string
          interrupt?: boolean
          task_id?: string
        }) => {
          const nodeId = input.targets[0] ?? ''
          sentBodies.push(input.body)
          sentInputs.push({ nodeId, body: input.body, interrupt: Boolean(input.interrupt) })
          if (deliveryMode === 'queued_still_busy' || deliveryMode === 'queued_preempted') {
            return [
              {
                node_id: nodeId,
                name: nodeId,
                delivery: 'queued',
                reason: deliveryMode === 'queued_still_busy' ? 'still_busy' : 'preempted',
                message_id: `m-${sentInputs.length}`,
              },
            ]
          }
          return [{ node_id: nodeId, name: nodeId, delivery: 'delivered' }]
        }
      }
      if (prop === 'interruptNode') {
        return async (task_id: string, target: string) => {
          interrupts.push({ taskId: task_id, nodeId: target })
          return [{ node_id: target, name: target, interrupt: interruptOutcome }]
        }
      }
      if (prop === 'steerQueuedMessage') {
        return async (input: { messageId: string }) => {
          steerCalls.push({ messageId: input.messageId })
          return {
            message_id: input.messageId,
            node_id: currentNodeId,
            status: 'steered',
            delivery: 'delivered',
            interrupt: 'steered',
          }
        }
      }
      if (prop === 'listNodeFiles') {
        return async () => ({
          files: ['src/main.ts', 'src/components/App.tsx', 'README.md'],
          dirs: ['src', 'src/components'],
        })
      }
      if (prop === 'readClipboardImage') {
        return async () => {
          if (!pasteImageEnabled) return { hasImage: false }
          pasteImageCounter += 1
          const filePath = `/tmp/composer-e2e-clipboard-${pasteImageCounter}.png`
          return { hasImage: true, filePath, relativePath: filePath.slice(1) }
        }
      }
      if (prop === 'releaseClipboardImage') return async () => undefined
      if (prop === 'previewClipboardImage') return async () => ({ dataUrl: null })
      if (prop === 'openExternal') return async () => undefined
      const stubHandler = getVoiceSettingsStubHandler(prop)
      if (stubHandler) return stubHandler
      if (typeof prop === 'string' && prop.startsWith('on')) {
        return () => () => undefined
      }
      return async () => []
    },
  }
) as unknown as AgentStudioBridge

installHostBridge({ api: apiStub } as never)

const TASK_ID = 'task-composer-e2e'

const makeNode = (id: string, name: string, status: AgentNode['status'] = 'idle'): AgentNode =>
  ({
    id,
    task_id: TASK_ID,
    parent_id: null,
    name,
    role: 'worker',
    preset_id: 'claude',
    resolved_brand: 'claude',
    startup_command: 'claude',
    cwd: '/tmp/composer-e2e',
    status,
    exit_code: null,
    unread_count: 0,
    escalated_to_user: false,
    created_at: 1,
    updated_at: 1,
    started_at: 1,
    last_active_at: 1,
    last_read_seq: 0,
    session_issue: null,
    permission_mode: 'default',
    auto_recover: false,
  }) as unknown as AgentNode

const NODES = [
  makeNode('n-alpha', 'alpha-lead'),
  makeNode('n-beta', 'beta-worker'),
  makeNode('n-router', 'router-worker'),
]
rememberNodeDirectory(NODES)

const HarnessApp = () => {
  const [nodeId, setNodeId] = useState('n-alpha')
  currentNodeId = nodeId
  const [status, setStatus] = useState<AgentNode['status']>('running')
  const [interactionPending, setInteractionPending] = useState(false)
  const [remountKey, setRemountKey] = useState(0)
  const composerRef = useRef<ComposerEditorHandle | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const lastCompositionEndRef = useRef<number | null>(null)
  const lastCaretCaptureRef = useRef<ReturnType<ComposerEditorHandle['captureCaret']>>(null)

  const node = useMemo(() => makeNode(nodeId, 'alpha-lead', status), [nodeId, status])
  const chat = useChatStore(nodeId)
  const noop = () => {}
  useWorkspaceShortcuts({
    hasTask: true,
    voiceNodeId: nodeId,
    onToggleSidebar: noop,
    onToggleReports: noop,
    onSearchAgents: noop,
  })

  const captureComposerCaret = () => {
    const captured = composerRef.current?.captureCaret() ?? null
    if (captured) lastCaretCaptureRef.current = captured
    return lastCaretCaptureRef.current
  }

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onCompositionEnd = () => {
      lastCompositionEndRef.current = Date.now()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const interrupt = shouldInterruptOnEscape(event, {
        isLive: isNodeLiveStatus(node),
        isRunning: node.status === 'running',
        interactionPending,
        focusInChat: target instanceof Node && root.contains(target),
        overlayOpen: hasOpenChatOverlay(document),
        compositionEndedRecently: isImeComposingKey(event, {
          lastCompositionEndAt: lastCompositionEndRef.current,
        }),
      })
      if (!interrupt) return
      event.preventDefault()
      void apiStub.interruptNode(TASK_ID, node.id)
    }
    root.addEventListener('compositionend', onCompositionEnd, true)
    root.addEventListener('keydown', onKeyDown)
    return () => {
      root.removeEventListener('compositionend', onCompositionEnd, true)
      root.removeEventListener('keydown', onKeyDown)
    }
  }, [interactionPending, node])

  ;(window as HarnessWindow).__composerTest = {
    nodeId: () => nodeId,
    storeDraft: (id) => getChatDraftSnapshot(id ?? nodeId).text,
    storeAttachments: (id) => getChatDraftSnapshot(id ?? nodeId).attachments.map((a) => a.filePath),
    sentBodies: () => [...sentBodies],
    sentInputs: () => sentInputs.map((item) => ({ ...item })),
    interrupts: () => interrupts.map((item) => ({ ...item })),
    steerCalls: () => steerCalls.map((item) => ({ ...item })),
    clearSent: () => {
      sentBodies.length = 0
      sentInputs.length = 0
    },
    clearInterrupts: () => {
      interrupts.length = 0
    },
    setDelivery: (mode) => {
      deliveryMode = mode
    },
    setInterruptOutcome: (outcome) => {
      interruptOutcome = outcome
    },
    setTheme: (theme) => {
      document.documentElement.dataset.theme = theme
    },
    setPasteImage: (enabled) => {
      pasteImageEnabled = enabled
    },
    switchNode: (id) => setNodeId(id),
    setRemountKey: (next) => setRemountKey(next),
    focusEditor: () => composerRef.current?.focus(),
    seedDraft: (text, id) => {
      const targetId = id ?? nodeId
      setChatDraftSnapshot(targetId, {
        text,
        attachments: getChatDraftSnapshot(targetId).attachments,
      })
    },
    voice: {
      setPreview: (text, atCurrentCaret) => {
        const caret = atCurrentCaret ? composerRef.current?.captureCaret() : captureComposerCaret()
        composerRef.current?.setVoicePartial(text, caret)
      },
      commitPreview: (text, atCurrentCaret) => {
        const caret = atCurrentCaret ? composerRef.current?.captureCaret() : captureComposerCaret()
        composerRef.current?.commitVoicePartial(text, caret)
      },
      clearPreview: () => composerRef.current?.clearVoicePartial(),
      hasPreview: () => composerRef.current?.hasVoicePartial() ?? false,
      commitPolishedAtCaret: (text, raw) => {
        composerRef.current?.commitVoicePartial(text, composerRef.current.captureCaret(), raw)
      },
    },
    setCaretAtEnd: () => composerRef.current?.moveCaretToEnd(),
    viewMode: () =>
      document.querySelector<HTMLElement>('.as-composer-editor')?.dataset.composerViewMode,
    polish: polishControls,
    phaseHistory: voicePhaseControls.phaseHistory,
    clearPhaseHistory: voicePhaseControls.clearPhaseHistory,
  }

  return (
    <TooltipProvider>
      <ToastProvider>
        <div className="harness-shell flex flex-col gap-3">
          <div ref={rootRef} className="harness-chat" data-chat-root="">
            <div className="harness-timeline">
              <ChatTimeline
                nodeId={nodeId}
                items={chat.items}
                segments={chat.segments}
                echoes={chat.echoes}
                clipboardScope={{ taskId: TASK_ID, storageDir: null, legacyRoot: null }}
                nodes={NODES}
                turnActive={status === 'running'}
              />
            </div>
            <ChatComposer
              key={remountKey}
              node={node}
              preset={undefined}
              projectRootDir={null}
              interactionPending={interactionPending}
              composerRef={composerRef}
            />
          </div>
          {/* Controls sit below the chat panel so the real upward-opening mention popup never covers them. */}
          <div className="harness-controls m-0">
            <button type="button" data-testid="switch-n-alpha" onClick={() => setNodeId('n-alpha')}>
              alpha
            </button>
            <button type="button" data-testid="switch-n-beta" onClick={() => setNodeId('n-beta')}>
              beta
            </button>
            <button
              type="button"
              data-testid="toggle-status"
              onClick={() => setStatus(status === 'running' ? 'idle' : 'running')}
            >
              status:{status}
            </button>
            <button
              type="button"
              data-testid="toggle-interaction"
              onClick={() => setInteractionPending((v) => !v)}
            >
              interaction:{String(interactionPending)}
            </button>
            <button
              type="button"
              data-testid="remount-editor"
              onClick={() => setRemountKey((v) => v + 1)}
            >
              remount:{remountKey}
            </button>
            <button
              type="button"
              data-testid="toggle-theme"
              onClick={() => {
                const html = document.documentElement
                html.dataset.theme = html.dataset.theme === 'light' ? 'dark' : 'light'
              }}
            >
              theme
            </button>
            <HarnessSettingsPanel />
            <VoicePhaseTracker />
          </div>
        </div>
      </ToastProvider>
    </TooltipProvider>
  )
}

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <StrictMode>
      <HarnessApp />
    </StrictMode>
  )
}

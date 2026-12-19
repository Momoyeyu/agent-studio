import { memo, useEffect, useRef } from 'react'
import type { AgentNode, CommandPreset, RecoveryStatus } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { clearReadSurface } from '../read-state.ts'
import { disposeSession, isSameTerminalTarget, type TerminalSession } from './terminal-session.ts'
import {
  type NodeLifecycleSubscriber,
  type TerminalDataSubscriber,
  type TerminalRefs,
  useKernelBootSync,
  useKernelReconnectResync,
  useNodeLifecycleSync,
  useTerminalStream,
  useTerminalTheme,
} from './terminal-stream.ts'
import { attachActiveTerminal } from './terminal-view-attach.ts'

export interface TerminalViewProps {
  node: AgentNode | null
  visible?: boolean
  presets?: CommandPreset[]
  projectRootDir?: string | null
  recoveryStatus?: RecoveryStatus | null
  kernelBootId?: string | null
  onTerminalData: TerminalDataSubscriber
  onNodeLifecycle: NodeLifecycleSubscriber
}

const TerminalViewComponent = ({
  node,
  visible = true,
  presets,
  projectRootDir,
  recoveryStatus,
  kernelBootId,
  onTerminalData,
  onNodeLifecycle,
}: TerminalViewProps) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const refsHolder = useRef<TerminalRefs | null>(null)
  refsHolder.current ??= {
    sessionsRef: { current: new Map<string, TerminalSession>() },
    activeIdRef: { current: null },
    activeWebglSessionRef: { current: null },
    syncActiveSizeRef: { current: null },
    sendInputRef: { current: null },
    recoveryStatusRef: { current: recoveryStatus },
    kernelBootIdRef: { current: kernelBootId },
    hydrateActiveRef: { current: null },
    lruClockRef: { current: 0 },
  }
  const refs = refsHolder.current
  refs.recoveryStatusRef.current = recoveryStatus
  if (kernelBootId) refs.kernelBootIdRef.current = kernelBootId
  const nodeRef = useRef(node)
  const presetsRef = useRef(presets)
  const projectRootDirRef = useRef(projectRootDir)
  const visibleRef = useRef(visible)
  nodeRef.current = node
  presetsRef.current = presets
  projectRootDirRef.current = projectRootDir
  visibleRef.current = visible
  const nodeId = node?.id ?? null

  useEffect(() => {
    const { sessionsRef, activeIdRef, activeWebglSessionRef } = refs
    return () => {
      if (activeIdRef.current) clearReadSurface(activeIdRef.current, 'terminal')
      activeIdRef.current = null
      void api.setActiveTerminal(null).catch(() => undefined)
      for (const session of sessionsRef.current.values()) {
        disposeSession(session, activeWebglSessionRef)
      }
      sessionsRef.current.clear()
      activeWebglSessionRef.current = null
    }
  }, [refs])

  useTerminalStream(refs, onTerminalData)
  useKernelBootSync(refs, kernelBootId)
  useKernelReconnectResync(refs)
  useNodeLifecycleSync(refs, onNodeLifecycle)
  useTerminalTheme(refs.sessionsRef)

  useEffect(() => {
    if (visible) refs.syncActiveSizeRef.current?.()
    else if (nodeId) clearReadSurface(nodeId, 'terminal')
  }, [visible, nodeId, refs])

  useEffect(() => {
    const container = containerRef.current
    if (!container || !nodeId) return
    void api.setActiveTerminal(nodeId).catch(() => undefined)
    refs.activeIdRef.current = nodeId
    return attachActiveTerminal({
      nodeId,
      node: nodeRef.current,
      container,
      refs,
      isVisible: () => visibleRef.current,
      getTarget: () => {
        const current = nodeRef.current
        if (!current || current.id !== nodeId) return null
        return {
          taskId: current.task_id,
          cwd: current.cwd,
          presetId: current.preset_id,
          startupCommand: current.startup_command,
        }
      },
      getPresets: () => presetsRef.current,
      getProjectRootDir: () => projectRootDirRef.current,
    })
  }, [nodeId, refs])

  return (
    <div
      ref={containerRef}
      className="relative z-0 isolate h-full w-full overflow-hidden bg-terminal"
    />
  )
}

// Only the active node's identity and paste-path context matter here; per-node start/stop/remove
// transitions arrive via onNodeLifecycle so background status flips never re-render the terminal.
export const TerminalView = memo(
  TerminalViewComponent,
  (prev, next) =>
    isSameTerminalTarget(prev.node, next.node) &&
    (prev.visible ?? true) === (next.visible ?? true) &&
    prev.recoveryStatus === next.recoveryStatus &&
    prev.kernelBootId === next.kernelBootId &&
    prev.onTerminalData === next.onTerminalData &&
    prev.onNodeLifecycle === next.onNodeLifecycle &&
    prev.presets === next.presets &&
    prev.projectRootDir === next.projectRootDir
)

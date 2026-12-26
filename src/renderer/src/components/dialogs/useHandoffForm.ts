import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  buildHandoffSubmit,
  getHandoffFormError,
  type HandoffHistoryInput,
  type HandoffSubmitInput,
  hasHandoffHistory,
  resolveHandoffSourceSessionId,
} from '../../handoff-form.ts'
import { useUntouchedHandoffPreset } from '../../hooks/useInitialPresetSelection.ts'
import {
  changedLaunchFields,
  DEFAULT_NATIVE_DRAFT,
  nativeDraftOf,
  nativeLaunchSupport,
  resolvePresetBrand,
} from '../../native-controls-view.ts'
import { effectivePresetId, resolveHandoffInitialModel } from '../../node-settings-form.ts'
import { isLaunchBlockedForPresets, pickHandoffPresetId } from '../../preset-availability.ts'
import { useLaunchError } from '../PresetInstallHint.tsx'

const useHandoffHistoryProbe = (node: AgentNode, sessionId: string) => {
  const baseHistory = useMemo<HandoffHistoryInput>(
    () => ({
      sessionId: node.session_id,
      startupCommand: node.startup_command,
      status: node.status,
      lastActiveAt: node.last_active_at,
      exitCode: node.exit_code,
      unreadCount: node.unread_count,
    }),
    [node]
  )
  const needsTerminalProbe = !hasHandoffHistory(baseHistory)
  const [terminalSnapshot, setTerminalSnapshot] = useState<{
    total_chars: number
    data: string
  } | null>(null)
  const [checkingHistory, setCheckingHistory] = useState(needsTerminalProbe)

  useEffect(() => {
    if (!needsTerminalProbe) return
    let cancelled = false
    api
      .terminalHistory(node.id)
      .then((snapshot) => {
        if (cancelled) return
        setTerminalSnapshot(snapshot)
        setCheckingHistory(false)
      })
      .catch(() => {
        if (!cancelled) setCheckingHistory(false)
      })
    return () => {
      cancelled = true
    }
  }, [needsTerminalProbe, node.id])

  const handoffBoundaryError = useMemo(() => {
    if (checkingHistory) return ''
    return (
      getHandoffFormError({
        history: {
          ...baseHistory,
          terminalTotalChars: terminalSnapshot?.total_chars ?? null,
          terminalData: terminalSnapshot?.data ?? null,
        },
        usingCustomCommand: false,
        nextSessionId: sessionId.trim() || null,
        nextStartupCommand: null,
      }) ?? ''
    )
  }, [checkingHistory, baseHistory, terminalSnapshot, sessionId])
  return { handoffBoundaryError, checkingHistory }
}

export const useHandoffForm = ({
  node,
  presets,
  onClose,
  onSubmit,
}: {
  node: AgentNode
  presets: CommandPreset[]
  onClose: () => void
  onSubmit: (input: HandoffSubmitInput) => Promise<void>
}) => {
  const sourcePresetId = effectivePresetId(node)
  const fallbackPreset = pickHandoffPresetId(presets, sourcePresetId)
  // Like the kernel, the same preset inherits effort and swarm; another starts from defaults.
  const nativeBaseline = (id: string) =>
    id === sourcePresetId ? nativeDraftOf(node) : DEFAULT_NATIVE_DRAFT
  const [presetId, setPresetId] = useState(fallbackPreset)
  const [model, setModel] = useState(() => resolveHandoffInitialModel(node, fallbackPreset))
  const [native, setNative] = useState(() => nativeBaseline(fallbackPreset))
  const [sessionId, setSessionId] = useState('')
  const [note, setNote] = useState('')
  const [cwdOverride, setCwdOverride] = useState<string | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const { error, installHint, clearError, captureError } = useLaunchError()
  const [busy, setBusy] = useState(false)

  const selectedPreset = useMemo(() => presets.find((p) => p.id === presetId), [presets, presetId])
  const brand = useMemo(() => resolvePresetBrand(presets, presetId), [presets, presetId])
  const presetInstallBlocked = isLaunchBlockedForPresets(presets, selectedPreset, false)
  const currentSessionId = resolveHandoffSourceSessionId(node.session_id, node.startup_command)
  const { handoffBoundaryError, checkingHistory } = useHandoffHistoryProbe(node, sessionId)

  const submitDisabled =
    busy || checkingHistory || Boolean(handoffBoundaryError) || presetInstallBlocked

  const applyPreset = useCallback(
    (nextId: string) => {
      setPresetId(nextId)
      setModel(resolveHandoffInitialModel(node, nextId))
      setNative(nextId === sourcePresetId ? nativeDraftOf(node) : DEFAULT_NATIVE_DRAFT)
    },
    [node, sourcePresetId]
  )
  const markPresetTouched = useUntouchedHandoffPreset({
    presets,
    sourcePresetId,
    presetId,
    onRepick: applyPreset,
  })

  const selectPreset = (nextId: string) => {
    markPresetTouched()
    applyPreset(nextId)
    clearError()
    if (nextId !== sourcePresetId && currentSessionId && sessionId.trim() === currentSessionId) {
      setSessionId('')
    }
  }

  const runSubmit = async () => {
    if (submitDisabled) return
    setBusy(true)
    clearError()
    try {
      await onSubmit({
        ...buildHandoffSubmit({
          sourcePresetId,
          presetId,
          model,
          sessionId,
          note,
          cwd: cwdOverride?.trim() === node.cwd ? undefined : cwdOverride,
        }),
        ...changedLaunchFields(native, nativeBaseline(presetId), nativeLaunchSupport(brand), false),
      })
      onClose()
    } catch (err) {
      captureError(err)
      setBusy(false)
    }
  }

  return {
    sourcePresetId,
    presetId,
    selectedPreset,
    brand,
    native,
    setNative,
    model,
    sessionId,
    note,
    cwdOverride,
    setCwdOverride,
    advancedOpen,
    error,
    installHint,
    busy,
    submitDisabled,
    handoffBoundaryError,
    setModel,
    setSessionId,
    setNote,
    setAdvancedOpen,
    selectPreset,
    clearError,
    runSubmit,
  }
}

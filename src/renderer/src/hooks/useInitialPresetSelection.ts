import { useCallback, useEffect, useRef } from 'react'
import type { CommandPreset } from '../../../shared/types.ts'
import { resolveUntouchedPresetId } from '../preset-availability.ts'

/**
 * Keeps a blank launch form (New Task / Recruit) off uninstalled presets: picks an installed preset
 * when the dialog opens and re-picks if a late cold-start probe marks the untouched selection
 * uninstalled. Once the user picks a preset (`onPresetChange`), later refreshes never switch it.
 */
export const useInitialPresetSelection = ({
  open,
  presets,
  preferredId,
  presetId,
  setPresetId,
  onUserSelect,
}: {
  open: boolean
  presets: CommandPreset[]
  preferredId?: string
  presetId: string
  setPresetId: (id: string) => void
  onUserSelect?: () => void
}) => {
  const touchedRef = useRef(false)
  const wasOpenRef = useRef(false)

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    const justOpened = !wasOpenRef.current
    if (justOpened) {
      wasOpenRef.current = true
      touchedRef.current = false
    }
    if (touchedRef.current) return
    const next = resolveUntouchedPresetId(presets, presetId, preferredId, justOpened)
    if (next) setPresetId(next)
  }, [open, presets, preferredId, presetId, setPresetId])

  const onPresetChange = useCallback(() => {
    touchedRef.current = true
    onUserSelect?.()
  }, [onUserSelect])

  return { onPresetChange }
}

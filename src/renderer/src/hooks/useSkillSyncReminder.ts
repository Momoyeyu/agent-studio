import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SkillStatus } from '../../../shared/types.ts'
import { api } from '../api.ts'
import {
  isSkillStartupPromptEnabled,
  SKILL_PROMPT_DISMISSED_KEY,
  serializeSkillStartupPromptEnabled,
} from '../components/settings/settings-sections.ts'

const readSkillReminderEnabled = () => {
  try {
    return isSkillStartupPromptEnabled(window.localStorage.getItem(SKILL_PROMPT_DISMISSED_KEY))
  } catch {
    return true
  }
}

export const useSkillSyncReminder = (kernelReady: boolean) => {
  const [skillStatus, setSkillStatus] = useState<SkillStatus | null>(null)
  const [skillReminderEnabled, setSkillReminderEnabled] = useState(readSkillReminderEnabled)
  const skillCheckedRef = useRef(false)

  useEffect(() => {
    if (!kernelReady || skillCheckedRef.current) return
    skillCheckedRef.current = true
    void api
      .getSkillStatus()
      .then(setSkillStatus)
      .catch(() => {
        // Non-fatal: Settings still allows manual installation.
      })
  }, [kernelReady])

  const handleSkillReminderEnabledChange = useCallback((enabled: boolean) => {
    setSkillReminderEnabled(enabled)
    try {
      window.localStorage.setItem(
        SKILL_PROMPT_DISMISSED_KEY,
        serializeSkillStartupPromptEnabled(enabled)
      )
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [])

  return useMemo(
    () => ({
      skillStatus,
      setSkillStatus,
      skillReminderEnabled,
      handleSkillReminderEnabledChange,
    }),
    [skillStatus, skillReminderEnabled, handleSkillReminderEnabledChange]
  )
}

import type { DaemonStatus, QuitBehavior } from '../../shared/types.ts'
import { api } from './api.ts'

export const saveQuitBehavior = async (behavior: QuitBehavior): Promise<void> => {
  await api.updateSettings({ quit_behavior: behavior })
}

export const fetchDaemonStatus = async (): Promise<DaemonStatus | null> => {
  try {
    return await api.getDaemonStatus()
  } catch {
    return null
  }
}

export const stopAllBackgroundAgents = (): Promise<{ stopped: number }> =>
  api.stopAllBackgroundAgents()

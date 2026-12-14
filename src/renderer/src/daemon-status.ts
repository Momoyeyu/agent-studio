import { api } from './api.ts'
import type { DaemonStatus, QuitBehavior } from './daemon-types.ts'

interface DaemonBridge {
  getDaemonStatus?: () => Promise<DaemonStatus>
  stopAllBackgroundAgents?: () => Promise<{ stopped: number }>
}

const bridge = api as unknown as DaemonBridge

export const saveQuitBehavior = async (behavior: QuitBehavior): Promise<void> => {
  const patch = { quit_behavior: behavior } as unknown as Parameters<typeof api.updateSettings>[0]
  await api.updateSettings(patch)
}

export const fetchDaemonStatus = async (): Promise<DaemonStatus | null> => {
  if (typeof bridge.getDaemonStatus !== 'function') return null
  try {
    return await bridge.getDaemonStatus()
  } catch {
    return null
  }
}

export const stopAllBackgroundAgents = async (): Promise<{ stopped: number }> => {
  if (typeof bridge.stopAllBackgroundAgents !== 'function') {
    throw new Error('当前内核暂不支持后台 Agent 管理')
  }
  return bridge.stopAllBackgroundAgents()
}

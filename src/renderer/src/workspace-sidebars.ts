import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from './reports-types.ts'

export const AGENT_SIDEBAR_MIN_WIDTH = 200
export const AGENT_SIDEBAR_MAX_WIDTH = 440
export const AGENT_SIDEBAR_DEFAULT_WIDTH = 248
export const MIN_WORKSPACE_STAGE_WIDTH = 500

export const getSidebarWidths = (
  viewportWidth: number,
  sidebarWidth: number,
  agentSidebarWidth: number
) => {
  const mainMin = sidebarWidth ? SIDEBAR_MIN_WIDTH : 0
  const agentMin = agentSidebarWidth ? AGENT_SIDEBAR_MIN_WIDTH : 0
  const available = Math.max(mainMin + agentMin, viewportWidth - MIN_WORKSPACE_STAGE_WIDTH)
  const agentReserve = agentSidebarWidth
    ? Math.max(agentMin, Math.min(agentSidebarWidth, Math.floor(available / 2)))
    : 0
  const sidebarMaxWidth = Math.min(SIDEBAR_MAX_WIDTH, available - agentReserve)
  const main = Math.min(sidebarWidth, sidebarMaxWidth)
  const agentSidebarMaxWidth = Math.min(AGENT_SIDEBAR_MAX_WIDTH, available - main)

  return {
    sidebarWidth: main,
    agentSidebarWidth: Math.min(agentSidebarWidth, agentSidebarMaxWidth),
    sidebarMaxWidth,
    agentSidebarMaxWidth,
  }
}

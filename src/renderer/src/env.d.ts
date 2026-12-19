/// <reference types="vite/client" />

import type { AgentStudioBridge } from './bridge/host-bridge.ts'

declare global {
  interface Window {
    agentStudio: AgentStudioBridge
  }
}

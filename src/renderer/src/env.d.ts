/// <reference types="vite/client" />

import type { AgentStudioBridge } from '../../preload/index.ts'

declare global {
  interface Window {
    agentStudio: AgentStudioBridge
  }
}

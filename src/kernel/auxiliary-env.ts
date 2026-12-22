import { sanitizeInheritedEnv } from '../shared/inherited-env.ts'

/**
 * Environment for auxiliary CLI processes such as help probes and command discovery. Agent PTY
 * control variables (`AGENT_STUDIO_*`, including the node token and kernel URL) and host CLI
 * session markers never reach them, so a probed program cannot act as a Studio agent.
 */
export const auxiliaryProcessEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  sanitizeInheritedEnv(env, { allAgentStudioKeys: true })

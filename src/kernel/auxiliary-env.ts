import { sanitizeInheritedEnv } from '../shared/inherited-env.ts'

export const auxiliaryProcessEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  sanitizeInheritedEnv(env, { allAgentStudioKeys: true })

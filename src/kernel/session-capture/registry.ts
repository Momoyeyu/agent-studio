import { probeAgyLastConversations } from './agy.ts'
import { probeKimiIndex } from './kimi.ts'
import { probeOpenCodeSessions } from './opencode.ts'
import { probeQwenRegistry } from './qwen.ts'
import type { CaptureSetup } from './state.ts'
import type { SessionProbeHooks } from './types.ts'

// Brand-specific session registries take priority over generic transcript globs because they
// carry exact cwd / PID ownership and update in place on /clear.
export const probeBrandRegistry = (
  setup: CaptureSetup,
  hooks: SessionProbeHooks,
  fresh: boolean
): string | null => {
  switch (setup.brand) {
    case 'agy':
      return probeAgyLastConversations(setup.agyLastFiles, setup.lastAgyLast, hooks)
    case 'qwen':
      return probeQwenRegistry(setup.roots, setup.lastQwenRegistry, hooks, fresh)
    case 'kimi':
      return probeKimiIndex(setup.kimiIndexFiles, setup.seenKimiIds, hooks)
    case 'opencode':
      return probeOpenCodeSessions(
        setup.roots,
        setup.seenOpenCodeIds,
        setup.presetEnv,
        hooks,
        fresh
      )
    default:
      return null
  }
}

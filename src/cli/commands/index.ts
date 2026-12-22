import type { CommandHandler } from '../args.ts'
import { historyCommands } from './history.ts'
import { messagingCommands } from './messaging.ts'
import { nativeCommands } from './native.ts'
import { nodeCommands } from './nodes.ts'
import { teamCommands } from './team.ts'

export const COMMANDS: Record<string, CommandHandler> = {
  ...teamCommands,
  ...messagingCommands,
  ...nodeCommands,
  ...historyCommands,
  ...nativeCommands,
}
